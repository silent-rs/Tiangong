/**
 * 终端视图（xterm.js）：挂载于繁星 Shadow 容器，完全在插件沙箱内渲染。
 *
 * - 输出：订阅 sidecar 事件（terminal.output）写入 xterm；
 * - 输入：xterm onData → sidecar.terminalWrite；
 * - 会话：terminal.exit 通知标记结束。
 */
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { isDisposedBridgeError } from './shell';

export interface TerminalViewBridge {
  call(method: string, payload: string): Promise<string>;
  on(channel: string, handler: (payload: string) => void): () => void;
}

export interface TerminalViewHandle {
  dispose(): void;
  /** 先绑定目标 PTY 并显示启动状态，避免异步恢复期间留下空白终端。 */
  prepare(sessionId: string): void;
  /** 写入输入到指定 PTY 会话；history 为 UI 重开/重挂等缓存丢失场景的重放基线。 */
  attach(sessionId: string, history?: string): void;
  /** 当前网格尺寸（启动 PTY 会话时传入，避免首绘按错误宽度换行）。 */
  size(): { cols: number; rows: number };
  /** 当前附着的 PTY 会话；标签关闭前用于定位对应业务实例。 */
  sessionId(): string | null;
  /** 顶部 App 标签重新显示时刷新尺寸、画面和输入焦点。 */
  reveal(): void;
}

/** 终端视图配置。 */
export interface TerminalViewOptions {
  /** 会话进程退出回调（含非当前显示的会话）：调用方清理会话注册表。 */
  onSessionExit?(sessionId: string): void;
  /** 判断当前终端标签是否可见（隐藏的后台精确标签附着时不抢占焦点）。 */
  isVisible?(): boolean;
}

const SCREEN_SNAPSHOT_THROTTLE_MS = 50;

