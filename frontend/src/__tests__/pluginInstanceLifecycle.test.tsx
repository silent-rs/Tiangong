import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppTabCommand } from '@/components/TabsContainer';
import { bindTabPresentation, tabPresentationKey } from '@/components/tabPresentation';
import type {
  PluginPopoutClosed,
  PluginPopoutDragHover,
  PluginPopoutKey,
  PluginPopoutMoved,
  PluginPopoutOpenOptions,
  PluginPopoutReturned,
} from '@/api/tauri';

const mocks = vi.hoisted(() => {
  let activePopouts = new Map<string, string>();
  const returned = new Set<(event: PluginPopoutReturned) => void>();
  const closed = new Set<(event: PluginPopoutClosed) => void>();
  const moved = new Set<(event: PluginPopoutMoved) => void>();
  return {
    returned,
    closed,
    moved,
    resetPopouts() {
      activePopouts = new Map();
    },
    api: {
      pluginInstancesList: vi.fn(),
      pluginInstancesReconcile: vi.fn(() => Promise.resolve(0)),
      pluginInstancesDetach: vi.fn(() => Promise.resolve()),
      pluginInstanceClosed: vi.fn(() => Promise.resolve()),
      pluginInstanceReserve: vi.fn(() => Promise.resolve('01reserved0000000000000000')),
      setWebviewMountedTabs: vi.fn(() => Promise.resolve()),
      pluginPopoutOpen: vi.fn((
        key: PluginPopoutKey,
        _workspace: string | null,
        options?: PluginPopoutOpenOptions,
      ) => {
        const existing = activePopouts.get(key.instance_id);
        if (existing) return Promise.resolve(existing);
        const label = options?.target
          ?? (!options?.newWindow ? [...activePopouts.values()].at(-1) : undefined)
          ?? `pop-${key.instance_id}`;
        activePopouts.set(key.instance_id, label);
        return Promise.resolve(label);
      }),
      pluginPopoutDropFromMain: vi.fn((
        key: PluginPopoutKey,
        _workspace: string | null,
        _title?: string,
      ) => {
        const label = `pop-split-${key.instance_id}`;
        activePopouts.set(key.instance_id, label);
        return Promise.resolve<string | null>(label);
      }),
      pluginPopoutDragHover: vi.fn(async (): Promise<PluginPopoutDragHover> => ({
        kind: 'desktop',
        target_label: null,
        can_split: true,
      })),
      pluginPopoutDragCancel: vi.fn(async () => {}),
      pluginPopoutSyncWorkspace: vi.fn(async () => {}),
      pluginPopoutReturn: vi.fn(async (label: string, instanceId?: string) => {
        for (const [id, win] of [...activePopouts.entries()]) {
          if (win === label && (!instanceId || id === instanceId)) activePopouts.delete(id);
        }
      }),
      onPluginPopoutReturned: vi.fn(async (handler: (event: PluginPopoutReturned) => void) => {
        returned.add(handler);
        return () => { returned.delete(handler); };
      }),
      onPluginPopoutClosed: vi.fn(async (handler: (event: PluginPopoutClosed) => void) => {
        closed.add(handler);
        return () => { closed.delete(handler); };
      }),
      onPluginPopoutMoved: vi.fn(async (handler: (event: PluginPopoutMoved) => void) => {
        moved.add(handler);
        return () => { moved.delete(handler); };
      }),
      bridgeCall: vi.fn(() => Promise.resolve('{}')),
      onBridgeEvent: vi.fn(() => Promise.resolve(() => {})),
    },
    beforeClose: vi.fn(() => Promise.resolve()),
  };
});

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
if (typeof globalThis.PointerEvent === 'undefined') {
  (globalThis as unknown as { PointerEvent: typeof MouseEvent }).PointerEvent = MouseEvent;
}

let container: HTMLDivElement | null = null;
let root: Root | null = null;

async function flush() {
  for (let index = 0; index < 30; index += 1) await Promise.resolve();
}

