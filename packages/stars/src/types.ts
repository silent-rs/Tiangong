/**
 * 繁星（Stars）纯前端动态 UI 插件引擎核心类型契约。
 * 零外部依赖、零框架耦合、零宿主业务耦合。
 */

/** 渲染载体信任分级。 */
export type TrustLevel = 'trusted' | 'sandboxed' | 'ephemeral';

/** `insert` 算子插入方位。 */
export type InsertPosition = 'before' | 'after' | 'prepend' | 'append';

/** `layer` 算子贴合层级。 */
export type LayerKind = 'backdrop' | 'overlay';

/** 浮层/叠层鼠标穿透模式。 */
export type PointerEventsMode = 'none' | 'auto';

/** 宿主主题色系。 */
export type ThemeMode = 'light' | 'dark';

/** 沙箱自适应尺寸模式。 */
export type AutoSizeMode = 'none' | 'both' | 'height';

/** Popover 弹出方位。 */
export type PopoverPlacement =
  | 'top-start'
  | 'top-end'
  | 'bottom-start'
  | 'bottom-end'
  | 'left-start'
  | 'right-start';

/** 锚点运行时上下文。 */
export interface AnchorContext {
  anchor: string;
  scopeId?: string;
  theme: ThemeMode;
  tokens: Record<string, string>;
  fontFamily?: string;
  data?: Record<string, unknown>;
}

/** 轻量声明式条件（也支持函数式谓词）。 */
export interface DeclarativeCondition {
  eq?: Record<string, unknown>;
  neq?: Record<string, unknown>;
  exists?: string[];
  notExists?: string[];
}

export type WhenCondition = DeclarativeCondition | ((ctx: AnchorContext) => boolean);

/** 主题 CSS 变量增量覆盖（挂载于根锚点，停用即回滚）。 */
export interface ThemeTokenPatch {
  common?: Record<string, string>;
  light?: Record<string, string>;
  dark?: Record<string, string>;
}

/** 交互式咨询挂载配置（用于 LLM 生成咨询 UI 并在崩溃时兜底回退宿主原生答复框）。 */
export interface InteractionConfig {
  /** 咨询组件渲染失败/白屏/超时时展示给用户的宿主原生提示文案。 */
  fallbackPrompt: string;
  submitLabel?: string;
  cancelLabel?: string;
  /** 是否强制校验真实用户手势（navigator.userActivation），防止脚本 onload 静默自提交；默认 true。 */
  requireUserActivation?: boolean;
  /** 收到答复或取消后是否自动卸载本挂载项；默认 true。 */
  autoDismiss?: boolean;
}

/** 交互式咨询提交/取消事件（由宿主回流到对话或同步工具结果）。 */
export interface InteractionResponseEvent {
  mountId: string;
  ownerId: string;
  anchor: string;
  scopeId?: string;
  status: 'responded' | 'cancelled';
  data?: unknown;
  reason?: string;
  /** `sandbox` 表示来自插件/A2UI 界面，`fallback` 表示崩溃后经宿主原生兜底框提交。 */
  source: 'sandbox' | 'fallback';
  timestamp: number;
}

/** 命令注册元数据（1 对 1 CommandBus）。 */
export interface CommandDescriptor {
  id: string;
  ownerId: string;
  mountId?: string;
  title?: string;
  description?: string;
}

export type CommandHandler = (
  args: unknown,
  caller: BridgeCallContext,
) => unknown | Promise<unknown>;

/** 原生 DOM 渲染载体上下文（适用于框架无关或宿主适配组件）。 */
export interface ElementMountContext {
  mount: StarMount;
  anchorElement: HTMLElement;
  anchorContext: AnchorContext;
  bridge: RuntimeBridgeClient;
  onFault: (code: StarFaultCode, message: string) => void;
}

export type ElementRenderResult =
  | HTMLElement
  | (() => void)
  | { element: HTMLElement; cleanup?: () => void };

/** 三种可插拔渲染载体声明。 */
export type StarRenderSpec =
  | {
      kind: 'iframe';
      html: string;
      autoSize?: AutoSizeMode;
      minWidth?: number;
      minHeight?: number;
      maxWidth?: number;
      maxHeight?: number;
      /** 首次渲染就绪超时毫秒数；超期自动触发回退（默认 ephemeral=4000ms，其余 0 表示不强超时）。 */
      renderTimeoutMs?: number;
      /** 覆盖默认断网 CSP（仅 trusted 允许放宽，sandboxed/ephemeral 始终叠加默认断网 CSP）。 */
      csp?: string;
      /** 是否启用旧版裸 window.parent.postMessage 双轨兼容（默认 true；ephemeral 始终 false）。 */
      legacyCompat?: boolean;
      /** 允许空内容渲染而不判为白屏故障（例如纯后台微件）。 */
      allowEmpty?: boolean;
    }
  | {
      kind: 'shadow';
      html: string;
      resolveResource?: (path: string) => Promise<string>;
    }
  | {
      kind: 'element';
      render: (ctx: ElementMountContext) => ElementRenderResult;
    };

