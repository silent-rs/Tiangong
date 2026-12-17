import { createTiangongBridge, getShadowHostRuntime, type HostBridge } from '@tiangong/plugin-sdk';
import {
  GLOBAL_SCOPE,
  isGenericBackgroundShell,
  readHostContext,
  type TerminalHostContext,
} from './host-context';
import { createTerminalView, type TerminalViewHandle } from './terminal-view';
import {
  closeTerminalInstance,
  isDisposedBridgeError,
  sidecarCall,
  terminalSessions,
} from './shell';

/**
 * 入口：初始化桥接 → 终端视图（纯显示与输入）。
 * 工具执行由 sidecar 握手注册后交给宿主直连，页面不参与调度。
 * 繁星 Shadow 容器把页面元素注入 ShadowRoot：挂载点必须经宿主注入的
 * pluginRoot 查询（document 查不到 shadow 内元素）。
 *
 * 业务实例生命周期（instance_resources）：
 * - 资源一律按 `(session.id, app.instance_id)` 归属；
 * - 标签切换、弹出、停靠、安全模式旁路或视图重挂仅触发 `registerCleanup`，
 *   绝不断开或回收 PTY，重挂后按精确 `instance_id` 经 `terminalFind` 恢复缓冲并重新附着；
 * - 仅在明确关闭标签（`registerBeforeClose` + 宿主幂等 `instanceClosed`）时回收对应单实例 PTY。
 */

let bridgeRef: HostBridge | null = null;
let terminalView: TerminalViewHandle | null = null;

/** 当前跟随的会话作用域。 */
let currentScope = '';
/** 当前业务 App 实例 ID；与 sidecar PTY ID 一一对应。 */
let currentAppInstance = '';
/** 切换防抖序号：异步恢复中会话再变时丢弃过期结果。 */
let switchTicket = 0;
const switchTasks = new Set<Promise<void>>();

/** 等容器完成布局（有实际尺寸）再新建 PTY；容器异常时最多等 500ms，支持卸载/切换立即取消。 */
function waitSized(host: HTMLElement, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted || (host.clientWidth > 0 && host.clientHeight > 0)) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    let observer: ResizeObserver | null = null;
    const done = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      observer?.disconnect();
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = window.setTimeout(done, 500);
    signal?.addEventListener('abort', done, { once: true });
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(() => {
        if (host.clientWidth > 0 && host.clientHeight > 0) done();
      });
      observer.observe(host);
    }
  });
}

/** 清理先前展示的启动失败提示。 */
function clearBootError(host: HTMLElement) {
  for (const node of host.querySelectorAll('[data-terminal-boot-error="true"]')) {
    node.remove();
  }
}

/** 会话创建失败时把原因安全地显示在终端区域（禁止 HTML 拼接，黑框静默失败无法排查）。 */
function showBootError(host: HTMLElement, message: string) {
  console.warn('[terminal] 默认会话创建失败:', message);
  clearBootError(host);
  const banner = document.createElement('div');
  banner.dataset.terminalBootError = 'true';
  banner.setAttribute('role', 'alert');
  banner.style.color = '#f87171';
  banner.style.fontFamily = 'ui-monospace, monospace';
  banner.style.fontSize = '12px';
  banner.style.padding = '8px';
  banner.textContent = `终端会话创建失败：${message}`;
  host.appendChild(banner);
}

/** 新建会话的默认交互 shell（cmd 缺省即登录 shell），cwd 落在会话工作目录。 */
async function spawnDefault(
  bridge: HostBridge,
  view: TerminalViewHandle,
  host: HTMLElement,
  scopeId: string,
  workspace: string | undefined,
  requestedSessionId: string | undefined,
  isCurrent: () => boolean,
  signal: AbortSignal,
): Promise<{ sessionId: string; boot?: string } | null> {
  // 等容器布局完成后按真实尺寸启动：shell 首次绘制（提示符/宽度计算）
  // 依赖正确的 cols/rows，错误宽度会导致换行错乱、光标被顶到底部。
  await waitSized(host, signal);
  if (!isCurrent()) return null;
  const size = view.size();
  const spawned = (await sidecarCall(bridge, 'terminalSpawn', {
    cols: size.cols,
    rows: size.rows,
    scope_id: scopeId,
    ...(requestedSessionId ? { session_id: requestedSessionId } : {}),
    ...(workspace ? { cwd: workspace } : {}),
  })) as {
    session_id?: string;
    boot_output?: string;
  };
  if (!spawned.session_id) throw new Error('sidecar 未返回会话 ID');
  const sessionId = String(spawned.session_id);
  terminalSessions.set(sessionId, {
    session_id: sessionId,
    scope_id: scopeId,
    created_at: Date.now(),
  });
  // 首批输出（提示符）随响应返回：冷启动窗口通知监听未就绪会丢首帧
  //（黑屏根因），基线渲染不依赖通知时序。
  return { sessionId, boot: spawned.boot_output };
}