function snapshotVisibleScreen(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  const start = buffer.baseY;
  const end = start + terminal.rows;
  const lines: string[] = [];
  for (let y = start; y < end; y += 1) {
    const line = buffer.getLine(y);
    lines.push(line ? line.translateToString(true) : '');
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

export function createTerminalView(
  host: HTMLElement,
  bridge: TerminalViewBridge,
  options: TerminalViewOptions = {},
): TerminalViewHandle {
  const terminal = new Terminal({
    fontFamily: 'Menlo, Monaco, "Courier New", monospace',
    fontSize: 13,
    cursorBlink: true,
    // PTY 输出已含 \r\n，转换会叠加多余回车导致行错位
    convertEol: false,
    scrollback: 10000,
    theme: {
      background: '#1e1e2e',
      foreground: '#cdd6f4',
      cursor: '#f5e0dc',
      selectionBackground: '#585b7066',
    },
  });
  const fit = new FitAddon();
  terminal.loadAddon(fit);
  terminal.open(host);

  let disposed = false;
  let attached: string | null = null;
  let preparing: string | null = null;
  let disposers: Array<() => void> = [];
  let lastSyncedSize = '';
  let lastSnapshotAt = 0;
  let snapshotTimer: number | null = null;
  const pendingOutput = new Map<string, string>();
  const pendingTimers = new Set<number>();
  const maxPendingOutput = 256 * 1024;

  const shouldFocus = () =>
    options.isVisible ? options.isVisible() : host.clientWidth > 0 && host.clientHeight > 0;

  const fitToHost = () => {
    // 隐藏的保活标签没有布局尺寸，FitAddon 此时可能把百分比宽度
    // 当成像素，或缩成 2×1；不能将这个尺寸传给仍在运行的 PTY。
    if (disposed || host.clientWidth <= 0 || host.clientHeight <= 0) return false;
    try {
      fit.fit();
      return true;
    } catch {
      return false;
    }
  };
  fitToHost();

  // xterm 尺寸同步到 PTY（rows/cols 不一致会导致换行与全屏应用错乱）
  const syncSize = () => {
    if (disposed || !attached || host.clientWidth <= 0 || host.clientHeight <= 0) return;
    const sizeKey = `${attached}:${terminal.cols}x${terminal.rows}`;
    if (sizeKey === lastSyncedSize) return;
    lastSyncedSize = sizeKey;
    void bridge
      .call('sidecar.terminalResize', JSON.stringify({
        session_id: attached,
        rows: terminal.rows,
        cols: terminal.cols,
      }))
      .catch(() => {
        if (!disposed && lastSyncedSize === sizeKey) lastSyncedSize = '';
      });
  };

  const scheduleFit = (delay: number) => {
    if (disposed) return;
    const timer = window.setTimeout(() => {
      pendingTimers.delete(timer);
      if (disposed || !fitToHost()) return;
      syncSize();
    }, delay);
    pendingTimers.add(timer);
  };

  const sendScreenSnapshot = () => {
    if (disposed || !attached) return;
    lastSnapshotAt = Date.now();
    void bridge.call('sidecar.terminalScreenUpdate', JSON.stringify({
      session_id: attached,
      screen: snapshotVisibleScreen(terminal),
    })).catch(() => {});
  };

  const pushScreenSnapshot = () => {
    if (disposed || !attached) return;
    const remaining = SCREEN_SNAPSHOT_THROTTLE_MS - (Date.now() - lastSnapshotAt);
    if (remaining <= 0) {
      if (snapshotTimer !== null) window.clearTimeout(snapshotTimer);
      snapshotTimer = null;
      sendScreenSnapshot();
      return;
    }
    if (snapshotTimer !== null) return;
    snapshotTimer = window.setTimeout(() => {
      snapshotTimer = null;
      sendScreenSnapshot();
    }, remaining);
  };

  const writeOutput = (data: string, scrollToBottom = false) => {
    if (disposed) return;
    terminal.write(data, () => {
      if (disposed) return;
      if (scrollToBottom) terminal.scrollToBottom();
      pushScreenSnapshot();
    });
  };

  const prepare = (sessionId: string) => {
    if (disposed || attached === sessionId || preparing === sessionId) return;
    preparing = sessionId;
    attached = null;
    lastSyncedSize = '';
    terminal.reset();
    if (shouldFocus()) terminal.focus();
    fitToHost();
    writeOutput('\x1b[90m正在连接终端…\x1b[0m\r\n');
  };

  const handle: TerminalViewHandle = {
    prepare,
    attach(sessionId: string, history?: string) {
      if (disposed) return;
      attached = sessionId;
      preparing = null;
      lastSyncedSize = '';
      terminal.reset();
      if (shouldFocus()) terminal.focus();
      fitToHost();
      syncSize();
      // terminalSpawn 返回前 shell 已可能产生提示符。重放顺序：恢复基线
      // （UI 重开/重挂的 sidecar 内存缓冲）在前、本视图缓存的增量在
      // 后，保留完整控制序列；解析完成后定位到最新一行。
      const pending = pendingOutput.get(sessionId) ?? '';
      pendingOutput.delete(sessionId);
      const buffered = [history ?? '', pending].filter(Boolean).join('');
      if (buffered) {
        writeOutput(buffered, true);
      } else {
        // 无可重放内容时 shell 首个提示符可能数百毫秒后经通知到达
        //（系统 shell 模块加载慢），先给一行状态避免长时间空白。
        writeOutput('\x1b[90m正在启动终端…\x1b[0m\r\n');
      }
      // 字体与 Shadow 布局可能晚一拍稳定，复测只在网格真的变化时同步。
      scheduleFit(120);
      scheduleFit(400);
    },
    size() {
      return { cols: terminal.cols, rows: terminal.rows };
    },
    sessionId() {
      return attached ?? preparing;
    },
    reveal() {
      if (disposed) return;
      if (fitToHost()) syncSize();
      terminal.refresh(0, Math.max(0, terminal.rows - 1));
      terminal.focus();
      scheduleFit(120);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      attached = null;
      preparing = null;
      if (snapshotTimer !== null) window.clearTimeout(snapshotTimer);
      snapshotTimer = null;
      for (const timer of pendingTimers) window.clearTimeout(timer);
      pendingTimers.clear();
      pendingOutput.clear();
      disposers.forEach((stop) => stop());
      disposers = [];
      terminal.dispose();
    },
  };

  const dataSub = terminal.onData((data) => {
    if (disposed || !attached) return;
    void bridge
      .call('sidecar.terminalWrite', JSON.stringify({ session_id: attached, data }))
      .catch((error) => {
        if (!isDisposedBridgeError(error)) {
          console.warn('[terminal] 写入失败', error);
        }
      });
  });
  if (dataSub && typeof dataSub.dispose === 'function') {
    disposers.push(() => dataSub.dispose());
  }

  // 输出流订阅（sidecar 事件经宿主 bridge_event 转发）
  disposers.push(
    bridge.on('sidecar.event', (payload) => {
      if (disposed) return;
      let event: { channel?: string; payload?: string };
      try {
        event = JSON.parse(payload);
      } catch {
        return;
      }
      if (event.channel === 'terminal.output') {
        try {
          const output = JSON.parse(event.payload ?? '{}') as {
            session_id?: string;
            data?: string;
          };
          if (!output.session_id || !output.data) return;
          if (output.session_id === attached) {
            writeOutput(output.data);
          } else {
            // 非当前显示会话的输出持续缓存（上限截断）：切换回来时
            // 完整重放，保持各会话终端互不丢失。
            const buffered = `${pendingOutput.get(output.session_id) ?? ''}${output.data}`;
            pendingOutput.set(output.session_id, buffered.slice(-maxPendingOutput));
          }
        } catch {
          /* 忽略坏帧 */
        }
      } else if (event.channel === 'terminal.exit') {
        try {
          const exit = JSON.parse(event.payload ?? '{}') as {
            session_id?: string;
            exit_code?: number;
          };
          if (exit.session_id) {
            options.onSessionExit?.(exit.session_id);
            pendingOutput.delete(exit.session_id);
          }
          if (exit.session_id === attached) {
            writeOutput(
              `\r\n\x1b[90m[进程已退出，退出码 ${exit.exit_code ?? '未知'}]\x1b[0m\r\n`,
            );
          }
        } catch {
          /* 忽略坏帧 */
        }
      }
    }),
  );

  // 容器尺寸自适应（环境不支持 ResizeObserver 时跳过，如测试环境）
  if (typeof ResizeObserver !== 'undefined') {
    const observer = new ResizeObserver(() => {
      if (disposed || !fitToHost()) return;
      syncSize();
    });
    observer.observe(host);
    disposers.push(() => observer.disconnect());
  }

  return handle;
}
