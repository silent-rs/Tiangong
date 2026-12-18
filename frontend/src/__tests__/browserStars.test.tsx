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
import { PluginPopout } from '@/components/PluginPopout';
import { PluginSandbox, runPluginBeforeClose } from '@/components/PluginSandbox';
import {
  RegisteredTabPresentationButton,
  tabPresentationKey,
} from '@/components/tabPresentation';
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

import { isNativeWindowEntry } from "@/plugin-host/NativeWindowTab";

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
  pluginPopoutContext: vi.fn(),
  onPluginPopoutChanged: vi.fn(),
  pluginPopoutReturn: vi.fn(),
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
  useTheme: () => {},
  useResolvedTheme: () => themeState.current,
}));

async function flushMicrotasks(rounds = 32) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await act(async () => {
      await flushMicrotasks(12);
    });
    if (predicate()) return;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      await flushMicrotasks(12);
    });
    if (predicate()) return;
  }
}

function nativeSlots(container: HTMLElement) { return [...container.querySelectorAll("[data-native-tab]")]; }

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
    kind: 'plugin',
    plugin_id: 'browser',
    contribution_id: 'browser',
    sandbox: 'shadow',
    instance_resources: true,
    created_at: new Date().toISOString(),
  };
}

/** 轻量 webview 探测页：验证 0.1.x 或其他 sandbox="webview" 插件走繁星原位 Shadow 渲染。 */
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
      function apply(raw) {
        const data = (raw && typeof raw === 'object' ? raw.data : null) || raw || {};
        sessionEl.textContent = data.session?.id || raw?.scopeId || '__global__';
        instanceEl.textContent = data.app?.instance_id || '';
        visibleEl.textContent = String(data.app?.visible === true);
      }
      const stopCtx = onHostContextChange(apply);
      const stopEvt = bridge.on('webview.event', () => {});
      registerCleanup(() => {
        stopCtx();
        stopEvt();
      });
    </script>
  </body>
