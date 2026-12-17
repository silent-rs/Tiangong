/**
 * 宿主上下文归一化（繁星 Shadow 视图与旧容器降级路径共用）。
 *
 * 两种容器注入的形态不同，终端入口只消费这一份归一化结果：
 * - 繁星 Shadow：注入 AnchorContext，业务数据在 `data` 内
 *   （`data.session.id` / `data.session.workspace` / `data.app.instance_id` / `data.app.visible`），
 *   作用域 ID 也可能直接出现在顶层 `scopeId`；
 * - 旧容器（繁星未附着时的降级路径）：注入 `tiangong_host_context`，
 *   `session` 与 `app` 位于顶层。
 */

/** 无活跃会话时的全局终端作用域（cwd 回落到全局工作区）。 */
export const GLOBAL_SCOPE = '__global__';

/** 后台通用占位壳实例编号（BackgroundPluginHost 注入，无独立 PTY）。 */
export const GENERIC_BACKGROUND_INSTANCE_ID = 'bg-terminal';

export interface TerminalHostContext {
  /** 终端所属会话作用域 ID；缺失时回退到 `__global__`。 */
  scopeId: string;
  /** 当前会话工作目录；缺失时为 undefined。 */
  workspace?: string;
  /** 拓展区标签业务实例编号（同时也是 PTY 精确编号）；缺失为空串。 */
  instanceId: string;
  /** 当前视图是否可见；未显式声明时为 undefined。 */
  visible?: boolean;
  /** 宿主当前主题。 */
  theme: 'light' | 'dark';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 读取任意容器上下文，缺失或形态不符时返回安全默认值。 */
export function readHostContext(raw: unknown): TerminalHostContext {
  const outer = asRecord(raw);
  if (!outer) {
    return {
      scopeId: GLOBAL_SCOPE,
      workspace: undefined,
      instanceId: '',
      visible: undefined,
      theme: 'light',
    };
  }
  const data = asRecord(outer.data) ?? outer;
  const session = asRecord(data.session) ?? asRecord(outer.session);
  const app = asRecord(data.app) ?? asRecord(outer.app);
  const scopeId = asText(session?.id) || asText(outer.scopeId) || GLOBAL_SCOPE;
  const workspace = asText(session?.workspace) || undefined;
  const instanceId = asText(app?.instance_id);
  const visible = typeof app?.visible === 'boolean' ? app.visible : undefined;
  const theme = data.theme === 'dark' || outer.theme === 'dark' ? 'dark' : 'light';
  return {
    scopeId,
    workspace,
    instanceId,
    visible,
    theme,
  };
}

/**
 * 判断当前挂载是否只是无具体终端实例的通用后台占位壳：
 * - `visible === false` 且实例编号缺失或为 `bg-terminal` 时为通用后台壳，
 *   不创建 xterm、不订阅输出，也不参与实例关闭；
 * - Agent 静默建立的精确隐藏标签带有真实 `instanceId`，必须立即附着。
 */
export function isGenericBackgroundShell(context: TerminalHostContext): boolean {
  return context.visible === false
    && (!context.instanceId || context.instanceId === GENERIC_BACKGROUND_INSTANCE_ID);
}
