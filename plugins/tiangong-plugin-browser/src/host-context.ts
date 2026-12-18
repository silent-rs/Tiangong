/**
 * 宿主上下文归一化（繁星 Shadow 视图与旧容器降级路径共用）。
 *
 * 两种容器注入的形态不同，浏览器界面与工具壳统一只认这一份只读视图：
 * - 繁星 Shadow：注入 AnchorContext，业务数据在 `data` 内
 *   （`data.session.id` / `data.session.workspace` / `data.app.instance_id` / `data.app.visible`），
 *   作用域可能同时出现在顶层 `scopeId`；
 * - 旧容器（繁星未附着时的降级路径）：注入 `tiangong_host_context`，
 *   `session` 与 `app` 位于顶层。
 */
export const GLOBAL_SCOPE = '__global__';
export const GENERIC_BACKGROUND_INSTANCE_ID = 'bg-browser';

export interface BrowserHostContext {
  /** 当前会话 ID；缺失为空串。 */
  sessionId: string;
  /** 归属作用域（无活跃会话时回退 '__global__'）。 */
  scopeId: string;
  /** 当前会话工作目录；缺失为空串。 */
  workspace: string;
  /** 拓展区标签业务实例编号（或后台执行壳编号）；缺失为空串。 */
  instanceId: string;
  /** 当前视图是否处于可见态（仅显式 `app.visible === true` 时为 true）。 */
  visible: boolean;
  theme: 'light' | 'dark';
}

const EMPTY_CONTEXT: BrowserHostContext = {
  sessionId: '',
  scopeId: GLOBAL_SCOPE,
  workspace: '',
  instanceId: '',
  visible: false,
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
export function readHostContext(raw: unknown): BrowserHostContext {
  const outer = asRecord(raw);
  if (!outer) return { ...EMPTY_CONTEXT };
  const data = asRecord(outer.data) ?? outer;
  const session = asRecord(data.session) ?? asRecord(outer.session);
  const app = asRecord(data.app) ?? asRecord(outer.app);
  const sessionId = asText(session?.id) || asText(outer.scopeId);
  const visible = app?.visible === true;
  const theme = data.theme === 'dark' || outer.theme === 'dark' ? 'dark' : 'light';
  return {
    sessionId,
    scopeId: sessionId || GLOBAL_SCOPE,
    workspace: asText(session?.workspace),
    instanceId: asText(app?.instance_id),
    visible,
    theme,
  };
}

/**
 * 判断当前上下文是否为仅用于工具接应的通用后台执行壳（`bg-browser`）或未绑定标签实例。
 * 后台执行壳不对应具体浏览器标签，界面层不得为其调用 `webview.tabs` / `instanceShow` / `instanceHide`。
 */
export function isGenericBackgroundShell(context: BrowserHostContext): boolean {
  if (context.instanceId === GENERIC_BACKGROUND_INSTANCE_ID) return true;
  return !context.visible && !context.instanceId;
}

/**
 * 判断本视图实例是否应接应一条 `tool.requested` 调用：
 * - 当视图已绑定会话且调用也携带会话 ID 时，仅接应同会话调用，避免多会话与独立弹出窗口串话；
 * - 任一侧未提供会话 ID（如独立调试或旧宿主）时放行。
 */
export function shouldHandleInvocation(
  context: BrowserHostContext,
  invocationSessionId: unknown,
): boolean {
  const targetSession = asText(invocationSessionId);
  if (!context.sessionId || !targetSession) return true;
  return context.sessionId === targetSession;
}

/** 识别容器卸载/安全模式切换导致的桥接销毁异常，避免展示误导性错误提示。 */
export function isDisposedBridgeError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error ?? '');
  return (
    text.includes('bridge 已随容器卸载')
    || text.includes('桥接已随挂载容器销毁')
  );
}
