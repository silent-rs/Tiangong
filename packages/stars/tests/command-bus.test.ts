import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createStarsEngine,
  HOST_COMMAND_OWNER,
  mountIframeHost,
  type BridgeCallContext,
} from '../src';

describe('CommandBus（1 对 1 请求-响应）与 EventBus（1 对多命名空间广播）', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  const makeCtx = (overrides: Partial<BridgeCallContext> = {}): BridgeCallContext => ({
    ownerId: 'macro',
    mountId: 'macro.btn',
    anchor: 'app.titlebar.right',
    trust: 'sandboxed',
    ...overrides,
  });

  it('支持宿主与插件注册/执行 1 对 1 命令，强制命名空间防劫持、ephemeral 硬拦截与安全模式暂停', async () => {
    const engine = createStarsEngine();
    let theme = 'light';

    engine.commands.registerHost(
      'workbench.toggleTheme',
      (_args, caller) => {
        theme = theme === 'light' ? 'dark' : 'light';
        return { theme, by: caller.ownerId };
      },
      { title: '切换主题' },
    );

    const boardBridge = engine.createRuntimeBridge(
      makeCtx({ ownerId: 'board', mountId: 'board.panel', anchor: 'chat.messages' }),
    );
    const macroBridge = engine.createRuntimeBridge(makeCtx());
    const llmBridge = engine.createRuntimeBridge(
      makeCtx({ ownerId: 'llm', mountId: 'llm.card', trust: 'ephemeral' }),
    );

    // 1. 插件注册自身命名空间命令成功
    boardBridge.handle('board.addTask', (args, caller) => ({
      added: (args as { title: string }).title,
      from: caller.ownerId,
    }));

    // 2. 插件越权抢注宿主或其他插件命令必须被拦截
    expect(() => boardBridge.handle('workbench.toggleTheme', () => {})).toThrow('命名空间');
    expect(() => boardBridge.handle('macro.steal', () => {})).toThrow('命名空间');

    // 3. ephemeral 禁止注册、调用、枚举命令
    expect(() => llmBridge.handle('llm.noop', () => {})).toThrow('权限拒绝');
    await expect(llmBridge.execute('workbench.toggleTheme')).rejects.toThrow('权限拒绝');
    expect(llmBridge.listCommands()).toEqual([]);

    // 4. 跨插件与跨宿主执行返回明确 Promise 结果
    expect(await macroBridge.execute('workbench.toggleTheme')).toEqual({
      theme: 'dark',
      by: 'macro',
    });
    expect(await macroBridge.execute('board.addTask', { title: '验证总线' })).toEqual({
      added: '验证总线',
      from: 'macro',
    });
    expect(macroBridge.listCommands().map((c) => `${c.ownerId}:${c.id}`)).toEqual([
      'board:board.addTask',
      `${HOST_COMMAND_OWNER}:workbench.toggleTheme`,
    ]);

    // 5. 安全模式暂停插件命令，但保留宿主命令
    engine.setSafeMode(true);
    await expect(macroBridge.execute('board.addTask', { title: 'blocked' })).rejects.toThrow('安全模式');
    expect(await macroBridge.execute('workbench.toggleTheme')).toEqual({
      theme: 'light',
      by: 'macro',
    });
    expect(macroBridge.listCommands().map((c) => c.id)).toEqual(['workbench.toggleTheme']);
    engine.setSafeMode(false);

    // 6. 卸载或销毁自动注销命令，无悬空回调
    boardBridge.dispose();
    await expect(macroBridge.execute('board.addTask', { title: 'gone' })).rejects.toThrow('未注册');

    macroBridge.dispose();
    llmBridge.dispose();
    engine.dispose();
  });

  it('支持宿主 authorizeCommand 权限审批钩子', async () => {
    const engine = createStarsEngine({
      authorizeCommand(ctx, cmd) {
        if (ctx.ownerId === 'untrusted' && cmd.id === 'workbench.clearAll') {
          throw new Error('缺少 workbench.admin 权限');
        }
      },
    });
    engine.commands.registerHost('workbench.clearAll', () => ({ cleared: true }));

    const bad = engine.createRuntimeBridge(makeCtx({ ownerId: 'untrusted', mountId: 'u.1' }));
    const ok = engine.createRuntimeBridge(makeCtx({ ownerId: 'admin', mountId: 'a.1' }));

    await expect(bad.execute('workbench.clearAll')).rejects.toThrow('workbench.admin');
    expect(await ok.execute('workbench.clearAll')).toEqual({ cleared: true });

    bad.dispose();
    ok.dispose();
    engine.dispose();
  });

  it('支持通过 IframeHost MessagePort 进行跨 iframe 双向命令 RPC 与卸载自动清理', async () => {
    const engine = createStarsEngine();

    let capturedPort2: MessagePort | null = null;
    const OrigMessageChannel = globalThis.MessageChannel;
    class TestMessageChannel {
      port1: MessagePort;
      port2: MessagePort;
      constructor() {
        const ch = new OrigMessageChannel();
        this.port1 = ch.port1;
        this.port2 = ch.port2;
        capturedPort2 = ch.port2;
      }
    }
    vi.stubGlobal('MessageChannel', TestMessageChannel);

    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const handle = mountIframeHost({
        engine,
        container,
        mountId: 'board.iframe',
        ownerId: 'board',
        anchor: 'chat.messages',
        trust: 'sandboxed',
        spec: { kind: 'iframe', html: '<div>board</div>' },
        initialContext: { anchor: 'chat.messages', theme: 'light', tokens: {} },
        onFault: () => {},
      });

      const port2 = capturedPort2!;
      const receivedByIframe: Array<Record<string, unknown>> = [];
      port2.onmessage = (ev) => {
        const data = ev.data as Record<string, unknown>;
        receivedByIframe.push(data);
        if (data.type === 'star_command_invoke') {
          if ((data.args as { fail?: boolean } | undefined)?.fail) {
            port2.postMessage({
              type: 'star_command_result',
              callId: data.callId,
              error: '看板内部异常',
            });
          } else {
            port2.postMessage({
              type: 'star_command_result',
              callId: data.callId,
              result: { ok: true, echoed: data.args, caller: (data.caller as { ownerId: string }).ownerId },
            });
          }
        }
      };
      port2.start();

      // 1. iframe 注册合法命令 & 尝试抢注越权命令
      port2.postMessage({
        type: 'star_command_register',
        commandId: 'board.addTask',
        title: '新增任务',
      });
      port2.postMessage({
        type: 'star_command_register',
        commandId: 'workbench.hijack',
      });
      await new Promise((r) => setTimeout(r, 25));

      expect(engine.commands.has('board.addTask')).toBe(true);
      expect(engine.commands.has('workbench.hijack')).toBe(false);
      expect(
        receivedByIframe.some((m) => m.type === 'star_command_rejected' && m.commandId === 'workbench.hijack'),
      ).toBe(true);

      // 2. 另一插件通过 bridge 调用 commands.execute，经 MessagePort 路由进 board iframe 并拿到结果
      const rawRes = await engine.callBridge(
        makeCtx({ ownerId: 'macro', mountId: 'macro.btn' }),
        'commands.execute',
        JSON.stringify({ command: 'board.addTask', args: { title: '跨 iframe 调用' } }),
      );
      expect(JSON.parse(rawRes)).toEqual({
        ok: true,
        echoed: { title: '跨 iframe 调用' },
        caller: 'macro',
      });

      // 3. iframe 命令抛错能清晰透传给调用方
      await expect(
        engine.callBridge(
          makeCtx({ ownerId: 'macro', mountId: 'macro.btn' }),
          'commands.execute',
          JSON.stringify({ command: 'board.addTask', args: { fail: true } }),
        ),
      ).rejects.toThrow('看板内部异常');

      // 4. 卸载 iframe 自动注销其全部命令
      handle.dispose();
      port2.close();
      expect(engine.commands.has('board.addTask')).toBe(false);
    } finally {
      vi.stubGlobal('MessageChannel', OrigMessageChannel);
      engine.dispose();
    }
  });

  it('StarsEventBus 支持 1 对多精确/通配订阅，拦截命名空间伪造与 ephemeral 广播', async () => {
    const engine = createStarsEngine();
    const boardBridge = engine.createRuntimeBridge(makeCtx({ ownerId: 'board', mountId: 'board.1' }));
    const subA = engine.createRuntimeBridge(makeCtx({ ownerId: 'macro', mountId: 'macro.1' }));
    const subB = engine.createRuntimeBridge(makeCtx({ ownerId: 'hud', mountId: 'hud.1' }));
    const llm = engine.createRuntimeBridge(makeCtx({ ownerId: 'llm', mountId: 'llm.1', trust: 'ephemeral' }));

    const exactEvents: string[] = [];
    const wildcardEvents: string[] = [];
    const stopA = subA.on('board.taskAdded', (payload) => exactEvents.push(payload));
    const stopB = subB.on('board.*', (payload) => wildcardEvents.push(payload));
    await new Promise((r) => setTimeout(r, 10));

    // board 发布自身命名空间事件 → 两个订阅者同时收到
    boardBridge.emit('board.taskAdded', { count: 3 });
    expect(exactEvents).toEqual(['{"count":3}']);
    expect(wildcardEvents).toEqual(['{"count":3}']);

    // 反伪造：macro 不能发 board.*，也不能伪造 state.*；ephemeral 禁止发布任何广播
    expect(() => subA.emit('board.taskAdded', { fake: true })).toThrow('命名空间');
    expect(() => subA.emit('state.workbench', { fake: true })).toThrow('命名空间');
    expect(() => llm.emit('llm.spam', {})).toThrow('权限拒绝');

    // 安全模式下插件事件暂停，宿主 emitHost 仍可用
    engine.setSafeMode(true);
    expect(() => boardBridge.emit('board.taskAdded', { count: 4 })).toThrow('安全模式');
    engine.eventBus.emitHost('board.taskAdded', { count: 99 });
    expect(exactEvents.at(-1)).toBe('{"count":99}');

    stopA();
    stopB();
    boardBridge.dispose();
    subA.dispose();
    subB.dispose();
    llm.dispose();
    engine.dispose();
  });
});
