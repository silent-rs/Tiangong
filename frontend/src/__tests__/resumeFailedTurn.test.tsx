import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/tauri')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      resumeFailedTurn: vi.fn(),
      sendDesktopNotification: vi.fn(async () => false),
    },
  };
});

import { api, type Message, type TurnStatus } from '@/api/tauri';
import { AgentTurn } from '@/components/message/AgentTurn';
import { groupMessages, resumableTurnGroupKey } from '@/components/message/utils';
import { useStore } from '@/store/useStore';

const resumeMock = vi.mocked(api.resumeFailedTurn);

let sessionCounter = 0;
function nextSessionId(): string {
  sessionCounter += 1;
  return `resume-session-${sessionCounter}`;
}

function failedAnchor(
  id: string,
  elapsedMs = 60_000,
  status: TurnStatus = 'failed',
): Message {
  return {
    id,
    role: 'user',
    turn_status: status,
    elapsed_ms: elapsedMs,
    content: [{ type: 'text', text: '模型请求失败的那一轮' }],
    created_at: '2026-01-01T00:00:00.000Z',
  };
}

function errorNotice(id: string): Message {
  return {
    id,
    role: 'notice',
    content: [{ type: 'text', text: '[错误] 模型请求失败' }],
    created_at: '2026-01-01T00:00:01.000Z',
  };
}

function seedFailedSession(sessionId: string, status: TurnStatus = 'failed') {
  useStore.setState({
    activeSessionId: sessionId,
    newConversationId: null,
    isNewConversation: false,
    messages: [failedAnchor('anchor-1', 60_000, status), errorNotice('err-1')],
    runStatus: 'idle',
    runSummary: '',
    sessionRunStatuses: {},
    continuingTurnId: null,
  });
}

function anchorOf(sessionId: string): Message {
  const message = useStore.getState().messages.find((item) => item.id === 'anchor-1');
  if (!message) throw new Error(`缺少锚点消息（会话 ${sessionId}）`);
  return message;
}

describe('最新失败或已取消轮次的「继续本轮」入口判定', () => {
  const groups = [
    { key: 'u1', type: 'user' as const, messages: [] },
    { key: 't1', type: 'agent_turn' as const, messages: [] },
  ];

  it('最新一条执行链失败或用户取消且会话空闲时可继续', () => {
    const failed = new Map([['t1', { status: 'failed' }]]);
    expect(resumableTurnGroupKey(groups, failed, false)).toBe('t1');
    expect(resumableTurnGroupKey(groups, failed, true)).toBeNull();
    const cancelled = new Map([['t1', { status: 'cancelled' }]]);
    expect(resumableTurnGroupKey(groups, cancelled, false)).toBe('t1');
  });

  it('成功、历史轮次或末尾不是执行链时不提供', () => {
    expect(
      resumableTurnGroupKey(groups, new Map([['t1', { status: 'success' }]]), false),
    ).toBeNull();
    // 历史失败轮次：最后一条链已经是成功，不得在旧轮次上提供接续
    const historical = new Map([
      ['t0', { status: 'failed' }],
      ['t1', { status: 'success' }],
    ]);
    expect(resumableTurnGroupKey(groups, historical, false)).toBeNull();
    // 末尾是尚未执行的用户消息（没有执行链）
    const tailUser = [...groups, { key: 'u2', type: 'user' as const, messages: [] }];
    expect(
      resumableTurnGroupKey(tailUser, new Map([['t1', { status: 'failed' }]]), false),
    ).toBeNull();
    expect(resumableTurnGroupKey(groups, new Map([['t1', {}]]), false)).toBeNull();
  });

  it('失败轮次分组后最后一条是执行链（按钮挂在该组尾部）', () => {
    const grouped = groupMessages([failedAnchor('anchor-1'), errorNotice('err-1')]);
    const last = grouped[grouped.length - 1];
    expect(last.type).toBe('agent_turn');
  });
});

describe('AgentTurn 失败状态行的「继续本轮」操作', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  const render = async (props: Partial<Parameters<typeof AgentTurn>[0]> = {}) => {
    await act(async () => {
      root.render(
        <AgentTurn
          messages={[failedAnchor('anchor-1'), errorNotice('err-1')]}
          streamingMessageId={null}
          streamingContent=""
          streamingReasoningContent=""
          isActive={false}
          turnStatus="failed"
          turnElapsedMs={60_000}
          {...props}
        />,
      );
    });
  };

  it('可继续时展示「继续本轮」与「补充说明后继续」，点击分别回调', async () => {
    const onContinueTurn = vi.fn();
    const onSupplementTurn = vi.fn();
    await render({ canContinue: true, onContinueTurn, onSupplementTurn });

    const continueButton = container.querySelector('button[data-action="continue-turn"]') as HTMLButtonElement | null;
    const supplementButton = container.querySelector('button[data-action="supplement-turn"]') as HTMLButtonElement | null;
    expect(continueButton?.textContent).toContain('继续本轮');
    expect(supplementButton?.textContent).toContain('补充说明后继续');
    expect(continueButton?.disabled).toBe(false);

    await act(async () => continueButton!.click());
    expect(onContinueTurn).toHaveBeenCalledTimes(1);
    await act(async () => supplementButton!.click());
    expect(onSupplementTurn).toHaveBeenCalledTimes(1);
  });

  it('不可继续（历史失败轮次/执行中）时不渲染入口', async () => {
    await render({ canContinue: false, onContinueTurn: vi.fn() });
    expect(container.querySelector('button[data-action="continue-turn"]')).toBeNull();
    expect(container.querySelector('button[data-action="supplement-turn"]')).toBeNull();
  });

  it('请求进行中按钮禁用并展示继续中', async () => {
    await render({ canContinue: true, continuing: true, onContinueTurn: vi.fn() });
    const continueButton = container.querySelector('button[data-action="continue-turn"]') as HTMLButtonElement | null;
    expect(continueButton?.disabled).toBe(true);
    expect(continueButton?.textContent).toContain('正在继续');
  });

  it('成功轮次不展示失败状态行与继续入口', async () => {
    await render({ canContinue: false, turnStatus: 'success' });
    expect(container.textContent).not.toContain('继续本轮');
  });
});

