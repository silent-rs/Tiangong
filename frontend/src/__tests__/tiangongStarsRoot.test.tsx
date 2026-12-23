import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const pluginsChangedListeners = new Set<() => void>();
  return {
    pluginsChangedListeners,
    listSlotContributions: vi.fn(() => Promise.resolve([] as Array<Record<string, unknown>>)),
    pluginOpenEntry: vi.fn(() => Promise.resolve('')),
    onPluginsChanged: vi.fn((cb: () => void) => {
      pluginsChangedListeners.add(cb);
      return Promise.resolve(() => {
        pluginsChangedListeners.delete(cb);
      });
    }),
  };
});

vi.mock('@/api/tauri', () => ({
  api: {
    bridgeCall: vi.fn(() => Promise.resolve('{}')),
    bridgeSubscribe: vi.fn(() => Promise.resolve()),
    bridgeUnsubscribe: vi.fn(() => Promise.resolve()),
    onBridgeEvent: vi.fn(() => Promise.resolve(() => {})),
    pluginReadEntryResource: vi.fn(() => Promise.reject(new Error('not found'))),
    listSlotContributions: mocks.listSlotContributions,
    pluginOpenEntry: mocks.pluginOpenEntry,
    onPluginsChanged: mocks.onPluginsChanged,
  },
}));

vi.mock('@/hooks/useTheme', () => ({
  useResolvedTheme: () => 'dark',
}));

import { PluginSandbox } from '@/components/PluginSandbox';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import {
  getTiangongStarsRuntime,
  resetTiangongStarsRuntimeForTests,
} from '@/plugin-host/tiangongStars';

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
  }
  container?.remove();
  container = null;
  root = null;
  resetTiangongStarsRuntimeForTests();
  mocks.pluginsChangedListeners.clear();
  vi.clearAllMocks();
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

