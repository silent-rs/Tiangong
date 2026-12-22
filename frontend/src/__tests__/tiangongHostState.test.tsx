import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BridgeCallContext } from 'stars-ui';
import { useStore } from '@/store/useStore';
import { liveTpsTracker } from '@/utils/tps';
import { PluginSandbox } from '@/components/PluginSandbox';
import { attachTiangongStars, getTiangongStarsRuntime, resetTiangongStarsRuntimeForTests, StarsRuntimeContext } from '@/plugin-host/tiangongStars';

const authorize = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('@/api/tauri', () => ({ api: { bridgeSubscribe: authorize } }));

const ctx: BridgeCallContext = { ownerId: 'demo', mountId: 'demo:view', anchor: 'app.root', trust: 'sandboxed' };
const initial = useStore.getState();
const changed = () => window.dispatchEvent(new CustomEvent('tiangong:plugin-changed', { detail: { pluginId: 'demo' } }));
function receive() {
  const messages: unknown[] = [];
  return { messages, handle: (raw: string) => { messages.push(JSON.parse(raw)); } };
}

let hostRoot: HTMLElement;
beforeEach(async () => {
  hostRoot = document.createElement('div');
  document.body.appendChild(hostRoot);
  await attachTiangongStars(hostRoot, 'main');
  authorize.mockReset().mockResolvedValue(undefined);
  useStore.setState({ activeSessionId: 'a', isNewConversation: false, sessionCwd: '/a', runStatus: 'idle' });
});
afterEach(() => {
  resetTiangongStarsRuntimeForTests();
  hostRoot.remove();
  useStore.setState(initial, true);
  liveTpsTracker.reset('a');
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('天工 Host 只读状态', () => {
  it('普通插件直接订阅公开字段，切换插件集不重订、不发 IPC，也不发布身份或路径', async () => {
    const { engine } = getTiangongStarsRuntime();
    const workbench = receive(), runtime = receive(), status = receive(), metrics = receive();
    await engine.subscribeBridge(ctx, 'state.workbench', workbench.handle);
    await engine.subscribeBridge(ctx, 'state.session.runtime', runtime.handle);
    await engine.subscribeBridge(ctx, 'state.workspace.status', status.handle);
    await engine.subscribeBridge(ctx, 'state.session.metrics', metrics.handle);
    changed();
    useStore.setState({ activeSessionId: 'b', sessionCwd: '/private', runSummary: 'private' });
    expect(workbench.messages).toEqual([{ theme: engine.getTheme() }]);
    expect(runtime.messages).toEqual([{ isNewConversation: false, runPhase: 'idle', isGenerating: false }]);
    expect(status.messages).toEqual([{ hasWorkspace: true }]);
    expect(metrics.messages).toEqual([{ active: false, elapsedMs: null, tps: 0, runPhase: 'idle' }]);
    useStore.setState({ sessionCwd: '', workspaceDir: '', runStatus: 'executing' });
    expect(status.messages.at(-1)).toEqual({ hasWorkspace: false });
    expect(runtime.messages.at(-1)).toEqual({ isNewConversation: false, runPhase: 'executing', isGenerating: true });
    expect(authorize).not.toHaveBeenCalled();
  });

  it('公开会话摘要仍受挂载作用域约束，不因免鉴权而读到其他会话', async () => {
    const { engine } = getTiangongStarsRuntime();
    const pinned = receive();
    await engine.subscribeBridge({ ...ctx, scopeId: 'a' }, 'state.session.runtime', pinned.handle);
    useStore.setState({ activeSessionId: 'b', runStatus: 'executing', streamingMessageId: 'm' });
    expect(pinned.messages).toHaveLength(1);
    useStore.setState({ activeSessionId: 'a', streamingMessageId: null });
    expect(pinned.messages.at(-1)).toEqual({ isNewConversation: false, runPhase: 'executing', isGenerating: true });
    expect(authorize).not.toHaveBeenCalled();
  });

  it('等后端授权再给首包；拒绝、临时界面与未知域不接入敏感源', async () => {
    const { engine } = getTiangongStarsRuntime();
    const handler = vi.fn();
    authorize.mockRejectedValueOnce(new Error('缺少 workspace.read'));
    await expect(engine.subscribeBridge(ctx, 'state.workspace', handler)).rejects.toThrow('workspace.read');
    expect(authorize).toHaveBeenCalledWith('demo', 'state.workspace');
    const eph = { ...ctx, trust: 'ephemeral' as const };
    await expect(engine.subscribeBridge(eph, 'state.session.meta', handler)).rejects.toThrow();
    await expect(engine.subscribeBridge(eph, 'state.session.runtime', handler)).rejects.toThrow();
    await expect(engine.subscribeBridge(eph, 'state.session.metrics', handler)).rejects.toThrow();
    await expect(engine.subscribeBridge(eph, 'state.workspace.status', handler)).rejects.toThrow();
    await expect(engine.subscribeBridge(ctx, 'state.private', handler)).rejects.toThrow();
    expect(handler).not.toHaveBeenCalled();
    expect(engine.stateHub.activeSubscriberCount()).toBe(0);
    const view = receive();
    const sub = await engine.subscribeBridge(eph, 'state.workbench', view.handle);
    expect(authorize).toHaveBeenCalledTimes(1);
    const root = document.documentElement.classList;
    const wasDark = root.contains("dark");
    try {
      root.toggle("dark", !wasDark);
      engine.setTheme(wasDark ? "light" : "dark");
      expect(view.messages).toHaveLength(2);
      expect(view.messages[1]).toEqual({ theme: engine.getTheme() });
    } finally {
      root.toggle("dark", wasDark);
    }
  });

  it('全局跟随会话及新草稿，绑定的视图不接收其他会话；元信息不包含路径、摘要或正文', async () => {
    const { engine } = getTiangongStarsRuntime();
    const global = receive(), pinned = receive(), path = receive();
    await engine.subscribeBridge(ctx, 'state.session.meta', global.handle);
    await engine.subscribeBridge({ ...ctx, scopeId: 'a' }, 'state.session.meta', pinned.handle);
    await engine.subscribeBridge({ ...ctx, scopeId: 'b' }, 'state.workspace', path.handle);
    expect(path.messages).toEqual([]);
    useStore.setState({ runSummary: 'private', streamingContent: 'private' });
    useStore.setState({ activeSessionId: 'b' }); // 相同路径，不依赖路径变化唤醒
    expect(path.messages).toEqual([{ path: '/a' }]);
    useStore.setState({ sessionCwd: '/b' });
    useStore.setState({ activeSessionId: null, newConversationId: 'draft', isNewConversation: true, sessionCwd: '/draft' });
    expect(path.messages).toEqual([{ path: '/a' }, { path: '/b' }]);
    expect(global.messages).toEqual([
      { sessionId: 'a', isNewConversation: false, runPhase: 'idle' },
      { sessionId: 'b', isNewConversation: false, runPhase: 'idle' },
      { sessionId: 'draft', isNewConversation: true, runPhase: 'idle' },
    ]);
    expect(pinned.messages).toEqual(global.messages.slice(0, 1));
    useStore.setState({ activeSessionId: 'a', newConversationId: null, isNewConversation: false, runStatus: 'executing' });
    expect(pinned.messages[1]).toEqual({ sessionId: 'a', isNewConversation: false, runPhase: 'executing' });
  });

  it('多个视图复用一次 TPS 采样，隐藏时停发、恢复补发，退出清空计时器', async () => {
    const { engine } = getTiangongStarsRuntime();
    vi.useFakeTimers();
    const sample = vi.spyOn(liveTpsTracker, 'snapshot');
    const first = receive(), second = receive();
    const a = await engine.subscribeBridge(ctx, 'state.session.metrics', first.handle);
    const b = await engine.subscribeBridge(ctx, 'state.session.metrics', second.handle);
    expect(vi.getTimerCount()).toBe(1);
    liveTpsTracker.record('a', 1);
    useStore.setState({ runStatus: 'executing', streamingMessageId: 'm' });
    sample.mockClear();
    vi.advanceTimersByTime(400);
    expect(sample).toHaveBeenCalledTimes(1);
    expect(first.messages).toEqual(second.messages);
    expect(first.messages.at(-1)).toEqual({ active: true, elapsedMs: 400, tps: 0, runPhase: 'streaming' });
    a.stateHandle!.setVisible(false);
    b.stop();
    vi.advanceTimersByTime(800);
    expect(sample).toHaveBeenCalledTimes(1);
    a.stateHandle!.setVisible(true);
    expect(first.messages.at(-1)).toMatchObject({ elapsedMs: 1200 });
    useStore.setState({ runStatus: 'idle' });
    expect(first.messages.at(-1)).toEqual({ active: false, elapsedMs: null, tps: 0, runPhase: 'idle' });
    a.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('权限变化立即暂停；过时的授权响应不能恢复已被拒绝的订阅', async () => {
    const { engine } = getTiangongStarsRuntime();
    const view = receive();
    await engine.subscribeBridge(ctx, 'state.workspace', view.handle);
    let resolve!: () => void;
    authorize.mockImplementationOnce(() => new Promise<void>((done) => { resolve = done; }));
    changed();
    useStore.setState({ sessionCwd: '/pending' });
    authorize.mockRejectedValueOnce(new Error('disabled'));
    changed();
    await Promise.resolve();
    resolve();
    await Promise.resolve();
    useStore.setState({ sessionCwd: '/revoked' });
    expect(view.messages).toEqual([{ path: '/a' }]);
    expect(engine.stateHub.activeSubscriberCount()).toBe(0);
  });

  it('在鉴权期间销毁运行时不会产生迟到首包或残留监听', async () => {
    const { engine } = getTiangongStarsRuntime();
    const handler = vi.fn();
    const pending = engine.subscribeBridge(ctx, 'state.session.meta', handler);
    resetTiangongStarsRuntimeForTests();
    await pending;
    changed();
    expect(authorize).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
    expect(engine.stateHub.activeSubscriberCount()).toBe(0);
  });

  it('真实 Shadow Slot 投射到外部目标，隐藏再显示不重建，卸载释放订阅', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const el = document.createElement('div');
    hostRoot.appendChild(el);
    const root = createRoot(el);
    const { engine } = getTiangongStarsRuntime();
    const html = `<meta name="stars-ui" data-stars-selector="#host-data-test" data-stars-position="append">
      <span></span><script>bridge.on('state.workspace', raw => { pluginRoot.querySelector('span').textContent = JSON.parse(raw).path; });</script>`;
    const render = (visible: boolean) => act(async () => {
      root.render(<StarsRuntimeContext.Provider value={getTiangongStarsRuntime()}><div id="host-data-test" /><PluginSandbox sandbox="shadow" html={html}
        sessionId="a" visible={visible} pluginId="demo" contributionId="test" /></StarsRuntimeContext.Provider>);
    });
    try {
      await render(false);
      const target = el.querySelector('[data-star-shadow-host]')!;
      const text = () => target.shadowRoot!.querySelector('span')!.textContent;
      expect(text()).toBe('');
      await render(true);
      expect(text()).toBe('/a');
      useStore.setState({ activeSessionId: 'b', sessionCwd: '/b' });
      expect(text()).toBe('/a');
      expect(authorize).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      el.remove();
      vi.unstubAllGlobals();
    }
    expect(engine.stateHub.activeSubscriberCount()).toBe(0);
  });
});
