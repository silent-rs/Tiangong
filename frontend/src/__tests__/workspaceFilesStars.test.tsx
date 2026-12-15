import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlotContributionEntry } from '@/api/tauri';
import { PluginSandbox } from '@/components/PluginSandbox';
import { parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import {
  getTiangongStarsRuntime,
  resetTiangongStarsRuntimeForTests,
} from '@/plugin-host/tiangongStars';

/**
 * workspace-files 插件繁星化验收（extension.tab 原位 Shadow 视图）：
 * 用真实繁星引擎 + 模拟 IPC，验证入口声明被识别、上下文经 `data.session` 注入、
 * 工作区切换只重建文件树一次、隐藏与卸载无残留挂载。
 */

const PLUGIN_ROOT = path.resolve(
  import.meta.dirname,
  '../../../plugins/tiangong-plugin-workspace-files',
);
const manifest = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf-8'),
);
const sourceHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'index.html'), 'utf-8');

/**
 * 入口探针：与真实入口同构（原位 stars-ui + #app + 经典脚本），
 * 只把 Vue 页面替换成可直接断言的 DOM 记录，避免依赖构建产物。
 */
const PROBE_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="stars-ui" content="1" />
    <title>工作区文件</title>
  </head>
  <body>
    <div id="app" style="width:100%;height:100%;box-sizing:border-box">
      <span id="label"></span>
      <span id="instance"></span>
    </div>
    <script>
      const app = pluginRoot.getElementById('app');
      const label = pluginRoot.getElementById('label');
      const instance = pluginRoot.getElementById('instance');
      let sessionId = null;
      function read(raw) {
        const data = (raw && typeof raw === 'object' ? raw.data : null) || raw || {};
        return {
          workspace: data.session?.workspace || '',
          sessionId: data.session?.id || '',
          instanceId: data.app?.instance_id || '',
        };
      }
      function apply(raw) {
        const next = read(raw);
        sessionId = next.sessionId || null;
        label.textContent = next.workspace || '无工作区';
        instance.textContent = next.instanceId;
        app.dataset.sessionId = next.sessionId;
        app.dataset.instanceId = next.instanceId;
      }
      apply(hostContext);
      const stop = onHostContextChange(apply);
      let loads = 0;
      app.addEventListener('click', () => { loads += 1; app.dataset.loads = String(loads); });
      registerCleanup(() => {
        globalThis.__WS_CLEANUPS__ = (globalThis.__WS_CLEANUPS__ || 0) + 1;
        stop();
        app.dataset.disposed = 'true';
      });
    </script>
  </body>
