/**
 * 宿主上下文归一化（繁星 Shadow 视图与旧容器降级路径共用）。
 *
 * 两种容器注入的形态不同，页面只认这一份只读视图：
 * - 繁星 Shadow：注入 AnchorContext，业务数据在 `data` 内
 *   （`data.session.id` / `data.session.workspace` / `data.app.instance_id` / `data.app.visible`），
 *   作用域可能同时出现在顶层 `scopeId`；
 * - 旧容器（繁星未附着时的降级路径）：注入 `tiangong_host_context`，
 *   `session` 与 `app` 位于顶层。
 */
export interface PluginCreatorHostContext {
  /** 当前会话 ID；缺失为空串。 */
  sessionId: string;
  /** 当前会话工作目录；缺失为空串。 */
  workspace: string;
  /** 拓展区标签业务实例编号（或后台执行壳编号）；缺失为空串。 */
  instanceId: string;
  /** 当前视图是否可见（后台执行壳或非激活标签为 false；未声明时默认 true）。 */
  visible: boolean;
  theme: 'light' | 'dark';
}

const EMPTY_CONTEXT: PluginCreatorHostContext = {
  sessionId: '',
  workspace: '',
  instanceId: '',
  visible: true,
  theme: 'light',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 读取任意容器上下文，缺失或形态不符时返回默认上下文。 */
export function readHostContext(raw: unknown): PluginCreatorHostContext {
  const outer = asRecord(raw);
  if (!outer) return { ...EMPTY_CONTEXT };
  const data = asRecord(outer.data) ?? outer;
  const session = asRecord(data.session) ?? asRecord(outer.session);
  const app = asRecord(data.app) ?? asRecord(outer.app);
  const sessionId = asText(session?.id) || asText(outer.scopeId);
  const visible = typeof app?.visible === 'boolean' ? app.visible : true;
  const theme = data.theme === 'dark' || outer.theme === 'dark' ? 'dark' : 'light';
  return {
    sessionId,
    workspace: asText(session?.workspace),
    instanceId: asText(app?.instance_id),
    visible,
    theme,
  };
}

/**
 * 上下文变化后是否应刷新项目列表：
 * - 页面从不可见切回可见（如从其他标签或后台执行壳切回前台）；
 * - 页面处于可见态且切换到了新的会话；
 * 仅主题、工作区变化或处于隐藏态时不重复触发列表拉取。
 */
export function shouldRefreshOnContextChange(
  previous: PluginCreatorHostContext,
  next: PluginCreatorHostContext,
): boolean {
  if (!next.visible) return false;
  if (!previous.visible) return true;
  return previous.sessionId !== next.sessionId;
}

/**
 * 判断本视图实例是否应接应一条 `tool.requested` 调用：
 * - 当视图已绑定会话且调用也携带会话 ID 时，仅接应同会话调用，避免多会话串话；
 * - 任一侧未提供会话 ID（如独立调试或旧宿主）时放行。
 */
export function shouldHandleInvocation(
  context: PluginCreatorHostContext,
  invocationSessionId: unknown,
): boolean {
  const targetSession = asText(invocationSessionId);
  if (!context.sessionId || !targetSession) return true;
  return context.sessionId === targetSession;
}
