import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  GENERIC_BACKGROUND_INSTANCE_ID,
  GLOBAL_SCOPE,
  isDisposedBridgeError,
  isGenericBackgroundShell,
  readHostContext,
  shouldHandleInvocation,
} from '../../../plugins/tiangong-plugin-browser/src/host-context';
import type { TabState } from '@/api/tauri';
import { BackgroundPluginHost } from '@/components/BackgroundPluginHost';
import { PluginAppTabContent } from '@/components/PluginAppTabContent';
import { PluginSandbox } from '@/components/PluginSandbox';
import {
  buildStarsMountSpec,
  parseStarsPluginMeta,
} from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import {
  getTiangongStarsRuntime,
  resetTiangongStarsRuntimeForTests,
} from '@/plugin-host/tiangongStars';
import { useStore } from '@/store/useStore';

/**
 * browser 插件繁星化验收（extension.tab · sandbox: "webview" 原位 Shadow 视图）：
 * 1) 上下文归一化、后台壳判断、会话隔离与桥接销毁识别单测；
 * 2) 清单、源码入口 HTML、Vite 构建配置与 buildStarsMountSpec("webview") 契约检查；
 * 3) 真实 StarsEngine + TiangongStarsRoot + PluginSandbox("webview") 探测集成验证；
 * 4) 存在构建产物 `dist/index.html` 时挂载真实 Vue 3 单文件产物端到端验证：
 *    多标签切换不重建、主题/工作区变化不重置历史弹窗、导航与事件过滤、
 *    独立弹出与停靠重挂保持浏览实例可用、关闭单标签不影响同会话其他实例、
 *    繁星安全模式旁路与恢复、后台执行壳 `bg-browser` 与多会话工具去重/取消守卫。
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PLUGIN_ROOT = path.resolve(
  import.meta.dirname,
  '../../../plugins/tiangong-plugin-browser',
);
const manifest = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf-8'),
);
const pkg = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf-8'),
);
const sourceHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'index.html'), 'utf-8');
const viteConfig = fs.readFileSync(path.join(PLUGIN_ROOT, 'vite.config.ts'), 'utf-8');
const DIST_HTML_PATH = path.join(PLUGIN_ROOT, 'dist/index.html');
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

const themeState = vi.hoisted(() => ({ current: 'light' as 'light' | 'dark' }));
vi.mock('@/hooks/useTheme', () => ({
  useResolvedTheme: () => themeState.current,
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function emitBridgeEvent(pluginId: string, channel: string, payload: unknown) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const listener of [...bridgeListeners]) {
    listener({ plugin_id: pluginId, channel, payload: raw });
  }
}

async function flushMicrotasks(rounds = 36) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function slotShadows(container: HTMLElement): ShadowRoot[] {
  const roots: ShadowRoot[] = [];
  const hosts = container.querySelectorAll('[data-stars-slot-host="browser"]');
  for (const host of hosts) {
    const anchor = host.querySelector('star-anchor') as HTMLElement | null;
    const shadowHost = anchor?.shadowRoot?.querySelector(
      '[data-star-shadow-host]',
    ) as HTMLElement | null;
    if (shadowHost?.shadowRoot) roots.push(shadowHost.shadowRoot);
  }
  return roots;
}

function browserTab(id: string, title = '浏览器'): TabState {
  return {
    id,
    title,
    type: 'plugin',
    plugin_id: 'browser',
    contribution_id: 'browser',
    sandbox: 'webview',
    multi: true,
    instance_resources: true,
  };
}

/** 轻量探测页（不依赖 gitignored 的 dist/index.html）：验证 webview 沙箱进入 Stars Shadow。 */
const WEBVIEW_STARS_PROBE_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="stars-ui" content="1" />
    <title>浏览器探测</title>
  </head>
  <body>
    <div id="app">
      <span id="probe-session"></span>
      <span id="probe-instance"></span>
      <span id="probe-visible"></span>
    </div>
    <script>
      const sessionEl = pluginRoot.getElementById('probe-session');
      const instanceEl = pluginRoot.getElementById('probe-instance');
      const visibleEl = pluginRoot.getElementById('probe-visible');
      let lastInstance = '';
      let lastVisible = false;
      function apply(raw) {
        const data = (raw && typeof raw === 'object' ? raw.data : null) || raw || {};
        const sid = data.session?.id || raw?.scopeId || '__global__';
        const iid = data.app?.instance_id || '';
        const vis = data.app?.visible === true;
        sessionEl.textContent = sid;
        instanceEl.textContent = iid;
        visibleEl.textContent = String(vis);
        lastInstance = iid;
        lastVisible = vis;
        if (vis && iid) {
          void bridge.call('webview.instanceShow', JSON.stringify({ session_id: sid, tab_id: iid, x: 0, y: 0, width: 640, height: 480 }));
        }
      }
      const stopCtx = onHostContextChange(apply);
      const stopEvt = bridge.on('webview.event', () => {});
      const stopReq = bridge.on('tool.requested', () => {});
      registerCleanup(() => {
        stopCtx();
        stopEvt();
        stopReq();
        if (lastVisible && lastInstance) {
          void bridge.call('webview.instanceHide', JSON.stringify({ tab_id: lastInstance })).catch(() => {});
        }
      });
    </script>
  </body>
