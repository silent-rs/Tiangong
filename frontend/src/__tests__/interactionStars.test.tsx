import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlotContributionEntry } from '@/api/tauri';
import { hasExternalStarsTarget, parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import {
  getTiangongStarsRuntime,
  isStarsComposerBlocked,
  resetTiangongStarsRuntimeForTests,
} from '@/plugin-host/tiangongStars';
import { PluginSandbox } from '@/components/PluginSandbox';
import { useStore } from '@/store/useStore';

type BridgeEventListener = (event: {
  plugin_id: string;
  channel: string;
  payload: string;
}) => void;

interface MockToolInvocation {
  invocation_id: string;
  session_id: string;
  tool_call_id: string;
  name: string;
  arguments: Record<string, unknown>;
  created_at: string;
}

const INTERACTION_ROOT = path.resolve(
  import.meta.dirname,
  '../../../plugins/tiangong-plugin-interaction',
);
const interactionManifest = JSON.parse(
  fs.readFileSync(path.join(INTERACTION_ROOT, 'plugin.json'), 'utf-8'),
);
const interactionSourceHtml = fs.readFileSync(
  path.join(INTERACTION_ROOT, 'index.html'),
  'utf-8',
);
const interactionAppVue = fs.readFileSync(
  path.join(INTERACTION_ROOT, 'src/App.vue'),
  'utf-8',
);
const DIST_HTML_PATH = path.join(INTERACTION_ROOT, 'dist/index.html');
const hasBuiltBundle = fs.existsSync(DIST_HTML_PATH);
const interactionDistHtml = hasBuiltBundle ? fs.readFileSync(DIST_HTML_PATH, 'utf-8') : '';

const defaultContribution = (): SlotContributionEntry => ({
  plugin_id: 'interaction',
  contribution_id: 'interaction',
  slot: 'global.command',
  title: '交互处理器',
  description: '默认交互处理器：审批、确认、选择、输入与表单',
  icon: '',
  group: '',
  has_view: true,
  open_mode: 'singleton',
  sandbox: 'shadow',
  source: 'manifest',
});

const bridgeListeners = vi.hoisted(() => new Set<BridgeEventListener>());
const state = vi.hoisted(() => ({
  contribution: null as SlotContributionEntry | null,
  entryHtml: '',
  pendingInvocations: new Map<string, MockToolInvocation>(),
  subscriptionCounts: new Map<string, number>(),
}));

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

const { InteractionPluginHost } = await import('@/components/InteractionPluginHost');
const initialStoreState = useStore.getInitialState();

function emitBridgeEvent(pluginId: string, channel: string, payload: unknown) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const listener of [...bridgeListeners]) {
    listener({ plugin_id: pluginId, channel, payload: raw });
  }
}

async function flushMicrotasks(rounds = 24) {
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

function findGlobalInteractionProxy(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    'star-mount-proxy[data-star-mount-id="global:interaction:interaction"]',
  );
}

function findGlobalInteractionShadowHost(container: HTMLElement): HTMLElement | null {
  const proxy = findGlobalInteractionProxy(container);
  return proxy?.querySelector<HTMLElement>('[data-star-shadow-host]') ?? null;
}

function findGlobalInteractionShadowRoot(container: HTMLElement): ShadowRoot | null {
  return findGlobalInteractionShadowHost(container)?.shadowRoot ?? null;
}