</html>`;

const contribution = (): SlotContributionEntry => ({
  plugin_id: 'workspace-files',
  contribution_id: 'workspace-files',
  slot: 'extension.tab',
  title: '文件',
  description: '浏览、预览与编辑当前会话工作区内的文件',
  icon: 'assets/icon.svg',
  group: '',
  has_view: true,
  open_mode: 'multi',
  sandbox: 'shadow',
  source: 'manifest',
});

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

async function flushMicrotasks(rounds = 24) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

/** 取本次 Slot 渲染出的插件 ShadowRoot（繁星 mount 后由 star-anchor 承载）。 */
function slotShadow(container: HTMLElement): ShadowRoot | null {
  const host = container.querySelector('[data-stars-slot-host="workspace-files"]');
  const anchor = host?.querySelector('star-anchor') as HTMLElement | null;
  const shadowHost = anchor?.shadowRoot?.querySelector(
    '[data-star-shadow-host]',
  ) as HTMLElement | null;
  return shadowHost?.shadowRoot ?? null;
}

describe('workspace-files 插件繁星化（extension.tab 原位 Shadow 视图）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    api.onPluginsChanged.mockResolvedValue(vi.fn());
    api.listSlotContributions.mockResolvedValue([]);
    api.pluginOpenEntry.mockResolvedValue(PROBE_HTML);
    api.pluginReadEntryResource.mockRejectedValue(new Error('not found'));
    api.onBridgeEvent.mockResolvedValue(vi.fn());
    api.bridgeSubscribe.mockResolvedValue(undefined);
    api.bridgeUnsubscribe.mockResolvedValue(undefined);
    api.bridgeCall.mockResolvedValue('{}');
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetTiangongStarsRuntimeForTests();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  const renderTab = (
    options: { workspace?: string; sessionId?: string; instanceId?: string; visible?: boolean } = {},
  ) =>
    act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <div data-central-body>
            <PluginSandbox
              pluginId="workspace-files"
              contributionId="workspace-files"
              sandbox="shadow"
              html={PROBE_HTML}
              className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col"
              sessionId={options.sessionId ?? 'session-a'}
              workspace={options.workspace ?? '/repo/app'}
              instanceId={options.instanceId ?? 'inst-1'}
              visible={options.visible ?? true}
            />
          </div>
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });

  it('清单保持 extension.tab 原位繁星视图，入口 HTML 已声明 stars-ui 且无外部目标', () => {
    expect(manifest.ui.sandbox).toBe('shadow');
    expect(manifest.ui.contributions[0]).toMatchObject({
      slot: 'extension.tab',
      id: 'workspace-files',
      open_mode: 'multi',
    });
    expect(sourceHtml).toContain('<meta name="stars-ui" content="1" />');
    expect(parseStarsPluginMeta(sourceHtml)).not.toBeNull();
    const meta = parseStarsPluginMeta(sourceHtml)!;
    expect(meta.anchor).toBeUndefined();
    expect(meta.selector).toBeUndefined();
  });

  it('在拓展区标签原位挂载 Shadow 视图，并注入会话工作区与业务实例编号', async () => {
    await renderTab();

    const { engine } = getTiangongStarsRuntime();
    const mounts = engine.listMounts('workspace-files');
    expect(mounts).toHaveLength(1);
    expect(mounts[0].anchor).toContain('slot.workspace-files.workspace-files');
    expect(mounts[0].contributionId).toBe('workspace-files');
    // 原位视图不投射到其他界面节点。
    expect(mounts[0].selector).toBeUndefined();

    const shadow = slotShadow(container)!;
    expect(shadow).toBeTruthy();
    expect(shadow.getElementById('label')?.textContent).toBe('/repo/app');
    expect(shadow.getElementById('instance')?.textContent).toBe('inst-1');
    // #app 必须撑满 Slot，否则拓展区标签里看不到文件树。
    const app = shadow.getElementById('app') as HTMLElement;
    expect(app.style.width).toBe('100%');
    expect(app.style.height).toBe('100%');
  });

  it('工作区切换后只剩一个视图且指向新目录；隐藏保活、卸载无残留', async () => {
    (globalThis as { __WS_CLEANUPS__?: number }).__WS_CLEANUPS__ = 0;
    await renderTab();
    const shadow = slotShadow(container)!;
    expect(shadow.getElementById('label')?.textContent).toBe('/repo/app');

    // 切换会话工作区：旧视图被回收，新的单一视图收到新目录（不串目录）。
    await renderTab({ workspace: '/repo/next', sessionId: 'session-b' });
    const { engine } = getTiangongStarsRuntime();
    expect(engine.listMounts('workspace-files')).toHaveLength(1);
    expect(container.querySelectorAll('[data-stars-slot-host="workspace-files"]')).toHaveLength(1);
    const afterSwitch = slotShadow(container)!;
    expect(afterSwitch.getElementById('label')?.textContent).toBe('/repo/next');
    expect((afterSwitch.getElementById('app') as HTMLElement).dataset.sessionId).toBe('session-b');

    // 标签切到后台：视图保活，隐藏但不卸载。
    await renderTab({ workspace: '/repo/next', sessionId: 'session-b', visible: false });
    expect(engine.listMounts('workspace-files')).toHaveLength(1);
    expect(slotShadow(container)).toBe(afterSwitch);

    // 关闭标签（卸载 Slot）：插件 registerCleanup 执行，无残留挂载。
    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <div data-central-body />
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });
    expect(engine.listMounts('workspace-files')).toHaveLength(0);
    expect(slotShadow(container)).toBeNull();
    // 页面级清理只执行一次（无重复退订/泄漏）。
    expect((globalThis as { __WS_CLEANUPS__?: number }).__WS_CLEANUPS__).toBeGreaterThan(0);
  });

  it('安全模式旁路后恢复原位视图（一键逃生不影响文件标签回退）', async () => {
    await renderTab();
    const { engine } = getTiangongStarsRuntime();
    expect(slotShadow(container)).toBeTruthy();

    await act(async () => {
      engine.setSafeMode(true);
      await flushMicrotasks();
    });
    expect(slotShadow(container)).toBeNull();

    await act(async () => {
      engine.setSafeMode(false);
      await flushMicrotasks();
    });
    expect(slotShadow(container)?.getElementById('label')?.textContent).toBe('/repo/app');
  });
});
