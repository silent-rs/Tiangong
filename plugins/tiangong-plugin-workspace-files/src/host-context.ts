/**
 * 宿主上下文归一化（繁星 Shadow 视图与旧容器降级路径共用）。
 *
 * 两种容器注入的形态不同，页面只认这一份只读视图：
 * - 繁星 Shadow：注入 AnchorContext，业务数据在 `data` 内
 *   （`data.session.id` / `data.session.workspace` / `data.app.instance_id`）；
 * - 旧容器（繁星未附着时的降级路径）：注入 `tiangong_host_context`，
 *   会话字段在顶层（`session.workspace`），实例字段同样在 `app` 内。
 *
 * 工作区是文件树的唯一根：这里只做读取与归一化，不缓存路径，避免切换会话
 * 后沿用上一次的目录。
 */
export interface WorkspaceFilesHostContext {
  /** 当前会话工作目录（无活跃会话时为全局工作区）；缺失为空串。 */
  workspace: string;
  /** 当前会话 ID；缺失为空串。 */
  sessionId: string;
  /** 拓展区标签实例编号（业务实例，不是视图渲染编号）；缺失为空串。 */
  instanceId: string;
  theme: 'light' | 'dark';
}

const EMPTY_CONTEXT: WorkspaceFilesHostContext = {
  workspace: '',
  sessionId: '',
  instanceId: '',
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

/** 读取任意容器上下文，缺失或形态不符时返回空上下文。 */
export function readHostContext(raw: unknown): WorkspaceFilesHostContext {
  const outer = asRecord(raw);
  if (!outer) return { ...EMPTY_CONTEXT };
  // 繁星把业务数据放在 data 内；旧容器直接放在顶层。
  const data = asRecord(outer.data) ?? outer;
  const session = asRecord(data.session);
  const app = asRecord(data.app);
  const theme = data.theme === 'dark' || outer.theme === 'dark' ? 'dark' : 'light';
  return {
    workspace: asText(session?.workspace),
    sessionId: asText(session?.id),
    instanceId: asText(app?.instance_id),
    theme,
  };
}

/** 工作区是否发生切换：只有根目录变化才需要重建文件树。 */
export function workspaceChanged(
  previous: WorkspaceFilesHostContext,
  next: WorkspaceFilesHostContext,
): boolean {
  return previous.workspace !== next.workspace;
}

/** 文件树标题展示用的目录名（根目录为 `/` 时回退为「工作区」）。 */
export function workspaceLabel(workspace: string): string {
  if (!workspace) return '无工作区';
  const name = workspace.split('/').filter(Boolean).pop();
  return name ?? '工作区';
}