const PURE_STARS_PROBE_HTML = `<!doctype html>
<html>
<head>
  <meta
    name="stars-ui"
    content="1"
    data-stars-anchor="workbench.body"
    data-stars-op="insert"
    data-stars-position="append"
    data-stars-title="交互处理器"
  />
</head>
<body>
  <div id="probe"></div>
  <script>
    const el = pluginRoot.getElementById('probe');
    let currentSession = null;
    let centralMode = false;
    const items = new Map();
    const settled = new Set();
    let blocked = false;
    function syncBlocked(next) {
      if (blocked === next) return;
      blocked = next;
      void bridge.execute('host.composer.setBlocked', { blocked: next }).catch(() => {});
    }
    function activeItem() {
      const list = [...items.values()];
      const candidates = centralMode || currentSession === 'central-hub'
        ? list
        : list.filter((item) => item.session_id === currentSession);
      return candidates[0] || null;
    }
    function render() {
      const active = activeItem();
      el.dataset.sessionId = currentSession || '';
      el.dataset.invocationId = active ? active.invocation_id : '';
      el.textContent = active ? active.arguments.title : '';
      syncBlocked(Boolean(active));
    }
    const stopMeta = bridge.on('state.session.meta', (raw) => {
      currentSession = JSON.parse(raw).sessionId || null;
      render();
    });
    const stopWorkbench = bridge.on('state.workbench', (raw) => {
      centralMode = Boolean(JSON.parse(raw).centralMode);
      render();
    });
    const stopReq = bridge.on('tool.requested', (raw) => {
      const inv = JSON.parse(raw);
      if (settled.has(inv.invocation_id)) return;
      items.set(inv.invocation_id, inv);
      render();
    });
    const stopClosed = bridge.on('tool.closed', (raw) => {
      const closed = JSON.parse(raw);
      settled.add(closed.invocation_id);
      items.delete(closed.invocation_id);
      render();
    });
    el.addEventListener('click', () => {
      const id = el.dataset.invocationId;
      if (!id || settled.has(id)) return;
      settled.add(id);
      void bridge.call('tool.resolve', JSON.stringify({
        invocation_id: id,
        result: { ok: true, summary: JSON.stringify({ status: 'answered', request_id: id }), stdout: '', stderr: '', exit_code: 0 },
      }));
    });
    registerCleanup(() => {
      syncBlocked(false);
      stopMeta();
      stopWorkbench();
      stopReq();
      stopClosed();
    });
  </script>
</body>
</html>`;