describe('continueFailedTurn：显式接续不追加用户消息', () => {
  beforeEach(() => {
    resumeMock.mockReset();
    useStore.setState({ continuingTurnId: null, runStatus: 'idle', runSummary: '', sessionRunStatuses: {} });
  });

  it('受理后原轮次就地进入执行中，轮次 ID 与耗时不变，不新增用户消息', async () => {
    const sessionId = nextSessionId();
    resumeMock.mockResolvedValue(undefined);
    seedFailedSession(sessionId);

    const pending = useStore.getState().continueFailedTurn();
    // 乐观进入执行态：失败状态行就地收回
    expect(useStore.getState().runStatus).toBe('executing');
    expect(useStore.getState().continuingTurnId).toBe('anchor-1');
    expect(anchorOf(sessionId).turn_status).toBe('processing');

    const result = await pending;
    expect(result).toEqual({ ok: true });
    expect(resumeMock).toHaveBeenCalledTimes(1);
    expect(resumeMock).toHaveBeenCalledWith(sessionId);
    // 没有新增用户气泡/用户消息
    expect(useStore.getState().messages.filter((message) => message.role === 'user')).toHaveLength(1);
    expect(anchorOf(sessionId).turn_status).toBe('processing');
    expect(anchorOf(sessionId).elapsed_ms).toBe(60_000);

    // 终态事件收尾：原轮次按真实结果回到终态，累计耗时不清零
    act(() => {
      useStore.getState().applyStreamEvents([
        { session_id: sessionId, event: { type: 'done' } as never },
      ]);
    });
    expect(useStore.getState().runStatus).toBe('idle');
    expect(anchorOf(sessionId).turn_status).toBe('success');
    expect(anchorOf(sessionId).elapsed_ms).toBe(60_000);
  });

  it('未受理时返回原因并回滚乐观执行态，不停在假运行态', async () => {
    const sessionId = nextSessionId();
    resumeMock.mockRejectedValue(new Error('无法继续本轮：该轮次已完成，无需继续'));
    seedFailedSession(sessionId);

    const result = await useStore.getState().continueFailedTurn();
    expect(result).toEqual({ ok: false, error: '无法继续本轮：该轮次已完成，无需继续' });
    expect(useStore.getState().runStatus).toBe('idle');
    expect(useStore.getState().runSummary).toBe('');
    expect(useStore.getState().sessionRunStatuses[sessionId]).toBeUndefined();
    expect(useStore.getState().continuingTurnId).toBeNull();
    expect(anchorOf(sessionId).turn_status).toBe('failed');
    expect(useStore.getState().messages).toHaveLength(2);
  });

  it('用户主动取消的轮次同样可继续；未受理回滚恢复已取消状态', async () => {
    const sessionId = nextSessionId();
    resumeMock.mockResolvedValue(undefined);
    seedFailedSession(sessionId, 'cancelled');

    const pending = useStore.getState().continueFailedTurn();
    expect(useStore.getState().runStatus).toBe('executing');
    expect(anchorOf(sessionId).turn_status).toBe('processing');
    expect(await pending).toEqual({ ok: true });
    expect(resumeMock).toHaveBeenCalledWith(sessionId);

    // 未受理时回滚必须恢复「已取消」，不能误写成失败
    const rejectedSession = nextSessionId();
    resumeMock.mockRejectedValue(new Error('该轮次已不可继续，请刷新后重试'));
    seedFailedSession(rejectedSession, 'cancelled');
    const rejected = await useStore.getState().continueFailedTurn();
    expect(rejected).toEqual({ ok: false, error: '该轮次已不可继续，请刷新后重试' });
    expect(useStore.getState().runStatus).toBe('idle');
    expect(anchorOf(rejectedSession).turn_status).toBe('cancelled');
  });

  it('连点只调用一次后端；忙碌或目标失效时不调用', async () => {
    const sessionId = nextSessionId();
    let release!: () => void;
    resumeMock.mockImplementation(() => new Promise<void>((resolve) => {
      release = resolve;
    }));
    seedFailedSession(sessionId);

    const first = useStore.getState().continueFailedTurn();
    const second = await useStore.getState().continueFailedTurn();
    expect(second.ok).toBe(false);
    expect(resumeMock).toHaveBeenCalledTimes(1);
    release();
    await first;

    // 忙碌会话：不调用后端
    resumeMock.mockClear();
    const busySession = nextSessionId();
    seedFailedSession(busySession);
    useStore.setState({ sessionRunStatuses: { [busySession]: 'executing' } });
    const busy = await useStore.getState().continueFailedTurn();
    expect(busy.ok).toBe(false);
    expect(busy.error).toContain('正在执行');
    expect(resumeMock).not.toHaveBeenCalled();

    // 最新轮次已完成：不调用后端
    const completedSession = nextSessionId();
    seedFailedSession(completedSession);
    useStore.setState({ messages: [failedAnchor('anchor-1', 60_000, 'success'), errorNotice('err-1')] });
    const completed = await useStore.getState().continueFailedTurn();
    expect(completed.ok).toBe(false);
    expect(resumeMock).not.toHaveBeenCalled();
  });
});
