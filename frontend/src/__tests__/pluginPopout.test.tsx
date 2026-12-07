import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { PluginPopoutContext } from '@/api/tauri';
import { PluginPopout } from '@/components/PluginPopout';

const api = vi.hoisted(() => ({
  pluginPopoutContext: vi.fn<() => Promise<PluginPopoutContext>>(),
  onPluginPopoutChanged: vi.fn(),
  pluginPopoutActivate: vi.fn(async (_id: string) => {}),
  pluginPopoutReturn: vi.fn(async (_label: string, _id?: string) => {}),
  pluginPopoutWindowAction: vi.fn(async (_action: string) => {}),
}));
vi.mock('@/api/tauri', () => ({ api }));
vi.mock('@/components/PluginAppTabContent', () => ({
  PluginAppTabContent: ({ tab }: { tab: { title: string } }) => <div>{tab.title}内容</div>,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it('标签与融合操作在同一行，切换时保持已挂载面板，支持单个及整窗收回', async () => {
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const stop = vi.fn();
  let changed: () => void = () => {};
  const tabs: PluginPopoutContext['tabs'] = ['浏览器', '终端'].map((title, index) => ({
    title, workspace: null, sandbox: index === 0 ? 'webview' : 'shadow',
    key: { plugin_id: `plugin-${index}`, contribution_id: 'app', session_id: 'session', instance_id: `${index}` },
  }));
  api.onPluginPopoutChanged.mockImplementation(async (handler: () => void) => { changed = handler; return stop; });
  api.pluginPopoutContext.mockResolvedValue({ tabs, active: '0' });
  try {
    await act(async () => root.render(<PluginPopout label="pop-one" />));
    const header = container.querySelector('header')!;
    const select = (label: string) => header.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`)!;
    const [browser, terminal] = [...header.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(browser.getAttribute('aria-selected')).toBe('true');
    const originalPanel = container.querySelector<HTMLElement>('#pop-panel-0')!;
    expect(originalPanel.hidden).toBe(false);
    await act(async () => terminal.click());
    expect(api.pluginPopoutActivate).toHaveBeenCalledWith('1');
    await act(async () => {
      api.pluginPopoutContext.mockResolvedValue({ tabs, active: '1' });
      changed();
    });
    expect(container.querySelector('#pop-panel-0')).toBe(originalPanel);
    expect(originalPanel.hidden).toBe(true);
    expect(terminal.getAttribute('aria-selected')).toBe('true');
    await act(async () => select('仅收回当前标签').click());
    expect(api.pluginPopoutReturn).toHaveBeenLastCalledWith('pop-one', '1');
    await act(async () => select('融合回主窗口').click());
    expect(api.pluginPopoutReturn).toHaveBeenLastCalledWith('pop-one', undefined);
    await act(async () => select('最大化或还原').click());
    expect(api.pluginPopoutWindowAction).toHaveBeenCalledWith('toggle_maximize');
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
  expect(stop).toHaveBeenCalledOnce();
});