/** 挂载项公共字段。 */
export interface StarMountBase {
  /** 挂载唯一 ID（同 ID 重复挂载执行原地更新，适合 LLM 迭代热更新）。 */
  id: string;
  /** 归属者 ID（插件 ID 或临时会话/生成分组 ID），用于原子回收。 */
  ownerId: string;
  /** 目标锚点名（点分层级，如 `app.root`、`composer.box`、`workbench.dock.right`）。 */
  anchor: string;
  /** 可选实例作用域匹配（如某条消息 ID 或某会话 ID）。 */
  scopeId?: string;
  /** 信任级别，缺省 `sandboxed`；LLM 直出动态 UI 应固定为 `ephemeral`。 */
  trust?: TrustLevel;
  /** 同槽位内的排序权重（越小越靠前，缺省 0）。 */
  order?: number;
  /** `replace` 回退栈优先级（越大越优先，缺省 10；宿主默认内容视为 0）。 */
  priority?: number;
  /** 生效条件（不满足时不渲染）。 */
  when?: WhenCondition;
  /** 可选展示标题（供兜底条、浮层无障碍标题或调试面板使用）。 */
  title?: string;
  /** 若为向用户咨询的交互组件，声明兜底提示与防自提交策略。 */
  interaction?: InteractionConfig;
  /** 自定义附加元数据。 */
  meta?: Record<string, unknown>;
}

export interface InsertMount extends StarMountBase {
  op: 'insert';
  position: InsertPosition;
  render: StarRenderSpec;
}

export interface ReplaceMount extends StarMountBase {
  op: 'replace';
  render: StarRenderSpec;
}

export interface LayerMount extends StarMountBase {
  op: 'layer';
  layer: LayerKind;
  pointerEvents?: PointerEventsMode;
  render: StarRenderSpec;
}

export interface PopoverMount extends StarMountBase {
  op: 'popover';
  placement?: PopoverPlacement;
  width?: number;
  height?: number;
  render: StarRenderSpec;
}

export interface StyleMount extends StarMountBase {
  op: 'style';
  /** 受控局部 CSS（规则级校验，选择器每段必须带目标锚点前缀）。 */
  css?: string;
  /** 根锚点主题变量覆盖（仅对 `rootAnchor` 生效，默认 `app.root`）。 */
  cssTokens?: ThemeTokenPatch;
}

export type StarMount =
  | InsertMount
  | ReplaceMount
  | LayerMount
  | PopoverMount
  | StyleMount;

/** 故障类型编码。 */
export type StarFaultCode =
  | 'runtime-error'
  | 'render-timeout'
  | 'empty-render'
  | 'mount-error'
  | 'trust-violation'
  | 'css-rejected'
  | 'circuit-open';

/** 单次故障记录。 */
export interface StarFault {
  mountId: string;
  ownerId: string;
  anchor: string;
  code: StarFaultCode;
  message: string;
  timestamp: number;
  circuitTripped: boolean;
}

/** 宿主桥接调用上下文（权威身份由宿主硬绑定，不信任沙箱自报）。 */
export interface BridgeCallContext {
  ownerId: string;
  mountId: string;
  anchor: string;
  scopeId?: string;
  trust: TrustLevel;
  anchorElement?: HTMLElement;
}

/** 宿主注入的桥接适配器（引擎本身不含任何 Tauri/HTTP 依赖）。 */
export interface BridgeAdapter {
  call(ctx: BridgeCallContext, method: string, payload: string): Promise<string>;
  subscribe?(
    ctx: BridgeCallContext,
    channel: string,
    handler: (payload: string) => void,
  ): Promise<() => void> | (() => void);
  /** 订阅 `state.*` 前的权限核验钩子（如交由后端校验权限，拒绝则抛错）。 */
  authorizeSubscribe?(ctx: BridgeCallContext, channel: string): Promise<void> | void;
  resolveResource?(ownerId: string, mountId: string, path: string): Promise<string>;
}