/** 视图已完成事件订阅与 PTY 绑定后再通知 sidecar 登记前端附着。 */
async function attachTerminalView(
  bridge: HostBridge,
  view: TerminalViewHandle,
  host: HTMLElement,
  scopeId: string,
  sessionId: string,
  history: string | undefined,
  isCurrent: () => boolean,
): Promise<void> {
  if (!isCurrent()) return;
  clearBootError(host);
  view.attach(sessionId, history);
  await sidecarCall(bridge, 'terminalAttach', {
    scope_id: scopeId,
    session_id: sessionId,
  }).catch((error) => {
    if (!isDisposedBridgeError(error)) {
      console.warn('[terminal] 确认终端附着失败:', error);
    }
  });
}

/**
 * 跟随业务实例与会话附着终端：
 * 1. 先经 `terminalFind` 按 `(scopeId, instanceId)` 精确查找 sidecar 存活 PTY
 *    （弹出、停靠、安全模式恢复、会话切回与 Agent 后台创建都直接复连并重放历史，不触发 500ms 布局等待）；
 * 2. 精确编号不存在时再创建全新 PTY（cwd 为当前会话工作目录，无会话时为全局工作区）。
 */
async function switchScope(
  bridge: HostBridge,
  view: TerminalViewHandle,
  host: HTMLElement,
  scopeId: string,
  workspace: string | undefined,
  requestedSessionId: string | undefined,
  isActive: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  const ticket = ++switchTicket;
  const isCurrent = () => isActive() && !signal.aborted && ticket === switchTicket;
  currentScope = scopeId;
  clearBootError(host);
  // App 实例编号就是其 PTY 编号。先完成逻辑附着，后续 find/spawn 即使
  // 因 sidecar 冷启动稍慢，实时输出也能先进入待重放缓冲，不留空光标。
  if (requestedSessionId) view.prepare(requestedSessionId);

  try {
    if (!isCurrent()) return;
    const found = (await sidecarCall(bridge, 'terminalFind', {
      scope_id: scopeId,
      ...(requestedSessionId ? { session_id: requestedSessionId } : {}),
    })) as {
      session_id?: string;
      history?: string;
    };
    if (!isCurrent()) return;
    if (found.session_id) {
      const sessionId = String(found.session_id);
      terminalSessions.set(sessionId, {
        session_id: sessionId,
        scope_id: scopeId,
        created_at: Date.now(),
      });
      await attachTerminalView(bridge, view, host, scopeId, sessionId, found.history, isCurrent);
      return;
    }
    // 精确编号不存在时创建全新 PTY，不回放同会话其他终端的旧日志。
    await spawnAndAttach();
  } catch (error) {
    if (!isCurrent() || isDisposedBridgeError(error)) return;
    console.warn('[terminal] 恢复会话失败，转新建：', error);
    try {
      await spawnAndAttach();
    } catch (spawnError) {
      // 容器随面板重建/弹出停靠/安全模式旁路销毁：本实例自然终止，
      // 重建后的实例会重新附着同一 PTY，无需误报。
      if (!isCurrent() || isDisposedBridgeError(spawnError)) return;
      showBootError(host, String(spawnError));
    }
  }

  /** 新建会话并附着；无首批输出时视图自身显示启动占位。 */
  async function spawnAndAttach(): Promise<void> {
    const spawned = await spawnDefault(
      bridge,
      view,
      host,
      scopeId,
      workspace,
      requestedSessionId,
      isCurrent,
      signal,
    );
    if (!spawned) return;
    const { sessionId, boot } = spawned;
    // 普通容器重挂（弹出/停靠/安全模式/切会话）时保留刚创建的 PTY，供新容器直接恢复；
    // 同一存活视图内切换到其他作用域/实例才回收过期的创建结果。
    if (!isActive()) return;
    if (ticket !== switchTicket) {
      terminalSessions.delete(sessionId);
      await sidecarCall(bridge, 'terminalKill', { session_id: sessionId }).catch(() => {});
      return;
    }
    await attachTerminalView(bridge, view, host, scopeId, sessionId, boot, isCurrent);
  }
}

