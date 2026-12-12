import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapStars,
  createGuestBridge,
  createStarsEngine,
  defineStarPlugin,
  type StarsGuestApi,
} from '../src';

describe('插件开发体验 API（defineStarPlugin / engine.use / engine.inspect / GuestBridge）', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    delete window.stars;
  });

  it('defineStarPlugin + engine.use 支持声明式多挂载、短命令补全、setup 清理与热替换', async () => {
    const engine = createStarsEngine();
    const cleaned = vi.fn();
    const receivedEvents: string[] = [];

    const plugin = defineStarPlugin({
      id: 'quick-note',
      name: '快捷便签',
      version: '1.0.0',
      mounts: [
        {
          anchor: 'app.titlebar.right',
          op: 'insert',
          position: 'append',
          render: { kind: 'iframe', html: '<button>note</button>', autoSize: 'both' },
        },
        {
          anchor: 'composer.box',
          op: 'style',
          css: '[data-star-anchor="composer.box"] .card { border-radius: 12px; }',
        },
      ],
      commands: {
        // 短名自动补全为 quick-note.ping
        ping: (args) => ({ pong: args ?? 'ok' }),
      },
      setup(ctx) {
        ctx.on('quick-note.saved', (raw) => receivedEvents.push(raw));
        ctx.emit('saved', { count: 1 });
        return cleaned;
      },
    });

    const uninstall = engine.use(plugin);
    expect(engine.listPlugins()).toEqual([
      { id: 'quick-note', name: '快捷便签', version: '1.0.0', trust: 'sandboxed' },
    ]);
    expect(engine.listMounts('quick-note')).toHaveLength(2);
    expect(engine.commands.has('quick-note.ping')).toBe(true);
    expect(receivedEvents).toEqual(['{"count":1}']);

    const caller = engine.createRuntimeBridge({
      ownerId: 'caller',
      mountId: 'caller.1',
      anchor: 'app.titlebar.right',
      trust: 'sandboxed',
    });
    expect(await caller.execute('quick-note.ping', 'hello')).toEqual({ pong: 'hello' });

    // 热替换同 ID 插件：自动先执行旧版清理再安装新版
    engine.use(
      defineStarPlugin({
        id: 'quick-note',
        version: '2.0.0',
        commands: {
          ping: () => ({ pong: 'v2' }),
        },
      }),
    );
    expect(cleaned).toHaveBeenCalledTimes(1);
    expect(engine.listMounts('quick-note')).toHaveLength(0);
    expect(await caller.execute('quick-note.ping')).toEqual({ pong: 'v2' });

    // 卸载干净回收
    uninstall();
    expect(engine.listPlugins()).toHaveLength(0);
    expect(engine.commands.has('quick-note.ping')).toBe(false);

    caller.dispose();
    engine.dispose();
  });

  it('engine.use 在中途失败时自动事务回滚，不遗留半残挂载与命令', () => {
    const engine = createStarsEngine();
    const badPlugin = defineStarPlugin({
      id: 'broken-pkg',
      mounts: [
        {
          anchor: 'app.titlebar.right',
          op: 'insert',
          position: 'append',
          render: { kind: 'iframe', html: '<span>ok</span>' },
        },
      ],
      commands: {
        // 试图抢注宿主命令，触发命名空间拒绝
        'workbench.steal': () => {},
      },
    });

    expect(() => engine.use(badPlugin)).toThrow('命名空间');
    expect(engine.listPlugins()).toHaveLength(0);
    expect(engine.listMounts('broken-pkg')).toHaveLength(0);
    expect(engine.commands.list('broken-pkg')).toHaveLength(0);

    engine.dispose();
  });

  it('engine.inspect() 返回完整诊断快照并随挂载/锚点/命令状态同步更新', () => {
    const runtime = bootstrapStars({ protectedAnchors: ['security.guard'] });
    const { engine } = runtime;
    document.body.innerHTML = `<star-anchor name="chat.messages" scope="s1"></star-anchor>`;

    engine.commands.registerHost('workbench.ping', () => 'pong');
    engine.stateHub.registerDomain('state.workbench', {
      getSnapshot: () => ({ theme: engine.getTheme() }),
    });
    engine.use(
      defineStarPlugin({
        id: 'demo-pkg',
        mounts: [
          {
            id: 'demo.card',
            anchor: 'chat.messages',
            op: 'insert',
            position: 'append',
            render: { kind: 'iframe', html: '<div>card</div>', renderTimeoutMs: 0 },
          },
        ],
      }),
    );

    const snap = engine.inspect();
    expect(snap.protectedAnchors).toEqual(['security.guard']);
    expect(snap.liveAnchors).toEqual([{ anchor: 'chat.messages', scopeId: 's1' }]);
    expect(snap.plugins.map((p) => p.id)).toEqual(['demo-pkg']);
    expect(snap.mounts).toEqual([
      expect.objectContaining({
        id: 'demo.card',
        ownerId: 'demo-pkg',
        anchor: 'chat.messages',
        op: 'insert',
        degraded: false,
      }),
    ]);
    expect(snap.commands.map((c) => c.id)).toEqual(['workbench.ping']);
    expect(snap.stateDomains).toEqual([{ channel: 'state.workbench', subscribers: 0 }]);

    runtime.dispose();
  });

  it('createGuestBridge 在探针已注入 window.stars 时直接复用统一 API', async () => {
    const fakeStars = {
      callRaw: vi.fn(async () => '{"ok":true}'),
      call: vi.fn(async () => ({ ok: true })),
      on: vi.fn(() => () => {}),
      handle: vi.fn(() => () => {}),
      execute: vi.fn(async () => ({ done: true })),
      listCommands: vi.fn(async () => []),
      emit: vi.fn(async () => ({ ok: true })),
      respond: vi.fn(async () => ({ ok: true })),
      cancel: vi.fn(async () => ({ ok: true })),
      getContext: vi.fn(() => null),
      onContextChange: vi.fn(() => () => {}),
      dismiss: vi.fn(async () => '{"ok":true}'),
      present: vi.fn(async () => '{"ok":true}'),
      attachContext: vi.fn(async () => '{"ok":true}'),
      insertText: vi.fn(async () => '{"ok":true}'),
      reportSize: vi.fn(),
    } as StarsGuestApi;

    window.stars = fakeStars;
    const guest = await createGuestBridge();
    expect(guest).toBe(fakeStars);
    expect(await guest.execute('workbench.toggleTheme')).toEqual({ done: true });
  });
});
