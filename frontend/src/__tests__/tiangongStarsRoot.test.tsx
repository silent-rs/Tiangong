import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const pluginsChangedListeners = new Set<() => void>();
  return {
    pluginsChangedListeners,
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
          <div data-central-body><main><textarea /></main></div>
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
          <div data-central-body>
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
          <div data-central-body>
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
});