</html>`;

const LEGACY_NON_STARS_WEBVIEW_HTML = `<!doctype html>
<html><body><div id="legacy">legacy-webview</div><script>/* legacy */</script></body></html>`;

const originalGetBoundingClientRect = HTMLElement.prototype.getBoundingClientRect;
let originalElementFromPoint: PropertyDescriptor | undefined;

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

describe('browser 插件独立 sidecar + 繁星化验收', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    bridgeListeners.clear();
    subscriptionCounts.clear();
    themeState.current = 'light';
    document.documentElement.classList.remove('dark');

    originalElementFromPoint = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
    Object.defineProperty(document, 'elementFromPoint', {
      configurable: true,
      value: () => {
        // 命中当前可见的原生占位区（排除根节点 app.root 与隐藏容器）
        const anchors = [
          ...document.querySelectorAll<HTMLElement>('[data-native-tab]'),
        ];
        return anchors.find((el) => !el.closest('.hidden')) ?? document.body;
      },
    });
    HTMLElement.prototype.getBoundingClientRect = function mockRect(this: HTMLElement) {
      if (this.hasAttribute('data-native-tab') && !this.closest('.hidden')) {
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
    HTMLElement.prototype.getBoundingClientRect = originalGetBoundingClientRect;
    if (originalElementFromPoint) {
      Object.defineProperty(document, 'elementFromPoint', originalElementFromPoint);
    } else {
      Reflect.deleteProperty(document, 'elementFromPoint');
    }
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
    });

    it('准确识别繁星与旧容器桥接销毁异常', () => {
      expect(isDisposedBridgeError(new Error('bridge 已随容器卸载'))).toBe(true);
      expect(isDisposedBridgeError(new Error('桥接已随挂载容器销毁'))).toBe(true);
      expect(isDisposedBridgeError(new Error('网络错误'))).toBe(false);
    });
  });

  describe('清单、构建配置与宿主 StarsSlotView 契约', () => {
    it('0.2.0 声明独立 sidecar、最小权限、shadow 沙箱、multi 模式与 instance_resources', () => {
      expect(manifest.id).toBe('browser');
      expect(manifest.version).toBe('0.2.0');
      expect(pkg.version).toBe('0.2.0');
      expect(manifest.permissions).toEqual([
        'tool.provide',
        'sidecar.invoke',
        'bridge.call',
        'app.use',
      ]);
      expect(manifest.sidecar).toMatchObject({
        binary: 'tiangong-plugin-browser-sidecar',
        lifecycle: 'resident',
      });
      expect(manifest.ui.sandbox).toBe('shadow');
      expect(manifest.ui.contributions).toHaveLength(1);
      expect(manifest.ui.contributions[0]).toMatchObject({
        slot: 'extension.tab',
        id: 'browser',
        entry: 'dist/index.html',
        open_mode: 'multi',
        instance_resources: true,
      });

      expect(parseStarsPluginMeta(sourceHtml)).toBeNull();
      expect(isNativeWindowEntry(sourceHtml)).toBe(true);
      expect(viteConfig).toMatch(/modulePreload\s*:\s*false/);
    });

    it('buildStarsMountSpec 对 shadow 与 webview (0.1.x 兼容) 均生成 trusted + shadow 挂载声明', () => {
      const meta = parseStarsPluginMeta(WEBVIEW_STARS_PROBE_HTML)!;
      for (const sandbox of ['shadow', 'webview'] as const) {
        const spec = buildStarsMountSpec({
          mountId: `slot:browser:browser:${sandbox}`,
          instanceId: 'tab-1',
          pluginId: 'browser',
          contributionId: 'browser',
          sandbox,
          html: WEBVIEW_STARS_PROBE_HTML,
          meta,
          fallbackAnchor: `slot.browser.browser.${sandbox}`,
          defaultAutoSize: 'none',
          sessionId: 'sess-1',
        });
        expect(spec.trust).toBe('trusted');
        expect(spec.op).toBe('replace');
        expect(spec.render.kind).toBe('shadow');
      }
    });
  });

  describe('真实 StarsEngine 对 sandbox="webview" 的兼容承载与降级', () => {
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

      view.unmount();
      await act(async () => {
        await flushMicrotasks();
      });
      expect(totalSubscriptions()).toBe(0);
    });
  });

  describe('原生标签数据桥', () => {
    let calls: RecordedBridgeCall[];
    let presentationByInstance: Map<string, { mode: 'tracked' | 'hidden' | 'window'; follow: boolean }>;

    beforeEach(() => {
      calls = [];
      presentationByInstance = new Map();
      api.pluginOpenEntry.mockResolvedValue(builtDistHtml || sourceHtml);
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

          if (method === 'window-anchor.sample') {
            return JSON.stringify({
              state: 'tracked',
              window_number: 88,
              host_pid: 1234,
              rect: {
                x: Number(payload.x ?? 0),
                y: Number(payload.y ?? 0),
                width: Number(payload.width ?? 0),
                height: Number(payload.height ?? 0),
              },
              host_frame: { x: 0, y: 0, width: 1200, height: 800 },
            });
          }
          if (method === 'sidecar.syncAnchor') {
            const id = String(payload.instance_id ?? instanceId ?? '');
            const anchor = payload.anchor as { state?: string } | undefined;
            const current = presentationByInstance.get(id);
            if (current && !current.follow) {
              return JSON.stringify(current);
            }
            const next = anchor?.state === 'tracked'
              ? { mode: 'tracked' as const, follow: true }
              : { mode: 'hidden' as const, follow: true };
            presentationByInstance.set(id, next);
            return JSON.stringify(next);
          }
          if (method === 'sidecar.setPresentation') {
            const id = String(payload.instance_id ?? instanceId ?? '');
            const target = payload.presentation;
            const next = target === 'window'
              ? { mode: 'window' as const, follow: false }
              : { mode: 'tracked' as const, follow: true };
            presentationByInstance.set(id, next);
            return JSON.stringify(next);
          }
          return JSON.stringify({ ok: true });
        },
      );
    });

    it("入口只声明数据协议，无插件脚本和 Stars 视图", () => {
      const entry = builtDistHtml || sourceHtml;
      expect(isNativeWindowEntry(entry)).toBe(true);
      expect(parseStarsPluginMeta(entry)).toBeNull();
      expect(entry).not.toMatch(/<script|import\.meta/);
    });

    it('浏览器在宿主 Pop 中使用原实例，并由统一标题栏融合回主窗口', async () => {
      const label = 'plugin-popout-test';
      api.onPluginPopoutChanged.mockResolvedValue(() => {});
      api.pluginPopoutContext.mockResolvedValue({
        active: 'tab-1',
        tabs: [{ title: '浏览器', sandbox: 'shadow', key: {
          plugin_id: 'browser', contribution_id: 'browser', session_id: 'sess-1', instance_id: 'tab-1',
        } }],
      });
      api.pluginPopoutReturn.mockResolvedValue(undefined);
      const view = mountView(<TiangongStarsRoot role="popout"><PluginPopout label={label} /></TiangongStarsRoot>);
      await waitForCondition(() => calls.some(c => c.method === 'sidecar.syncAnchor'));
      expect(view.container.querySelector('#pop-panel-tab-1 [data-native-tab="tab-1"]')).toBeTruthy();
      expect(calls.find(c => c.method === 'sidecar.syncAnchor')).toMatchObject({
        pluginId: 'browser', sessionId: 'sess-1', instanceId: 'tab-1', payload: { anchor: { state: 'tracked' } },
      });
      await act(async () => view.container.querySelector<HTMLButtonElement>('[aria-label="融合回主窗口"]')!.click());
      expect(api.pluginPopoutReturn).toHaveBeenCalledWith(label);
      expect(calls.some(c => c.method === 'sidecar.setPresentation')).toBe(false);
    });

    it('原生新建请求只交给当前活动标签，按原会话与实例路由', async () => {
      const create = vi.fn();
      const other = vi.fn();
      api.bridgeCall.mockImplementation(async (_plugin, method, _wire, _session, id) => {
        if (method === 'window-anchor.sample') return JSON.stringify({ state: 'unavailable' });
        return JSON.stringify({ mode: 'tracked', follow: true, request_new: id === 'tab-1' });
      });
      mountView(<TiangongStarsRoot role="main">
        <PluginAppTabContent tab={browserTab('tab-1')} isActive sessionId="sess-1" onRequestNew={create} />
        <PluginAppTabContent tab={browserTab('tab-2')} isActive={false} sessionId="sess-1" onRequestNew={other} />
      </TiangongStarsRoot>);
      await waitForCondition(() => create.mock.calls.length > 0);
      expect(create).toHaveBeenCalledTimes(1);
      expect(other).not.toHaveBeenCalled();
    });

    it('通用原生协议仅操作实例自身；切走后丢弃迟到的采样', async () => {
      let finish!: (raw: string) => void;
      const sample = new Promise<string>(resolve => { finish = resolve; });
      api.bridgeCall.mockImplementationOnce(() => sample);
      const tab = { ...browserTab('fixture-1'), plugin_id: 'fixture', contribution_id: 'native' };
      const render = (active: boolean) => (
        <TiangongStarsRoot role="main">
          <PluginAppTabContent tab={tab} isActive={active} sessionId="sess-2" />
        </TiangongStarsRoot>
      );
      const view = mountView(render(true));
      await waitForCondition(() => api.bridgeCall.mock.calls.length > 0);
      expect(api.bridgeCall).toHaveBeenCalledWith('fixture', 'window-anchor.sample', expect.any(String), 'sess-2', 'fixture-1');
      view.rerender(render(false));
      await act(async () => {
        finish(JSON.stringify({ state: 'tracked', window_number: 1, host_pid: 123 }));
        await flushMicrotasks();
      });
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        pluginId: 'fixture', instanceId: 'fixture-1', sessionId: 'sess-2', method: 'sidecar.syncAnchor',
        payload: { anchor: { state: 'hidden' } },
      });
    });

    it('多标签原生占位区保活：活跃标签采样锚点并同步主题，切换标签不重建视图', async () => {
      const tab1 = browserTab('tab-1');
      const tab2 = browserTab('tab-2');
      const renderPair = (activeId: string) => (
        <TiangongStarsRoot role="main">
          <div className="flex h-[600px] w-[900px] flex-col">
            <PluginAppTabContent tab={tab1} isActive={activeId === 'tab-1'} sessionId="sess-1" />
            <PluginAppTabContent tab={tab2} isActive={activeId === 'tab-2'} sessionId="sess-1" />
          </div>
        </TiangongStarsRoot>
      );

      const view = mountView(renderPair('tab-1'));
      await waitForCondition(
        () =>
          nativeSlots(view.container).length === 2
          && calls.some((c) => c.method === 'sidecar.syncAnchor' && c.payload.instance_id === 'tab-1')
          && calls.some((c) => c.method === 'sidecar.syncAnchor' && c.payload.instance_id === 'tab-2'),
      );

      expect(view.container.querySelector('[data-plugin-shadow-host]')).toBeNull();
      const slots = nativeSlots(view.container);
      expect(slots).toHaveLength(2);
      expect(slotShadows(view.container)).toHaveLength(0);
      expect(getTiangongStarsRuntime().engine.listMounts()).toHaveLength(0);

      // tab-1 走 window-anchor.sample 并上报 tracked 锚点与 light 主题；tab-2 仅报 hidden、不采样窗口锚点
      expect(
        calls.some(
          (c) =>
            c.method === 'window-anchor.sample'
            && c.instanceId === 'tab-1'
            && c.payload.width === 820
            && c.payload.height === 540,
        ),
      ).toBe(true);
      expect(
        calls.some(
          (c) =>
            c.method === 'sidecar.syncAnchor'
            && c.payload.instance_id === 'tab-1'
            && c.payload.session_id === 'sess-1'
            && (c.payload.anchor as { state?: string })?.state === 'tracked'
            && c.payload.theme === 'light',
        ),
      ).toBe(true);
      expect(
        calls.some((c) => c.method === 'window-anchor.sample' && c.instanceId === 'tab-2'),
      ).toBe(false);
      expect(
        calls.some(
          (c) =>
            c.method === 'sidecar.syncAnchor'
            && c.payload.instance_id === 'tab-2'
            && (c.payload.anchor as { state?: string })?.state === 'hidden',
        ),
      ).toBe(true);

      // 切换深色主题 -> 同步 theme: 'dark' 到 sidecar
      const beforeDark = calls.length;
      themeState.current = 'dark';
      document.documentElement.classList.add('dark');
      view.rerender(renderPair('tab-1'));
      await waitForCondition(() =>
        calls
          .slice(beforeDark)
          .some(
            (c) =>
              c.method === 'sidecar.syncAnchor'
              && c.payload.instance_id === 'tab-1'
              && c.payload.theme === 'dark',
          ),
      );
      expect(
        calls
          .slice(beforeDark)
          .some(
            (c) =>
              c.method === 'sidecar.syncAnchor'
              && c.payload.instance_id === 'tab-1'
              && c.payload.theme === 'dark',
          ),
      ).toBe(true);

      // 切换到 tab-2（两标签 Slot 均保活不重建）：tab-1 转 hidden，tab-2 采样并转 tracked
      const beforeSwitch = calls.length;
      view.rerender(renderPair('tab-2'));
      await waitForCondition(() => {
        const recent = calls.slice(beforeSwitch);
        return (
          recent.some(
            (c) =>
              c.method === 'sidecar.syncAnchor'
              && c.payload.instance_id === 'tab-1'
              && (c.payload.anchor as { state?: string })?.state === 'hidden',
          )
          && recent.some(
            (c) =>
              c.method === 'sidecar.syncAnchor'
              && c.payload.instance_id === 'tab-2'
              && (c.payload.anchor as { state?: string })?.state === 'tracked',
          )
        );
      });
      expect(nativeSlots(view.container)[0]).toBe(slots[0]);
      expect(nativeSlots(view.container)[1]).toBe(slots[1]);

      const switchCalls = calls.slice(beforeSwitch);
      expect(
        switchCalls.some(
          (c) =>
            c.method === 'sidecar.syncAnchor'
            && c.payload.instance_id === 'tab-1'
            && (c.payload.anchor as { state?: string })?.state === 'hidden',
        ),
      ).toBe(true);
      expect(
        switchCalls.some(
          (c) =>
            c.method === 'sidecar.syncAnchor'
            && c.payload.instance_id === 'tab-2'
            && (c.payload.anchor as { state?: string })?.state === 'tracked',
        ),
      ).toBe(true);
    });

    it('原生标签让宿主接管 Pop，不注册自管按钮与关闭前隐藏，不影响同会话其他实例', async () => {
      const tab1 = browserTab('tab-1');
      const tab2 = browserTab('tab-2');
      const key1 = tabPresentationKey('browser', 'browser', 'sess-1', 'tab-1');
      const key2 = tabPresentationKey('browser', 'browser', 'sess-1', 'tab-2');
      const renderTabs = (tabs: TabState[], activeId: string) => (
        <TiangongStarsRoot role="main">
          <div className="flex h-[600px] w-[900px] flex-col">
            <div data-testid="actions">
              {activeId === 'tab-1' && <RegisteredTabPresentationButton presentationKey={key1} />}
              {activeId === 'tab-2' && <RegisteredTabPresentationButton presentationKey={key2} />}
            </div>
            {tabs.map((tab) => (
              <PluginAppTabContent
                key={tab.id}
                tab={tab}
                isActive={tab.id === activeId}
                sessionId="sess-1"
              />
            ))}
          </div>
        </TiangongStarsRoot>
      );

      const view = mountView(renderTabs([tab1, tab2], 'tab-1'));
      await waitForCondition(
        () =>
          nativeSlots(view.container).length > 0
          && calls.some((c) => c.method === 'sidecar.syncAnchor' && c.payload.instance_id === 'tab-1'),
      );

      const popBtn = () => view.container.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]');
      expect(popBtn()).toBeNull();
      expect(calls.some(c => c.method === 'sidecar.setPresentation')).toBe(false);
      // 明确关闭 tab-1：先执行 registerBeforeClose 发送 hidden，卸载 tab-1 后 tab-2 完全不受影响
      const tab2SlotBefore = nativeSlots(view.container)[1];
      const beforeCloseCalls = calls.length;
      await act(async () => {
        await runPluginBeforeClose('tab-1');
      });
      expect(
        calls
          .slice(beforeCloseCalls)
          .some(
            (c) =>
              c.method === 'sidecar.syncAnchor'
              && c.payload.instance_id === 'tab-1'
              && (c.payload.anchor as { state?: string })?.state === 'hidden',
          ),
      ).toBe(true);

      view.rerender(renderTabs([tab2], 'tab-2'));
      await waitForCondition(() =>
        calls
          .slice(beforeCloseCalls)
          .some(
            (c) =>
              c.method === 'sidecar.syncAnchor'
              && c.payload.instance_id === 'tab-2'
              && (c.payload.anchor as { state?: string })?.state === 'tracked',
          ),
      );
      const remainingSlots = nativeSlots(view.container);
      expect(remainingSlots).toHaveLength(1);
      expect(remainingSlots[0]).toBe(tab2SlotBefore);
      expect(popBtn()).toBeNull();
      expect(
        calls
          .slice(beforeCloseCalls)
          .some(
            (c) =>
              c.method === 'sidecar.syncAnchor'
              && c.payload.instance_id === 'tab-2'
              && (c.payload.anchor as { state?: string })?.state === 'tracked',
          ),
      ).toBe(true);
    });

    it('繁星安全模式旁路时释放呈现注册与轮询，恢复后自动重挂并重新同步；bg-browser 后台壳零冗余调用', async () => {
      const tab1 = browserTab('tab-1');
      const key1 = tabPresentationKey('browser', 'browser', 'sess-1', 'tab-1');
      const keyBg = tabPresentationKey('browser', 'browser', 'sess-bg', 'bg-browser');

      const view = mountView(
        <TiangongStarsRoot role="main">
          <div className="flex h-[600px] w-[900px] flex-col">
            <RegisteredTabPresentationButton presentationKey={key1} />
            <RegisteredTabPresentationButton presentationKey={keyBg} />
            <PluginAppTabContent tab={tab1} isActive={true} sessionId="sess-1" />
            <BackgroundPluginHost
              instances={[
                {
                  pluginId: 'browser',
                  contributionId: 'browser',
                  sandbox: 'shadow',
                  sessionId: 'sess-bg',
                },
              ]}
            />
          </div>
        </TiangongStarsRoot>,
      );
      await waitForCondition(
        () =>
          nativeSlots(view.container).length > 0
          && calls.some((c) => c.method === 'sidecar.syncAnchor' && c.payload.instance_id === 'tab-1'),
      );

      // bg-browser 不得注册呈现按钮，也不得调用 window-anchor / sidecar.syncAnchor
      expect(view.container.querySelectorAll('[aria-label="弹出标签页"]')).toHaveLength(0);
      expect(
        calls.some(
          (c) =>
            c.instanceId === 'bg-browser'
            || c.payload.instance_id === 'bg-browser',
        ),
      ).toBe(false);

      // 安全模式旁路：卸载 Slot 视图、自动注销 Tab 呈现按钮、停止轮询
      const runtime = getTiangongStarsRuntime();
      await act(async () => {
        runtime.engine.setSafeMode(true);
        await flushMicrotasks();
      });
      expect(nativeSlots(view.container)).toHaveLength(0);
      expect(view.container.querySelector('[aria-label="弹出标签页"]')).toBeNull();
      const callsWhileSafe = calls.length;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        await flushMicrotasks();
      });
      expect(calls.length).toBe(callsWhileSafe);

      // 退出安全模式：自动恢复挂载、恢复锚点同步
      await act(async () => {
        runtime.engine.setSafeMode(false);
        await flushMicrotasks();
      });
      await waitForCondition(
        () =>
          nativeSlots(view.container).length > 0
          && calls
            .slice(callsWhileSafe)
            .some(
              (c) =>
                c.method === 'sidecar.syncAnchor'
                && c.payload.instance_id === 'tab-1'
                && (c.payload.anchor as { state?: string })?.state === 'tracked',
            ),
      );
      expect(view.container.querySelector('[aria-label="弹出标签页"]')).toBeNull();
      expect(
        calls
          .slice(callsWhileSafe)
          .some(
            (c) =>
              c.method === 'sidecar.syncAnchor'
              && c.payload.instance_id === 'tab-1'
              && (c.payload.anchor as { state?: string })?.state === 'tracked',
          ),
      ).toBe(true);

      // 全量卸载后零残留挂载与零残留呈现按钮
      view.unmount();
      await act(async () => {
        await flushMicrotasks();
      });
      expect(runtime.engine.listMounts()).toHaveLength(0);
      expect(totalSubscriptions()).toBe(0);
    });
  });
});
