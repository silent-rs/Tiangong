/**
 * 终端实例生命周期与繁星 Shadow 契约单测：
 * - 支持繁星 `AnchorContext`（data.session / data.app）与旧容器顶层字段；
 * - 视图重挂（弹出、停靠、安全模式旁路、切会话）只执行 registerCleanup，不断开 PTY；
 * - 明确关闭标签（registerBeforeClose）仅按业务 `app.instance_id` 精确调用 sidecar.terminalClose，
 *   绝不向 sidecar 发送窗口局部 terminalGc，防止跨窗口弹出/关闭误杀其他窗口中的终端；
 * - 通用后台壳（bg-terminal / 无 instance_id 且不可见）不建 xterm、不订阅、不误杀；
 * - 隐藏精确标签立即订阅并附着，且在不可见时不抢占焦点；切回可见时触发一次 reveal。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const terminalMocks = vi.hoisted(() => ({
  instances: [] as Array<{
    focus: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    refresh: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
  }>,
}));

vi.mock('@xterm/xterm', () => {
  const TerminalMock = vi.fn().mockImplementation(function () {
    const instance = {
      loadAddon: vi.fn(),
      open: vi.fn(),
      reset: vi.fn(),
      focus: vi.fn(),
      write: vi.fn(),
      dispose: vi.fn(),
      onData: vi.fn(() => ({ dispose: vi.fn() })),
      buffer: { active: { baseY: 0, getLine: vi.fn() } },
      rows: 24,
      cols: 80,
      scrollToBottom: vi.fn(),
      refresh: vi.fn(),
    };
    terminalMocks.instances.push(instance);
    return instance;
  });
  return { Terminal: TerminalMock };
});
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: vi.fn().mockImplementation(function () {
    return { fit: vi.fn() };
  }),
}));
vi.mock('@xterm/xterm/css/xterm.css', () => ({}));

// SDK 桩：各用例注入 bridge 与 shadow runtime 后动态加载 main.ts。
const sdk = vi.hoisted(() => ({
  bridge: null as unknown as { call: ReturnType<typeof vi.fn>; on: ReturnType<typeof vi.fn> },
  runtime: null as unknown as Record<string, unknown>,
}));
vi.mock('@tiangong/plugin-sdk', () => ({
  createTiangongBridge: async () => sdk.bridge,
  getShadowHostRuntime: () => sdk.runtime,
}));

/** shadow runtime 桩：捕获 cleanup / beforeClose / contextChange 监听以便模拟宿主行为。 */
function makeRuntime(context: Record<string, unknown>, replayOnSubscribe = true) {
  const cleanups: Array<() => void> = [];
  const beforeCloseHandlers: Array<() => void | Promise<void>> = [];
  const contextHandlers = new Set<(ctx: Record<string, unknown>) => void>();
  let currentContext = context;
  const runtime = {
    root: document,
    get context() {
      return currentContext;
    },
    registerCleanup: vi.fn((fn: () => void) => {
      cleanups.push(fn);
    }),
    registerBeforeClose: vi.fn((fn: () => void | Promise<void>) => {
      beforeCloseHandlers.push(fn);
    }),
    onContextChange: vi.fn((handler: (ctx: Record<string, unknown>) => void) => {
      contextHandlers.add(handler);
      if (replayOnSubscribe) handler(currentContext);
      return () => {
        contextHandlers.delete(handler);
      };
    }),
  };
  return {
    runtime,
    cleanups,
    beforeCloseHandlers,
    emitContext(next: Record<string, unknown>) {
      currentContext = next;
      for (const handler of contextHandlers) handler(next);
    },
    runCleanups() {
      for (const fn of [...cleanups].reverse()) fn();
      cleanups.length = 0;
    },
    contextHandlerCount: () => contextHandlers.size,
  };
}

/** 挂载带真实尺寸的 #terminal-root（waitSized 依赖 clientWidth/Height）。 */
function mountRoot(width = 800, height = 600) {
  document.body.innerHTML = '<div id="terminal-root"></div>';
  const host = document.getElementById('terminal-root')!;
  Object.defineProperty(host, 'clientWidth', { value: width, configurable: true });
  Object.defineProperty(host, 'clientHeight', { value: height, configurable: true });
  return host;
}

