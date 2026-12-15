import type {
  ToolClosed,
  ToolInvocation,
  ToolResolution,
} from '@tiangong/plugin-sdk';

export type InteractionKind = 'approval' | 'confirm' | 'choice' | 'multi_choice' | 'input' | 'form';
export type ApprovalOpinion = 'approve' | 'reject';
type RequestStatus = 'pending' | 'submitting' | ToolClosed['status'];

interface FormField {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  options?: string[];
  placeholder?: string;
  required?: boolean;
}

export interface InteractionRequest {
  invocationId: string;
  sessionId: string;
  kind: InteractionKind;
  title: string;
  description: string;
  question: string;
  options: string[];
  fields: FormField[];
  deadlineMs: number;
  createdAtMs: number;
  status: RequestStatus;
  error: string;
  selected: string[];
  values: Record<string, string | boolean>;
}

export const USER_TIMEOUT_MS = 120_000;
export const USER_CLOSED_MESSAGE = '用户关闭了相关操作';

export function approvalOpinion(decision: ApprovalOpinion) {
  return { decision } as const;
}

export function userClosedFeedback() {
  return {
    reason: USER_CLOSED_MESSAGE,
    message: USER_CLOSED_MESSAGE,
  } as const;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 兼容繁星 Shadow 上下文（`context.data.session.id` / `context.scopeId`）
 * 与旧版扁平上下文（`context.session.id`）读取当前会话 ID。
 */
export function readHostSessionId(context: unknown): string | null {
  if (!isRecord(context)) return null;
  const nestedData = isRecord(context.data) ? context.data : null;
  const session = (nestedData && isRecord(nestedData.session) ? nestedData.session : null)
    ?? (isRecord(context.session) ? context.session : null);
  if (session && typeof session.id === 'string' && session.id.trim()) {
    return session.id.trim();
  }
  if (typeof context.scopeId === 'string' && context.scopeId.trim()) {
    return context.scopeId.trim();
  }
  return null;
}

export function isAlreadyClosedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /已闭合|不存在|已关闭/.test(message);
}

export interface SettlementGuard {
  /** 是否已被受理（进行中或已终态结算），用于阻止重复提交/取消/超时或迟到重放。 */
  isLocked(invocationId: string): boolean;
  /** 原子占用单次结算权；若已有结算进行中或已终态完成则返回 false。 */
  tryBegin(invocationId: string): boolean;
  /** 结算成功：进入终态，后续任何路径均不得再次结算。 */
  markSettled(invocationId: string): void;
  /** 收到宿主权威 `tool.closed`：进入终态并释放进行中状态。 */
  markClosed(invocationId: string): void;
  /**
   * 结算失败时释放进行中占用。
   * 返回 `true` 表示可回退 pending 重试；返回 `false` 表示已终态（超时/已闭合/已关闭），不得回退。
   */
  handleFailure(invocationId: string, options?: { terminal?: boolean; error?: unknown }): boolean;
  /** 卸载清理。 */
  clear(): void;
}

export function createSettlementGuard(): SettlementGuard {
  const inFlight = new Set<string>();
  const settled = new Set<string>();

  return {
    isLocked(invocationId: string) {
      return settled.has(invocationId) || inFlight.has(invocationId);
    },
    tryBegin(invocationId: string) {
      if (settled.has(invocationId) || inFlight.has(invocationId)) return false;
      inFlight.add(invocationId);
      return true;
    },
    markSettled(invocationId: string) {
      inFlight.delete(invocationId);
      settled.add(invocationId);
    },
    markClosed(invocationId: string) {
      inFlight.delete(invocationId);
      settled.add(invocationId);
    },
    handleFailure(invocationId: string, options = {}) {
      inFlight.delete(invocationId);
      if (options.terminal || settled.has(invocationId) || isAlreadyClosedError(options.error)) {
        settled.add(invocationId);
        return false;
      }
      return true;
    },
    clear() {
      inFlight.clear();
      settled.clear();
    },
  };
}

function optionalText(value: unknown, fallback = ''): string {
  if (typeof value !== 'string') return fallback;
  return value.trim() || fallback;
}

function parseOptions(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${fieldName} 必须是非空字符串数组`);
  }
  const options = value.map((item) => {
    if (typeof item !== 'string' || item.trim() === '') {
      throw new Error(`${fieldName} 必须是非空字符串数组`);
    }
    return item.trim();
  });
  if (new Set(options).size !== options.length) {
    throw new Error(`${fieldName} 不能包含重复项`);
  }
  return options;
}

function parseFields(value: unknown): FormField[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('fields 必须是非空字段数组');
  }
  const keys = new Set<string>();
  return value.map((item, index) => {
    if (!isRecord(item)) throw new Error(`fields[${index}] 必须是对象`);
    const key = optionalText(item.key);
    if (!key) throw new Error(`fields[${index}] 缺少 key`);
    if (keys.has(key)) throw new Error(`fields 包含重复 key：${key}`);
    keys.add(key);
    const type = optionalText(item.type, 'string');
    if (!['string', 'number', 'boolean', 'select'].includes(type)) {
      throw new Error(`fields[${index}] 的 type 无效`);
    }
    return {
      key,
      label: optionalText(item.label, key),
      type: type as FormField['type'],
      options: type === 'select' ? parseOptions(item.options, `fields[${index}].options`) : undefined,
      placeholder: optionalText(item.placeholder) || undefined,
      required: item.required === true,
    };
  });
}

export function parseInvocation(
  invocation: ToolInvocation,
  currentTimeMs = Date.now(),
): InteractionRequest {
  if (invocation.name !== 'request_user') {
    throw new Error(`不支持工具 ${invocation.name}`);
  }
  if (!isRecord(invocation.arguments)) throw new Error('工具参数必须是对象');
  const args = invocation.arguments;
  const rawKind = optionalText(args.kind);
  if (!['approval', 'confirm', 'choice', 'multi_choice', 'input', 'form'].includes(rawKind)) {
    throw new Error(rawKind ? `kind 无效：${rawKind}` : '缺少 kind');
  }
  const kind = rawKind as InteractionKind;
  const parsedCreatedAt = Date.parse(invocation.created_at);
  const createdAtMs = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : currentTimeMs;

  return {
    invocationId: invocation.invocation_id,
    sessionId: invocation.session_id,
    kind,
    title: optionalText(args.title, '需要您的输入'),
    description: optionalText(args.description),
    question: optionalText(args.question),
    options: kind === 'choice' || kind === 'multi_choice'
      ? parseOptions(args.options, 'options')
      : [],
    fields: kind === 'form' ? parseFields(args.fields) : [],
    deadlineMs: createdAtMs + USER_TIMEOUT_MS,
    createdAtMs,
    status: 'pending',
    error: '',
    selected: [],
    values: {},
  };
}

export function payloadResult(
  invocationId: string,
  kind: InteractionKind | 'unknown',
  status: 'answered' | 'expired' | 'cancelled' | 'invalid',
  extra: Record<string, unknown>,
  ok: boolean,
): ToolResolution['result'] {
  const payload = JSON.stringify({
    status,
    kind,
    request_id: invocationId,
    ...extra,
  });
  return {
    ok,
    summary: payload,
    stdout: '',
    stderr: ok ? '' : String(extra.message ?? '用户征询未完成'),
    exit_code: ok ? 0 : 1,
  };
}
