import { describe, expect, it, vi } from 'vitest';
import { createStarsEngine, isValidAnchorId } from '../src';
import type { AnchorContext } from '../src';

function ctx(overrides: Partial<AnchorContext> = {}): AnchorContext {
  return {
    anchor: 'chat.empty',
    theme: 'light',
    tokens: {},
    ...overrides,
  };
}

describe('StarsEngine 核心编排与容错机制', () => {
  it('锚点 ID 采用点分通用语法校验而不锁死静态白名单', () => {
    expect(isValidAnchorId('app.root')).toBe(true);
    expect(isValidAnchorId('workbench.dock.right')).toBe(true);
    expect(isValidAnchorId('custom_plugin.sub-panel.header')).toBe(true);

    expect(isValidAnchorId('single')).toBe(false);
    expect(isValidAnchorId('App.Root')).toBe(false);
    expect(isValidAnchorId('a..b')).toBe(false);
    expect(isValidAnchorId('bad anchor.id')).toBe(false);
  });

  it('受保护锚点拒绝任意挂载并登记 trust-violation 故障', () => {
    const faults: string[] = [];
    const engine = createStarsEngine({
      protectedAnchors: ['security.guard'],
      onFault: (f) => faults.push(`${f.code}:${f.anchor}`),
    });

    expect(() =>
      engine.mount({
        id: 'evil.1',
        ownerId: 'evil',
        anchor: 'security.guard',
        op: 'replace',
        trust: 'sandboxed',
        render: { kind: 'iframe', html: '<div>fake</div>' },
      }),
    ).toThrow(/受保护安全区/);
    expect(faults).toEqual(['trust-violation:security.guard']);
  });

  it('非 trusted 级别禁止使用 shadow 与 element 载体，ephemeral 禁止改全局主题变量', () => {
    const engine = createStarsEngine();

    expect(() =>
      engine.mount({
        id: 'bad.shadow',
        ownerId: 'llm',
        anchor: 'chat.empty',
        op: 'replace',
        trust: 'ephemeral',
        render: { kind: 'shadow', html: '<div>x</div>' },
      }),
    ).toThrow(/禁止使用 "shadow"/);

    expect(() =>
      engine.mount({
        id: 'bad.element',
        ownerId: 'p1',
        anchor: 'chat.empty',
        op: 'replace',
        trust: 'sandboxed',
        render: { kind: 'element', render: () => document.createElement('div') },
      }),
    ).toThrow(/禁止使用 "element"/);

    expect(() =>
      engine.mount({
        id: 'bad.tokens',
        ownerId: 'llm',
        anchor: 'app.root',
        op: 'style',
        trust: 'ephemeral',
        cssTokens: { light: { primary: '0 0% 0%' } },
      }),
    ).toThrow(/ephemeral/);
  });

  it('replace 维护优先级回退栈：栈顶故障自动降级到下一候选直至宿主默认', () => {
    const engine = createStarsEngine({ circuitBreakerThreshold: 2 });

    engine.mount({
      id: 'low.replace',
      ownerId: 'p1',
      anchor: 'chat.empty',
      op: 'replace',
      priority: 10,
      trust: 'sandboxed',
      render: { kind: 'iframe', html: '<div>low</div>' },
    });
    engine.mount({
      id: 'high.replace',
      ownerId: 'llm',
      anchor: 'chat.empty',
      op: 'replace',
      priority: 50,
      trust: 'ephemeral',
      render: { kind: 'iframe', html: '<div>high</div>' },
    });

    let plan = engine.resolveAnchor('chat.empty', ctx());
    expect(plan.activeReplace?.id).toBe('high.replace');
    expect(plan.fallbackReplaceCount).toBe(1);

    // 栈顶故障 → 自动回落到 priority=10 的候选
    const fault = engine.reportFault('high.replace', 'runtime-error', 'boom');
    expect(fault?.circuitTripped).toBe(true); // ephemeral 首次即熔断降级
    plan = engine.resolveAnchor('chat.empty', ctx());
    expect(plan.activeReplace?.id).toBe('low.replace');
    expect(plan.faultedMounts.map((f) => f.mount.id)).toEqual(['high.replace']);

    // 第二层也故障 → 自动回落为 null（宿主默认子树恢复）
    engine.reportFault('low.replace', 'render-timeout', 'timeout');
    plan = engine.resolveAnchor('chat.empty', ctx());
    expect(plan.activeReplace).toBeNull();

    // 同 ID 热更新（模拟 LLM 修复代码后重发）→ 自动清除故障态并恢复栈顶
    engine.mount({
      id: 'high.replace',
      ownerId: 'llm',
      anchor: 'chat.empty',
      op: 'replace',
      priority: 50,
      trust: 'ephemeral',
      render: { kind: 'iframe', html: '<div>fixed!</div>' },
    });
    plan = engine.resolveAnchor('chat.empty', ctx());
    expect(plan.activeReplace?.id).toBe('high.replace');
  });

  it('when 声明式与函数式条件正确生效，且异常谓词 fail-closed', () => {
    const engine = createStarsEngine();

    engine.mount({
      id: 'only.empty',
      ownerId: 'p1',
      anchor: 'chat.empty',
      op: 'replace',
      when: { eq: { 'data.empty': true, theme: 'dark' } },
      render: { kind: 'iframe', html: '<div>dark empty</div>' },
    });
    engine.mount({
      id: 'throwing.when',
      ownerId: 'p2',
      anchor: 'chat.empty',
      op: 'insert',
      position: 'append',
      when: () => {
        throw new Error('bad predicate');
      },
      render: { kind: 'iframe', html: '<div>never</div>' },
    });

    expect(
      engine.resolveAnchor('chat.empty', ctx({ theme: 'light', data: { empty: true } })).activeReplace,
    ).toBeNull();
    const darkPlan = engine.resolveAnchor('chat.empty', ctx({ theme: 'dark', data: { empty: true } }));
    expect(darkPlan.activeReplace?.id).toBe('only.empty');
    expect(darkPlan.inserts.append).toHaveLength(0);
  });

  it('安全模式一键旁路所有挂载与样式，退出后无损恢复；disposeOwner 原子回收', () => {
    const engine = createStarsEngine();

    engine.mount({
      id: 'p1.btn',
      ownerId: 'p1',
      anchor: 'app.titlebar',
      op: 'insert',
      position: 'append',
      render: { kind: 'iframe', html: '<span>hi</span>' },
    });
    engine.mount({
      id: 'p1.css',
      ownerId: 'p1',
      anchor: 'app.titlebar',
      op: 'style',
      css: '[data-star-anchor="app.titlebar"] { opacity: 0.9; }',
    });

    expect(document.head.querySelector('style[data-star-style="p1.css"]')).not.toBeNull();
    expect(engine.resolveAnchor('app.titlebar', ctx({ anchor: 'app.titlebar' })).inserts.append).toHaveLength(1);

    engine.setSafeMode(true);
    expect(document.head.querySelector('style[data-star-style="p1.css"]')).toBeNull();
    expect(engine.resolveAnchor('app.titlebar', ctx({ anchor: 'app.titlebar' })).inserts.append).toHaveLength(0);

    engine.setSafeMode(false);
    expect(document.head.querySelector('style[data-star-style="p1.css"]')).not.toBeNull();
    expect(engine.resolveAnchor('app.titlebar', ctx({ anchor: 'app.titlebar' })).inserts.append).toHaveLength(1);

    expect(engine.disposeOwner('p1')).toBe(2);
    expect(document.head.querySelector('style[data-star-style="p1.css"]')).toBeNull();
    expect(engine.listMounts('p1')).toHaveLength(0);
  });

  it('ephemeral 桥接强制执行白名单隔离，阻止 sidecar/storage/越权状态订阅', async () => {
    const adapterCall = vi.fn(async (_ctx, method: string) => JSON.stringify({ method }));
    const engine = createStarsEngine({
      bridge: { call: adapterCall },
    });
    engine.stateHub.registerDomain('state.workbench', { getSnapshot: () => ({ theme: 'light' }) });
    engine.stateHub.registerDomain('state.session.metrics', { getSnapshot: () => ({ tps: 50 }) });

    const ephCtx = {
      ownerId: 'llm-1',
      mountId: 'm1',
      anchor: 'workbench.dock.right',
      trust: 'ephemeral' as const,
    };

    // 允许安全回流方法
    const okRes = await engine.callBridge(ephCtx, 'session.input.attachContext', '{"id":"1"}');
    expect(JSON.parse(okRes)).toEqual({ method: 'session.input.attachContext' });

    // 拦截高危方法
    await expect(engine.callBridge(ephCtx, 'sidecar.exec', '{}')).rejects.toThrow(/权限拒绝/);
    await expect(engine.callBridge(ephCtx, 'storage.set', '{}')).rejects.toThrow(/权限拒绝/);
    expect(adapterCall).toHaveBeenCalledTimes(1);

    // 仅允许白名单状态域
    const sub = await engine.subscribeBridge(ephCtx, 'state.workbench', () => {});
    sub.stop();
    await expect(engine.subscribeBridge(ephCtx, 'state.session.metrics', () => {})).rejects.toThrow(
      /权限拒绝/,
    );
  });
});