/** bridge 桩：terminalFind 按 session_id 精确查找，不中返回 null。 */
function makeBridge(
  findSessionId: string | null,
  spawnSessionId = 'spawned-new',
  options: {
    failClose?: boolean;
    findError?: Error;
    spawnError?: Error;
    history?: string;
  } = {},
) {
  const unsub = vi.fn();
  return {
    call: vi.fn(async (method: string) => {
      if (method === 'sidecar.terminalClose' && options.failClose) {
        throw new Error('sidecar unavailable');
      }
      if (method === 'sidecar.terminalFind') {
        if (options.findError) throw options.findError;
        return JSON.stringify({ session_id: findSessionId, history: options.history ?? '' });
      }
      if (method === 'sidecar.terminalSpawn') {
        if (options.spawnError) throw options.spawnError;
        return JSON.stringify({ session_id: spawnSessionId, boot_output: '' });
      }
      return '{}';
    }),
    on: vi.fn(() => unsub),
    unsub,
  };
}

beforeEach(() => {
  delete (window as Record<string, unknown>).__tiangongTerminalSessions;
  terminalMocks.instances.length = 0;
  vi.resetModules();
});

describe('Terminal 繁星 Shadow 生命周期与实例资源归属', () => {
  it('繁星 AnchorContext 下关闭标签仅精确调用 sidecar.terminalClose 且不发 terminalGc', async () => {
    mountRoot();
    const bridge = makeBridge('tty-9');
    sdk.bridge = bridge as unknown as typeof sdk.bridge;
    const { runtime, beforeCloseHandlers } = makeRuntime({
      theme: 'dark',
      scopeId: 'session-a',
      data: {
        session: { id: 'session-a', workspace: '/tmp' },
        app: { instance_id: 'tty-9', visible: true },
      },
    });
    sdk.runtime = runtime;

    const main = await import('./src/main');
    await vi.waitFor(() => {
      expect(main.terminalView?.sessionId()).toBe('tty-9');
    });
    expect(beforeCloseHandlers.length).toBeGreaterThan(0);

    await Promise.all(beforeCloseHandlers.map((handler) => handler()));

    const closeCall = bridge.call.mock.calls.find(
      ([method]: [string]) => method === 'sidecar.terminalClose',
    );
    expect(closeCall).toBeDefined();
    expect(JSON.parse(closeCall![1])).toEqual({
      scope_id: 'session-a',
      session_id: 'tty-9',
    });
    expect(
      bridge.call.mock.calls.some(([method]: [string]) => method === 'sidecar.terminalGc'),
    ).toBe(false);
  });

  it('terminalClose 请求失败也不阻止关闭处理完成', async () => {
    mountRoot();
    const bridge = makeBridge('tty-9', 'spawned-new', { failClose: true });
    sdk.bridge = bridge as unknown as typeof sdk.bridge;
    const { runtime, beforeCloseHandlers } = makeRuntime({
      data: {
        session: { id: 'session-a', workspace: '/tmp' },
        app: { instance_id: 'tty-9', visible: true },
      },
    });
    sdk.runtime = runtime;

    const main = await import('./src/main');
    await vi.waitFor(() => expect(main.terminalView?.sessionId()).toBe('tty-9'));
    await expect(
      Promise.all(beforeCloseHandlers.map((handler) => handler())),
    ).resolves.toBeDefined();
  });

  it('视图卸载/重挂（registerCleanup）不断开或关闭 PTY，重挂后经 terminalFind 直接恢复历史', async () => {
    mountRoot();
    const bridge1 = makeBridge('tty-pop', 'spawned-unused', { history: 'prompt$ echo ok\r\nok\r\n' });
    sdk.bridge = bridge1 as unknown as typeof sdk.bridge;
    const mount1 = makeRuntime({
      scopeId: 'session-pop',
      data: {
        session: { id: 'session-pop', workspace: '/repo/a' },
        app: { instance_id: 'tty-pop', visible: true },
      },
    });
    sdk.runtime = mount1.runtime;

    const main1 = await import('./src/main');
    await vi.waitFor(() => expect(main1.terminalView?.sessionId()).toBe('tty-pop'));

    // 模拟弹出/停靠/安全模式旁路：只跑 registerCleanup，不触发 registerBeforeClose。
    mount1.runCleanups();
    expect(mount1.contextHandlerCount()).toBe(0);
    expect(bridge1.unsub).toHaveBeenCalledTimes(1);
    expect(
      bridge1.call.mock.calls.some(
        ([method]: [string]) =>
          method === 'sidecar.terminalClose'
          || method === 'sidecar.terminalKill'
          || method === 'sidecar.terminalGc',
      ),
    ).toBe(false);

    // 重挂到新窗口（或安全模式恢复）：复用同一业务 instance_id 经 terminalFind 直接恢复，不重新 spawn。
    vi.resetModules();
    mountRoot();
    const bridge2 = makeBridge('tty-pop', 'spawned-unused', { history: 'prompt$ echo ok\r\nok\r\n' });
    sdk.bridge = bridge2 as unknown as typeof sdk.bridge;
    const mount2 = makeRuntime({
      scopeId: 'session-pop',
      data: {
        session: { id: 'session-pop', workspace: '/repo/a' },
        app: { instance_id: 'tty-pop', visible: true },
      },
    });
    sdk.runtime = mount2.runtime;

    const main2 = await import('./src/main');
    await vi.waitFor(() => expect(main2.terminalView?.sessionId()).toBe('tty-pop'));
    expect(
      bridge2.call.mock.calls.some(([method]: [string]) => method === 'sidecar.terminalFind'),
    ).toBe(true);
    expect(
      bridge2.call.mock.calls.some(([method]: [string]) => method === 'sidecar.terminalSpawn'),
    ).toBe(false);
    expect(
      bridge2.call.mock.calls.some(([method]: [string]) => method === 'sidecar.terminalAttach'),
    ).toBe(true);
    const secondTerminal = terminalMocks.instances.at(-1)!;
    expect(secondTerminal.write).toHaveBeenCalledWith(
      'prompt$ echo ok\r\nok\r\n',
      expect.any(Function),
    );
  });

  it('Agent 静默创建的隐藏精确标签立即订阅并附着，不可见时不抢焦点，切回可见再 reveal', async () => {
    mountRoot();
    const bridge = makeBridge('tty-agent');
    sdk.bridge = bridge as unknown as typeof sdk.bridge;
    const { runtime, emitContext, beforeCloseHandlers } = makeRuntime({
      scopeId: 'session-agent',
      data: {
        session: { id: 'session-agent', workspace: '/tmp' },
        app: { instance_id: 'tty-agent', visible: false },
      },
    });
    sdk.runtime = runtime;

    const main = await import('./src/main');
    await vi.waitFor(() => expect(main.terminalView?.sessionId()).toBe('tty-agent'));
    expect(bridge.on).toHaveBeenCalledWith('sidecar.event', expect.any(Function));

    const term = terminalMocks.instances[0]!;
    expect(term.focus).not.toHaveBeenCalled();

    // 切到前台可见：触发 reveal 并聚焦；仅主题变更不重复抢焦点。
    emitContext({
      scopeId: 'session-agent',
      theme: 'light',
      data: {
        session: { id: 'session-agent', workspace: '/tmp' },
        app: { instance_id: 'tty-agent', visible: true },
      },
    });
    expect(term.refresh).toHaveBeenCalledTimes(1);
    expect(term.focus).toHaveBeenCalledTimes(1);

    emitContext({
      scopeId: 'session-agent',
      theme: 'dark',
      data: {
        session: { id: 'session-agent', workspace: '/tmp' },
        app: { instance_id: 'tty-agent', visible: true },
      },
    });
    expect(term.refresh).toHaveBeenCalledTimes(1);
    expect(term.focus).toHaveBeenCalledTimes(1);

    // 关闭该标签精确释放 tty-agent。
    await Promise.all(beforeCloseHandlers.map((handler) => handler()));
    const closeCall = bridge.call.mock.calls.find(
      ([method]: [string]) => method === 'sidecar.terminalClose',
    );
    expect(JSON.parse(closeCall![1])).toEqual({
      scope_id: 'session-agent',
      session_id: 'tty-agent',
    });
  });

  it('通用后台壳（缺 instance_id 或 bg-terminal）不建视图、不订阅也不触发关闭', async () => {
    for (const app of [{ visible: false }, { instance_id: 'bg-terminal', visible: false }]) {
      vi.resetModules();
      mountRoot();
      const bridge = makeBridge(null);
      sdk.bridge = bridge as unknown as typeof sdk.bridge;
      const { runtime, beforeCloseHandlers } = makeRuntime({
        scopeId: 'session-bg',
        data: {
          session: { id: 'session-bg', workspace: '/tmp' },
          app,
        },
      });
      sdk.runtime = runtime;

      const main = await import('./src/main');
      await vi.waitFor(() => expect(runtime.onContextChange).toHaveBeenCalled());
      expect(main.terminalView).toBeNull();
      expect(bridge.on).not.toHaveBeenCalled();

      await Promise.all(beforeCloseHandlers.map((handler) => handler()));
      expect(bridge.call).not.toHaveBeenCalled();
    }
  });

  it('新建标签（精确查找未命中）按业务实例编号新建 PTY 而非附着旧终端', async () => {
    mountRoot();
    const bridge = makeBridge(null, 'plugin-manual-tab');
    sdk.bridge = bridge as unknown as typeof sdk.bridge;
    const { runtime } = makeRuntime({
      scopeId: 'session-a',
      data: {
        session: { id: 'session-a', workspace: '/repo/demo' },
        app: { instance_id: 'plugin-manual-tab', visible: true },
      },
    });
    sdk.runtime = runtime;

    const main = await import('./src/main');
    await vi.waitFor(() => {
      expect(main.terminalView?.sessionId()).toBe('plugin-manual-tab');
    });

    const spawn = bridge.call.mock.calls.find(
      ([method]: [string]) => method === 'sidecar.terminalSpawn',
    );
    expect(spawn).toBeDefined();
    expect(JSON.parse(spawn![1])).toMatchObject({
      scope_id: 'session-a',
      session_id: 'plugin-manual-tab',
      cwd: '/repo/demo',
    });
  });

  it('繁星与旧容器桥接销毁错误均静默吞并，真正启动失败时以纯文本安全展示（无 HTML 注入）', async () => {
    // 1) 繁星桥接销毁错误：不展示红字错误条。
    const host1 = mountRoot();
    const starsDisposedBridge = makeBridge(null, 'unused', {
      findError: new Error('桥接已随挂载容器销毁'),
      spawnError: new Error('桥接已随挂载容器销毁'),
    });
    sdk.bridge = starsDisposedBridge as unknown as typeof sdk.bridge;
    sdk.runtime = makeRuntime({
      data: {
        session: { id: 'session-a' },
        app: { instance_id: 'tty-1', visible: true },
      },
    }).runtime;
    await import('./src/main');
    await vi.waitFor(() => expect(starsDisposedBridge.call).toHaveBeenCalled());
    expect(host1.querySelector('[data-terminal-boot-error="true"]')).toBeNull();

    // 2) 真实启动失败含 HTML 标签：按纯文本渲染，不插入 <img>。
    vi.resetModules();
    const host2 = mountRoot();
    const failingBridge = makeBridge(null, 'unused', {
      spawnError: new Error('<img src=x onerror=alert(1)>'),
    });
    sdk.bridge = failingBridge as unknown as typeof sdk.bridge;
    sdk.runtime = makeRuntime({
      data: {
        session: { id: 'session-a' },
        app: { instance_id: 'tty-2', visible: true },
      },
    }).runtime;
    await import('./src/main');
    await vi.waitFor(() => {
      expect(host2.querySelector('[data-terminal-boot-error="true"]')).not.toBeNull();
    });
    const banner = host2.querySelector('[data-terminal-boot-error="true"]')!;
    expect(banner.querySelector('img')).toBeNull();
    expect(banner.textContent).toContain('<img src=x onerror=alert(1)>');
  });

  it('兼容旧容器顶层 session / app 上下文形态', async () => {
    mountRoot();
    const bridge = makeBridge('tty-legacy');
    sdk.bridge = bridge as unknown as typeof sdk.bridge;
    const { runtime, beforeCloseHandlers } = makeRuntime(
      {
        session: { id: 'session-legacy', workspace: '/tmp' },
        app: { instance_id: 'tty-legacy', visible: true },
      },
      false,
    );
    sdk.runtime = runtime;

    const main = await import('./src/main');
    await vi.waitFor(() => expect(main.terminalView?.sessionId()).toBe('tty-legacy'));
    await Promise.all(beforeCloseHandlers.map((handler) => handler()));
    const closeCall = bridge.call.mock.calls.find(
      ([method]: [string]) => method === 'sidecar.terminalClose',
    );
    expect(JSON.parse(closeCall![1])).toEqual({
      scope_id: 'session-legacy',
      session_id: 'tty-legacy',
    });
  });
});
