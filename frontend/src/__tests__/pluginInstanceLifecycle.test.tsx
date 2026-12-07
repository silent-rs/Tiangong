import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppTabCommand } from '@/components/TabsContainer';
import type { PluginPopoutKey, PluginPopoutReturned } from '@/api/tauri';

const mocks = vi.hoisted(() => ({
  returned: new Set<(event: PluginPopoutReturned) => void>(),
  api: {
    pluginInstancesList: vi.fn(),
    pluginInstancesReconcile: vi.fn(() => Promise.resolve(0)),
    pluginInstancesDetach: vi.fn(() => Promise.resolve()),
    pluginInstanceClosed: vi.fn(() => Promise.resolve()),
    pluginInstanceReserve: vi.fn(() => Promise.resolve('01reserved0000000000000000')),
    setWebviewMountedTabs: vi.fn(() => Promise.resolve()),
    pluginPopoutOpen: vi.fn((key: PluginPopoutKey, _workspace: string | null, target?: string) => Promise.resolve(target ?? `pop-${key.instance_id}`)),
    pluginPopoutReturn: vi.fn(async (_label: string, _instanceId?: string) => {}),
    onPluginPopoutReturned: vi.fn(async (handler: (event: PluginPopoutReturned) => void) => {
      mocks.returned.add(handler);
      return () => { mocks.returned.delete(handler); };
    }),
    bridgeCall: vi.fn(() => Promise.resolve('{}')),
    onBridgeEvent: vi.fn(() => Promise.resolve(() => {})),
  },
  beforeClose: vi.fn(() => Promise.resolve()),
}));

vi.mock('@/api/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/tauri')>();
  return { ...actual, api: { ...actual.api, ...mocks.api } };
});
vi.mock('@/components/PluginAppTabContent', () => ({
  PluginAppTabContent: ({ tab, isActive }: { tab: { id: string }; isActive: boolean }) => (
    <div data-content-id={tab.id} hidden={!isActive} />
  ),
}));
vi.mock('@/components/PluginSandbox', () => ({ runPluginBeforeClose: mocks.beforeClose }));