</html>`;

const LEGACY_NON_STARS_WEBVIEW_HTML = `<!doctype html>
<html><body><div id="legacy">legacy-webview</div><script>/* legacy */</script></body></html>`;

class MockResizeObserver {
  observe = vi.fn();
  unobserve = vi.fn();
  disconnect = vi.fn();
}

const originalResizeObserver = globalThis.ResizeObserver;
const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;

function subKey(pluginId: string, channel: string, instanceId?: string): string {
  return instanceId ? `${pluginId}:${channel}:${instanceId}` : `${pluginId}:${channel}`;
}

function totalSubscriptions(): number {
  let sum = 0;
  for (const count of subscriptionCounts.values()) sum += count;
  return sum;
}

interface RecordedBridgeCall {
  pluginId: string;
  method: string;
  payload: Record<string, unknown>;
  sessionId?: string;
  instanceId?: string;
}

describe('browser 插件繁星化验收', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    bridgeListeners.clear();
    subscriptionCounts.clear();
    themeState.current = 'light';
    document.documentElement.classList.remove('dark');
    (window as { __tiangongBrowserToolClaims?: Set<string> }).__tiangongBrowserToolClaims?.clear();

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.classList?.contains('content-anchor')) {
        return {
          x: 24,
          y: 52,
          width: 820,
          height: 540,
          top: 52,
          left: 24,
          right: 844,
          bottom: 592,
          toJSON: () => ({}),
        } as DOMRect;
      }
      return originalGetBoundingClientRect.call(this);
    };

    useStore.setState({
      activeSessionId: 'sess-1',
      newConversationId: '',
      sessions: [],
      sessionCwd: '/workspace/browser-demo',
      workspaceDir: '/workspace/browser-demo',
    });

    api.onPluginsChanged.mockResolvedValue(() => {});
    api.listSlotContributions.mockResolvedValue([]);
    api.onBridgeEvent.mockImplementation(async (cb: BridgeEventListener) => {
      bridgeListeners.add(cb);
      return () => {
        bridgeListeners.delete(cb);
      };
    });
    api.bridgeSubscribe.mockImplementation(
      async (pluginId: string, channel: string, instanceId?: string) => {
        const key = subKey(pluginId, channel, instanceId);
        subscriptionCounts.set(key, (subscriptionCounts.get(key) ?? 0) + 1);
      },
    );
    api.bridgeUnsubscribe.mockImplementation(
      async (pluginId: string, channel: string, instanceId?: string) => {
        const key = subKey(pluginId, channel, instanceId);
        const next = (subscriptionCounts.get(key) ?? 0) - 1;
        if (next <= 0) subscriptionCounts.delete(key);
        else subscriptionCounts.set(key, next);
      },
    );
    api.bridgeCall.mockResolvedValue(JSON.stringify({ ok: true }));
    api.pluginOpenEntry.mockResolvedValue(WEBVIEW_STARS_PROBE_HTML);
  });

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
    resetTiangongStarsRuntimeForTests();
    globalThis.ResizeObserver = originalResizeObserver;
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    (window as { __tiangongBrowserToolClaims?: Set<string> }).__tiangongBrowserToolClaims?.clear();
  });

  function mountView(element: React.ReactElement) {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root: Root = createRoot(container);
    act(() => {
      root.render(element);
    });
    const unmount = () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    };
    cleanups.push(unmount);
    return {
      container,
      rerender(next: React.ReactElement) {
        act(() => {
          root.render(next);
        });
      },
      unmount() {
        const idx = cleanups.indexOf(unmount);
        if (idx >= 0) cleanups.splice(idx, 1);
        unmount();
      },
    };
  }

  describe('host-context 上下文归一化与守卫单测', () => {
    it('兼容繁星 AnchorContext (data.session / data.app / scopeId) 与旧容器顶层字段', () => {
      expect(readHostContext(null)).toEqual({
        sessionId: '',
        scopeId: GLOBAL_SCOPE,
        workspace: '',
        instanceId: '',
        visible: false,
        theme: 'light',
      });

      const starsCtx = readHostContext({
        scopeId: 'sess-fallback',
        theme: 'dark',
        data: {
          session: { id: 'sess-stars', workspace: '/repo/a' },
          app: { instance_id: 'tab-1', visible: true },
        },
      });
      expect(starsCtx).toEqual({
        sessionId: 'sess-stars',
        scopeId: 'sess-stars',
        workspace: '/repo/a',
        instanceId: 'tab-1',
        visible: true,
        theme: 'dark',
      });

      const starsScopeOnly = readHostContext({
        scopeId: 'sess-scope',
        data: { app: { instance_id: 'tab-2', visible: false } },
      });
      expect(starsScopeOnly.sessionId).toBe('sess-scope');
      expect(starsScopeOnly.scopeId).toBe('sess-scope');
      expect(starsScopeOnly.visible).toBe(false);

      const legacyCtx = readHostContext({
        type: 'tiangong_host_context',
        theme: 'dark',
        session: { id: 'sess-legacy', workspace: '/repo/b' },
        app: { instance_id: 'tab-legacy', visible: true },
      });
      expect(legacyCtx).toEqual({
        sessionId: 'sess-legacy',
        scopeId: 'sess-legacy',
        workspace: '/repo/b',
        instanceId: 'tab-legacy',
        visible: true,
        theme: 'dark',
      });
    });

    it('准确识别通用后台执行壳 (bg-browser) 与会话工具隔离', () => {
      expect(
        isGenericBackgroundShell(
          readHostContext({
            data: {
              session: { id: 'sess-1' },
              app: { instance_id: GENERIC_BACKGROUND_INSTANCE_ID, visible: false },
            },
          }),
        ),
      ).toBe(true);

      expect(
        isGenericBackgroundShell(
          readHostContext({
            data: { session: { id: 'sess-1' } },
          }),
        ),
      ).toBe(true);

      expect(
        isGenericBackgroundShell(
          readHostContext({
            data: {
              session: { id: 'sess-1' },
              app: { instance_id: 'tab-1', visible: false },
            },
          }),
        ),
      ).toBe(false);

      const sess1 = readHostContext({ data: { session: { id: 'sess-1' } } });
      expect(shouldHandleInvocation(sess1, 'sess-1')).toBe(true);
      expect(shouldHandleInvocation(sess1, 'sess-2')).toBe(false);
      expect(shouldHandleInvocation(sess1, '')).toBe(true);
      expect(shouldHandleInvocation(readHostContext(null), 'sess-2')).toBe(true);
    });

    it('准确识别繁星与旧容器桥接销毁异常', () => {
      expect(isDisposedBridgeError(new Error('bridge 已随容器卸载'))).toBe(true);
      expect(isDisposedBridgeError(new Error('桥接已随挂载容器销毁'))).toBe(true);
      expect(isDisposedBridgeError(new Error('网络错误'))).toBe(false);
    });
  });

  describe('清单、构建配置与宿主 StarsSlotView 契约', () => {
    it('版本、最小权限、webview 沙箱、multi 模式与 instance_resources 声明符合约定', () => {
      expect(manifest.id).toBe('browser');
      expect(manifest.version).toBe('0.2.0');
      expect(pkg.version).toBe('0.2.0');
      expect(manifest.permissions).toEqual([
        'tool.provide',
        'webview.use',
        'bridge.call',
        'app.use',
      ]);
      expect(manifest.ui.sandbox).toBe('webview');
      expect(manifest.ui.contributions).toHaveLength(1);
      expect(manifest.ui.contributions[0]).toMatchObject({
        slot: 'extension.tab',
        id: 'browser',
        entry: 'dist/index.html',
        open_mode: 'multi',
        instance_resources: true,
      });

      const meta = parseStarsPluginMeta(sourceHtml);
      expect(meta).not.toBeNull();
      expect(meta?.anchor).toBeUndefined();
      expect(meta?.selector).toBeUndefined();
      expect(viteConfig).toMatch(/modulePreload\s*:\s*false/);
    });

    it('buildStarsMountSpec 对 sandbox: "webview" 生成 trusted + shadow 挂载声明', () => {
      const meta = parseStarsPluginMeta(sourceHtml)!;
      const spec = buildStarsMountSpec({
        mountId: 'slot:browser:browser:v1',
        instanceId: 'tab-1',
        pluginId: 'browser',
        contributionId: 'browser',
        sandbox: 'webview',
        html: WEBVIEW_STARS_PROBE_HTML,
        meta,
        fallbackAnchor: 'slot.browser.browser.v1',
        defaultAutoSize: 'none',
        sessionId: 'sess-1',
      });
      expect(spec.trust).toBe('trusted');
      expect(spec.op).toBe('replace');
      expect(spec.render.kind).toBe('shadow');
    });
  });

  describe('真实 StarsEngine 对 sandbox="webview" 的承载与回退', () => {
    it('带 stars-ui 的 webview 贡献走 StarsSlotView 原位全铺满 Shadow；无 stars-ui 保持旧容器降级', async () => {
      const view = mountView(
        <TiangongStarsRoot role="main">
          <div className="flex h-[600px] w-[900px] flex-col">
            <PluginSandbox
              pluginId="browser"
              contributionId="browser"
              sandbox="webview"
              html={WEBVIEW_STARS_PROBE_HTML}
              sessionId="sess-1"
              instanceId="tab-probe-1"
              visible={true}
            />
            <PluginSandbox
              pluginId="legacy-webview"
              contributionId="legacy"
              sandbox="webview"
              html={LEGACY_NON_STARS_WEBVIEW_HTML}
              sessionId="sess-1"
              instanceId="tab-legacy"
              visible={true}
            />
          </div>
        </TiangongStarsRoot>,
      );

      await act(async () => {
        await flushMicrotasks();
      });

      expect(view.container.querySelector('[data-plugin-shadow-host="browser:browser"]')).toBeNull();
      expect(view.container.querySelector('iframe')).toBeNull();
      expect(
        view.container.querySelector('[data-plugin-shadow-host="legacy-webview:legacy"]'),
      ).not.toBeNull();

      const shadows = slotShadows(view.container);
      expect(shadows).toHaveLength(1);
      expect(shadows[0].getElementById('probe-session')?.textContent).toBe('sess-1');
      expect(shadows[0].getElementById('probe-instance')?.textContent).toBe('tab-probe-1');
      expect(shadows[0].getElementById('probe-visible')?.textContent).toBe('true');

      const anchor = view.container.querySelector(
        '[data-stars-slot-host="browser"] star-anchor',
      ) as HTMLElement;
      expect(anchor.style.width).toBe('100%');
      expect(anchor.style.height).toBe('100%');

      const runtime = getTiangongStarsRuntime();
      expect(runtime.engine.listMounts().some((m) => m.ownerId === 'browser')).toBe(true);
      expect(totalSubscriptions()).toBeGreaterThan(0);

      view.unmount();
      await act(async () => {
        await flushMicrotasks();
      });
      expect(totalSubscriptions()).toBe(0);
    });
  });

  describe.runIf(hasBuiltBundle)('真实构建产物 dist/index.html 端到端繁星验收', () => {
    let calls: RecordedBridgeCall[];
    let tabsBySession: Map<string, Array<{ id: string; url: string; title: string }>>;
    let historyByTab: Map<string, { tab_id: string; entries: Array<{ url: string; title: string; timestamp: number }>; current_index: number }>;
    let globalHistory: Array<{ url: string; title: string; timestamp: number }>;
    let zoomBySession: Map<string, number>;
    let createdCounter: number;

    beforeEach(() => {
      calls = [];
      createdCounter = 0;
      tabsBySession = new Map([
        [
          'sess-1',
          [
            { id: 'tab-1', url: 'https://example.com', title: 'Example' },
            { id: 'tab-2', url: 'https://rust-lang.org', title: 'Rust' },
          ],
        ],
        [
          'sess-2',
          [
            { id: 'tab-s2', url: 'https://vuejs.org', title: 'Vue' },
          ],
        ],
      ]);
      historyByTab = new Map([
        [
          'tab-1',
          {
            tab_id: 'tab-1',
            entries: [
              { url: 'https://start.local', title: 'Start', timestamp: Date.now() - 120_000 },
              { url: 'https://example.com', title: 'Example', timestamp: Date.now() - 60_000 },
            ],
            current_index: 1,
          },
        ],
        [
          'tab-2',
          {
            tab_id: 'tab-2',
            entries: [
              { url: 'https://rust-lang.org', title: 'Rust', timestamp: Date.now() - 30_000 },
            ],
            current_index: 0,
          },
        ],
      ]);
      globalHistory = [
        { url: 'https://example.com', title: 'Example', timestamp: Date.now() - 60_000 },
        { url: 'https://rust-lang.org', title: 'Rust', timestamp: Date.now() - 30_000 },
      ];
      zoomBySession = new Map([
        ['sess-1', 1],
        ['sess-2', 1.2],
      ]);

      api.pluginOpenEntry.mockResolvedValue(builtDistHtml);
      api.bridgeCall.mockImplementation(
        async (
          pluginId: string,
          method: string,
          rawPayload: string,
          sessionId?: string,
          instanceId?: string,
        ) => {
          const payload = rawPayload ? (JSON.parse(rawPayload) as Record<string, unknown>) : {};
          calls.push({ pluginId, method, payload, sessionId, instanceId });
          const sid = String(payload.session_id ?? sessionId ?? '__global__');
          const tabs = tabsBySession.get(sid) ?? [];

          if (method === 'webview.tabs') {
            return JSON.stringify({
              tabs,
              active_tab_id: tabs[0]?.id ?? null,
            });
          }
          if (method === 'webview.instanceShow' || method === 'webview.instanceHide') {
            return JSON.stringify({ view_id: `webview:browser:${sid}`, tab_id: payload.tab_id });
          }
          if (method === 'webview.getZoom') {
            return JSON.stringify({ scale: zoomBySession.get(sid) ?? 1 });
          }
          if (method === 'webview.setZoom') {
            const scale = Number(payload.scale ?? 1);
            zoomBySession.set(sid, scale);
            return JSON.stringify({ scale });
          }
          if (method === 'webview.resetZoom') {
            zoomBySession.set(sid, 1);
            return JSON.stringify({ scale: 1 });
          }
          if (method === 'webview.tabHistory') {
            const tabId = String(payload.tab_id ?? '');
            return JSON.stringify(
              historyByTab.get(tabId) ?? { tab_id: tabId, entries: [], current_index: -1 },
            );
          }
          if (method === 'webview.globalHistory') {
            return JSON.stringify(globalHistory);
          }
          if (method === 'webview.navigate') {
            const targetUrl = String(payload.url ?? 'about:blank');
            const targetTab = tabs.find((t) => t.id === instanceId) ?? tabs[0];
            if (targetTab) targetTab.url = targetUrl;
            return JSON.stringify({ tabs, active_tab_id: targetTab?.id ?? null });
          }
          if (method === 'webview.tabNew') {
            createdCounter += 1;
            const id = `tab-created-${createdCounter}`;
            const entry = { id, url: String(payload.url ?? 'about:blank'), title: '' };
            const next = [...tabs, entry];
            tabsBySession.set(sid, next);
            return JSON.stringify({ tab_id: id, tabs: next, active_tab_id: id });
          }
          if (method === 'webview.fetch') {
            return JSON.stringify({ content: `fetched:${String(payload.url ?? '')}` });
          }
          if (method === 'webview.back' || method === 'webview.forward' || method === 'webview.reload') {
            return JSON.stringify({ ok: true });
          }
          return JSON.stringify({ ok: true });
        },
      );
    });

    it('构建产物包含原位 stars-ui 声明且不包含 import.meta', () => {
      const meta = parseStarsPluginMeta(builtDistHtml);
      expect(meta).not.toBeNull();
      expect(meta?.anchor).toBeUndefined();
      expect(meta?.selector).toBeUndefined();
      expect(builtDistHtml.includes('import.meta')).toBe(false);
    });

    it('多标签切换不重建视图，主题/工作区更新不重置历史弹窗且不重复拉取', async () => {
      const tab1 = browserTab('tab-1');
      const tab2 = browserTab('tab-2');
      const renderPair = (activeId: string, workspace = '/workspace/a') => (
        <TiangongStarsRoot role="main">
          <div className="flex h-[600px] w-[900px] flex-col">
            <PluginAppTabContent
              tab={tab1}
              isActive={activeId === 'tab-1'}
              sessionId="sess-1"
              workspace={workspace}
            />
            <PluginAppTabContent
              tab={tab2}
              isActive={activeId === 'tab-2'}
              sessionId="sess-1"
              workspace={workspace}
            />
          </div>
        </TiangongStarsRoot>
      );

      const view = mountView(renderPair('tab-1'));
      await act(async () => {
        await flushMicrotasks();
      });

      expect(view.container.querySelector('[data-plugin-shadow-host]')).toBeNull();
      const shadows = slotShadows(view.container);
      expect(shadows).toHaveLength(2);

      // tab-1 活跃挂载：调用 webview.tabs 与 instanceShow(tab-1)；隐藏态 tab-2 不得调用 webview.*
      const tab1Input = shadows[0].querySelector('input[aria-label="页面地址"]') as HTMLInputElement;
      expect(tab1Input.value).toBe('https://example.com');
      expect(tab1Input.disabled).toBe(false);
      expect(
        calls.some((c) => c.method === 'webview.instanceShow' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);
      expect(
        calls.some((c) => c.instanceId === 'tab-2' && c.method.startsWith('webview.')),
      ).toBe(false);

      // 打开历史弹窗 -> 隐藏原生 webview 并加载历史
      const historyBtn = shadows[0].querySelector('button[aria-label="浏览历史"]') as HTMLButtonElement;
      await act(async () => {
        historyBtn.click();
        await flushMicrotasks();
      });
      expect(shadows[0].querySelector('[role="dialog"]')).not.toBeNull();
      expect(
        calls.some((c) => c.method === 'webview.instanceHide' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);

      // 切换主题与工作区（scope/instance/visible 均未变）：历史弹窗保持打开且不重刷 webview.tabs/instanceShow
      const callCountBeforeTheme = calls.length;
      themeState.current = 'dark';
      document.documentElement.classList.add('dark');
      view.rerender(renderPair('tab-1', '/workspace/b'));
      await act(async () => {
        await flushMicrotasks();
      });
      expect(shadows[0].querySelector('[role="dialog"]')).not.toBeNull();
      expect(calls.length).toBe(callCountBeforeTheme);

      // 关闭历史弹窗 -> 重新 showInstance(tab-1)
      const closeHistoryBtn = shadows[0].querySelector(
        'button[aria-label="关闭浏览历史"]',
      ) as HTMLButtonElement;
      await act(async () => {
        closeHistoryBtn.click();
        await flushMicrotasks();
      });
      expect(shadows[0].querySelector('[role="dialog"]')).toBeNull();
      expect(
        calls
          .slice(callCountBeforeTheme)
          .some((c) => c.method === 'webview.instanceShow' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);

      // 切换到 tab-2（同挂载实例保活不重建）：tab-1 隐藏，tab-2 拉取并展示
      const callsBeforeSwitch = calls.length;
      view.rerender(renderPair('tab-2', '/workspace/b'));
      await act(async () => {
        await flushMicrotasks();
      });
      expect(slotShadows(view.container)[0]).toBe(shadows[0]);
      expect(slotShadows(view.container)[1]).toBe(shadows[1]);

      const switchCalls = calls.slice(callsBeforeSwitch);
      expect(
        switchCalls.some((c) => c.method === 'webview.instanceHide' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);
      expect(
        switchCalls.some((c) => c.method === 'webview.instanceShow' && c.payload.tab_id === 'tab-2'),
      ).toBe(true);
      const tab2Input = shadows[1].querySelector('input[aria-label="页面地址"]') as HTMLInputElement;
      expect(tab2Input.value).toBe('https://rust-lang.org');
    });

    it('地址栏导航、webview.event 按 scope 与 tab_id 过滤并更新前进后退状态', async () => {
      const tab1 = browserTab('tab-1');
      const view = mountView(
        <TiangongStarsRoot role="main">
          <PluginAppTabContent tab={tab1} isActive={true} sessionId="sess-1" />
        </TiangongStarsRoot>,
      );
      await act(async () => {
        await flushMicrotasks();
      });

      const shadow = slotShadows(view.container)[0];
      const backBtn = shadow.querySelector('button[aria-label="后退"]') as HTMLButtonElement;
      expect(backBtn.disabled).toBe(false);

      // 输入 URL 并点击「进入」导航
      const input = shadow.querySelector('input[aria-label="页面地址"]') as HTMLInputElement;
      await act(async () => {
        input.value = 'docs.rs';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await flushMicrotasks(8);
      });
      const goBtn = shadow.querySelector('button[title="进入"]') as HTMLButtonElement;
      await act(async () => {
        goBtn.click();
        await flushMicrotasks();
      });
      expect(
        calls.some(
          (c) => c.method === 'webview.navigate' && c.payload.url === 'https://docs.rs',
        ),
      ).toBe(true);

      // 其他会话或其他 tab 的 webview.event 不得串扰当前地址栏
      await act(async () => {
        emitBridgeEvent('browser', 'webview.event', {
          event: 'page_loaded',
          scope: 'webview:browser:sess-2',
          payload: { tab_id: 'tab-1', url: 'https://other-session.test', title: 'Other' },
        });
        emitBridgeEvent('browser', 'webview.event', {
          event: 'page_loaded',
          scope: 'webview:browser:sess-1',
          payload: { tab_id: 'tab-2', url: 'https://other-tab.test', title: 'Tab2' },
        });
        await flushMicrotasks();
      });
      expect(input.value).toBe('https://docs.rs');

      // 命中当前 scope + tab_id 的 page_loaded 正常同步
      await act(async () => {
        emitBridgeEvent('browser', 'webview.event', {
          event: 'page_loaded',
          scope: 'webview:browser:sess-1',
          payload: { tab_id: 'tab-1', url: 'https://docs.rs/tokio', title: 'Tokio' },
        });
        await flushMicrotasks();
      });
      expect(input.value).toBe('https://docs.rs/tokio');
    });

    it('独立弹出 (role="popout") 与停靠回主窗 (role="main") 重挂后浏览实例仍可用，绝不关闭实例', async () => {
      const tab1 = browserTab('tab-1');
      const tab2 = browserTab('tab-2');

      // 1) 主窗挂载 tab-1（激活）与 tab-2（隐藏）
      const mainView = mountView(
        <TiangongStarsRoot role="main">
          <PluginAppTabContent tab={tab1} isActive={true} sessionId="sess-1" />
          <PluginAppTabContent tab={tab2} isActive={false} sessionId="sess-1" />
        </TiangongStarsRoot>,
      );
      await act(async () => {
        await flushMicrotasks();
      });
      expect(
        calls.some((c) => c.method === 'webview.instanceShow' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);

      // 模拟弹出：卸载主窗根并清空全局单例测试态后挂载 role="popout"
      mainView.unmount();
      resetTiangongStarsRuntimeForTests();
      await act(async () => {
        await flushMicrotasks();
      });
      expect(totalSubscriptions()).toBe(0);

      // 2) 独立弹出窗口挂载同一业务实例 tab-1
      const callsBeforePopout = calls.length;
      const popoutView = mountView(
        <TiangongStarsRoot role="popout">
          <PluginAppTabContent
            tab={tab1}
            isActive={true}
            sessionId="sess-1"
            workspace="/workspace/browser-demo"
          />
        </TiangongStarsRoot>,
      );
      await act(async () => {
        await flushMicrotasks();
      });
      expect(popoutView.container.querySelector('[data-plugin-shadow-host]')).toBeNull();
      const popoutShadow = slotShadows(popoutView.container)[0];
      expect(
        (popoutShadow.querySelector('input[aria-label="页面地址"]') as HTMLInputElement).value,
      ).toBe('https://example.com');
      expect(
        calls
          .slice(callsBeforePopout)
          .some((c) => c.method === 'webview.instanceShow' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);

      // 3) 停靠回主窗：卸载 popout，主窗重新挂载 tab-1 + tab-2
      popoutView.unmount();
      resetTiangongStarsRuntimeForTests();
      await act(async () => {
        await flushMicrotasks();
      });

      const callsBeforeRedock = calls.length;
      const redockedView = mountView(
        <TiangongStarsRoot role="main">
          <PluginAppTabContent tab={tab1} isActive={true} sessionId="sess-1" />
          <PluginAppTabContent tab={tab2} isActive={false} sessionId="sess-1" />
        </TiangongStarsRoot>,
      );
      await act(async () => {
        await flushMicrotasks();
      });
      const redockedShadows = slotShadows(redockedView.container);
      expect(redockedShadows).toHaveLength(2);
      expect(
        (redockedShadows[0].querySelector('input[aria-label="页面地址"]') as HTMLInputElement).value,
      ).toBe('https://example.com');
      expect(
        calls
          .slice(callsBeforeRedock)
          .some((c) => c.method === 'webview.instanceShow' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);

      // 整个弹出/停靠重挂过程绝不可误发 webview.tabClose 或 app.close
      expect(calls.some((c) => c.method === 'webview.tabClose' || c.method === 'app.close')).toBe(
        false,
      );
    });

    it('关闭一个标签只清理该实例，不影响同会话其他浏览器实例', async () => {
      const tab1 = browserTab('tab-1');
      const tab2 = browserTab('tab-2');
      const renderTabs = (tabs: TabState[], activeId: string) => (
        <TiangongStarsRoot role="main">
          {tabs.map((tab) => (
            <PluginAppTabContent
              key={tab.id}
              tab={tab}
              isActive={tab.id === activeId}
              sessionId="sess-1"
            />
          ))}
        </TiangongStarsRoot>
      );

      const view = mountView(renderTabs([tab1, tab2], 'tab-1'));
      await act(async () => {
        await flushMicrotasks();
      });
      const tab2ShadowBefore = slotShadows(view.container)[1];

      // 关闭 tab-1，仅保留 tab-2 并激活 tab-2
      const callsBeforeClose = calls.length;
      view.rerender(renderTabs([tab2], 'tab-2'));
      await act(async () => {
        await flushMicrotasks();
      });

      const closeCalls = calls.slice(callsBeforeClose);
      expect(
        closeCalls.some((c) => c.method === 'webview.instanceHide' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);
      expect(
        closeCalls.some((c) => c.method === 'webview.instanceHide' && c.payload.tab_id === 'tab-2'),
      ).toBe(false);
      expect(
        closeCalls.some((c) => c.method === 'webview.instanceShow' && c.payload.tab_id === 'tab-2'),
      ).toBe(true);

      const remainingShadows = slotShadows(view.container);
      expect(remainingShadows).toHaveLength(1);
      expect(remainingShadows[0]).toBe(tab2ShadowBefore);
      expect(
        (remainingShadows[0].querySelector('input[aria-label="页面地址"]') as HTMLInputElement).value,
      ).toBe('https://rust-lang.org');

      // tab-1 卸载后订阅数精确回落到仅剩 tab-2 的 3 条（webview.event / tool.requested / tool.closed）
      expect(subscriptionCounts.get(subKey('browser', 'webview.event', 'tab-1'))).toBeUndefined();
      expect(subscriptionCounts.get(subKey('browser', 'tool.requested', 'tab-1'))).toBeUndefined();
      expect(subscriptionCounts.get(subKey('browser', 'tool.closed', 'tab-1'))).toBeUndefined();
      expect(subscriptionCounts.get(subKey('browser', 'webview.event', 'tab-2'))).toBe(1);
      expect(subscriptionCounts.get(subKey('browser', 'tool.requested', 'tab-2'))).toBe(1);
      expect(subscriptionCounts.get(subKey('browser', 'tool.closed', 'tab-2'))).toBe(1);
    });

    it('繁星安全模式旁路时隐藏悬浮 webview 并全量退订，恢复后自动重建并重新展示', async () => {
      const tab1 = browserTab('tab-1');
      const view = mountView(
        <TiangongStarsRoot role="main">
          <PluginAppTabContent tab={tab1} isActive={true} sessionId="sess-1" />
        </TiangongStarsRoot>,
      );
      await act(async () => {
        await flushMicrotasks();
      });
      expect(slotShadows(view.container)).toHaveLength(1);
      expect(totalSubscriptions()).toBe(3);

      const runtime = getTiangongStarsRuntime();
      const callsBeforeSafe = calls.length;
      await act(async () => {
        runtime.engine.setSafeMode(true);
        await flushMicrotasks();
      });

      expect(slotShadows(view.container)).toHaveLength(0);
      expect(totalSubscriptions()).toBe(0);
      expect(
        calls
          .slice(callsBeforeSafe)
          .some((c) => c.method === 'webview.instanceHide' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);

      // 退出安全模式：恢复挂载并重新拉取页面、展示原生 webview 与恢复订阅
      const callsBeforeRecover = calls.length;
      await act(async () => {
        runtime.engine.setSafeMode(false);
        await flushMicrotasks();
      });

      expect(slotShadows(view.container)).toHaveLength(1);
      expect(totalSubscriptions()).toBe(3);
      expect(
        calls
          .slice(callsBeforeRecover)
          .some((c) => c.method === 'webview.instanceShow' && c.payload.tab_id === 'tab-1'),
      ).toBe(true);
    });

    it('BackgroundPluginHost (bg-browser) 零界面 webview 调用且与多标签共同完成会话隔离、单次去重与 tool.closed 抑制', async () => {
      const tab1 = browserTab('tab-1');
      const tab2 = browserTab('tab-2');
      const tabS2 = browserTab('tab-s2');
      const slowFetch = deferred<string>();
      const baseCallImpl = api.bridgeCall.getMockImplementation()!;
      api.bridgeCall.mockImplementation(
        async (
          pluginId: string,
          method: string,
          rawPayload: string,
          sessionId?: string,
          instanceId?: string,
        ) => {
          if (method === 'webview.fetch' && rawPayload.includes('cancel-me.test')) {
            calls.push({
              pluginId,
              method,
              payload: JSON.parse(rawPayload),
              sessionId,
              instanceId,
            });
            return slowFetch.promise;
          }
          return baseCallImpl(pluginId, method, rawPayload, sessionId, instanceId);
        },
      );

      const view = mountView(
        <TiangongStarsRoot role="main">
          <PluginAppTabContent tab={tab1} isActive={true} sessionId="sess-1" />
          <PluginAppTabContent tab={tab2} isActive={false} sessionId="sess-1" />
          <PluginAppTabContent tab={tabS2} isActive={false} sessionId="sess-2" />
          <BackgroundPluginHost
            instances={[
              {
                pluginId: 'browser',
                contributionId: 'browser',
                sandbox: 'webview',
                sessionId: 'sess-bg',
              },
            ]}
          />
        </TiangongStarsRoot>,
      );
      await act(async () => {
        await flushMicrotasks();
      });

      // bg-browser 不得调用任何 webview.* 界面原语
      expect(
        calls.some((c) => c.instanceId === 'bg-browser' && c.method.startsWith('webview.')),
      ).toBe(false);

      // 1) 发给 sess-1 的 browser_open：tab-1 与 tab-2 同会话并存时仅受理一次，且 sess-2 / sess-bg 不接应
      const callsBeforeOpen = calls.length;
      await act(async () => {
        emitBridgeEvent('browser', 'tool.requested', {
          invocation_id: 'inv-open-s1',
          session_id: 'sess-1',
          tool_call_id: 'tc-1',
          name: 'browser_open',
          arguments: { url: 'https://opened-by-agent.test' },
          created_at: new Date().toISOString(),
        });
        await flushMicrotasks();
      });
      const openCalls = calls.slice(callsBeforeOpen);
      const tabNewCalls = openCalls.filter((c) => c.method === 'webview.tabNew');
      const resolveCalls = openCalls.filter(
        (c) => c.method === 'tool.resolve' && c.payload.invocation_id === 'inv-open-s1',
      );
      expect(tabNewCalls).toHaveLength(1);
      expect(tabNewCalls[0].sessionId).toBe('sess-1');
      expect(resolveCalls).toHaveLength(1);
      expect((resolveCalls[0].payload.result as { ok: boolean }).ok).toBe(true);
      expect(
        openCalls.some(
          (c) =>
            c.method === 'app.open'
            && c.payload.session_id === 'sess-1'
            && c.payload.instance_id === 'tab-created-1',
        ),
      ).toBe(true);

      // 2) 发给后台会话 sess-bg 的 web_fetch：由 bg-browser 接应，不会落到 sess-1 / sess-2
      const callsBeforeBg = calls.length;
      await act(async () => {
        emitBridgeEvent('browser', 'tool.requested', {
          invocation_id: 'inv-bg-fetch',
          session_id: 'sess-bg',
          tool_call_id: 'tc-2',
          name: 'web_fetch',
          arguments: { url: 'https://bg.example.com' },
          created_at: new Date().toISOString(),
        });
        await flushMicrotasks();
      });
      const bgCalls = calls.slice(callsBeforeBg);
      const bgFetchCalls = bgCalls.filter((c) => c.method === 'webview.fetch');
      const bgResolves = bgCalls.filter(
        (c) => c.method === 'tool.resolve' && c.payload.invocation_id === 'inv-bg-fetch',
      );
      expect(bgFetchCalls).toHaveLength(1);
      expect(bgFetchCalls[0].instanceId).toBe('bg-browser');
      expect(bgResolves).toHaveLength(1);
      expect((bgResolves[0].payload.result as { summary: string }).summary).toContain(
        'fetched:https://bg.example.com',
      );

      // 3) browser_navigate 触发按需刷新快照并导航当前会话页面；browser_close 精确关闭指定标签
      const callsBeforeNavTool = calls.length;
      await act(async () => {
        emitBridgeEvent('browser', 'tool.requested', {
          invocation_id: 'inv-nav-s1',
          session_id: 'sess-1',
          tool_call_id: 'tc-nav',
          name: 'browser_navigate',
          arguments: { url: 'https://nav-by-agent.test' },
          created_at: new Date().toISOString(),
        });
        await flushMicrotasks();
      });
      const navToolCalls = calls.slice(callsBeforeNavTool);
      expect(navToolCalls.some((c) => c.method === 'webview.tabs')).toBe(true);
      expect(
        navToolCalls.some(
          (c) => c.method === 'webview.navigate' && c.payload.url === 'https://nav-by-agent.test',
        ),
      ).toBe(true);
      expect(
        navToolCalls.filter(
          (c) => c.method === 'tool.resolve' && c.payload.invocation_id === 'inv-nav-s1',
        ),
      ).toHaveLength(1);

      const callsBeforeCloseTool = calls.length;
      await act(async () => {
        emitBridgeEvent('browser', 'tool.requested', {
          invocation_id: 'inv-close-s1',
          session_id: 'sess-1',
          tool_call_id: 'tc-close',
          name: 'browser_close',
          arguments: { tab_id: 'tab-2' },
          created_at: new Date().toISOString(),
        });
        await flushMicrotasks();
      });
      const closeToolCalls = calls.slice(callsBeforeCloseTool);
      expect(
        closeToolCalls.some(
          (c) =>
            c.method === 'app.close'
            && c.payload.session_id === 'sess-1'
            && c.payload.instance_id === 'tab-2',
        ),
      ).toBe(true);
      expect(
        closeToolCalls.filter(
          (c) => c.method === 'tool.resolve' && c.payload.invocation_id === 'inv-close-s1',
        ),
      ).toHaveLength(1);

      // 4) tool.closed 在执行中到达：迟到完成不得再提交 tool.resolve
      await act(async () => {
        emitBridgeEvent('browser', 'tool.requested', {
          invocation_id: 'inv-cancel',
          session_id: 'sess-bg',
          tool_call_id: 'tc-3',
          name: 'web_fetch',
          arguments: { url: 'https://cancel-me.test' },
          created_at: new Date().toISOString(),
        });
        await flushMicrotasks(8);
        emitBridgeEvent('browser', 'tool.closed', {
          invocation_id: 'inv-cancel',
          status: 'cancelled',
        });
        slowFetch.resolve(JSON.stringify({ content: 'too-late' }));
        await flushMicrotasks();
      });
      expect(
        calls.some((c) => c.method === 'tool.resolve' && c.payload.invocation_id === 'inv-cancel'),
      ).toBe(false);

      // 5) 全量卸载后零残留订阅与零残留挂载
      const runtime = getTiangongStarsRuntime();
      view.unmount();
      await act(async () => {
        await flushMicrotasks();
      });
      expect(totalSubscriptions()).toBe(0);
      expect(runtime.engine.listMounts()).toHaveLength(0);
    });
  });
});