async function render(
  appCommand: AppTabCommand | null = null,
  onFocusReturnedTab?: () => void,
  extra?: {
    appCommands?: AppTabCommand[];
    onAppCommandsConsumed?: (upToVersion: number) => void;
  },
) {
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
        onFocusReturnedTab={onFocusReturnedTab}
        matrix={<div data-testid="app-matrix">启动台内容</div>}
        appCommand={appCommand}
        appCommands={extra?.appCommands}
        onAppCommandsConsumed={extra?.onAppCommandsConsumed}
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
  mocks.resetPopouts();
  useStore.setState({ sessionCwd: '', workspaceDir: '' });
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

  it('顶部呈现操作只交给当前 Tab，切到其他 Tab 不沿用旧动作', async () => {
    const secondEntry = { ...terminalEntry, instance_id: 'tty-b', title: '另一个终端' };
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry, secondEntry]);
    useStore.setState({ activeSessionId: 'session-present' });
    const first = vi.fn(async () => {});
    const second = vi.fn(async () => {});
    const bindingA = bindTabPresentation(tabPresentationKey('terminal', 'terminal', 'session-present', 'tty-a'), first);
    const bindingB = bindTabPresentation(tabPresentationKey('terminal', 'terminal', 'session-present', 'tty-b'), second);
    const wrongSession = vi.fn(async () => {});
    const wrongPlugin = vi.fn(async () => {});
    const unrelatedSession = bindTabPresentation(tabPresentationKey('terminal', 'terminal', 'other-session', 'tty-a'), wrongSession);
    const unrelatedPlugin = bindTabPresentation(tabPresentationKey('another-plugin', 'terminal', 'session-present', 'tty-a'), wrongPlugin);
    try {
      await render();
      const selectTab = (id: string) => container!.querySelector<HTMLButtonElement>(`[data-tab-id="${id}"] button`)!;
      const pop = () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!;
      await act(async () => selectTab('tty-a').click());
      await act(async () => pop().click());
      expect(first).toHaveBeenCalledWith('window');
      expect(second).not.toHaveBeenCalled();
      await act(async () => selectTab('tty-b').click());
      await act(async () => pop().click());
      expect(second).toHaveBeenCalledWith('window');
      expect(first).toHaveBeenCalledTimes(1);
      expect(wrongSession).not.toHaveBeenCalled();
      expect(wrongPlugin).not.toHaveBeenCalled();
      expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
    } finally {
      act(() => {
        bindingA.dispose();
        bindingB.dispose();
        unrelatedSession.dispose();
        unrelatedPlugin.dispose();
      });
    }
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
    }, null, { title: '终端' });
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

  it('已有独立窗口时再次弹出默认并入同一窗口，单收回不影响其余标签且原顺序不变', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([
      terminalEntry,
      { ...terminalEntry, instance_id: 'tty-b' },
    ]);
    useStore.setState({ activeSessionId: 'session-pop-reuse' });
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
    // 两个标签共享同一个独立窗口 pop-tty-a
    await act(async () => mocks.returned.forEach((notify) => notify({ label: 'pop-tty-a', instance_ids: ['tty-b'] })));
    expect(tabIds()).toEqual(['tty-b']);
    await act(async () => mocks.returned.forEach((notify) => notify({ label: 'pop-tty-a', instance_ids: ['tty-a'] })));
    expect(tabIds()).toEqual(['tty-a', 'tty-b']);
    expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
  });

  it('右键已有弹窗时直接并入原独立窗口，且跨窗拆分事件更新归属后再收回仍生效', async () => {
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
      .find((item) => item.textContent?.includes('弹出到已有独立窗口'))!;
    expect(join.textContent).toContain('终端');
    await act(async () => join.click());
    expect(mocks.api.pluginPopoutOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ instance_id: 'editor-a', plugin_id: 'editor' }),
      null,
      { title: '编辑器' },
    );
    expect(tab('editor-a')).toBeNull();
    // 模拟在独立窗中把 editor-a 拖动拆分到了新窗口 pop-split-editor
    await act(async () => {
      mocks.moved.forEach((notify) => notify({
        instance_id: 'editor-a',
        from_label: 'pop-tty-a',
        to_label: 'pop-split-editor',
      }));
    });
    const onFocusReturnedTab = vi.fn();
    await render(null, onFocusReturnedTab);
    await act(async () => {
      mocks.returned.forEach((notify) => notify({
        label: 'pop-split-editor',
        instance_ids: ['editor-a'],
        focus: true,
      }));
    });
    expect(tab('editor-a')).toBeTruthy();
    expect(tab('tty-a')).toBeNull();
    expect(onFocusReturnedTab).toHaveBeenCalledOnce();
    expect(mocks.api.pluginInstanceClosed).not.toHaveBeenCalled();
  });

  it('拖动主窗标签标题出标签栏后走宿主落点判定（拆分或合并）', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-drag-main', sessionCwd: '/repo/demo' });
    await render();
    const tabButton = container!.querySelector<HTMLButtonElement>('[data-tab-id="tty-a"] button')!;
    await act(async () => {
      tabButton.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: 50, clientY: 12 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: 50, clientY: 160 }));
      await flush();
    });
    expect(mocks.api.pluginPopoutDragHover).toHaveBeenCalledWith('tty-a', {
      sessionId: 'session-drag-main',
      title: '终端',
    });
    await act(async () => {
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: 50, clientY: 160 }));
      await flush();
    });
    expect(mocks.api.pluginPopoutDropFromMain).toHaveBeenCalledWith(
      expect.objectContaining({ instance_id: 'tty-a', session_id: 'session-drag-main' }),
      '/repo/demo',
      '终端',
    );
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeNull();
  });

  it('关闭独立窗口或其标签时从主窗移除对应实例，不退回主窗标签栏', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([
      terminalEntry,
      { ...terminalEntry, instance_id: 'tty-b' },
    ]);
    useStore.setState({ activeSessionId: 'session-pop-close' });
    await render();
    await act(async () => container!.querySelector<HTMLButtonElement>('[data-tab-id="tty-a"] button')!.click());
    await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!.click());
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeNull();
    expect(container!.querySelector('[data-tab-id="tty-b"]')).toBeTruthy();

    await act(async () => {
      mocks.closed.forEach((notify) => notify({ label: 'pop-tty-a', instance_ids: ['tty-a'] }));
      await flush();
    });
    // 关闭独立窗口后，tty-a 不再回到主窗标签栏，仅保留未关闭的 tty-b
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeNull();
    expect(container!.querySelector('[data-content-id="tty-a"]')).toBeNull();
    expect(container!.querySelector('[data-tab-id="tty-b"]')).toBeTruthy();
  });

  it('会话工作区目录变化时实时同步给当前会话的独立窗口', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-ws-sync', sessionCwd: '/repo/v1' });
    await render();
    await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!.click());
    mocks.api.pluginPopoutSyncWorkspace.mockClear();
    await act(async () => {
      useStore.setState({ sessionCwd: '/repo/v2' });
      await flush();
    });
    expect(mocks.api.pluginPopoutSyncWorkspace).toHaveBeenCalledWith('session-ws-sync', '/repo/v2');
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

  it('队列并发下发多个 open-plugin 命令时逐条建立全部标签不覆盖丢失', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([]);
    useStore.setState({ activeSessionId: 'session-batch' });
    const consumed = vi.fn();
    await render(null, undefined, {
      appCommands: [
        {
          kind: 'plugin',
          action: 'open-plugin',
          version: 1,
          sessionId: 'session-batch',
          app: {
            pluginId: 'terminal',
            contributionId: 'terminal',
            title: '终端',
            sandbox: 'shadow',
            multi: true,
            instanceId: 'tty-batch-1',
            instanceResources: true,
            background: true,
          },
        },
        {
          kind: 'plugin',
          action: 'open-plugin',
          version: 2,
          sessionId: 'session-batch',
          app: {
            pluginId: 'terminal',
            contributionId: 'terminal',
            title: '终端',
            sandbox: 'shadow',
            multi: true,
            instanceId: 'tty-batch-2',
            instanceResources: true,
            background: true,
          },
        },
      ],
      onAppCommandsConsumed: consumed,
    });

    expect(container!.querySelector('[data-tab-id="tty-batch-1"]')).toBeTruthy();
    expect(container!.querySelector('[data-tab-id="tty-batch-2"]')).toBeTruthy();
    expect(consumed).toHaveBeenCalledWith(2);
  });

  it('工具静默拉起（background=true）已弹出的实例不抢占独立窗口焦点', async () => {
    mocks.api.pluginInstancesList.mockResolvedValue([terminalEntry]);
    useStore.setState({ activeSessionId: 'session-pop-bg' });
    await render();
    await act(async () => container!.querySelector<HTMLButtonElement>('[aria-label="弹出标签页"]')!.click());
    expect(mocks.api.pluginPopoutOpen).toHaveBeenCalledTimes(1);

    await render({
      kind: 'plugin',
      action: 'open-plugin',
      version: 1,
      sessionId: 'session-pop-bg',
      app: {
        pluginId: 'terminal',
        contributionId: 'terminal',
        title: '终端',
        sandbox: 'shadow',
        multi: true,
        instanceId: 'tty-a',
        instanceResources: true,
        background: true,
      },
    });
    expect(mocks.api.pluginPopoutOpen).toHaveBeenCalledTimes(1);
    expect(container!.querySelector('[data-tab-id="tty-a"]')).toBeNull();
  });
});