const { TabsContainer } = await import('@/components/TabsContainer');
const { useStore } = await import('@/store/useStore');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
if (!globalThis.CSS?.escape) {
  (globalThis as { CSS?: { escape: (value: string) => string } }).CSS = {
    escape: (value: string) => value.replace(/["\\]/g, '\\$&'),
  };
}
Element.prototype.scrollIntoView ??= () => {};

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

async function render(appCommand: AppTabCommand | null = null) {
  if (!container) {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    root!.render(
      <TabsContainer
        initialTabKind="plugin"
        isVisible
        openRequestVersion={0}
        onClose={() => {}}
        onShowMatrix={() => {}}
        matrix={<div data-testid="app-matrix">启动台内容</div>}
        appCommand={appCommand}
      />,
    );
    await flush();
  });
}

afterEach(() => {
  if (root) act(() => root!.unmount());
  container?.remove();
  container = null;
  root = null;
  vi.clearAllMocks();
});

const terminalEntry = {
  plugin_id: 'terminal',
  contribution_id: 'terminal',
  title: '终端',
  sandbox: 'shadow' as const,
  instance_id: 'tty-a',
  url: '',
  page_title: '',
};

describe('插件实例生命周期（TabsContainer）', () => {
  it('会话挂载后按 listInstances 以同一编号恢复标签，并提交核查', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-a' });
    await render();

    expect(mocks.api.pluginInstancesList).toHaveBeenCalledWith('session-a');
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeTruthy();
    expect(mocks.api.pluginInstancesReconcile).toHaveBeenCalledWith('session-a', [
      { plugin_id: 'terminal', instance_id: 'tty-a' },
    ]);
  });

  it('关闭资源标签：先 beforeClose，移除标签后发出 instanceClosed', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-b' });
    await render();
    await render({
      kind: 'plugin',
      action: 'close-plugin',
      version: 1,
      sessionId: 'session-b',
      app: {
        pluginId: 'terminal',
        contributionId: '',
        title: '',
        sandbox: 'shadow',
        multi: false,
        instanceId: 'tty-a',
      },
    });

    expect(mocks.beforeClose).toHaveBeenCalledWith('tty-a');
    expect(mocks.api.pluginInstanceClosed).toHaveBeenCalledWith('terminal', 'session-b', 'tty-a');
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeNull();
  });

  it('切换会话：离开的会话交宿主隐藏，资源标签不触发 beforeClose 释放', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-c' });
    await render();
    mocks.api.pluginInstancesList.mockResolvedValue([]);
    await act(async () => {
      useStore.setState({ activeSessionId: 'session-d' });
      await flush();
    });

    expect(mocks.api.pluginInstancesDetach).toHaveBeenCalledWith('session-c');
    expect(mocks.beforeClose).not.toHaveBeenCalled();
    expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
  });

  it.each(['shadow', 'iframe', 'webview', 'native'] as const)('%s App 不注册也能弹出，关闭独立窗口回到同一实例', async (sandbox) => {
    mocks.api.pluginInstancesList.mockResolvedValue([{ ...terminalEntry, sandbox }]);
    useStore.setState({ activeSessionId: `session-${sandbox}` });
    await render();
    const pop = container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!;
    await act(async () => pop.click());
    expect(mocks.api.pluginPopoutOpen).toHaveBeenCalledWith({
      plugin_id: 'terminal', contribution_id: 'terminal', session_id: `session-${sandbox}`, instance_id: 'tty-a',
    }, useStore.getState().sessionCwd || useStore.getState().workspaceDir || null);
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeNull();
    expect(container!.querySelector('[data-content-id="tty-a"]')).toBeNull();
    expect(container!.querySelector('[data-testid="app-matrix"]')).toBeTruthy();
    expect(container!.querySelector('[aria-label="收回标签页"]')).toBeNull();
    await act(async () => mocks.returned.forEach((notify) => notify({ label: 'pop-tty-a', instance_ids: ['tty-a'] })));
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeTruthy();
    expect(container!.querySelector('[data-content-id="tty-a"]:not([hidden])')).toBeTruthy();
    expect(container!.querySelector('[data-testid="app-matrix"]')).toBeNull();
    expect(container!.querySelector('[aria-label="弹出标签页"]')).toBeTruthy();
    expect(mocks.beforeClose).not.toHaveBeenCalled();
    expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
  });
  it('多个弹出窗口独立收回，原标签顺序不变', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([
      terminalEntry,
      { ...terminalEntry, instance_id: 'tty-b' },
    ]);
    useStore.setState({ activeSessionId: 'session-pop-two' });
    await render();
    const tabIds = () => Array.from(container!.querySelectorAll<HTMLElement>('[data-tab-id]'))
      .map((tab) => tab.dataset.tabId);
    const pop = () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!;
    await act(async () => container!.querySelector<HTMLButtonElement>('[data-tab-id="tty-a"] button')!.click());
    await act(async () => pop().click());
    expect(tabIds()).toEqual(['tty-b']);
    expect(container!.querySelector('[data-content-id="tty-b"]:not([hidden])')).toBeTruthy();
    await act(async () => pop().click());
    expect(tabIds()).toEqual([]);
    expect(mocks.api.pluginPopoutOpen.mock.calls.map(([key]) => key.instance_id)).toEqual(['tty-a', 'tty-b']);
    await act(async () => mocks.returned.forEach((notify) => notify({ label: 'pop-tty-b', instance_ids: ['tty-b'] })));
    expect(tabIds()).toEqual(['tty-b']);
    await act(async () => mocks.returned.forEach((notify) => notify({ label: 'pop-tty-a', instance_ids: ['tty-a'] })));
    expect(tabIds()).toEqual(['tty-a', 'tty-b']);
    expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
  });
  it('将不同插件加入同一独立窗口，单收回不影响其余标签', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([
      terminalEntry,
      { ...terminalEntry, plugin_id: 'editor', contribution_id: 'file', title: '编辑器', instance_id: 'editor-a' },
    ]);
    useStore.setState({ activeSessionId: 'session-pop-group' });
    await render();
    const tab = (id: string) => container!.querySelector<HTMLElement>(`[data-tab-id="${id}"]`);
    await act(async () => tab('tty-a')!.querySelector<HTMLButtonElement>('button')!.click());
    await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!.click());
    await act(async () => tab('editor-a')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })));
    const join = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((item) => item.textContent?.includes('加入独立窗口'))!;
    expect(join.textContent).toContain('终端');
    await act(async () => join.click());
    expect(mocks.api.pluginPopoutOpen).toHaveBeenLastCalledWith(expect.objectContaining({
      instance_id: 'editor-a', plugin_id: 'editor',
    }), null, 'pop-tty-a');
    expect(tab('editor-a')).toBeNull();
    expect(tab('tty-a')).toBeNull();
    await act(async () => mocks.returned.forEach((notify) => notify({ label: 'pop-tty-a', instance_ids: ['editor-a'] })));
    expect(tab('editor-a')).toBeTruthy();
    expect(tab('tty-a')).toBeNull();
    expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
  });
  it('重新打开已弹出的 App 聚焦独立窗口，不在主窗重复显示', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-pop-focus' });
    await render();
    await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!.click());
    await render({
      kind: 'plugin', action: 'open-plugin', version: 1, sessionId: 'session-pop-focus',
      app: { pluginId: 'terminal', contributionId: 'terminal', title: '终端', sandbox: 'shadow', multi: false },
    });
    expect(mocks.api.pluginPopoutOpen).toHaveBeenCalledTimes(2);
    expect(mocks.api.pluginPopoutOpen.mock.calls[1][0].instance_id).toBe('tty-a');
    expect(mocks.api.pluginInstanceReserve).not.toHaveBeenCalled();
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeNull();
  });
  it('弹出失败时保留原标签和内容', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-pop-failed' });
    mocks.api.pluginPopoutOpen.mockRejectedValueOnce(new Error('创建窗口失败'));
    await render();
    await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!.click());
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain('创建窗口失败');
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeTruthy();
    expect(container!.querySelector('[data-content-id="tty-a"]:not([hidden])')).toBeTruthy();
  });
  it('独立窗口在打开回执前被关闭时，原标签仍可见', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-pop-early-close' });
    let resolveOpen!: (label: string) => void;
    mocks.api.pluginPopoutOpen.mockImplementationOnce(() => new Promise((resolve) => { resolveOpen = resolve; }));
    await render();
    const pop = () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!;
    await act(async () => pop().click());
    expect(mocks.api.pluginPopoutOpen).toHaveBeenCalledTimes(1);
    await act(async () => {
      mocks.returned.forEach((notify) => notify({ label: 'pop-tty-a', instance_ids: ['tty-a'] }));
      resolveOpen('pop-tty-a');
    });
    expect(pop()).toBeTruthy();
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeTruthy();
    expect(container!.querySelector('[data-content-id="tty-a"]:not([hidden])')).toBeTruthy();
    expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
  });
  it('新建插件实例使用宿主预留的 scru128 编号', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([]);
    useStore.setState({ activeSessionId: 'session-e' });
    await render();
    await render({
      kind: 'plugin',
      action: 'open-plugin',
      version: 2,
      sessionId: 'session-e',
      app: {
        pluginId: 'pomodoro',
        contributionId: 'timer',
        title: '番茄钟',
        sandbox: 'shadow',
        multi: true,
      },
    });

    expect(mocks.api.pluginInstanceReserve).toHaveBeenCalled();
    expect(container!.querySelector('[data-tab-id="01reserved0000000000000000"]')).toBeTruthy();
  });
});
