import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppTabCommand } from '@/components/TabsContainer';
import type { PluginPopoutKey } from '@/api/tauri';

const mocks = vi.hoisted(() => ({
  returned: new Set<(label: string) => void>(),
  api: {
    pluginInstancesList: vi.fn(),
    pluginInstancesReconcile: vi.fn(() => Promise.resolve(0)),
    pluginInstancesDetach: vi.fn(() => Promise.resolve()),
    pluginInstanceClosed: vi.fn(() => Promise.resolve()),
    pluginInstanceReserve: vi.fn(() => Promise.resolve('01reserved0000000000000000')),
    setWebviewMountedTabs: vi.fn(() => Promise.resolve()),
    pluginPopoutOpen: vi.fn((key: PluginPopoutKey) => Promise.resolve(`pop-${key.instance_id}`)),
    pluginPopoutReturn: vi.fn(async (_label: string) => {}),
    onPluginPopoutReturned: vi.fn(async (handler: (label: string) => void) => {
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
vi.mock('@/components/PluginAppTabContent', () => ({ PluginAppTabContent: () => null }));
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
    expect(container!.textContent).toContain('此 App 正在独立窗口中显示');
    await act(async () => mocks.returned.forEach((notify) => notify('pop-tty-a')));
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeTruthy();
    expect(container!.querySelector('[aria-label="弹出标签页"]')).toBeTruthy();
    expect(mocks.beforeClose).not.toHaveBeenCalled();
    expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
  });
  it('两个实例窗口可独立收回，失败不会把标签当作已收回', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry, { ...terminalEntry, instance_id: 'tty-b' }]);
    useStore.setState({ activeSessionId: 'session-pop-two' });
    await render();
    const select = (id: string) => container!.querySelector<HTMLButtonElement>(`[data-tab-id="${id}"] button`)!;
    const button = (name: string) => container!.querySelector<HTMLButtonElement>(`[aria-label="${name}"]`)!;
    for (const id of ['tty-a', 'tty-b']) {
      await act(async () => select(id).click());
      await act(async () => button('弹出标签页').click());
    }
    mocks.api.pluginPopoutReturn.mockRejectedValueOnce(new Error('页面迁移失败'));
    await act(async () => button('收回标签页').click());
    expect(container!.querySelector('[role="alert"]')?.textContent).toContain('页面迁移失败');
    expect(button('收回标签页')).toBeTruthy();
    await act(async () => button('收回标签页').click());
    expect(mocks.api.pluginPopoutReturn).toHaveBeenLastCalledWith('pop-tty-b');
    await act(async () => select('tty-a').click());
    expect(button('收回标签页')).toBeTruthy();
    expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
  });
  it('独立窗口在打开回执前被关闭时，不留下弹出占位', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-pop-early-close' });
    let resolveOpen!: (label: string) => void;
    mocks.api.pluginPopoutOpen.mockImplementationOnce(() => new Promise((resolve) => { resolveOpen = resolve; }));
    await render();
    const pop = () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!;
    await act(async () => pop().click());
    expect(mocks.api.pluginPopoutOpen).toHaveBeenCalledTimes(1);
    await act(async () => {
      mocks.returned.forEach((notify) => notify('pop-tty-a'));
      resolveOpen('pop-tty-a');
    });
    expect(pop()).toBeTruthy();
    expect(container!.textContent).not.toContain('此 App 正在独立窗口中显示');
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