/** 面向沙箱内部或元素载体的统一桥接客户端。 */
export interface RuntimeBridgeClient {
  call(method: string, payload?: unknown): Promise<string>;
  on(channel: string, handler: (payload: string) => void): () => void;
  /** 向 CommandBus 暴露归属于本模块命名空间的 1 对 1 命令。 */
  handle(
    commandId: string,
    handler: CommandHandler,
    meta?: { title?: string; description?: string },
  ): () => void;
  /** 调用宿主或其他模块注册的 1 对 1 命令。 */
  execute(commandId: string, args?: unknown): Promise<unknown>;
  /** 发现当前在线可用命令列表。 */
  listCommands(): CommandDescriptor[];
  /** 发布带本模块命名空间前缀的 1 对多 Pub/Sub 事件。 */
  emit(channel: string, payload?: unknown): void;
  /** 提交交互式咨询结果回流对话。 */
  respond(data: unknown, userActivated?: boolean | null): Promise<void>;
  /** 取消交互式咨询。 */
  cancel(reason?: string, userActivated?: boolean | null): Promise<void>;
  dispose(): void;
}

/** `trust: 'ephemeral'`（LLM 直出 A2UI）最小权限白名单策略。 */
export interface EphemeralPolicy {
  allowedMethods: readonly string[];
  allowedSubscribeChannels: readonly string[];
  /** `ephemeral` 首次渲染就绪超时毫秒数（默认 4000ms）。 */
  defaultRenderTimeoutMs?: number;
}

/** Popover 弹出请求负载（经 `ui.present` 调用）。 */
export interface PresentPopoverRequest {
  /** 同 owner 已注册的 `op: 'popover'` 挂载 ID。 */
  view?: string;
  /** 临时内联 HTML（仅当宿主显式允许或同信任级时生效）。 */
  html?: string;
  placement?: PopoverPlacement;
  width?: number;
  height?: number;
  data?: Record<string, unknown>;
}

/** 锚点解析结果（供 `<star-anchor>` 直接投影渲染）。 */
export interface ResolvedAnchorPlan {
  inserts: {
    before: InsertMount[];
    after: InsertMount[];
    prepend: InsertMount[];
    append: InsertMount[];
  };
  layers: {
    backdrop: LayerMount[];
    overlay: LayerMount[];
  };
  /** 处于激活态的最高优先级 `replace`（失败或安全模式下为 null，自动显示宿主默认子树）。 */
  activeReplace: ReplaceMount | null;
  /** 其余备选 `replace` 栈（仅供调试/诊断观测）。 */
  fallbackReplaceCount: number;
  /** 当前锚点已降级失败的挂载项（供宿主决定是否显示兜底条或咨询原生答复框）。 */
  faultedMounts: Array<{ mount: StarMount; fault: StarFault }>;
}

/** 自定义兜底条渲染器（用于 `insert`/`layer` 或 `ephemeral` 渲染失败时给出源码/重试/关闭入口）。 */
export type FaultFallbackRenderer = (
  mount: StarMount,
  fault: StarFault,
  actions: { retry: () => void; dismiss: () => void },
) => HTMLElement | null;

/** `StarsEngine` 构造选项。 */
export interface StarsEngineOptions {
  /** DOM 锚点属性名，默认 `data-star-anchor`。 */
  anchorAttribute?: string;
  /** 根锚点 ID（允许叠加 `cssTokens`），默认 `app.root`。 */
  rootAnchor?: string;
  /** 允许叠加的主题变量白名单（不含 `--` 前缀）；为空表示使用内置标准设计 token 集。 */
  allowedThemeTokens?: readonly string[];
  /** 受保护的锚点名（禁止插件/动态表面向其挂载任何算子）。 */
  protectedAnchors?: readonly string[];
  /** 连续故障熔断阈值（默认 3；`ephemeral` 首次故障即降级）。 */
  circuitBreakerThreshold?: number;
  /** 宿主主题读取函数。 */
  getTheme?: () => ThemeMode;
  /** 宿主设计 token 采集函数。 */
  collectTokens?: () => Record<string, string>;
  /** 宿主默认字体读取函数。 */
  getFontFamily?: () => string;
  /** 宿主桥接适配器。 */
  bridge?: BridgeAdapter;
  /** `ephemeral` 临时生成界面的硬白名单策略。 */
  ephemeralPolicy?: Partial<EphemeralPolicy>;
  /** 命令执行前的宿主授权钩子（如校验插件权限声明，拒绝则抛错）。 */
  authorizeCommand?: (ctx: BridgeCallContext, command: CommandDescriptor) => Promise<void> | void;
  /** LLM 咨询界面或兜底答复框提交/取消后的回调。 */
  onInteraction?: (event: InteractionResponseEvent) => void;
  /** 故障回调（供日志、告警或调试台消费）。 */
  onFault?: (fault: StarFault) => void;
  /** 可选自定义故障兜底节点渲染器。 */
  renderFaultFallback?: FaultFallbackRenderer;
}

/** 在线锚点句柄（由 `<star-anchor>` 自动注册）。 */
export interface LiveAnchorHandle {
  readonly element: HTMLElement;
  readonly anchor: string;
  readonly scopeId?: string;
  getContext(): AnchorContext;
  refresh(): void;
}