async function bootstrap() {
  const bridge = await createTiangongBridge();
  bridgeRef = bridge;

  const runtime = getShadowHostRuntime();
  const root = runtime?.root ?? document;
  const host = root.querySelector<HTMLElement>('#terminal-root');
  if (!host) return;

  let active = true;
  let visible = true;
  let lastVisible: boolean | undefined;
  let switchAbort: AbortController | null = null;

  const abortPendingSwitch = () => {
    switchAbort?.abort();
    switchAbort = null;
  };

  // 视图卸载/重挂（弹出、停靠、切会话、安全模式旁路）：只销毁本视图与订阅，绝不断开 PTY。
  runtime?.registerCleanup(() => {
    active = false;
    ++switchTicket;
    abortPendingSwitch();
    currentScope = '';
    currentAppInstance = '';
    lastVisible = undefined;
    visible = false;
    switchTasks.clear();
    terminalView?.dispose();
    terminalView = null;
    if (bridgeRef === bridge) bridgeRef = null;
  });

  // 仅当用户/宿主明确关闭该业务标签时触发：按实例编号精确释放单个 PTY（与宿主 instanceClosed 幂等）。
  runtime?.registerBeforeClose(() => {
    const scopeId = currentScope;
    const sessionId = terminalView?.sessionId() || currentAppInstance;
    ++switchTicket;
    abortPendingSwitch();
    currentScope = '';
    currentAppInstance = '';
    if (!scopeId || !sessionId) return;
    terminalSessions.delete(sessionId);
    closeTerminalInstance(bridge, scopeId, sessionId);
  });

  const follow = (context: TerminalHostContext) => {
    if (!active || !terminalView) return;
    const scope = context.scopeId || GLOBAL_SCOPE;
    const appInstance = context.instanceId;
    if (scope === currentScope && appInstance === currentAppInstance) return;
    currentAppInstance = appInstance;
    abortPendingSwitch();
    const controller = new AbortController();
    switchAbort = controller;
    const exactSession = appInstance || undefined;
    const task = switchScope(
      bridge,
      terminalView,
      host,
      scope,
      context.workspace,
      exactSession,
      () => active,
      controller.signal,
    );
    switchTasks.add(task);
    void task.finally(() => {
      switchTasks.delete(task);
      if (switchAbort === controller) switchAbort = null;
    });
  };

  const applyContext = (rawContext: unknown) => {
    if (!active) return;
    const context = readHostContext(rawContext);
    visible = context.visible !== false;
    // 无精确终端编号的通用后台壳不创建 xterm。Agent 已创建的精确标签即使
    // 暂时隐藏也必须立即建立事件订阅并附着，命令随后才可开始输出。
    if (!terminalView && isGenericBackgroundShell(context)) {
      lastVisible = context.visible;
      return;
    }
    if (!terminalView) {
      terminalView = createTerminalView(host, bridge, {
        onSessionExit(sessionId) {
          terminalSessions.delete(sessionId);
        },
        isVisible: () => visible,
      });
    }
    follow(context);
    if (context.visible === true && lastVisible !== true) {
      terminalView?.reveal();
    }
    lastVisible = context.visible;
  };

  if (runtime) {
    applyContext(runtime.context);
    runtime.registerCleanup(runtime.onContextChange(applyContext));
  } else {
    terminalView = createTerminalView(host, bridge, {
      onSessionExit(sessionId) {
        terminalSessions.delete(sessionId);
      },
      isVisible: () => visible,
    });
    follow(readHostContext(undefined));
  }
}

void bootstrap();

export { bridgeRef, terminalView, sidecarCall };