describe('Interaction 插件纯繁星模式（TiangongStarsRoot 直挂 workbench.body）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    bridgeListeners.clear();
    state.contribution = defaultContribution();
    state.entryHtml = PURE_STARS_PROBE_HTML;
    state.pendingInvocations.clear();
    state.subscriptionCounts.clear();

    useStore.setState({
      ...initialStoreState,
      activeSessionId: 'session-a',
      newConversationId: null,
      centralMode: false,
    }, true);

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    api.onPluginsChanged.mockResolvedValue(vi.fn());
    api.listSlotContributions.mockImplementation(async (slot: string) => {
      if (slot === 'global.command' && state.contribution) return [state.contribution];
      return [];
    });
    api.pluginOpenEntry.mockImplementation(async () => state.entryHtml);
    api.onBridgeEvent.mockImplementation(async (listener: BridgeEventListener) => {
      bridgeListeners.add(listener);
      return () => {
        bridgeListeners.delete(listener);
      };
    });
    api.bridgeSubscribe.mockImplementation(async (pluginId: string, channel: string) => {
      if (channel.startsWith('state.')) return;
      const key = `${pluginId}:${channel}`;
      state.subscriptionCounts.set(key, (state.subscriptionCounts.get(key) ?? 0) + 1);
      if (pluginId === 'interaction' && channel === 'tool.requested') {
        for (const invocation of state.pendingInvocations.values()) {
          emitBridgeEvent('interaction', 'tool.requested', invocation);
        }
      }
    });
    api.bridgeUnsubscribe.mockImplementation(async (pluginId: string, channel: string) => {
      if (channel.startsWith('state.')) return;
      const key = `${pluginId}:${channel}`;
      const next = Math.max(0, (state.subscriptionCounts.get(key) ?? 0) - 1);
      if (next === 0) state.subscriptionCounts.delete(key);
      else state.subscriptionCounts.set(key, next);
    });
    api.bridgeCall.mockImplementation(async (_pluginId: string, method: string, payload: string) => {
      if (method === 'tool.resolve') {
        const parsed = JSON.parse(payload) as {
          invocation_id: string;
          status?: 'answered' | 'expired' | 'cancelled';
        };
        if (!state.pendingInvocations.has(parsed.invocation_id)) {
          throw new Error('TS 工具调用不存在或已闭合');
        }
        state.pendingInvocations.delete(parsed.invocation_id);
        emitBridgeEvent('interaction', 'tool.closed', {
          invocation_id: parsed.invocation_id,
          status: parsed.status ?? 'answered',
        });
        return 'true';
      }
      return '{}';
    });
  });

  afterEach(async () => {
    vi.useRealTimers();
    await act(async () => root.unmount());
    resetTiangongStarsRuntimeForTests();
    container.remove();
    bridgeListeners.clear();
    state.pendingInvocations.clear();
    state.subscriptionCounts.clear();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('清单复用繁星统一入口 global.command（无需定制新 Slot），声明 workbench.body 目标与最小状态权限', () => {
    expect(interactionManifest.version).toBe('0.4.0');
    expect(interactionManifest.permissions).toEqual(['tool.provide', 'session.meta']);
    expect(interactionManifest.capabilities).toMatchObject({
      tools: true,
      prompt: true,
      interaction: true,
      events: ['tool.*', 'state.session.*'],
    });
    expect(interactionManifest.ui.sandbox).toBe('shadow');
    expect(interactionManifest.ui.contributions).toHaveLength(1);
    expect(interactionManifest.ui.contributions[0]).toMatchObject({
      slot: 'global.command',
      id: 'interaction',
      entry: 'dist/index.html',
      context: [],
    });

    const sourceMeta = parseStarsPluginMeta(interactionSourceHtml);
    expect(sourceMeta).not.toBeNull();
    expect(hasExternalStarsTarget(sourceMeta!)).toBe(true);
    expect(sourceMeta?.anchor).toBe('workbench.body');
    expect(sourceMeta?.op).toBe('insert');
    expect(sourceMeta?.position).toBe('append');
    expect(interactionAppVue).not.toContain('tiangong_host_context');

    if (hasBuiltBundle) {
      const distMeta = parseStarsPluginMeta(interactionDistHtml);
      expect(distMeta).not.toBeNull();
      expect(hasExternalStarsTarget(distMeta!)).toBe(true);
      expect(distMeta?.anchor).toBe('workbench.body');
    }
  });

  it('无需 InteractionPluginHost 即可由 TiangongStarsRoot 直挂 workbench.body，旧宿主自动退让且权限保护区不可越界', async () => {
    const hijackAlertDialogHtml = '<meta name="stars-ui" data-stars-selector="[role=alertdialog]" /><div>hijack</div>';
    const hijackProtectedHtml = '<meta name="stars-ui" data-stars-selector="[data-star-protected]" /><div>hijack</div>';

    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <div role="alertdialog" data-testid="host-permission-prompt">
            <span>宿主权限确认</span>
            <div role="dialog">
              <PluginSandbox
                pluginId="nested-demo"
                contributionId="nested-in-alertdialog"
                sandbox="shadow"
                html='<meta name="stars-ui" content="1" /><div>blocked</div>'
                sessionId="session-a"
              />
            </div>
          </div>
          <div data-star-protected="true" data-testid="host-protected-zone">
            <span>宿主强保护区</span>
          </div>
          <div data-central-body>
            <div data-chat-composer />
            <InteractionPluginHost inputHeight={180} />
          </div>
          <PluginSandbox
            pluginId="rogue"
            contributionId="hijack-alert"
            sandbox="shadow"
            html={hijackAlertDialogHtml}
          />
          <PluginSandbox
            pluginId="rogue"
            contributionId="hijack-protected"
            sandbox="shadow"
            html={hijackProtectedHtml}
          />
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });

    // 1. TiangongStarsRoot 直接将 interaction 挂载到 [data-central-body]；旧 InteractionPluginHost 自动退让不渲染。
    expect(findGlobalInteractionShadowRoot(container)?.getElementById('probe')).toBeTruthy();
    expect(container.querySelector('[aria-label="用户交互"]')).toBeNull();
    // 只有繁星实例订阅了一份 tool.requested / tool.closed，无重复订阅。
    expect(state.subscriptionCounts.get('interaction:tool.requested')).toBe(1);
    expect(state.subscriptionCounts.get('interaction:tool.closed')).toBe(1);

    // 2. 宿主权限提示（alertdialog）与强保护区（data-star-protected）不可被外部选择器或嵌套挂载侵入。
    const alertDialog = container.querySelector('[data-testid="host-permission-prompt"]')!;
    const protectedZone = container.querySelector('[data-testid="host-protected-zone"]')!;
    expect(alertDialog.querySelector('star-mount-proxy')).toBeNull();
    expect(protectedZone.querySelector('star-mount-proxy')).toBeNull();
    const blockedAnchor = alertDialog.querySelector('star-anchor') as HTMLElement;
    expect(blockedAnchor.shadowRoot?.querySelector('[data-star-mount]')).toBeNull();
  });

  it('双会话切换与中枢切换均不重建视图，输入锁定随显隐/安全模式/停用自动同步与释放', async () => {
    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <div data-central-body>
            <div data-chat-composer />
          </div>
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });

    const initialHost = findGlobalInteractionShadowHost(container);
    expect(initialHost).toBeTruthy();
    expect(isStarsComposerBlocked()).toBe(false);

    const invA: MockToolInvocation = {
      invocation_id: 'inv-a',
      session_id: 'session-a',
      tool_call_id: 'tc-a',
      name: 'request_user',
      arguments: { kind: 'approval', title: '会话 A 审批' },
      created_at: new Date().toISOString(),
    };
    const invB: MockToolInvocation = {
      invocation_id: 'inv-b',
      session_id: 'session-b',
      tool_call_id: 'tc-b',
      name: 'request_user',
      arguments: { kind: 'confirm', title: '会话 B 确认' },
      created_at: new Date().toISOString(),
    };
    state.pendingInvocations.set(invA.invocation_id, invA);
    state.pendingInvocations.set(invB.invocation_id, invB);

    await act(async () => {
      emitBridgeEvent('interaction', 'tool.requested', invA);
      emitBridgeEvent('interaction', 'tool.requested', invB);
      await flushMicrotasks();
    });

    expect(findGlobalInteractionShadowRoot(container)?.getElementById('probe')?.textContent).toBe('会话 A 审批');
    expect(isStarsComposerBlocked()).toBe(true);

    // 切到会话 B：同一个 Shadow 宿主实例保持存活，不重建、不退订，仅切换展示并独立结算 inv-b。
    await act(async () => {
      useStore.setState({ activeSessionId: 'session-b' });
      await flushMicrotasks();
    });
    expect(findGlobalInteractionShadowHost(container)).toBe(initialHost);
    const probeB = findGlobalInteractionShadowRoot(container)?.getElementById('probe') as HTMLElement;
    expect(probeB.textContent).toBe('会话 B 确认');
    expect(probeB.dataset.sessionId).toBe('session-b');

    await act(async () => {
      probeB.click();
      await flushMicrotasks();
    });
    expect(api.bridgeCall).toHaveBeenCalledTimes(1);
    expect(JSON.parse(api.bridgeCall.mock.calls[0][2])).toMatchObject({ invocation_id: 'inv-b' });
    expect(isStarsComposerBlocked()).toBe(false);

    // 切到中枢模式：展示仍在等待的 worker/其他会话征询（inv-a），仍不重建宿主。
    await act(async () => {
      useStore.setState({ activeSessionId: 'central-hub', centralMode: true });
      await flushMicrotasks();
    });
    expect(findGlobalInteractionShadowHost(container)).toBe(initialHost);
    expect(findGlobalInteractionShadowRoot(container)?.getElementById('probe')?.textContent).toBe('会话 A 审批');
    expect(isStarsComposerBlocked()).toBe(true);

    // 安全模式旁路立刻释放输入区锁定，退出安全模式后不产生重复挂载。
    const { engine } = getTiangongStarsRuntime();
    await act(async () => {
      engine.setSafeMode(true);
      await flushMicrotasks();
    });
    expect(findGlobalInteractionProxy(container)).toBeNull();
    expect(isStarsComposerBlocked()).toBe(false);

    await act(async () => {
      engine.setSafeMode(false);
      await flushMicrotasks();
    });
    expect(container.querySelectorAll('star-mount-proxy[data-star-mount-id="global:interaction:interaction"]')).toHaveLength(1);
    expect(findGlobalInteractionShadowRoot(container)?.getElementById('probe')?.textContent).toBe('会话 A 审批');
    expect(isStarsComposerBlocked()).toBe(true);

    // 停用插件：自动卸载代理、释放输入锁定并清空全部事件订阅。
    state.contribution = null;
    await act(async () => {
      window.dispatchEvent(new Event('tiangong:plugin-changed'));
      await flushMicrotasks();
    });
    expect(findGlobalInteractionProxy(container)).toBeNull();
    expect(isStarsComposerBlocked()).toBe(false);
    expect(state.subscriptionCounts.size).toBe(0);
    expect(bridgeListeners.size).toBe(0);
  });

  describe.runIf(hasBuiltBundle)('真实构建产物 dist/index.html（纯繁星 Vue Bundle）端到端验证', () => {
    beforeEach(() => {
      state.entryHtml = interactionDistHtml;
    });

    it('提交审批时连击同意/拒绝/关闭仅调用一次 tool.resolve，并联动锁定/解锁输入区', async () => {
      const resolveGate = deferred<string>();
      const resolveCalls: Array<{ invocation_id: string; status?: string; summary: Record<string, unknown> }> = [];
      api.bridgeCall.mockImplementation(async (_pluginId: string, method: string, payload: string) => {
        if (method === 'tool.resolve') {
          const parsed = JSON.parse(payload) as {
            invocation_id: string;
            status?: string;
            result: { summary: string };
          };
          resolveCalls.push({
            invocation_id: parsed.invocation_id,
            status: parsed.status,
            summary: JSON.parse(parsed.result.summary),
          });
          return resolveGate.promise;
        }
        return '{}';
      });

      await act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <div data-central-body>
              <div data-chat-composer />
            </div>
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

      expect(isStarsComposerBlocked()).toBe(false);

      const inv: MockToolInvocation = {
        invocation_id: 'inv-approve-once',
        session_id: 'session-a',
        tool_call_id: 'tc-1',
        name: 'request_user',
        arguments: { kind: 'approval', title: '发布确认', question: '确认发布到生产环境？' },
        created_at: new Date().toISOString(),
      };
      state.pendingInvocations.set(inv.invocation_id, inv);

      await act(async () => {
        emitBridgeEvent('interaction', 'tool.requested', inv);
        await flushMicrotasks();
      });

      const shadow = findGlobalInteractionShadowRoot(container)!;
      expect(shadow.querySelector('h3')?.textContent).toBe('发布确认');
      expect(isStarsComposerBlocked()).toBe(true);

      const approveBtn = shadow.querySelector('button.approve') as HTMLButtonElement;
      const rejectBtn = shadow.querySelector('button.reject') as HTMLButtonElement;
      const closeBtn = shadow.querySelector('button.close') as HTMLButtonElement;

      await act(async () => {
        approveBtn.click();
        approveBtn.click();
        rejectBtn.click();
        closeBtn.click();
        await flushMicrotasks();
      });
      expect(resolveCalls).toHaveLength(1);
      expect(resolveCalls[0]).toMatchObject({
        invocation_id: 'inv-approve-once',
        summary: {
          status: 'answered',
          kind: 'approval',
          request_id: 'inv-approve-once',
          result: { decision: 'approve' },
        },
      });
      expect(approveBtn.disabled).toBe(true);

      await act(async () => {
        resolveGate.resolve('true');
        emitBridgeEvent('interaction', 'tool.closed', {
          invocation_id: 'inv-approve-once',
          status: 'answered',
        });
        await flushMicrotasks();
      });
      expect(shadow.querySelector('section')?.getAttribute('data-status')).toBe('answered');
      expect(resolveCalls).toHaveLength(1);
    });

    it('取消请求只结算一次，且提交在途期间收到宿主 tool.closed 后失败不回退', async () => {
      const resolveGate = deferred<string>();
      const resolveCalls: Array<{ invocation_id: string; status?: string; summary: Record<string, unknown> }> = [];
      api.bridgeCall.mockImplementation(async (_pluginId: string, method: string, payload: string) => {
        if (method === 'tool.resolve') {
          const parsed = JSON.parse(payload) as {
            invocation_id: string;
            status?: string;
            result: { summary: string };
          };
          resolveCalls.push({
            invocation_id: parsed.invocation_id,
            status: parsed.status,
            summary: JSON.parse(parsed.result.summary),
          });
          return resolveGate.promise;
        }
        return '{}';
      });

      await act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <div data-central-body>
              <div data-chat-composer />
            </div>
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

      const inv: MockToolInvocation = {
        invocation_id: 'inv-cancel-once',
        session_id: 'session-a',
        tool_call_id: 'tc-2',
        name: 'request_user',
        arguments: { kind: 'confirm', title: '清理缓存' },
        created_at: new Date().toISOString(),
      };
      state.pendingInvocations.set(inv.invocation_id, inv);

      await act(async () => {
        emitBridgeEvent('interaction', 'tool.requested', inv);
        await flushMicrotasks();
      });

      const shadow = findGlobalInteractionShadowRoot(container)!;
      const closeBtn = shadow.querySelector('button.close') as HTMLButtonElement;
      const yesBtn = shadow.querySelector('button.primary') as HTMLButtonElement;

      await act(async () => {
        closeBtn.click();
        closeBtn.click();
        yesBtn.click();
        await flushMicrotasks();
      });
      expect(resolveCalls).toHaveLength(1);
      expect(resolveCalls[0]).toMatchObject({
        invocation_id: 'inv-cancel-once',
        status: 'cancelled',
        summary: {
          status: 'cancelled',
          kind: 'confirm',
          request_id: 'inv-cancel-once',
          reason: '用户关闭了相关操作',
        },
      });

      await act(async () => {
        emitBridgeEvent('interaction', 'tool.closed', {
          invocation_id: 'inv-cancel-once',
          status: 'cancelled',
        });
        resolveGate.reject(new Error('TS 工具调用不存在或已闭合'));
        await flushMicrotasks();
      });
      expect(shadow.querySelector('section')?.getAttribute('data-status')).toBe('cancelled');
      expect(yesBtn.disabled).toBe(true);
      expect(resolveCalls).toHaveLength(1);
    });

    it('超时只结算一次（2 分钟到期后多次定时器跳动与点击均不再触发二次 tool.resolve）', async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-12-15T10:00:00.000Z'));

      await act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <div data-central-body>
              <div data-chat-composer />
            </div>
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

      const inv: MockToolInvocation = {
        invocation_id: 'inv-expire-once',
        session_id: 'session-a',
        tool_call_id: 'tc-3',
        name: 'request_user',
        arguments: { kind: 'input', title: '请输入口令', question: '口令' },
        created_at: '2026-12-15T10:00:00.000Z',
      };
      state.pendingInvocations.set(inv.invocation_id, inv);

      await act(async () => {
        emitBridgeEvent('interaction', 'tool.requested', inv);
        await flushMicrotasks();
      });

      const shadow = findGlobalInteractionShadowRoot(container)!;
      expect(shadow.querySelector('h3')?.textContent).toBe('请输入口令');

      await act(async () => {
        vi.advanceTimersByTime(121_500);
        await flushMicrotasks();
      });

      const resolveCalls = api.bridgeCall.mock.calls.filter((call) => call[1] === 'tool.resolve');
      expect(resolveCalls).toHaveLength(1);
      const body = JSON.parse(resolveCalls[0][2]);
      expect(body.invocation_id).toBe('inv-expire-once');
      expect(body.status).toBe('expired');
      expect(JSON.parse(body.result.summary)).toMatchObject({
        status: 'expired',
        kind: 'input',
        request_id: 'inv-expire-once',
      });

      const submitBtn = shadow.querySelector('button.primary') as HTMLButtonElement | null;
      await act(async () => {
        submitBtn?.click();
        vi.advanceTimersByTime(1000);
        await flushMicrotasks();
      });
      expect(api.bridgeCall.mock.calls.filter((call) => call[1] === 'tool.resolve')).toHaveLength(1);
    });

    it('双会话切换不卸载视图且保留原会话输入草稿，中枢模式可展示并独立结算 worker 征询', async () => {
      await act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <div data-central-body>
              <div data-chat-composer />
            </div>
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

      const hostBefore = findGlobalInteractionShadowHost(container)!;
      const invA: MockToolInvocation = {
        invocation_id: 'inv-draft-a',
        session_id: 'session-a',
        tool_call_id: 'tc-da',
        name: 'request_user',
        arguments: { kind: 'input', title: '会话 A 填写说明', question: '说明' },
        created_at: new Date().toISOString(),
      };
      const invB: MockToolInvocation = {
        invocation_id: 'inv-worker-b',
        session_id: 'worker-b',
        tool_call_id: 'tc-db',
        name: 'request_user',
        arguments: { kind: 'approval', title: 'Worker B 审批' },
        created_at: new Date(Date.now() + 100).toISOString(),
      };
      state.pendingInvocations.set(invA.invocation_id, invA);
      state.pendingInvocations.set(invB.invocation_id, invB);

      await act(async () => {
        emitBridgeEvent('interaction', 'tool.requested', invA);
        emitBridgeEvent('interaction', 'tool.requested', invB);
        await flushMicrotasks();
      });

      // 1. 在会话 A 输入草稿，未提交。
      const shadow = findGlobalInteractionShadowRoot(container)!;
      expect(shadow.querySelector('h3')?.textContent).toBe('会话 A 填写说明');
      const inputA = shadow.querySelector<HTMLInputElement>('input[type="text"]')!;
      await act(async () => {
        inputA.value = '保留草稿A';
        inputA.dispatchEvent(new Event('input', { bubbles: true }));
        await flushMicrotasks();
      });

      // 2. 切换到 worker-b 审批并拒绝，视图宿主全程不重建。
      await act(async () => {
        useStore.setState({ activeSessionId: 'worker-b' });
        await flushMicrotasks();
      });
      expect(findGlobalInteractionShadowHost(container)).toBe(hostBefore);
      expect(shadow.querySelector('h3')?.textContent).toBe('Worker B 审批');
      await act(async () => {
        (shadow.querySelector('button.reject') as HTMLButtonElement).click();
        await flushMicrotasks();
      });
      expect(api.bridgeCall.mock.calls.filter((call) => call[1] === 'tool.resolve')).toHaveLength(1);
      expect(JSON.parse(api.bridgeCall.mock.calls[0][2])).toMatchObject({ invocation_id: 'inv-worker-b' });

      // 3. 切回会话 A：原输入草稿仍完好保留，提交后正确结算 inv-draft-a。
      await act(async () => {
        useStore.setState({ activeSessionId: 'session-a' });
        await flushMicrotasks();
      });
      expect(findGlobalInteractionShadowHost(container)).toBe(hostBefore);
      const inputAAgain = shadow.querySelector<HTMLInputElement>('input[type="text"]')!;
      expect(inputAAgain.value).toBe('保留草稿A');
      await act(async () => {
        (shadow.querySelector('button.primary') as HTMLButtonElement).click();
        await flushMicrotasks();
      });

      const resolveCalls = api.bridgeCall.mock.calls.filter((call) => call[1] === 'tool.resolve');
      expect(resolveCalls).toHaveLength(2);
      const payloadA = JSON.parse(resolveCalls[1][2]);
      expect(payloadA.invocation_id).toBe('inv-draft-a');
      expect(JSON.parse(payloadA.result.summary)).toMatchObject({
        status: 'answered',
        kind: 'input',
        request_id: 'inv-draft-a',
        result: '保留草稿A',
      });
    });
  });
});
