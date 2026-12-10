import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  PluginPopoutContext,
  PluginPopoutDragHover,
  PluginPopoutDragTarget,
} from '@/api/tauri';
import { PluginPopout } from '@/components/PluginPopout';

const mocks = vi.hoisted(() => ({
  beforeClose: vi.fn(async (_id: string) => {}),
  api: {
    pluginPopoutContext: vi.fn<() => Promise<PluginPopoutContext>>(),
    onPluginPopoutChanged: vi.fn(),
    onPluginPopoutDragTarget: vi.fn(),
    pluginPopoutActivate: vi.fn(async (_id: string) => {}),
    pluginPopoutReorder: vi.fn(async (_id: string, _index: number) => {}),
    pluginPopoutDragHover: vi.fn(async (): Promise<PluginPopoutDragHover> => ({
      kind: 'desktop',
      target_label: null,
      can_split: true,
    })),
    pluginPopoutDragCancel: vi.fn(async () => {}),
    pluginPopoutDropTab: vi.fn(async () => ({ action: 'split' as const, target_label: 'pop-two' })),
    pluginPopoutClose: vi.fn(async (_label: string, _id?: string) => {}),
    pluginPopoutReturn: vi.fn(async (_label: string, _id?: string) => {}),
    pluginPopoutWindowAction: vi.fn(async (_action: string) => {}),
  },
}));
const api = mocks.api;
vi.mock('@/api/tauri', () => ({ api: mocks.api }));
vi.mock('@/components/PluginSandbox', () => ({ runPluginBeforeClose: mocks.beforeClose }));
vi.mock('@/components/PluginAppTabContent', () => ({
  PluginAppTabContent: ({ tab, workspace }: { tab: { title: string }; workspace?: string | null }) => (
    <div data-workspace={workspace ?? ''}>{tab.title}内容</div>
  ),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (typeof globalThis.PointerEvent === 'undefined') {
  (globalThis as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = MouseEvent;
}

afterEach(() => {
  vi.clearAllMocks();
});

describe('PluginPopout', () => {
  it('移除仅收回当前标签按钮；融合回主窗保留实例，关闭标签/关闭窗口走关闭对应 App 实例逻辑', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const stop = vi.fn();
    const stopDrag = vi.fn();
    let changed: () => void = () => {};
    let dragTarget: (target: PluginPopoutDragTarget) => void = () => {};
    const tabs: PluginPopoutContext['tabs'] = ['浏览器', '终端'].map((title, index) => ({
      title, workspace: '/repo/a', sandbox: index === 0 ? 'webview' : 'shadow',
      key: { plugin_id: `plugin-${index}`, contribution_id: 'app', session_id: 'session', instance_id: `${index}` },
    }));
    api.onPluginPopoutChanged.mockImplementation(async (handler: () => void) => { changed = handler; return stop; });
    api.onPluginPopoutDragTarget.mockImplementation(async (handler: (target: PluginPopoutDragTarget) => void) => {
      dragTarget = handler;
      return stopDrag;
    });
    api.pluginPopoutContext.mockResolvedValue({ tabs, active: '0' });
    try {
      await act(async () => root.render(<PluginPopout label="pop-one" />));
      const header = container.querySelector('header')!;
      const select = (label: string) => header.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
      const [browser, terminal] = [...header.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
      expect(browser.getAttribute('aria-selected')).toBe('true');
      expect(document.title).toBe('浏览器 (+1) — 天工 App');
      expect(header.querySelector('[aria-label="仅收回当前标签"]')).toBeNull();
      const originalPanel = container.querySelector<HTMLElement>('#pop-panel-0')!;
      expect(originalPanel.hidden).toBe(false);
      expect(originalPanel.querySelector('[data-workspace="/repo/a"]')).toBeTruthy();

      // 动态网页标题 & 工作区同步
      const updatedTabs: PluginPopoutContext['tabs'] = [
        { ...tabs[0], title: 'GitHub', workspace: '/repo/b' },
        { ...tabs[1], workspace: '/repo/b' },
      ];
      await act(async () => {
        api.pluginPopoutContext.mockResolvedValue({ tabs: updatedTabs, active: '0' });
        changed();
      });
      expect(browser.textContent).toContain('GitHub');
      expect(document.title).toBe('GitHub (+1) — 天工 App');
      expect(originalPanel.querySelector('[data-workspace="/repo/b"]')).toBeTruthy();

      await act(async () => terminal.click());
      expect(api.pluginPopoutActivate).toHaveBeenCalledWith('1');
      await act(async () => {
        api.pluginPopoutContext.mockResolvedValue({ tabs: updatedTabs, active: '1' });
        changed();
      });
      expect(container.querySelector('#pop-panel-0')).toBe(originalPanel);
      expect(originalPanel.hidden).toBe(true);
      expect(terminal.getAttribute('aria-selected')).toBe('true');
      expect(document.title).toBe('终端 (+1) — 天工 App');

      // 其他窗口拖入悬停高亮
      await act(async () => dragTarget({ active: true, mode: 'merge', title: '文件' }));
      expect(header.textContent).toContain('松手合并「文件」到此窗口');
      await act(async () => dragTarget({ active: false, mode: null, title: null }));
      expect(header.textContent).not.toContain('松手合并');

      // 整窗融合回主窗为纯图标按钮（不保留实例关闭副作用）
      const mergeButton = select('融合回主窗口');
      expect(mergeButton.textContent?.trim()).toBe('');
      await act(async () => mergeButton.click());
      expect(api.pluginPopoutReturn).toHaveBeenLastCalledWith('pop-one');
      expect(api.pluginPopoutClose).not.toHaveBeenCalled();

      // 关闭单个标签 → 执行该实例 beforeClose 并调用 pluginPopoutClose
      await act(async () => select('关闭 终端').click());
      expect(mocks.beforeClose).toHaveBeenCalledWith('1');
      expect(api.pluginPopoutClose).toHaveBeenLastCalledWith('pop-one', '1');

      // 关闭整个窗口 → 执行全部实例 beforeClose 并调用整窗 pluginPopoutClose
      mocks.beforeClose.mockClear();
      await act(async () => select('关闭窗口').click());
      expect(mocks.beforeClose).toHaveBeenCalledWith('0');
      expect(mocks.beforeClose).toHaveBeenCalledWith('1');
      expect(api.pluginPopoutClose).toHaveBeenLastCalledWith('pop-one', undefined);

      await act(async () => select('最小化').click());
      expect(api.pluginPopoutWindowAction).toHaveBeenCalledWith('minimize');
      await act(async () => select('最大化或还原').click());
      expect(api.pluginPopoutWindowAction).toHaveBeenCalledWith('toggle_maximize');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
    expect(stop).toHaveBeenCalledOnce();
    expect(stopDrag).toHaveBeenCalledOnce();
  });

  it('拖动独立窗口标签标题到窗口外触发宿主拆分或合并判定', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    const tabs: PluginPopoutContext['tabs'] = ['浏览器', '终端'].map((title, index) => ({
      title, workspace: null, sandbox: index === 0 ? 'webview' : 'shadow',
      key: { plugin_id: `plugin-${index}`, contribution_id: 'app', session_id: 'session', instance_id: `${index}` },
    }));
    api.onPluginPopoutChanged.mockResolvedValue(() => {});
    api.onPluginPopoutDragTarget.mockResolvedValue(() => {});
    api.pluginPopoutContext.mockResolvedValue({ tabs, active: '0' });
    try {
      await act(async () => root.render(<PluginPopout label="pop-one" />));
      const terminalTab = container.querySelector<HTMLButtonElement>('#pop-tab-1')!;
      await act(async () => {
        terminalTab.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 80, clientY: 16 }));
        window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 80, clientY: 180 }));
        await Promise.resolve();
      });
      expect(api.pluginPopoutDragHover).toHaveBeenCalledWith('1', { sessionId: undefined, title: '终端' });
      expect(container.querySelector('header')?.textContent).toContain('松手拆分为新独立窗口');
      await act(async () => {
        window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 80, clientY: 180 }));
        await Promise.resolve();
      });
      expect(api.pluginPopoutDropTab).toHaveBeenCalledWith('1');
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
