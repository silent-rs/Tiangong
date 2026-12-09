import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/api/tauri', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/api/tauri')>();
  return {
    ...actual,
    api: {
      ...actual.api,
      setInputCache: vi.fn(),
      getInputCache: vi.fn(),
      sendMessage: vi.fn(),
      appendMessage: vi.fn(),
      cancelTurn: vi.fn(),
      switchSession: vi.fn(),
      loadSession: vi.fn(),
      getSessions: vi.fn(),
    },
  };
});

import { api, type InputCache, type RawAttachment } from '@/api/tauri';
import { emptyInputCache } from '@/store/inputCache';
import { useStore } from '@/store/useStore';

const setInputCacheMock = vi.mocked(api.setInputCache);
const sendMessageMock = vi.mocked(api.sendMessage);
const appendMessageMock = vi.mocked(api.appendMessage);
const cancelTurnMock = vi.mocked(api.cancelTurn);

let sessionCounter = 0;

function nextSessionId(prefix = 'queue-session'): string {
  sessionCounter += 1;
  return `${prefix}-${sessionCounter}`;
}

function seedSession(
  sessionId: string,
  options: { running?: boolean; text?: string; attachments?: RawAttachment[]; revision?: number } = {},
) {
  useStore.setState({
    activeSessionId: sessionId,
    newConversationId: null,
    isNewConversation: false,
    runStatus: options.running ? 'executing' : 'idle',
    runSummary: options.running ? '正在处理' : '',
    sessionRunStatuses: options.running ? { [sessionId]: 'executing' } : {},
    inputCaches: {
      [sessionId]: {
        ...emptyInputCache(),
        text: options.text ?? '',
        attachments: options.attachments ?? [],
        revision: options.revision ?? 1,
      },
    },
    inputQueues: {},
  });
}