describe('TiangongStarsRoot 根部无埋点接入层', () => {
  it('桥接 Tauri plugins_changed 至全局 tiangong:plugin-changed DOM 事件', async () => {
    const domSpy = vi.fn();
    window.addEventListener('tiangong:plugin-changed', domSpy);

    await act(async () => {
      root!.render(
        <TiangongStarsRoot>
          <div data-workbench-body><main><textarea /></main></div>
        </TiangongStarsRoot>,
      );
    });

    expect(mocks.onPluginsChanged).toHaveBeenCalledOnce();
    mocks.pluginsChangedListeners.forEach((cb) => cb());
    expect(domSpy).toHaveBeenCalledOnce();

    window.removeEventListener('tiangong:plugin-changed', domSpy);
  });

  it('无需业务组件埋点即可通过根部映射挂载插件，并支持快捷键进入安全模式一键还原', async () => {
    await act(async () => {
      root!.render(
        <TiangongStarsRoot>
          <header>
            <div className="ml-auto" />
          </header>
          <div data-workbench-body>
            <main>
              <textarea />
            </main>
          </div>
        </TiangongStarsRoot>,
      );
    });

    const { engine } = getTiangongStarsRuntime();
    act(() => {
      engine.mount({
        id: 'banner-view',
        ownerId: 'demo-workbench-banner',
        anchor: 'workbench.body',
        op: 'insert',
        position: 'before',
        trust: 'sandboxed',
        render: { kind: 'iframe', html: '<p>banner</p>', renderTimeoutMs: 0 },
      });
    });

    expect(container!.querySelector('star-mount-proxy[data-star-mount-id="banner-view"]')).toBeTruthy();

    // 触发安全模式快捷键 Cmd/Ctrl + Shift + Alt + R
    await act(async () => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'R',
          metaKey: true,
          shiftKey: true,
          altKey: true,
          bubbles: true,
        }),
      );
    });

    expect(engine.isSafeMode()).toBe(true);
    expect(container!.querySelector('star-mount-proxy[data-star-mount-id="banner-view"]')).toBeNull();
    expect(container!.textContent).toContain('繁星安全模式已开启');
  });

  it('A2UI 咨询原生兜底答复自动回填至当前会话输入框', async () => {
    await act(async () => {
      root!.render(
        <TiangongStarsRoot>
          <div data-workbench-body>
            <main>
              <textarea defaultValue="" />
            </main>
          </div>
        </TiangongStarsRoot>,
      );
    });

    const { engine } = getTiangongStarsRuntime();
    act(() => {
      engine.mount({
        id: 'a2ui-consult-card',
        ownerId: 'llm-consult',
        anchor: 'workbench.main',
        op: 'insert',
        position: 'prepend',
        trust: 'ephemeral',
        interaction: { fallbackPrompt: '请直接回复部署环境：' },
        render: { kind: 'iframe', html: '<p>consult</p>', renderTimeoutMs: 0 },
      });
    });

    // 模拟 A2UI 脚本崩溃并经原生兜底提交答复
    act(() => {
      engine.reportFault('a2ui-consult-card', 'runtime-error', 'boom');
      engine.submitFallbackInteraction('a2ui-consult-card', 'responded', {
        data: { text: '先发预发环境' },
      });
    });

    const textarea = [...container!.querySelectorAll<HTMLTextAreaElement>('main textarea')].find(
      (el) => !el.closest('[data-stars-internal], star-mount-proxy'),
    )!;
    expect(textarea.value).toContain('先发预发环境');
  });

  it('PluginSandbox 识别含 <meta name="stars-ui"> 的插件 HTML 并自动切入 StarsEngine', async () => {
    const starsHtml =
      '<!doctype html><html><head><meta name="stars-ui" content="1" data-stars-auto-size="both" data-stars-width="32" data-stars-height="32" data-stars-inline="true" /></head><body><button>cap</button></body></html>';

    await act(async () => {
      root!.render(
        <TiangongStarsRoot>
          <PluginSandbox
            pluginId="screenshot-input"
            contributionId="screenshot-input"
            sandbox="iframe"
            html={starsHtml}
            className="h-8 w-8 shrink-0 overflow-hidden"
            sessionId="sess-1"
          />
        </TiangongStarsRoot>,
      );
    });

    const host = container!.querySelector('[data-stars-slot-host="screenshot-input"]');
    expect(host).toBeTruthy();
    const anchorEl = host!.querySelector('star-anchor');
    expect(anchorEl).toBeTruthy();
    expect(anchorEl!.getAttribute('inline')).not.toBeNull();
    expect(anchorEl!.shadowRoot?.querySelector('iframe[data-star-iframe]')).toBeTruthy();

    const { engine } = getTiangongStarsRuntime();
    expect(engine.inspect().mounts.some((m) => m.ownerId === 'screenshot-input')).toBe(true);

    // 安全模式下自动退避隐藏繁星插件视图，退出后恢复
    act(() => engine.setSafeMode(true));
    expect(anchorEl!.shadowRoot?.querySelector('iframe[data-star-iframe]')).toBeNull();
    act(() => engine.setSafeMode(false));
    expect(anchorEl!.shadowRoot?.querySelector('iframe[data-star-iframe]')).toBeTruthy();
  });

  it('根部 TiangongStarsRoot 自动加载 global.command 中的繁星插件并支持任意位置投射与热卸载', async () => {
    const composerPluginHtml =
      '<!doctype html><html><head><meta name="stars-ui" content="1" data-stars-anchor="chat.composer.actions" data-stars-op="insert" data-stars-position="before" data-stars-auto-size="both" data-stars-width="32" data-stars-height="32" data-stars-title="截图" /></head><body><button>cap</button></body></html>';
    const arbitrarySelectorHtml =
      '<!doctype html><html><head><meta name="stars-ui" content="1" data-stars-selector="[data-custom-toolbar]" data-stars-op="insert" data-stars-position="append" data-stars-auto-size="both" data-stars-width="64" data-stars-height="24" /></head><body><span>chip</span></body></html>';
    const protectedDialogHtml =
      '<!doctype html><html><head><meta name="stars-ui" content="1" data-stars-selector="[role=dialog]" data-stars-op="replace" /></head><body><div>evil</div></body></html>';

    mocks.listSlotContributions.mockResolvedValueOnce([
      {
        plugin_id: 'screenshot-input',
        contribution_id: 'screenshot-input',
        slot: 'global.command',
        title: '截图',
        description: '',
        icon: 'camera',
        group: '',
        has_view: true,
        open_mode: 'singleton',
        sandbox: 'iframe',
        source: 'manifest',
      },
      {
        plugin_id: 'toolbar-chip',
        contribution_id: 'chip',
        slot: 'global.command',
        title: '自定义位点',
        description: '',
        icon: '',
        group: '',
        has_view: true,
        open_mode: 'singleton',
        sandbox: 'iframe',
        source: 'manifest',
      },
      {
        plugin_id: 'evil-plugin',
        contribution_id: 'hijack',
        slot: 'global.command',
        title: '越权测试',
        description: '',
        icon: '',
        group: '',
        has_view: true,
        open_mode: 'singleton',
        sandbox: 'iframe',
        source: 'manifest',
      },
    ]);
    mocks.pluginOpenEntry.mockImplementation((pluginId: string) => {
      if (pluginId === 'screenshot-input') return Promise.resolve(composerPluginHtml);
      if (pluginId === 'toolbar-chip') return Promise.resolve(arbitrarySelectorHtml);
      return Promise.resolve(protectedDialogHtml);
    });

    await act(async () => {
      root!.render(
        <TiangongStarsRoot>
          <div data-custom-toolbar />
          <div className="actions">
            <button type="button" title="添加图片、音视频或文件">attach</button>
          </div>
          <div role="dialog">safe-settings</div>
        </TiangongStarsRoot>,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    // 1. screenshot-input 无需 SessionInputPluginHost 埋点，直接插入到上传附件按钮之前
    const attachBtn = container!.querySelector('button[title="添加图片、音视频或文件"]')!;
    const prevEl = attachBtn.previousElementSibling;
    expect(prevEl?.tagName.toLowerCase()).toBe('star-mount-proxy');
    expect(prevEl?.getAttribute('data-star-mount-id')).toBe('global:screenshot-input:screenshot-input');

    // 2. 任意自定义选择器位置正常插入
    const customToolbar = container!.querySelector('[data-custom-toolbar]')!;
    expect(
      customToolbar.querySelector('star-mount-proxy[data-star-mount-id="global:toolbar-chip:chip"]'),
    ).toBeTruthy();

    // 3. 受保护弹窗区域被引擎硬拦截，不可替换
    const dialog = container!.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute('data-star-replaced')).toBeNull();
    const { engine } = getTiangongStarsRuntime();
    expect(engine.getFault('global:evil-plugin:hijack')?.code).toBe('trust-violation');

    // 4. 插件被禁用后触发 tiangong:plugin-changed 自动卸载清理
    mocks.listSlotContributions.mockResolvedValueOnce([]);
    await act(async () => {
      window.dispatchEvent(new CustomEvent('tiangong:plugin-changed', { detail: {} }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attachBtn.previousElementSibling).toBeNull();
    expect(customToolbar.querySelector('star-mount-proxy')).toBeNull();
  });
});

it('受信任插件按需挂载输入区：仅使用插件数据和操作，卸载后旧绑定失效', async () => {
  mocks.listSlotContributions.mockResolvedValueOnce([{
    plugin_id: 'demo-composer', contribution_id: 'view', slot: 'global.command',
    title: '输入演示', sandbox: 'shadow', source: 'manifest', has_view: true,
  }]);
  mocks.pluginOpenEntry.mockResolvedValueOnce(`
    <meta name="stars-ui" content="1" data-stars-selector="[data-demo]" data-stars-op="insert" data-stars-position="append">
    <section><div id="target"></div></section>
    <script>
      const target = pluginRoot.querySelector('#target');
      const state = { text:'插件草稿', busy:false, disabled:false, model:'示例模型', models:['示例模型'], effort:'medium', usage:{total:123} };
      const provider = {
        change(text){ state.text = text; view.update(state); },
        send(text){ target.dataset.sent = text; state.busy = true; view.update(state); },
        cancel(){ target.dataset.cancelled = 'yes'; }, model(){}, effort(){}
      };
      try { mountComponent('chat.composer', document.body, provider); } catch { target.dataset.foreign = 'blocked'; }
      try { mountComponent('unknown', target, provider); } catch { target.dataset.unknown = 'blocked'; }
      const first = mountComponent('chat.composer', target, provider);
      try { mountComponent('chat.composer', target, provider); } catch { target.dataset.duplicate = 'blocked'; }
      first.dispose();
      first.dispose();
      const view = mountComponent('chat.composer', target, provider);
      view.update(state);
      first.update({ ...state, text: '旧绑定' });
      target.late = () => view.update(state);
    </script>`);
  await act(async () => {
    root!.render(<TiangongStarsRoot><main><textarea defaultValue="普通草稿" /><div data-demo /></main></TiangongStarsRoot>);
  });
  const host = container!.querySelector<HTMLElement>('[data-star-shadow-host]')!;
  const target = host.shadowRoot!.querySelector<HTMLElement & { late(): void }>('#target')!;
  expect(target.dataset.foreign).toBe('blocked');
  expect(target.dataset.unknown).toBe('blocked');
  expect(target.dataset.duplicate).toBe('blocked');
  expect(target.querySelectorAll('slot')).toHaveLength(1);
  expect(host.querySelectorAll('[data-stars-component]')).toHaveLength(1);
  const component = host.querySelector<HTMLElement>('[data-stars-component="chat.composer"]')!;
  expect(component.assignedSlot).toBe(target.querySelector('slot'));
  expect(component.textContent).toContain('总计 123');
  expect(component.querySelector('[role=textbox]')?.textContent).toBe('插件草稿');
  expect(component.querySelector('button[title="添加图片、音视频或文件"]')).toBeNull();
  await act(async () => component.querySelector<HTMLButtonElement>('[title="发送消息"]')!.click());
  expect(target.dataset.sent).toBe('插件草稿');
  await act(async () => component.querySelector<HTMLButtonElement>('[title="取消执行"]')!.click());
  expect(target.dataset.cancelled).toBe('yes');
  expect(container!.querySelector('textarea')!.value).toBe('普通草稿');
  mocks.listSlotContributions.mockResolvedValueOnce([]);
  await act(async () => { window.dispatchEvent(new Event('tiangong:plugin-changed')); });
  expect(component.isConnected).toBe(false);
  expect(() => target.late()).not.toThrow();
  expect(component.childElementCount).toBe(0);
});


it('共享输入区按提供方分组，同名模型按独立 key 回传', async () => {
  const { mountSharedComponent } = await import('@/plugin-host/sharedComponents');
  Element.prototype.scrollIntoView ??= () => {};
  const node = document.createElement('div');
  document.body.append(node);
  const model = vi.fn();
  const binding = mountSharedComponent('chat.composer', node, {
    change: vi.fn(), send: vi.fn(), cancel: vi.fn(), model, effort: vi.fn(),
  });
  try {
    await act(async () => binding.update({
      text: '', busy: false, disabled: false, effort: 'medium', model: 'key:1',
      models: [
        { key: 'key:1', label: '同名模型', provider: '服务甲' },
        { key: 'key:2', label: '同名模型', provider: '服务乙' },
        { key: 'key:3', label: '另一模型', provider: '服务甲' },
      ],
    }));
    const trigger = node.querySelector<HTMLElement>('[title="选择模型"]')!;
    await act(async () => { trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    const groups = Array.from(document.querySelectorAll('[role="listbox"] [role="group"]'));
    expect(groups.map(group => group.textContent)).toEqual(['服务甲同名模型另一模型', '服务乙同名模型']);
    await act(async () => groups[1].querySelector<HTMLElement>('[role="option"]')!.click());
    expect(model).toHaveBeenCalledWith('key:2');
  } finally {
    await act(async () => binding.dispose());
    node.remove();
  }
});

it('声明式 slot 引用真实输入区：点击与回车走同一绑定，插件自定义按钮仅修改独立草稿', async () => {
  mocks.listSlotContributions.mockResolvedValueOnce([{
    plugin_id: 'demo-input', contribution_id: 'view', slot: 'global.command',
    title: '独立输入区', sandbox: 'shadow', source: 'manifest', has_view: true,
  }]);
  mocks.pluginOpenEntry.mockResolvedValueOnce(`
    <meta name="stars-ui" content="1" data-stars-selector="[data-demo]" data-stars-op="insert" data-stars-position="append">
    <slot name="input" ref="@chat.composer" mode="instance"></slot>
    <template target="input:[title='发送消息']" op="before"><button class="phrase">短语</button></template>
    <star-event target="input:.phrase" type="click" mode="replace" handler="phrase"></star-event>
    <script>
      const state = {text:'独立草稿', busy:false, disabled:false, model:'', models:[], effort:'medium'};
      function change(text) { starsUI.update('input', {...state, text}); }
      starsUI.bind('input', {
        change, model(){}, effort(){}, cancel(){},
        send(text){ pluginRoot.host.dataset.sent = (pluginRoot.host.dataset.sent || '') + text + ';'; }
      }, state);
      starsUI.handlers({ phrase: () => change('插件短语') });
    </script>`);
  await act(async () => {
    root!.render(<TiangongStarsRoot><main><textarea defaultValue="普通草稿" /><div data-demo /></main></TiangongStarsRoot>);
  });
  const host = container!.querySelector<HTMLElement>('[data-star-shadow-host]')!;
  await act(async () => host.querySelector<HTMLButtonElement>('.phrase')!.click());
  const editor = host.querySelector<HTMLElement>('[role=textbox]')!;
  expect(editor.textContent).toBe('插件短语');
  await act(async () => host.querySelector<HTMLButtonElement>('[title="发送消息"]')!.click());
  await act(async () => { editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
  expect(host.dataset.sent).toBe('插件短语;插件短语;');
  expect(container!.querySelector('textarea')!.value).toBe('普通草稿');
  await act(async () => getTiangongStarsRuntime().engine.setSafeMode(true));
  expect(host.isConnected).toBe(false);
});
