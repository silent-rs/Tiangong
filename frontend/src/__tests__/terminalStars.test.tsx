import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GENERIC_BACKGROUND_INSTANCE_ID,
  GLOBAL_SCOPE,
  isGenericBackgroundShell,
  readHostContext,
} from '../../../plugins/tiangong-plugin-terminal/src/host-context';
import type { TabState } from '@/api/tauri';
import { BackgroundPluginHost } from '@/components/BackgroundPluginHost';
import { PluginAppTabContent } from '@/components/PluginAppTabContent';
import { runPluginBeforeClose } from '@/components/PluginSandbox';
import { parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import {
  getTiangongStarsRuntime,
  resetTiangongStarsRuntimeForTests,
} from '@/plugin-host/tiangongStars';
import { useStore } from '@/store/useStore';

/**
 * terminal 插件繁星化验收（extension.tab 原位 Shadow + instance_resources）：
 * 1) 上下文归一化与通用后台壳识别单测；
 * 2) 清单、源码入口、Vite 构建配置与产物契约检查；
 * 3) 真实 StarsEngine + TiangongStarsRoot + PluginAppTabContent + BackgroundPluginHost 集成验证：
 *    多标签切换、弹出/停靠重挂不断开 PTY、安全模式旁路恢复、单实例关闭仅释放目标 PTY、
 *    以及直接挂载真实构建产物 `dist/index.html`（含真实 xterm.js）的端到端验收。
 */

const TERMINAL_ROOT = path.resolve(
  import.meta.dirname,
  '../../../plugins/tiangong-plugin-terminal',
);
const manifest = JSON.parse(
  fs.readFileSync(path.join(TERMINAL_ROOT, 'plugin.json'), 'utf-8'),
);
const pkg = JSON.parse(
  fs.readFileSync(path.join(TERMINAL_ROOT, 'package.json'), 'utf-8'),
);
const cargoToml = fs.readFileSync(
  path.join(TERMINAL_ROOT, 'sidecar/Cargo.toml'),
  'utf-8',
);
const sourceHtml = fs.readFileSync(path.join(TERMINAL_ROOT, 'index.html'), 'utf-8');
const viteConfig = fs.readFileSync(path.join(TERMINAL_ROOT, 'vite.config.ts'), 'utf-8');
const DIST_HTML_PATH = path.join(TERMINAL_ROOT, 'dist/index.html');
const hasBuiltBundle = fs.existsSync(DIST_HTML_PATH);
const builtDistHtml = hasBuiltBundle ? fs.readFileSync(DIST_HTML_PATH, 'utf-8') : '';

type BridgeEventListener = (event: {
  plugin_id: string;
  channel: string;
  payload: string;
}) => void;

const bridgeListeners = vi.hoisted(() => new Set<BridgeEventListener>());
const subscriptionCounts = vi.hoisted(() => new Map<string, number>());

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
vi.mock('@/hooks/useTheme', () => ({ useResolvedTheme: () => 'dark' }));

/** 与真实入口同构的轻量探针（不依赖 gitignored 的 dist/index.html）。 */
const TERMINAL_PROBE_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="stars-ui" content="1" />
    <title>终端</title>
  </head>
  <body>
    <div id="terminal-root" style="width:100%;height:100%">
      <span id="probe-scope"></span>
      <span id="probe-instance"></span>
      <span id="probe-visible"></span>
    </div>
    <script>
      const scopeEl = pluginRoot.getElementById('probe-scope');
      const instanceEl = pluginRoot.getElementById('probe-instance');
      const visibleEl = pluginRoot.getElementById('probe-visible');
      let currentScope = '';
      let currentInstance = '';
      function read(raw) {
        const data = (raw && typeof raw === 'object' ? raw.data : null) || raw || {};
        return {
          scopeId: data.session?.id || raw?.scopeId || '__global__',
          instanceId: data.app?.instance_id || '',
          visible: typeof data.app?.visible === 'boolean' ? data.app.visible : true,
        };
      }
      function apply(raw) {
        const next = read(raw);
        currentScope = next.scopeId;
        currentInstance = next.instanceId;
        scopeEl.textContent = next.scopeId;
        instanceEl.textContent = next.instanceId;
        visibleEl.textContent = String(next.visible);
      }
      apply(hostContext);
      const stopCtx = onHostContextChange(apply);
      const stopEvt = bridge.on('sidecar.event', () => {});
      registerBeforeClose(() => {
        if (!currentScope || !currentInstance) return;
        void bridge.call('sidecar.terminalClose', JSON.stringify({
          scope_id: currentScope,
          session_id: currentInstance,
        }));
      });
      registerCleanup(() => {
        globalThis.__TERMINAL_PROBE_CLEANUPS__ = (globalThis.__TERMINAL_PROBE_CLEANUPS__ || 0) + 1;
        stopCtx();
        stopEvt();
      });
    </script>
  </body>
</html>`;

async function flushMicrotasks(rounds = 32) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function emitBridgeEvent(pluginId: string, channel: string, payload: unknown) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const listener of [...bridgeListeners]) {
    listener({ plugin_id: pluginId, channel, payload: raw });
  }
}

function getAllTerminalShadows(rootEl: ParentNode): ShadowRoot[] {
  const shadows: ShadowRoot[] = [];
  for (const host of rootEl.querySelectorAll('[data-stars-slot-host="terminal"]')) {
    const anchor = host.querySelector('star-anchor') as HTMLElement | null;
    const shadowHost = anchor?.shadowRoot?.querySelector(
      '[data-star-shadow-host]',
    ) as HTMLElement | null;
    if (shadowHost?.shadowRoot) shadows.push(shadowHost.shadowRoot);
  }
  return shadows;
}

function makeTerminalTab(id: string): TabState {
  return {
    id,
    kind: 'plugin',
    title: '终端',
    url: '',
    created_at: '2026-12-17T00:00:00Z',
    plugin_id: 'terminal',
    contribution_id: 'terminal',
    sandbox: 'shadow',
    instance_resources: true,
  };
}

/** 为真实 xterm.js 在 jsdom 下补齐最小运行环境（matchMedia / canvas / ResizeObserver / 尺寸）。 */
function installXtermJsdomShims() {
  const originalMatchMedia = window.matchMedia;
  const originalResizeObserver = globalThis.ResizeObserver;
  const originalGetContext = HTMLCanvasElement.prototype.getContext;
  const originalClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
  const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: vi.fn((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(() => false),
    })),
  });

  class FakeResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  Object.defineProperty(globalThis, 'ResizeObserver', {
    configurable: true,
    writable: true,
    value: FakeResizeObserver,
  });

  Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
    configurable: true,
    writable: true,
    value: vi.fn(() => ({
      save: vi.fn(),
      restore: vi.fn(),
      scale: vi.fn(),
      clearRect: vi.fn(),
      fillRect: vi.fn(),
      fillText: vi.fn(),
      measureText: vi.fn(() => ({ width: 8 })),
      beginPath: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      stroke: vi.fn(),
      clip: vi.fn(),
      rect: vi.fn(),
      translate: vi.fn(),
      drawImage: vi.fn(),
      createImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
      putImageData: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4) })),
      setTransform: vi.fn(),
      font: '',
      fillStyle: '',
      strokeStyle: '',
      globalAlpha: 1,
      textBaseline: 'alphabetic',
    })),
  });

  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get() {
      return this.id === 'terminal-root' ? 800 : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() {
      return this.id === 'terminal-root' ? 600 : 0;
    },
  });

  return () => {
    if (originalMatchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: originalMatchMedia,
      });
    } else {
      delete (window as { matchMedia?: unknown }).matchMedia;
    }
    if (originalResizeObserver) {
      Object.defineProperty(globalThis, 'ResizeObserver', {
        configurable: true,
        writable: true,
        value: originalResizeObserver,
      });
    } else {
      delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    }
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      writable: true,
      value: originalGetContext,
    });
    if (originalClientWidth) {
      Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalClientWidth);
    } else {
      delete (HTMLElement.prototype as { clientWidth?: unknown }).clientWidth;
    }
    if (originalClientHeight) {
      Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
    } else {
      delete (HTMLElement.prototype as { clientHeight?: unknown }).clientHeight;
    }
  };
}

describe('Terminal 插件繁星化（extension.tab 原位 Shadow + instance_resources）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    bridgeListeners.clear();
    subscriptionCounts.clear();
    delete (window as Record<string, unknown>).__tiangongTerminalSessions;
    useStore.setState({
      activeSessionId: 'session-a',
      sessionCwd: '/repo/a',
      workspaceDir: '/repo/default',
      sessions: [],
    });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    api.listSlotContributions.mockResolvedValue([]);
    api.pluginOpenEntry.mockResolvedValue(TERMINAL_PROBE_HTML);
    api.pluginReadEntryResource.mockRejectedValue(new Error('not found'));
    api.onPluginsChanged.mockResolvedValue(vi.fn());
    api.onBridgeEvent.mockImplementation(async (handler: BridgeEventListener) => {
      bridgeListeners.add(handler);
      return () => {
        bridgeListeners.delete(handler);
      };
    });
    api.bridgeSubscribe.mockImplementation(async (_pluginId: string, channel: string) => {
      subscriptionCounts.set(channel, (subscriptionCounts.get(channel) ?? 0) + 1);
    });
    api.bridgeUnsubscribe.mockImplementation(async (_pluginId: string, channel: string) => {
      const next = Math.max(0, (subscriptionCounts.get(channel) ?? 1) - 1);
      if (next === 0) subscriptionCounts.delete(channel);
      else subscriptionCounts.set(channel, next);
    });
    api.bridgeCall.mockResolvedValue('{}');
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetTiangongStarsRuntimeForTests();
    delete (window as Record<string, unknown>).__tiangongTerminalSessions;
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('host-context 归一化繁星 data.session/data.app 与旧容器顶层字段，并区分后台占位壳与精确标签', () => {
    expect(
      readHostContext({
        scopeId: 'scope-fallback',
        theme: 'dark',
        data: {
          session: { id: 'session-1', workspace: '/repo/x' },
          app: { instance_id: 'tty-1', visible: true },
        },
      }),
    ).toEqual({
      scopeId: 'session-1',
      workspace: '/repo/x',
      instanceId: 'tty-1',
      visible: true,
      theme: 'dark',
    });

    expect(
      readHostContext({
        type: 'tiangong_host_context',
        theme: 'light',
        session: { id: 'session-legacy', workspace: '/repo/old' },
        app: { instance_id: 'tty-old', visible: false },
      }),
    ).toEqual({
      scopeId: 'session-legacy',
      workspace: '/repo/old',
      instanceId: 'tty-old',
      visible: false,
      theme: 'light',
    });

    expect(readHostContext(undefined).scopeId).toBe(GLOBAL_SCOPE);
    expect(
      isGenericBackgroundShell(
        readHostContext({
          data: {
            session: { id: 'session-bg' },
            app: { instance_id: GENERIC_BACKGROUND_INSTANCE_ID, visible: false },
          },
        }),
      ),
    ).toBe(true);
    expect(
      isGenericBackgroundShell(
        readHostContext({
          data: {
            session: { id: 'session-agent' },
            app: { instance_id: 'tty-agent', visible: false },
          },
        }),
      ),
    ).toBe(false);
  });

  it('清单、源码入口、Vite 构建配置与产物满足繁星原位 Shadow 与最小权限契约', () => {
    expect(manifest.version).toBe('0.6.0');
    expect(pkg.version).toBe('0.6.0');
    expect(cargoToml).toContain('version = "0.6.0"');
    expect(manifest.permissions).toEqual([
      'tool.provide',
      'sidecar.invoke',
      'bridge.call',
      'bridge.events',
      'app.use',
    ]);
    expect(manifest.ui.sandbox).toBe('shadow');
    expect(manifest.ui.contributions).toHaveLength(1);
    expect(manifest.ui.contributions[0]).toMatchObject({
      slot: 'extension.tab',
      id: 'terminal',
      entry: 'dist/index.html',
      open_mode: 'multi',
      instance_resources: true,
      context: ['session'],
    });

    const meta = parseStarsPluginMeta(sourceHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBeUndefined();
    expect(meta?.selector).toBeUndefined();
    expect(viteConfig).toContain('modulePreload: false');

    if (hasBuiltBundle) {
      expect(parseStarsPluginMeta(builtDistHtml)).not.toBeNull();
      expect(builtDistHtml).not.toContain('import.meta');
    }
  });

  it('PluginAppTabContent 原位全铺满挂载、标签切换保活、重挂注销旧 beforeClose 且只关闭目标实例', async () => {
    (globalThis as { __TERMINAL_PROBE_CLEANUPS__?: number }).__TERMINAL_PROBE_CLEANUPS__ = 0;

    const renderTabs = (tabs: Array<{ id: string; active: boolean }>) =>
      act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <div data-central-body>
              {tabs.map((item) => (
                <PluginAppTabContent
                  key={item.id}
                  tab={makeTerminalTab(item.id)}
                  isActive={item.active}
                  sessionId="session-a"
                  workspace="/repo/a"
                />
              ))}
            </div>
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

    await renderTabs([
      { id: 'tty-1', active: true },
      { id: 'tty-2', active: false },
    ]);

    const { engine } = getTiangongStarsRuntime();
    expect(engine.listMounts('terminal')).toHaveLength(2);
    expect(subscriptionCounts.get('sidecar.event')).toBe(2);

    // 验证 PluginAppTabContent 经 StarsSlotView 渲染全铺满 <star-anchor>。
    const anchors = [...container.querySelectorAll<HTMLElement>('star-anchor')].filter(
      (el) => el.getAttribute('name')?.startsWith('slot.terminal.terminal.'),
    );
    expect(anchors).toHaveLength(2);
    expect(anchors[0].style.width).toBe('100%');
    expect(anchors[0].style.height).toBe('100%');

    const shadows = getAllTerminalShadows(container);
    expect(shadows.map((sr) => sr.getElementById('probe-instance')?.textContent)).toEqual([
      'tty-1',
      'tty-2',
    ]);
    expect(shadows.map((sr) => sr.getElementById('probe-visible')?.textContent)).toEqual([
      'true',
      'false',
    ]);

    // 切换激活标签：视图不卸载不重挂，仅更新 visible 上下文。
    await renderTabs([
      { id: 'tty-1', active: false },
      { id: 'tty-2', active: true },
    ]);
    expect(engine.listMounts('terminal')).toHaveLength(2);
    expect(
      getAllTerminalShadows(container).map((sr) => sr.getElementById('probe-visible')?.textContent),
    ).toEqual(['false', 'true']);

    // 模拟 tty-1 弹出（从主窗移除视图，不调用 runPluginBeforeClose）：
    // 只注销旧 beforeClose 与订阅，绝不发 terminalClose。
    await renderTabs([{ id: 'tty-2', active: true }]);
    expect(engine.listMounts('terminal')).toHaveLength(1);
    expect(subscriptionCounts.get('sidecar.event')).toBe(1);
    expect(api.bridgeCall).not.toHaveBeenCalled();

    // 旧视图的 beforeClose 已在卸载时注销：误触发不会发给已卸载视图。
    await act(async () => {
      await runPluginBeforeClose('tty-1');
      await flushMicrotasks();
    });
    expect(api.bridgeCall).not.toHaveBeenCalled();

    // 明确关闭仍在主窗的 tty-2：触发单实例 terminalClose。
    await act(async () => {
      await runPluginBeforeClose('tty-2');
      await flushMicrotasks();
    });
    expect(api.bridgeCall).toHaveBeenCalledWith(
      'terminal',
      'sidecar.terminalClose',
      JSON.stringify({ scope_id: 'session-a', session_id: 'tty-2' }),
      'session-a',
      'tty-2',
    );
  });

  it.skipIf(!hasBuiltBundle)(
    '挂载真实构建产物 dist/index.html：验证多标签隔离、切换、弹出停靠重挂不断开 PTY、安全模式恢复、单实例关闭与后台占位壳',
    async () => {
      const restoreShims = installXtermJsdomShims();
      const ptys = new Map<string, { scopeId: string; history: string }>([
        ['tty-1', { scopeId: 'session-a', history: 'prompt-1$ ready\r\n' }],
      ]);
      const calls: Array<{ method: string; payload: Record<string, unknown>; instanceId?: string }> = [];

      api.pluginOpenEntry.mockResolvedValue(builtDistHtml);
      api.bridgeCall.mockImplementation(
        async (
          _pluginId: string,
          method: string,
          payloadStr: string,
          _sessionId?: string,
          instanceId?: string,
        ) => {
          const payload = JSON.parse(payloadStr || '{}') as Record<string, unknown>;
          calls.push({ method, payload, instanceId });

          if (method === 'sidecar.terminalFind') {
            const scopeId = String(payload.scope_id ?? '');
            const reqId = typeof payload.session_id === 'string' ? payload.session_id : '';
            const hit = reqId ? ptys.get(reqId) : undefined;
            if (hit && hit.scopeId === scopeId) {
              return JSON.stringify({ session_id: reqId, history: hit.history });
            }
            return JSON.stringify({ session_id: null, history: '' });
          }
          if (method === 'sidecar.terminalSpawn') {
            const scopeId = String(payload.scope_id ?? '');
            const sessionId = String(payload.session_id ?? `tty-spawned-${ptys.size + 1}`);
            const existing = ptys.get(sessionId);
            if (!existing) {
              ptys.set(sessionId, { scopeId, history: `boot:${sessionId}\r\n` });
            }
            return JSON.stringify({
              session_id: sessionId,
              boot_output: ptys.get(sessionId)?.history ?? '',
            });
          }
          if (method === 'sidecar.terminalClose') {
            const scopeId = String(payload.scope_id ?? '');
            const sessionId = String(payload.session_id ?? '');
            const entry = ptys.get(sessionId);
            if (entry && entry.scopeId === scopeId) ptys.delete(sessionId);
            return JSON.stringify({ ok: true });
          }
          if (method === 'sidecar.terminalKill') {
            ptys.delete(String(payload.session_id ?? ''));
            return JSON.stringify({ ok: true });
          }
          return JSON.stringify({ ok: true });
        },
      );

      const renderRealTabs = (
        tabs: Array<{ id: string; active: boolean; sessionId?: string }>,
        options: { role?: 'main' | 'popout'; includeBgShell?: boolean } = {},
      ) =>
        act(async () => {
          root.render(
            <TiangongStarsRoot role={options.role ?? 'main'}>
              <div data-central-body>
                {tabs.map((item) => (
                  <PluginAppTabContent
                    key={item.id}
                    tab={makeTerminalTab(item.id)}
                    isActive={item.active}
                    sessionId={item.sessionId ?? 'session-a'}
                    workspace="/repo/a"
                  />
                ))}
                {options.includeBgShell && (
                  <BackgroundPluginHost
                    instances={[
                      {
                        pluginId: 'terminal',
                        contributionId: 'terminal',
                        sandbox: 'shadow',
                        sessionId: 'session-bg',
                      },
                    ]}
                  />
                )}
              </div>
            </TiangongStarsRoot>,
          );
          await flushMicrotasks(48);
        });

      try {
        // 1. 打开两个终端标签：tty-1 命中已有 PTY，tty-2 按实例编号新建 PTY。
        await renderRealTabs([
          { id: 'tty-1', active: true },
          { id: 'tty-2', active: false },
        ]);

        const { engine } = getTiangongStarsRuntime();
        expect(engine.listMounts('terminal')).toHaveLength(2);
        expect(subscriptionCounts.get('sidecar.event')).toBe(2);
        expect([...ptys.keys()].sort()).toEqual(['tty-1', 'tty-2']);
        for (const shadow of getAllTerminalShadows(container)) {
          expect(shadow.querySelector('#terminal-root > .xterm')).toBeTruthy();
        }
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalSpawn' && c.payload.session_id === 'tty-2',
          ),
        ).toBe(true);
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalAttach' && c.payload.session_id === 'tty-1',
          ),
        ).toBe(true);
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalAttach' && c.payload.session_id === 'tty-2',
          ),
        ).toBe(true);

        // 实时输出按实例分流；不会触发任何 terminalGc。
        emitBridgeEvent('terminal', 'sidecar.event', {
          channel: 'terminal.output',
          payload: JSON.stringify({ session_id: 'tty-1', data: 'hello-1\r\n' }),
        });
        emitBridgeEvent('terminal', 'sidecar.event', {
          channel: 'terminal.output',
          payload: JSON.stringify({ session_id: 'tty-2', data: 'hello-2\r\n' }),
        });
        await flushMicrotasks(16);

        // 2. 标签切换：切到 tty-2 再切回 tty-1，视图不重挂、PTY 均存活。
        await renderRealTabs([
          { id: 'tty-1', active: false },
          { id: 'tty-2', active: true },
        ]);
        await renderRealTabs([
          { id: 'tty-1', active: true },
          { id: 'tty-2', active: false },
        ]);
        expect(engine.listMounts('terminal')).toHaveLength(2);
        expect([...ptys.keys()].sort()).toEqual(['tty-1', 'tty-2']);

        // 3. 弹出与停靠重挂：先从主窗卸下 tty-1（不调 beforeClose），主窗 tty-2 保持挂载且双方 PTY 均存活。
        calls.length = 0;
        await renderRealTabs([{ id: 'tty-2', active: true }]);
        expect(engine.listMounts('terminal')).toHaveLength(1);
        expect([...ptys.keys()].sort()).toEqual(['tty-1', 'tty-2']);
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalClose' || c.method === 'sidecar.terminalKill',
          ),
        ).toBe(false);

        // 在同一主窗内收回 tty-1 重挂（模拟停靠回主窗）：不重建 tty-2，tty-1 经 terminalFind 复连且不新建 PTY。
        delete (window as Record<string, unknown>).__tiangongTerminalSessions;
        await renderRealTabs([
          { id: 'tty-1', active: true },
          { id: 'tty-2', active: false },
        ]);
        expect(engine.listMounts('terminal')).toHaveLength(2);
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalFind' && c.payload.session_id === 'tty-1',
          ),
        ).toBe(true);
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalAttach' && c.payload.session_id === 'tty-1',
          ),
        ).toBe(true);
        expect(calls.some((c) => c.method === 'sidecar.terminalSpawn')).toBe(false);
        expect([...ptys.keys()].sort()).toEqual(['tty-1', 'tty-2']);

        // 4. 独立弹出窗口（TiangongStarsRoot role="popout"）真实繁星挂载验证：
        //    jsdom 单文档同时只允许一个文档级 Stars Host，先卸载主窗根再以 role="popout" 挂载 tty-1，
        //    确认真正走繁星 StarsSlotView（非旧容器降级），不断开 tty-1 / tty-2 的 PTY，
        //    随后停靠回主窗（role="main"）恢复两标签。
        calls.length = 0;
        await act(async () => {
          root.render(null);
          await flushMicrotasks(24);
        });
        resetTiangongStarsRuntimeForTests();
        delete (window as Record<string, unknown>).__tiangongTerminalSessions;

        await renderRealTabs([{ id: 'tty-1', active: true }], { role: 'popout' });
        expect(container.querySelector('[data-plugin-shadow-host]')).toBeNull();
        expect(getAllTerminalShadows(container)).toHaveLength(1);
        expect(getTiangongStarsRuntime().engine.listMounts('terminal')).toHaveLength(1);
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalFind' && c.payload.session_id === 'tty-1',
          ),
        ).toBe(true);
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalAttach' && c.payload.session_id === 'tty-1',
          ),
        ).toBe(true);
        expect(calls.some((c) => c.method === 'sidecar.terminalSpawn')).toBe(false);
        expect([...ptys.keys()].sort()).toEqual(['tty-1', 'tty-2']);

        // 弹出窗停靠回收回主窗（仅卸载弹出窗根，不调 beforeClose）：再以 role="main" 恢复两标签。
        await act(async () => {
          root.render(null);
          await flushMicrotasks(24);
        });
        resetTiangongStarsRuntimeForTests();
        expect([...ptys.keys()].sort()).toEqual(['tty-1', 'tty-2']);

        await renderRealTabs([
          { id: 'tty-1', active: true },
          { id: 'tty-2', active: false },
        ]);
        expect(container.querySelector('[data-plugin-shadow-host]')).toBeNull();
        expect(getTiangongStarsRuntime().engine.listMounts('terminal')).toHaveLength(2);
        expect([...ptys.keys()].sort()).toEqual(['tty-1', 'tty-2']);

        // 5. 安全模式旁路与恢复：旁路不断开 PTY，恢复后两个标签重新附着。
        const currentEngine = getTiangongStarsRuntime().engine;
        calls.length = 0;
        await act(async () => {
          currentEngine.setSafeMode(true);
          await flushMicrotasks(24);
        });
        expect(getAllTerminalShadows(container)).toHaveLength(0);
        expect(subscriptionCounts.get('sidecar.event')).toBeUndefined();
        expect([...ptys.keys()].sort()).toEqual(['tty-1', 'tty-2']);

        await act(async () => {
          currentEngine.setSafeMode(false);
          await flushMicrotasks(48);
        });
        expect(getAllTerminalShadows(container)).toHaveLength(2);
        expect(subscriptionCounts.get('sidecar.event')).toBe(2);
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalAttach' && c.payload.session_id === 'tty-1',
          ),
        ).toBe(true);
        expect(
          calls.some(
            (c) => c.method === 'sidecar.terminalAttach' && c.payload.session_id === 'tty-2',
          ),
        ).toBe(true);
        expect(calls.some((c) => c.method === 'sidecar.terminalSpawn')).toBe(false);

        // 5. 明确关闭 tty-1：触发 beforeClose 精确释放 tty-1，tty-2 保持存活。
        calls.length = 0;
        await act(async () => {
          await runPluginBeforeClose('tty-1');
          await flushMicrotasks(24);
        });
        await renderRealTabs([{ id: 'tty-2', active: true }]);
        expect(
          calls.some(
            (c) =>
              c.method === 'sidecar.terminalClose'
              && c.payload.scope_id === 'session-a'
              && c.payload.session_id === 'tty-1',
          ),
        ).toBe(true);
        expect([...ptys.keys()]).toEqual(['tty-2']);
        expect(subscriptionCounts.get('sidecar.event')).toBe(1);

        // 6. 后台通用占位壳（bg-terminal）挂载后不创建 xterm、不增加 sidecar.event 订阅、不新建 PTY。
        calls.length = 0;
        await renderRealTabs([{ id: 'tty-2', active: true }], { includeBgShell: true });
        expect(subscriptionCounts.get('sidecar.event')).toBe(1);
        expect(
          calls.some(
            (c) =>
              c.method === 'sidecar.terminalFind'
              || c.method === 'sidecar.terminalSpawn'
              || c.method === 'sidecar.terminalClose',
          ),
        ).toBe(false);

        // 7. 全程绝不发出窗口局部 terminalGc。
        expect(
          api.bridgeCall.mock.calls.some(([, method]) => method === 'sidecar.terminalGc'),
        ).toBe(false);

        // 8. 卸载全部视图：无残留挂载、无残留订阅。
        await renderRealTabs([]);
        expect(getTiangongStarsRuntime().engine.listMounts('terminal')).toHaveLength(0);
        expect(subscriptionCounts.get('sidecar.event')).toBeUndefined();
      } finally {
        restoreShims();
      }
    },
  );
});