async function flushMicrotasks(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('输入队列自动接续与「立即发送」状态自愈', () => {
  beforeEach(() => {
    setInputCacheMock.mockReset();
    sendMessageMock.mockReset();
    appendMessageMock.mockReset();
    cancelTurnMock.mockReset();
    setInputCacheMock.mockImplementation(async (_key, cache: InputCache) => ({
      ...cache,
      attachments: cache.attachments.map((item) => ({ ...item })),
    }));
    sendMessageMock.mockResolvedValue(undefined);
    appendMessageMock.mockResolvedValue(true);
    cancelTurnMock.mockResolvedValue(true);
  });

  it('done 与 error（含取消）结束后均自动接续执行队列中的后续消息', async () => {
    const sid = nextSessionId('chain');
    seedSession(sid, { running: true });
    useStore.getState().setInputCacheText(sid, '第一条排队消息');
    useStore.getState().enqueueInputMessage(sid);
    useStore.getState().setInputCacheText(sid, '第二条排队消息');
    useStore.getState().enqueueInputMessage(sid);
    expect(useStore.getState().inputQueues[sid]?.map((m) => m.text)).toEqual([
      '第一条排队消息',
      '第二条排队消息',
    ]);

    // 第一轮以 error（已取消）结束 → 自动接续第一条排队消息
    useStore.getState().applyStreamEvents([
      { session_id: sid, event: { type: 'error', message: '已取消' } },
    ]);
    await flushMicrotasks();

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0][1]).toBe('第一条排队消息');
    expect(useStore.getState().inputQueues[sid]?.map((m) => m.text)).toEqual(['第二条排队消息']);
    expect(useStore.getState().sessionRunStatuses[sid]).toBe('executing');

    // 第二轮以 done 结束 → 自动接续第二条排队消息
    useStore.getState().applyStreamEvents([
      { session_id: sid, event: { type: 'done' } },
    ]);
    await flushMicrotasks();

    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(sendMessageMock.mock.calls[1][1]).toBe('第二条排队消息');
    expect(useStore.getState().inputQueues[sid] ?? []).toHaveLength(0);
  });

  it('sendMessage 尚未返回时本轮已收到 done：不覆写回 executing，结算后立即自动放行队列', async () => {
    const sid = nextSessionId('fast-turn');
    seedSession(sid, { running: false, text: '首条消息', revision: 1 });

    let releaseFirstSend!: () => void;
    sendMessageMock.mockImplementationOnce(
      () => new Promise<void>((resolve) => {
        releaseFirstSend = resolve;
      }),
    );

    const firstSendPromise = useStore
      .getState()
      .sendMessage(sid, '首条消息', [], 1);
    await flushMicrotasks();

    // 首条消息仍处于 is_sending 期间，通过 submitExternalText 入队第二条消息
    useStore.getState().submitExternalText(sid, '紧跟其后的消息', 'full_trust');
    expect(useStore.getState().inputQueues[sid]?.map((m) => m.text)).toEqual(['紧跟其后的消息']);

    // 首轮在 sendMessage await 返回前就已完成（done 到达时因 is_sending 避让）
    useStore.getState().applyStreamEvents([
      { session_id: sid, event: { type: 'done' } },
    ]);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(useStore.getState().sessionRunStatuses[sid]).toBeUndefined();

    // 首条 sendMessage 返回结算：不得把状态覆写回 executing，且立即补放行队列
    releaseFirstSend();
    await firstSendPromise;
    await flushMicrotasks();

    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(sendMessageMock.mock.calls[1][1]).toBe('紧跟其后的消息');
    expect(useStore.getState().inputQueues[sid] ?? []).toHaveLength(0);
  });

  it('前端误停留在 executing 时点击「立即发送」：后端 append 返回 false 后自愈并回落到 sendMessage', async () => {
    const sid = nextSessionId('stale-executing');
    seedSession(sid, { running: true });
    useStore.getState().setInputCacheText(sid, '被卡住的排队消息');
    useStore.getState().enqueueInputMessage(sid);
    const queuedId = useStore.getState().inputQueues[sid][0].id;

    // 模拟后端实际已无活跃任务，append_message 返回 false
    appendMessageMock.mockResolvedValueOnce(false);

    const ok = await useStore.getState().steerQueuedInputMessage(sid, queuedId);

    expect(ok).toBe(true);
    expect(appendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0][1]).toBe('被卡住的排队消息');
    expect(useStore.getState().inputQueues[sid] ?? []).toHaveLength(0);
    expect(useStore.getState().sessionRunStatuses[sid]).toBe('executing');
  });

  it('前端误判为空闲而后端实际正在执行：手动「立即发送」回落到 appendMessage，自动放行回插并纠正为 executing', async () => {
    const sid = nextSessionId('backend-busy');
    seedSession(sid, { running: false });
    useStore.getState().setInputCacheText(sid, '消息 A');
    useStore.getState().enqueueInputMessage(sid);
    const idA = useStore.getState().inputQueues[sid][0].id;

    // 场景 1：自动放行撞上后端「目标会话已在执行」→ 纠正前端为 executing 并保留在队列，等该轮结束后自动发送
    sendMessageMock.mockRejectedValueOnce(new Error('目标会话已在执行，请使用追加消息'));
    const autoOk = await useStore.getState().dequeueNextQueuedInput(sid);
    expect(autoOk).toBe(false);
    expect(useStore.getState().sessionRunStatuses[sid]).toBe('executing');
    expect(useStore.getState().inputQueues[sid]?.map((m) => m.id)).toEqual([idA]);

    // 该轮结束 → 队列自动放行成功
    useStore.getState().applyStreamEvents([
      { session_id: sid, event: { type: 'done' } },
    ]);
    await flushMicrotasks();
    expect(sendMessageMock).toHaveBeenCalledTimes(2);
    expect(sendMessageMock.mock.calls[1][1]).toBe('消息 A');
    expect(useStore.getState().inputQueues[sid] ?? []).toHaveLength(0);

    // 场景 2：手动点击「立即发送」时前端误判空闲、后端正在执行 → 立即回落走 appendMessage 引导投递
    seedSession(sid, { running: false });
    useStore.getState().setInputCacheText(sid, '立即引导消息');
    useStore.getState().enqueueInputMessage(sid);
    const idB = useStore.getState().inputQueues[sid][0].id;

    sendMessageMock.mockRejectedValueOnce(new Error('目标会话已在执行，请使用追加消息'));
    appendMessageMock.mockResolvedValueOnce(true);
    const manualOk = await useStore.getState().steerQueuedInputMessage(sid, idB);

    expect(manualOk).toBe(true);
    expect(appendMessageMock).toHaveBeenCalledTimes(1);
    expect(appendMessageMock.mock.calls[0][1]).toBe('立即引导消息');
    expect(useStore.getState().inputQueues[sid] ?? []).toHaveLength(0);
  });

  it('done 之后晚到的被动流事件不会把空闲会话重新拉回 executing', async () => {
    const sid = nextSessionId('late-events');
    seedSession(sid, { running: true });

    useStore.getState().applyStreamEvents([
      { session_id: sid, event: { type: 'done' } },
      { session_id: sid, event: { type: 'turn_elapsed', seconds: 3 } },
      { session_id: sid, event: { type: 'token_usage', source: 'react-round-1', usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } } },
      { session_id: sid, event: { type: 'context_compressed', action: 'noop', summary_up_to: 0, remaining_messages: 1 } },
      {
        session_id: sid,
        event: {
          type: 'session_message_upsert',
          message: { id: 'm1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], created_at: '2026-01-01 00:00:00' },
        },
      },
    ]);

    expect(useStore.getState().runStatus).toBe('idle');
    expect(useStore.getState().sessionRunStatuses[sid]).toBeUndefined();
  });

  it('起轮与 done 落在同一批流事件中也能触发队列自动放行', async () => {
    const sid = nextSessionId('same-batch');
    seedSession(sid, { running: false });
    useStore.getState().setInputCacheText(sid, '待放行消息');
    useStore.getState().enqueueInputMessage(sid);

    useStore.getState().applyStreamEvents([
      { session_id: sid, event: { type: 'user_message', message_id: 'ext-1', content: '后台触发' } },
      { session_id: sid, event: { type: 'done' } },
    ]);
    await flushMicrotasks();

    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0][1]).toBe('待放行消息');
    expect(useStore.getState().inputQueues[sid] ?? []).toHaveLength(0);
  });

  it('带附件消息入队清空草稿与 preserveDraft 自动放行期间，均通过 retainedAttachmentPaths 保护归档附件', async () => {
    vi.useFakeTimers();
    try {
      const sid = nextSessionId('attachments');
      const queuedImg: RawAttachment = {
        kind: 'image',
        source: '/Users/me/.tiangong/media/queued.png',
        original_name: 'queued.png',
        mime_type: 'image/png',
      };
      const draftImg: RawAttachment = {
        kind: 'image',
        source: '/Users/me/.tiangong/media/draft.png',
        original_name: 'draft.png',
        mime_type: 'image/png',
      };
      seedSession(sid, { running: true, text: '看图', attachments: [queuedImg], revision: 2 });

      // 入队后清空草稿，等待防抖同步触发
      useStore.getState().enqueueInputMessage(sid);
      await vi.advanceTimersByTimeAsync(250);

      expect(setInputCacheMock).toHaveBeenCalled();
      const afterEnqueueCall = setInputCacheMock.mock.calls.at(-1);
      expect(afterEnqueueCall?.[3]).toEqual(['/Users/me/.tiangong/media/queued.png']);

      // 用户继续编辑带附件的草稿，随后前轮结束自动放行
      useStore.getState().setInputCacheText(sid, '新草稿');
      useStore.getState().setInputCacheAttachments(sid, [draftImg]);
      setInputCacheMock.mockClear();

      useStore.getState().applyStreamEvents([
        { session_id: sid, event: { type: 'done' } },
      ]);
      await flushMicrotasks();

      // 放行调用 setInputCache（claim）时必须同时保留 queuedImg 与 draftImg
      const claimCall = setInputCacheMock.mock.calls.find((call) => call[2] !== undefined);
      expect(claimCall).toBeDefined();
      expect(claimCall?.[3]).toEqual(
        expect.arrayContaining([
          '/Users/me/.tiangong/media/queued.png',
          '/Users/me/.tiangong/media/draft.png',
        ]),
      );
      expect(sendMessageMock).toHaveBeenCalledTimes(1);
      expect(useStore.getState().inputCaches[sid].attachments).toEqual([draftImg]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancelTurn 后端回报 false（无活跃任务）时归位空闲并自动放行队列', async () => {
    const sid = nextSessionId('stale-cancel');
    seedSession(sid, { running: true });
    useStore.getState().setInputCacheText(sid, '取消后待续消息');
    useStore.getState().enqueueInputMessage(sid);

    cancelTurnMock.mockResolvedValueOnce(false);
    const cancelled = await useStore.getState().cancelTurn();
    await flushMicrotasks();

    expect(cancelled).toBe(false);
    expect(sendMessageMock).toHaveBeenCalledTimes(1);
    expect(sendMessageMock.mock.calls[0][1]).toBe('取消后待续消息');
    expect(useStore.getState().inputQueues[sid] ?? []).toHaveLength(0);
  });
});
