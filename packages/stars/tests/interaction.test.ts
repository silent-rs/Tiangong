import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapStars,
  buildSandboxedSrcDoc,
  createStarsEngine,
  type InteractionResponseEvent,
  type StarAnchorElement,
} from '../src';

describe('LLM 交互式咨询闭环（respond / cancel / 防自提交 / 崩溃兜底卡片）', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
  });

  it('ephemeral 咨询组件允许 ui.respond / ui.cancel 回流，拦截 userActivated=false 并执行单次幂等锁', async () => {
    const events: InteractionResponseEvent[] = [];
    const engine = createStarsEngine({
      onInteraction: (ev) => events.push(ev),
    });

    engine.mount({
      id: 'consult.1',
      ownerId: 'llm-1',
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      trust: 'ephemeral',
      title: '部署确认',
      interaction: {
        fallbackPrompt: '确认发布到 staging 吗？',
        requireUserActivation: true,
        autoDismiss: true,
      },
      render: { kind: 'iframe', html: '<button>OK</button>' },
    });

    const ctx = {
      ownerId: 'llm-1',
      mountId: 'consult.1',
      anchor: 'chat.messages',
      trust: 'ephemeral' as const,
    };

    // 1. 脚本 onload 无用户手势（userActivated: false）必须被拦截且不销毁卡片
    await expect(
      engine.callBridge(ctx, 'ui.respond', JSON.stringify({ data: { approved: true }, userActivated: false })),
    ).rejects.toThrow('真实用户点击');
    expect(events).toHaveLength(0);
    expect(engine.getMount('consult.1')).toBeDefined();

    // 2. 真实用户点击提交（userActivated: true）放行并自动卸载
    const raw = await engine.callBridge(
      ctx,
      'ui.respond',
      JSON.stringify({ data: { env: 'staging' }, userActivated: true }),
    );
    expect(JSON.parse(raw).ok).toBe(true);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      mountId: 'consult.1',
      ownerId: 'llm-1',
      status: 'responded',
      data: { env: 'staging' },
      source: 'sandbox',
    });
    expect(engine.getMount('consult.1')).toBeUndefined();

    // 3. 测试 autoDismiss: false 场景下的单次幂等锁（禁止重复提交）
    engine.mount({
      id: 'consult.2',
      ownerId: 'llm-1',
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      trust: 'ephemeral',
      interaction: {
        fallbackPrompt: '测试单次提交',
        autoDismiss: false,
      },
      render: { kind: 'iframe', html: '<button>OK</button>' },
    });
    const ctx2 = { ...ctx, mountId: 'consult.2' };
    await engine.callBridge(ctx2, 'ui.cancel', JSON.stringify({ reason: '放弃', userActivated: true }));
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ status: 'cancelled', reason: '放弃', source: 'sandbox' });
    await expect(
      engine.callBridge(ctx2, 'ui.respond', JSON.stringify({ data: { late: true }, userActivated: true })),
    ).rejects.toThrow('已提交过答复');

    engine.dispose();
  });

  it('ephemeral srcDoc 关闭全局端口暴露并在 callRaw 层强制覆写 userActivated 防绕过', () => {
    const doc = buildSandboxedSrcDoc({
      html: '<div>consult</div>',
      autoSize: 'height',
      exposePort: false,
    });
    expect(doc).toContain('var exposePort = false;');
    expect(doc).toContain("if (method === 'ui.respond' || method === 'ui.cancel')");
    expect(doc).toContain('parsedPayload.userActivated = readUserActivated();');
    expect(doc).toContain('stopImmediatePropagation');
  });

  it('咨询组件崩溃时 <star-anchor> 自动渲染宿主原生兜底答复卡片，用户提交后以 source=fallback 回流', () => {
    const onInteraction = vi.fn();
    const runtime = bootstrapStars({ onInteraction });
    const { engine } = runtime;

    document.body.innerHTML = `<star-anchor name="chat.messages"></star-anchor>`;
    const anchor = document.querySelector('star-anchor') as StarAnchorElement;

    engine.mount({
      id: 'consult.crash',
      ownerId: 'llm-session',
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      trust: 'ephemeral',
      title: '发布配置确认',
      interaction: {
        fallbackPrompt: '请选择发布环境与版本备注：',
        submitLabel: '确认答复',
        cancelLabel: '暂不发布',
      },
      render: { kind: 'iframe', html: '<div>broken</div>', renderTimeoutMs: 0 },
    });

    // 模拟沙箱崩溃
    engine.reportFault('consult.crash', 'runtime-error', 'SyntaxError: Unexpected token');

    const fallbackCard = anchor.shadowRoot!.querySelector(
      '[data-star-interaction-fallback="consult.crash"]',
    );
    expect(fallbackCard).not.toBeNull();
    expect(fallbackCard!.textContent).toContain('请选择发布环境与版本备注：');

    const textarea = fallbackCard!.querySelector(
      '[data-star-fallback-input="consult.crash"]',
    ) as HTMLTextAreaElement;
    const submitBtn = fallbackCard!.querySelector(
      '[data-star-fallback-submit="consult.crash"]',
    ) as HTMLButtonElement;

    // 空内容直接点击提交不误触发回流
    submitBtn.click();
    expect(onInteraction).not.toHaveBeenCalled();

    // 输入内容后点击提交 → 以 source='fallback' 回流并自动清理兜底卡
    textarea.value = 'staging，灰度 10%';
    submitBtn.click();
    expect(onInteraction).toHaveBeenCalledTimes(1);
    expect(onInteraction).toHaveBeenCalledWith(
      expect.objectContaining({
        mountId: 'consult.crash',
        status: 'responded',
        data: { text: 'staging，灰度 10%' },
        source: 'fallback',
      }),
    );
    expect(
      anchor.shadowRoot!.querySelector('[data-star-interaction-fallback="consult.crash"]'),
    ).toBeNull();

    // 再次挂载并测试原生兜底卡片的取消按钮
    engine.mount({
      id: 'consult.crash.cancel',
      ownerId: 'llm-session',
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      trust: 'ephemeral',
      interaction: { fallbackPrompt: '确认删除？' },
      render: { kind: 'iframe', html: '<div>broken</div>', renderTimeoutMs: 0 },
    });
    engine.reportFault('consult.crash.cancel', 'empty-render', '空白输出');
    const cancelBtn = anchor.shadowRoot!.querySelector(
      '[data-star-fallback-cancel="consult.crash.cancel"]',
    ) as HTMLButtonElement;
    cancelBtn.click();
    expect(onInteraction).toHaveBeenCalledWith(
      expect.objectContaining({
        mountId: 'consult.crash.cancel',
        status: 'cancelled',
        source: 'fallback',
      }),
    );

    runtime.dispose();
  });
});
