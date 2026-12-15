import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginSandbox } from '@/components/PluginSandbox';
import { ToastProvider } from '@/components/Toast';
import { parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import { getTiangongStarsRuntime } from '@/plugin-host/tiangongStars';

type BridgeEventListener = (event: {
  plugin_id: string;
  channel: string;
  payload: string;
}) => void;

const bridgeListeners = vi.hoisted(() => new Set<BridgeEventListener>());

const api = vi.hoisted(() => ({
  onPluginsChanged: vi.fn(),
  listSlotContributions: vi.fn(),
  pluginOpenEntry: vi.fn(),
  pluginReadEntryResource: vi.fn(),
  bridgeSubscribe: vi.fn(),
  bridgeUnsubscribe: vi.fn(),
  onBridgeEvent: vi.fn(),
  bridgeCall: vi.fn(),
}));
vi.mock('@/api/tauri', () => ({ api }));
vi.mock('@/hooks/useTheme', () => ({ useResolvedTheme: () => 'light' }));

const CU_ROOT = path.resolve(
  import.meta.dirname,
  '../../../plugins/tiangong-plugin-computer-use',
);
const cuManifest = JSON.parse(fs.readFileSync(path.join(CU_ROOT, 'plugin.json'), 'utf-8'));
const restoreHtml = fs.readFileSync(path.join(CU_ROOT, 'app/restore-window.html'), 'utf-8');

function emitBridgeEvent(pluginId: string, channel: string, payload: string) {
  for (const listener of [...bridgeListeners]) {
    listener({ plugin_id: pluginId, channel, payload });
  }
}

async function flushMicrotasks(rounds = 16) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function findRestoreButton(): HTMLButtonElement | null {
  const slotHost = document.querySelector('[data-stars-slot-host="computer-use"]');
  const anchor = slotHost?.querySelector('star-anchor') as HTMLElement | null;
  const shadowHost = anchor?.shadowRoot?.querySelector('[data-star-shadow-host]') as HTMLElement | null;
  return (shadowHost?.shadowRoot?.getElementById('rw-button') as HTMLButtonElement | null) ?? null;
}

describe('Computer Use 插件繁星化（session.input-action 原位 Shadow 视图）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    bridgeListeners.clear();
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    api.listSlotContributions.mockResolvedValue([]);
    api.pluginOpenEntry.mockResolvedValue('');
    api.onPluginsChanged.mockResolvedValue(vi.fn());
    api.onBridgeEvent.mockImplementation(async (listener: BridgeEventListener) => {
      bridgeListeners.add(listener);
      return () => {
        bridgeListeners.delete(listener);
      };
    });
    api.bridgeSubscribe.mockResolvedValue(undefined);
    api.bridgeUnsubscribe.mockResolvedValue(undefined);
    api.bridgeCall.mockResolvedValue(JSON.stringify({ active: false }));
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    bridgeListeners.clear();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('清单保持原位 session.input-action 与最小权限，HTML 声明 stars-ui 且移除阻塞式 window.alert', () => {
    expect(cuManifest.version).toBe('0.6.0');
    expect(cuManifest.permissions).toEqual(['sidecar.invoke', 'bridge.call', 'tool.provide']);
    expect(cuManifest.capabilities.events).toEqual(['sidecar.*']);
    expect(cuManifest.ui.sandbox).toBe('shadow');
    expect(cuManifest.ui.contributions).toHaveLength(1);
    expect(cuManifest.ui.contributions[0]).toMatchObject({
      slot: 'session.input-action',
      id: 'restore-window',
      entry: 'app/restore-window.html',
      context: ['session'],
    });

    const meta = parseStarsPluginMeta(restoreHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBeUndefined();
    expect(meta?.selector).toBeUndefined();
    expect(restoreHtml).not.toContain('window.alert(');
  });

  it('原位挂载后默认折叠外层 32px 占位容器，收到分屏推送显现，点击恢复防连击并通过宿主 Toast 反馈各类结果', async () => {
    let splitState = { active: false };
    let restoreDeferred = deferred<string>();
    const bridgeCalls: Array<{ method: string; sessionId?: string }> = [];

    api.bridgeCall.mockImplementation(async (_pluginId: string, method: string, _payload: string, sessionId?: string) => {
      bridgeCalls.push({ method, sessionId });
      if (method === 'sidecar.computer_use.split_state') {
        return JSON.stringify(splitState);
      }
      if (method === 'sidecar.computer_use.restore_host_window') {
        return restoreDeferred.promise;
      }
      return '{}';
    });

    await act(async () => {
      root.render(
        <ToastProvider>
          <TiangongStarsRoot role="main">
            <PluginSandbox
              pluginId="computer-use"
              contributionId="restore-window"
              sandbox="shadow"
              html={restoreHtml}
              sessionId="session-a"
              className="h-8 w-8 shrink-0 overflow-hidden"
            />
          </TiangongStarsRoot>
        </ToastProvider>,
      );
      await flushMicrotasks();
    });

    const slotHost = document.querySelector('[data-stars-slot-host="computer-use"]') as HTMLElement;
    expect(slotHost).toBeTruthy();

    // 1. 仅拉取一次 split_state（不会因 onHostContextChange 重复双拉），未分屏时外层占位容器收起。
    expect(bridgeCalls).toEqual([
      { method: 'sidecar.computer_use.split_state', sessionId: 'session-a' },
    ]);
    expect(api.bridgeSubscribe).toHaveBeenCalledWith('computer-use', 'sidecar.event');

    const button = findRestoreButton()!;
    expect(button).toBeTruthy();
    expect(button.hidden).toBe(true);
    expect(slotHost.style.display).toBe('none');

    // 2. 收到分屏激活推送：按钮与外层占位容器显现。
    act(() => {
      emitBridgeEvent(
        'computer-use',
        'sidecar.event',
        JSON.stringify({
          channel: 'computer_use.split',
          payload: JSON.stringify({ active: true }),
        }),
      );
    });
    expect(button.hidden).toBe(false);
    expect(slotHost.style.display).toBe('');

    // 3. 点击恢复窗口：执行期间禁用防连击，仅发一次 restore_host_window（归属 session-a）。
    await act(async () => {
      button.click();
      button.click();
      await flushMicrotasks();
    });
    expect(button.disabled).toBe(true);
    expect(
      bridgeCalls.filter((c) => c.method === 'sidecar.computer_use.restore_host_window'),
    ).toEqual([{ method: 'sidecar.computer_use.restore_host_window', sessionId: 'session-a' }]);

    // 恢复成功：收起按钮与容器，并通过 host.notify 弹出成功 Toast。
    await act(async () => {
      splitState = { active: false };
      restoreDeferred.resolve(
        JSON.stringify({
          restored: true,
          detail: '已恢复天工窗口及分屏应用窗口',
          state: { active: false },
        }),
      );
      await flushMicrotasks();
    });
    expect(button.hidden).toBe(true);
    expect(button.disabled).toBe(false);
    expect(slotHost.style.display).toBe('none');
    expect(document.body.textContent).toContain('窗口已恢复');
    expect(document.body.textContent).toContain('已恢复天工窗口及分屏应用窗口');

    // 4. 再次分屏 -> 部分恢复（含「未恢复」文案）：隐藏按钮并弹出 warning Toast。
    act(() => {
      emitBridgeEvent(
        'computer-use',
        'sidecar.event',
        JSON.stringify({
          channel: 'computer_use.split',
          payload: JSON.stringify({ active: true }),
        }),
      );
    });
    restoreDeferred = deferred<string>();
    await act(async () => {
      button.click();
      restoreDeferred.resolve(
        JSON.stringify({
          restored: true,
          detail: '已恢复天工窗口；部分应用窗口未恢复：Safari',
          state: { active: false },
        }),
      );
      await flushMicrotasks();
    });
    expect(button.hidden).toBe(true);
    expect(document.body.textContent).toContain('窗口已部分恢复');
    expect(document.body.textContent).toContain('Safari');

    // 5. 再次分屏 -> 恢复失败（restored: false, state.active: true）：保持按钮可见供重试并弹 Toast。
    act(() => {
      emitBridgeEvent(
        'computer-use',
        'sidecar.event',
        JSON.stringify({
          channel: 'computer_use.split',
          payload: JSON.stringify({ active: true }),
        }),
      );
    });
    restoreDeferred = deferred<string>();
    await act(async () => {
      button.click();
      restoreDeferred.resolve(
        JSON.stringify({
          restored: false,
          detail: '恢复天工窗口失败：辅助功能未授权',
          state: { active: true },
        }),
      );
      await flushMicrotasks();
    });
    expect(button.hidden).toBe(false);
    expect(slotHost.style.display).toBe('');
    expect(document.body.textContent).toContain('未能恢复窗口');
    expect(document.body.textContent).toContain('辅助功能未授权');

    // 6. 恢复调用抛错：保持按钮可重试并触发 error Toast。
    restoreDeferred = deferred<string>();
    await act(async () => {
      button.click();
      restoreDeferred.reject(new Error('sidecar 进程已退出'));
      await flushMicrotasks();
    });
    expect(button.hidden).toBe(false);
    expect(button.disabled).toBe(false);
    expect(document.body.textContent).toContain('恢复窗口失败');
    expect(document.body.textContent).toContain('sidecar 进程已退出');
  });

  it('双会话切换与乱序响应保护：旧会话迟到响应不覆盖新会话，安全模式与卸载清理无残留订阅', async () => {
    const sessionASplit = deferred<string>();
    const sessionBSplit = deferred<string>();

    api.bridgeCall.mockImplementation(async (_pluginId: string, method: string, _payload: string, sessionId?: string) => {
      if (method === 'sidecar.computer_use.split_state') {
        if (sessionId === 'session-a') return sessionASplit.promise;
        return sessionBSplit.promise;
      }
      return '{}';
    });

    const renderSession = (sessionId: string | null, mounted = true) =>
      act(async () => {
        root.render(
          <ToastProvider>
            <TiangongStarsRoot role="main">
              {mounted && (
                <PluginSandbox
                  pluginId="computer-use"
                  contributionId="restore-window"
                  sandbox="shadow"
                  html={restoreHtml}
                  sessionId={sessionId}
                  className="h-8 w-8 shrink-0 overflow-hidden"
                />
              )}
            </TiangongStarsRoot>
          </ToastProvider>,
        );
        await flushMicrotasks();
      });

    // 1. 挂载 session-a（split_state 尚未返回）。
    await renderSession('session-a', true);
    const { host, engine } = getTiangongStarsRuntime();
    expect(host.inspect().mounts).toHaveLength(1);
    expect(bridgeListeners.size).toBe(1);

    // 2. 切到 session-b：旧会话清理并退订，仅保留新会话的单个订阅。
    await renderSession('session-b', true);
    expect(api.bridgeUnsubscribe).toHaveBeenCalledWith('computer-use', 'sidecar.event');
    expect(bridgeListeners.size).toBe(1);
    expect(host.inspect().mounts).toHaveLength(1);

    // 3. 在 session-b 的 split_state 尚未返回前先收到推送 active=true；
    //    随后 session-a 的旧响应与 session-b 的旧 split_state(active=false) 迟到，均不得覆盖最新推送态。
    act(() => {
      emitBridgeEvent(
        'computer-use',
        'sidecar.event',
        JSON.stringify({
          channel: 'computer_use.split',
          payload: JSON.stringify({ active: true }),
        }),
      );
    });
    expect(findRestoreButton()?.hidden).toBe(false);

    await act(async () => {
      sessionASplit.resolve(JSON.stringify({ active: false }));
      sessionBSplit.resolve(JSON.stringify({ active: false }));
      await flushMicrotasks();
    });
    expect(findRestoreButton()?.hidden).toBe(false);

    // 4. 安全模式旁路还原（不遗留 display:none），退出后恢复单视图。
    const slotHost = document.querySelector('[data-stars-slot-host="computer-use"]') as HTMLElement;
    act(() => {
      emitBridgeEvent(
        'computer-use',
        'sidecar.event',
        JSON.stringify({
          channel: 'computer_use.split',
          payload: JSON.stringify({ active: false }),
        }),
      );
    });
    expect(slotHost.style.display).toBe('none');

    await act(async () => {
      engine.setSafeMode(true);
      await flushMicrotasks();
    });
    expect(findRestoreButton()).toBeNull();
    expect(slotHost.style.display).toBe('');
    expect(bridgeListeners.size).toBe(0);

    await act(async () => {
      engine.setSafeMode(false);
      await flushMicrotasks();
    });
    expect(findRestoreButton()).toBeTruthy();
    expect(bridgeListeners.size).toBe(1);

    // 5. 卸载插件：清理挂载与全部订阅无残留。
    await renderSession('session-b', false);
    expect(host.inspect().mounts).toHaveLength(0);
    expect(bridgeListeners.size).toBe(0);
  });
});
