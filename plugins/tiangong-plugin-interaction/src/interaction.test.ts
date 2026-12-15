import { describe, expect, it } from 'vitest';
import type { ToolInvocation } from '@tiangong/plugin-sdk';

import {
  USER_TIMEOUT_MS,
  approvalOpinion,
  createSettlementGuard,
  isAlreadyClosedError,
  parseInvocation,
  payloadResult,
  readHostSessionId,
  userClosedFeedback,
} from './interaction';

function invocation(argumentsValue: Record<string, unknown>): ToolInvocation {
  return {
    invocation_id: 'invocation-1',
    session_id: 'session-1',
    tool_call_id: 'tool-call-1',
    name: 'request_user',
    arguments: argumentsValue,
    created_at: '2026-08-18T20:00:00.000',
  };
}

describe('interaction 业务边界', () => {
  it('由插件按调用创建时间独立计算 2 分钟截止时间', () => {
    const request = parseInvocation(invocation({
      kind: 'approval',
      title: '是否继续',
    }));

    expect(request.deadlineMs - request.createdAtMs).toBe(USER_TIMEOUT_MS);
    expect(USER_TIMEOUT_MS).toBe(120_000);
  });

  it('审批不需要宿主挑战并以普通工具结果返回用户意见', () => {
    const request = parseInvocation(invocation({
      kind: 'approval',
      title: '是否继续',
    }));
    const result = payloadResult(
      request.invocationId,
      request.kind,
      'answered',
      { result: approvalOpinion('approve') },
      true,
    );

    expect(JSON.parse(result.summary)).toEqual({
      status: 'answered',
      kind: 'approval',
      request_id: 'invocation-1',
      result: { decision: 'approve' },
    });
    expect(result).toEqual({
      ok: true,
      summary: result.summary,
      stdout: '',
      stderr: '',
      exit_code: 0,
    });
  });

  it('关闭界面时向 Agent 返回明确的取消原因', () => {
    const result = payloadResult(
      'invocation-1',
      'confirm',
      'cancelled',
      userClosedFeedback(),
      false,
    );

    expect(JSON.parse(result.summary)).toEqual({
      status: 'cancelled',
      kind: 'confirm',
      request_id: 'invocation-1',
      reason: '用户关闭了相关操作',
      message: '用户关闭了相关操作',
    });
    expect(result.stderr).toBe('用户关闭了相关操作');
  });

  it('选择和表单参数规则完全由插件校验', () => {
    expect(() => parseInvocation(invocation({
      kind: 'choice',
      title: '请选择',
    }))).toThrow('options 必须是非空字符串数组');

    expect(() => parseInvocation(invocation({
      kind: 'form',
      title: '请填写',
      fields: [
        { key: 'name', label: '名称', type: 'string' },
        { key: 'name', label: '重复名称', type: 'string' },
      ],
    }))).toThrow('fields 包含重复 key：name');
  });

  it('兼容繁星 context.data.session、旧版 context.session 与 scopeId 读取当前会话', () => {
    expect(readHostSessionId({
      anchor: 'slot.interaction.interaction.v1',
      scopeId: 'scope-fallback',
      data: { session: { id: 'session-stars' } },
    })).toBe('session-stars');

    expect(readHostSessionId({
      type: 'tiangong_host_context',
      session: { id: 'session-legacy' },
    })).toBe('session-legacy');

    expect(readHostSessionId({
      anchor: 'slot.interaction.interaction.v1',
      scopeId: 'session-scope-only',
      data: {},
    })).toBe('session-scope-only');

    expect(readHostSessionId({ data: { session: { id: '   ' } } })).toBeNull();
    expect(readHostSessionId(null)).toBeNull();
  });

  it('单次结算守卫保证提交、取消、超时与迟到重放各自只结算一次', () => {
    const guard = createSettlementGuard();

    // 进行中阻塞并发重复结算（连击提交、提交并发取消/超时）
    expect(guard.tryBegin('inv-1')).toBe(true);
    expect(guard.isLocked('inv-1')).toBe(true);
    expect(guard.tryBegin('inv-1')).toBe(false);

    // 成功结算后保持终态，即便 tool.closed 尚未到达也不可再次结算
    guard.markSettled('inv-1');
    expect(guard.isLocked('inv-1')).toBe(true);
    expect(guard.tryBegin('inv-1')).toBe(false);

    // 瞬时错误（未超时、未闭合）允许释放并重试
    expect(guard.tryBegin('inv-2')).toBe(true);
    expect(guard.handleFailure('inv-2', { error: new Error('network hiccup') })).toBe(true);
    expect(guard.isLocked('inv-2')).toBe(false);
    expect(guard.tryBegin('inv-2')).toBe(true);

    // 请求在途期间收到宿主权威 tool.closed 后，即便原请求失败也绝不回退或二次结算
    guard.markClosed('inv-2');
    expect(guard.handleFailure('inv-2', { error: new Error('network hiccup') })).toBe(false);
    expect(guard.isLocked('inv-2')).toBe(true);
    expect(guard.tryBegin('inv-2')).toBe(false);

    // 后端返回已闭合错误或标记 terminal（超时）时进入终态
    expect(guard.tryBegin('inv-3')).toBe(true);
    expect(isAlreadyClosedError(new Error('TS 工具调用不存在或已闭合'))).toBe(true);
    expect(guard.handleFailure('inv-3', { error: new Error('TS 工具调用不存在或已闭合') })).toBe(false);
    expect(guard.tryBegin('inv-3')).toBe(false);

    expect(guard.tryBegin('inv-4')).toBe(true);
    expect(guard.handleFailure('inv-4', { terminal: true, error: new Error('timeout') })).toBe(false);
    expect(guard.tryBegin('inv-4')).toBe(false);

    // 卸载清理后释放状态
    guard.clear();
    expect(guard.isLocked('inv-1')).toBe(false);
  });
});
