import type {
  AnchorContext,
  HostComponent,
  BridgeAdapter,
  BridgeCallContext,
  CommandDescriptor,
  CommandHandler,
  EphemeralPolicy,
  FaultFallbackRenderer,
  InsertMount,
  InteractionResponseEvent,
  LayerMount,
  LiveAnchorHandle,
  PopoverMount,
  PresentPopoverRequest,
  RemoteIframePolicy,
  ReplaceMount,
  ResolvedAnchorPlan,
  RuntimeBridgeClient,
  StarFault,
  StarFaultCode,
  StarMount,
  StarPlugin,
  StarPluginContext,
  StarPluginMountSpec,
  StarsEngineOptions,
  StarsEngineSnapshot,
  ThemeMode,
  TrustLevel,
} from '../types';
import { evaluateWhen } from './condition';
import { StarsCommandBus } from './command-bus';
import { StarsEventBus } from './event-bus';
import { defineStarPlugin, normalizePluginNamespace } from './plugin';
import { DEFAULT_ALLOWED_THEME_TOKENS, StyleManager } from '../style/style-manager';
import { StarsStateHub, type StateSubscriptionHandle } from '../state/state-hub';

/** 默认 `ephemeral`（LLM 直出 A2UI）最小权限白名单：仅限安全交互回流、咨询答复与自身浮层/关闭。 */
export const DEFAULT_EPHEMERAL_POLICY: EphemeralPolicy = {
  allowedMethods: [
    'ui.dismiss',
    'ui.present',
    'ui.updateSelf',
    'ui.respond',
    'ui.cancel',
    'session.input.attachContext',
    'session.input.detachContext',
    'session.input.insertText',
  ],
  allowedSubscribeChannels: ['state.workbench'],
  defaultRenderTimeoutMs: 4000,
};

const ANCHOR_ID_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$/;

/** 校验点分锚点 ID 合法性（不绑定死板白名单，后端与引擎只做结构语法校验）。 */
export function isValidAnchorId(anchor: string): boolean {
  return ANCHOR_ID_PATTERN.test(anchor);
}

interface MountRecord {
  mount: StarMount;
  seq: number;
}

export interface PopoverController {
  present(
    ctx: BridgeCallContext,
    request: PresentPopoverRequest,
    resolvedMount?: PopoverMount,
  ): void;
  dismissByOwner(ownerId: string): void;
  dismissByView?(id: string): void;
  dismissByMount(mountId: string): void;
  dismissAll(): void;
}

export interface ManagedRuntimeBridgeClient extends RuntimeBridgeClient {
  setVisible(visible: boolean): void;
}

/**
 * 繁星（Stars）纯前端动态 UI 插件引擎内核：
 * - 管理在线 `<star-anchor>` 实例与静态/动态挂载项；
 * - 负责五算子解析、优先级回退栈、连续故障熔断、安全模式一键旁路与 Owner 级原子回收；
 * - 内置规则级 StyleManager、按需节流 StateHub、1 对 1 CommandBus、命名空间 EventBus 及 LLM 咨询回流闭环；
 * - 零外部框架依赖、零业务耦合。
 */
export class StarsEngine {
  readonly hostId?: string;
  readonly components: ReadonlyMap<string, HostComponent>;
  readonly scopeKey?: string;
  readonly singleTargets = new Set<string>();
  readonly anchorAttribute: string;
  readonly rootAnchor: string;
  readonly stateHub = new StarsStateHub();
  readonly commands = new StarsCommandBus();
  readonly eventBus = new StarsEventBus();
  readonly styleManager: StyleManager;

  private readonly protectedAnchors: Set<string>;
  private readonly targetAliases = new Map<string, string>();
  private readonly protectedSelectors = new Set<string>();
  private readonly protectedSlotMountId?: StarsEngineOptions['protectedSlotMountId'];
  private readonly targetRootFn?: () => ParentNode | null;
  private readonly circuitBreakerThreshold: number;
  private readonly ephemeralPolicy: EphemeralPolicy;
  private readonly remoteIframePolicy: RemoteIframePolicy;
  private readonly bridgeAdapter?: BridgeAdapter;
  private readonly authorizeCommandFn?: (
    ctx: BridgeCallContext,
    command: CommandDescriptor,
  ) => Promise<void> | void;
  private readonly onInteractionCallback?: (event: InteractionResponseEvent) => void;
  private readonly onFaultCallback?: (fault: StarFault) => void;
  private readonly faultFallbackRenderer?: FaultFallbackRenderer;

  private readonly mounts = new Map<string, MountRecord>();
  private readonly installedPlugins = new Map<
    string,
    { plugin: StarPlugin; trust: TrustLevel; cleanups: Array<() => void> }
  >();
  private readonly liveAnchors = new Set<LiveAnchorHandle>();
  private readonly faultCounts = new Map<string, number>();
  private readonly degradedMounts = new Map<string, StarFault>();
  private readonly settledInteractions = new Set<string>();
  private readonly faultHistory: StarFault[] = [];
  private readonly listeners = new Set<() => void>();

  private popoverController: PopoverController | null = null;
  private currentTheme: ThemeMode;
  private readonly getThemeFn?: () => ThemeMode;
  private readonly collectTokensFn?: () => Record<string, string>;
  private readonly getFontFamilyFn?: () => string;

  private safeMode = false;
  private nextSeq = 1;

  constructor(options: StarsEngineOptions = {}) {
    this.hostId = options.hostScope?.id;
    this.components = new Map(Object.entries(options.components ?? {}));
    this.scopeKey = options.hostScope?.key;
    this.anchorAttribute = options.anchorAttribute ?? 'data-star-anchor';
    this.rootAnchor = options.rootAnchor ?? 'app.root';
    this.protectedAnchors = new Set(options.protectedAnchors ?? []);
    if (options.targetAliases) {
      for (const [alias, selector] of Object.entries(options.targetAliases)) {
        if (alias.trim() && selector.trim()) {
          this.targetAliases.set(alias.trim(), selector.trim());
        }
      }
    }
    for (const sel of options.protectedSelectors ?? []) {
      if (sel.trim()) this.protectedSelectors.add(sel.trim());
    }
    this.targetRootFn = options.targetRoot;
    this.protectedSlotMountId = options.protectedSlotMountId;
    this.circuitBreakerThreshold = Math.max(1, options.circuitBreakerThreshold ?? 3);
    this.ephemeralPolicy = {
      allowedMethods: options.ephemeralPolicy?.allowedMethods ?? DEFAULT_EPHEMERAL_POLICY.allowedMethods,
      allowedSubscribeChannels:
        options.ephemeralPolicy?.allowedSubscribeChannels ?? DEFAULT_EPHEMERAL_POLICY.allowedSubscribeChannels,
      defaultRenderTimeoutMs:
        options.ephemeralPolicy?.defaultRenderTimeoutMs ?? DEFAULT_EPHEMERAL_POLICY.defaultRenderTimeoutMs,
    };
    this.remoteIframePolicy = {
      enabled: options.remoteIframePolicy?.enabled ?? false,
      allowedOrigins: options.remoteIframePolicy?.allowedOrigins ?? [],
      allowLocalhost: options.remoteIframePolicy?.allowLocalhost ?? false,
      allowSameOrigin: options.remoteIframePolicy?.allowSameOrigin ?? false,
      defaultRenderTimeoutMs: options.remoteIframePolicy?.defaultRenderTimeoutMs ?? 8000,
    };
    this.bridgeAdapter = options.bridge;
    this.authorizeCommandFn = options.authorizeCommand;
    this.onInteractionCallback = options.onInteraction;
    this.onFaultCallback = options.onFault;
    this.faultFallbackRenderer = options.renderFaultFallback;
    this.getThemeFn = options.getTheme;
    this.collectTokensFn = options.collectTokens;
    this.getFontFamilyFn = options.getFontFamily;
    this.currentTheme = options.getTheme?.() ?? this.detectDocumentTheme();

    this.styleManager = new StyleManager({
      anchorAttribute: this.anchorAttribute,
      rootAnchor: this.rootAnchor,
      scopeKey: this.scopeKey,
      allowedThemeTokens: options.allowedThemeTokens,
      getTheme: () => this.getTheme(),
      onTokensChanged: () => this.notifyContextChanged(),
    });
  }

  // ── 主题与上下文 ──

  getTheme(): ThemeMode {
    return this.getThemeFn ? this.getThemeFn() : this.currentTheme;
  }

  setTheme(theme: ThemeMode): void {
    if (this.currentTheme === theme) return;
    this.currentTheme = theme;
    this.styleManager.refreshTheme();
    this.notifyContextChanged();
  }

  collectHostTokens(): Record<string, string> {
    if (this.collectTokensFn) return this.collectTokensFn();
    if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return {};
    const styles = getComputedStyle(document.documentElement);
    const result: Record<string, string> = {};
    for (const name of DEFAULT_ALLOWED_THEME_TOKENS) {
      const value = styles.getPropertyValue(`--${name}`).trim();
      if (value) result[name] = value;
    }
    return result;
  }

  getFontFamily(): string {
    if (this.getFontFamilyFn) return this.getFontFamilyFn();
    if (typeof document === 'undefined' || typeof getComputedStyle !== 'function') return '';
    return getComputedStyle(document.body).fontFamily;
  }

  getEphemeralRenderTimeoutMs(): number {
    return this.ephemeralPolicy.defaultRenderTimeoutMs ?? 4000;
  }

  getRemoteIframeTimeoutMs(): number {
    return this.remoteIframePolicy.defaultRenderTimeoutMs ?? 8000;
  }

  /**
   * 校验方案 2（托管远端 `iframe src`）的 URL 合法性与宿主 Origin 白名单，返回归一化后的绝对 URL 与 Origin。
   */
  resolveAllowedRemoteUrl(rawUrl: string): { href: string; origin: string; isSameOrigin: boolean } {
    if (!this.remoteIframePolicy.enabled) {
      throw new Error('宿主未开启 remoteIframePolicy，禁止挂载直连远端 URL 的 iframe 插件');
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) {
      throw new Error('远端 iframe URL 不能为空');
    }
    const baseHref =
      typeof window !== 'undefined' && window.location?.href && window.location.origin !== 'null'
        ? window.location.href
        : 'https://stars.local/';
    let parsed: URL;
    try {
      parsed = new URL(trimmed, baseHref);
    } catch {
      throw new Error(`远端 iframe URL 格式不合法: "${trimmed}"`);
    }

    const hostOrigin =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? window.location.origin
        : '';
    const isSameOrigin = Boolean(hostOrigin) && parsed.origin === hostOrigin;

    const isLocalhost =
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
    const allowHttp =
      parsed.protocol === 'http:' &&
      ((isLocalhost && this.remoteIframePolicy.allowLocalhost) ||
        (isSameOrigin && this.remoteIframePolicy.allowSameOrigin));
    if (parsed.protocol !== 'https:' && !allowHttp) {
      throw new Error(`远端 iframe 仅允许 HTTPS 协议（当前为 "${parsed.protocol}"）`);
    }

    if (isSameOrigin) {
      if (!this.remoteIframePolicy.allowSameOrigin && !this.isOriginAllowed(parsed.origin)) {
        throw new Error(`远端 iframe 同源地址 "${parsed.origin}" 未在放行策略中启用`);
      }
    } else if (!this.isOriginAllowed(parsed.origin)) {
      throw new Error(`远端 iframe 来源 "${parsed.origin}" 不在宿主 allowedOrigins 白名单内`);
    }

    return { href: parsed.href, origin: parsed.origin, isSameOrigin };
  }

  getFaultFallbackRenderer(): FaultFallbackRenderer | undefined {
    return this.faultFallbackRenderer;
  }

  dismissView(id: string): void {
    this.popoverController?.dismissByView?.(id);
  }

  setPopoverController(controller: PopoverController | null): void {
    this.popoverController = controller;
  }

  // ── 无埋点动态目标别名与受保护区配置 ──

  /** 批量更新站点映射，不在逐项修改期间投射中间状态。 */
  configureTargets(aliases: Record<string, string>, single: string[], protectedSelectors: readonly string[]): void {
    this.targetAliases.clear();
    for (const [key, value] of Object.entries(aliases)) this.targetAliases.set(key, value);
    this.singleTargets.clear();
    for (const key of single) this.singleTargets.add(key);
    this.protectedSelectors.clear();
    for (const selector of protectedSelectors) this.protectedSelectors.add(selector);
    this.notifyContextChanged();
  }

  setTargetAlias(anchor: string, selector: string): void {
    if (!anchor.trim() || !selector.trim()) return;
    this.targetAliases.set(anchor.trim(), selector.trim());
    this.emitChange();
  }

  removeTargetAlias(anchor: string): void {
    if (this.targetAliases.delete(anchor.trim())) {
      this.emitChange();
    }
  }

  getTargetAlias(anchor: string): string | undefined {
    return this.targetAliases.get(anchor);
  }

  listTargetAliases(): Record<string, string> {
    return Object.fromEntries(this.targetAliases.entries());
  }

  getProtectedSelectors(): string[] {
    return [...this.protectedSelectors];
  }

  getTargetRoot(): ParentNode | null {
    return this.targetRootFn ? this.targetRootFn() : typeof document !== 'undefined' ? document.body : null;
  }

  // ── 锚点注册 ──

  registerAnchor(handle: LiveAnchorHandle): () => void {
    this.liveAnchors.add(handle);
    this.emitChange();
    return () => {
      this.liveAnchors.delete(handle);
      this.emitChange();
    };
  }

  listLiveAnchors(): Array<{ anchor: string; scopeId?: string }> {
    return [...this.liveAnchors].map((h) => ({ anchor: h.anchor, scopeId: h.scopeId }));
  }

  // ── 挂载 / 热更新 / 卸载 / Owner 原子回收 ──

  mount(spec: StarMount): () => void {
    if (!spec.id.trim()) {
      throw new Error('StarsEngine.mount 缺少合法 id');
    }
    if (!spec.ownerId.trim()) {
      throw new Error(`挂载项 ${spec.id} 缺少 ownerId`);
    }
    if (!isValidAnchorId(spec.anchor)) {
      throw new Error(`挂载项 ${spec.id} 目标锚点 "${spec.anchor}" 不符合点分格式（如 app.titlebar）`);
    }
    if (this.protectedAnchors.has(spec.anchor)) {
      this.recordRejectFault(spec, 'trust-violation', `锚点 "${spec.anchor}" 为受保护安全区，禁止挂载`);
      throw new Error(`锚点 "${spec.anchor}" 为受保护安全区，禁止挂载`);
    }

    const previous = this.mounts.get(spec.id);
    if (previous && previous.mount.ownerId !== spec.ownerId) throw new Error(`mount-conflict: ${spec.id}`);
    const trust = this.effectiveTrust(spec);
    this.validateTrustForMount(spec, trust);

    if (spec.op === 'style') {
      if (trust === 'ephemeral' && spec.cssTokens) {
        this.recordRejectFault(spec, 'trust-violation', 'ephemeral 临时界面不允许覆盖全局主题变量 cssTokens');
        throw new Error('ephemeral 临时界面不允许覆盖全局主题变量 cssTokens');
      }
      const res = this.styleManager.apply(spec);
      if (!res.ok) {
        this.recordRejectFault(spec, 'css-rejected', res.reason);
        throw new Error(`样式挂载 ${spec.id} 被拒绝：${res.reason}`);
      }
    }

    // 热更新或重新挂载同一 ID：清除旧故障态与旧答复锁定，允许重新尝试渲染
    this.degradedMounts.delete(spec.id);
    this.faultCounts.delete(spec.id);
    this.settledInteractions.delete(spec.id);

    const existing = this.mounts.get(spec.id);
    const prevAnchor = existing?.mount.anchor;
    this.mounts.set(spec.id, {
      mount: { ...spec, trust },
      seq: this.nextSeq++,
    });

    if (prevAnchor && prevAnchor !== spec.anchor) {
      this.refreshAnchor(prevAnchor);
    }
    this.refreshAnchor(spec.anchor);
    this.emitChange();

    return () => this.unmount(spec.id);
  }

  unmount(mountId: string): void {
    const existing = this.mounts.get(mountId);
    if (!existing) {
      this.popoverController?.dismissByMount(mountId);
      return;
    }
    this.mounts.delete(mountId);
    this.degradedMounts.delete(mountId);
    this.faultCounts.delete(mountId);
    this.settledInteractions.delete(mountId);
    if (existing.mount.op === 'style') {
      this.styleManager.remove(mountId);
    }
    this.commands.disposeMount(mountId);
    this.popoverController?.dismissByMount(mountId);
    this.refreshAnchor(existing.mount.anchor);
    this.emitChange();
  }

  disposeOwner(ownerId: string): number {
    this.runPluginCleanups(ownerId);
    const targetIds: string[] = [];
    const affectedAnchors = new Set<string>();
    for (const [id, record] of this.mounts.entries()) {
      if (record.mount.ownerId === ownerId) {
        targetIds.push(id);
        affectedAnchors.add(record.mount.anchor);
      }
    }
    for (const id of targetIds) {
      const record = this.mounts.get(id);
      this.mounts.delete(id);
      this.degradedMounts.delete(id);
      this.faultCounts.delete(id);
      this.settledInteractions.delete(id);
      if (record?.mount.op === 'style') {
        this.styleManager.remove(id);
      }
    }
    this.commands.disposeOwner(ownerId);
    this.popoverController?.dismissByOwner(ownerId);
    for (const anchor of affectedAnchors) {
      this.refreshAnchor(anchor);
    }
    if (targetIds.length > 0) this.emitChange();
    return targetIds.length;
  }

  // ── 声明式插件包一键装载 / 热更新 / 原子卸载 ──

  /**
   * 安装一个通过 `defineStarPlugin` 定义的完整插件包（若同 ID 已安装则先热替换卸载旧版）。
   * 任意挂载、命令或 `setup` 抛错时自动事务回滚，不留半残状态。
   */
  use(plugin: StarPlugin): () => void {
    const validated = defineStarPlugin(plugin);
    if (this.installedPlugins.has(validated.id)) {
      this.unuse(validated.id);
    }

    const trust: TrustLevel = validated.trust ?? 'sandboxed';
    const cleanups: Array<() => void> = [];
    let autoMountIndex = 0;

    const mountForPlugin = (spec: StarPluginMountSpec): (() => void) => {
      autoMountIndex += 1;
      const fullMount = {
        ...spec,
        id: spec.id?.trim() ? spec.id.trim() : `${validated.id}.mount-${autoMountIndex}`,
        ownerId: validated.id,
        trust: spec.trust ?? trust,
      } as StarMount;
      return this.mount(fullMount);
    };

    const pluginCallCtx: BridgeCallContext = {
      ownerId: validated.id,
      mountId: `${validated.id}:plugin`,
      anchor: this.rootAnchor,
      trust,
    };

    const registerPluginCommand = (
      commandId: string,
      handler: CommandHandler,
      meta?: { title?: string; description?: string },
    ): (() => void) => {
      if (trust === 'ephemeral') {
        throw new Error(`权限拒绝：ephemeral 插件 "${validated.id}" 不允许注册全局命令`);
      }
      const fullId = normalizePluginNamespace(validated.id, commandId);
      const unreg = this.commands.registerOwner(
        validated.id,
        pluginCallCtx.mountId,
        fullId,
        handler,
        meta,
      );
      cleanups.push(unreg);
      return unreg;
    };

    const setupCtx: StarPluginContext = {
      pluginId: validated.id,
      trust,
      mount: mountForPlugin,
      handle: registerPluginCommand,
      execute: async <T = unknown>(commandId: string, args?: unknown) => {
        const res = await this.commands.execute(
          pluginCallCtx,
          commandId,
          args,
          this.authorizeCommandFn,
        );
        return res as T;
      },
      emit: (channel: string, payload?: unknown) => {
        const fullChannel = normalizePluginNamespace(validated.id, channel);
        this.eventBus.emitOwner(pluginCallCtx, fullChannel, payload);
      },
      on: (channel: string, handler: (payload: string) => void) => {
        const stop = this.eventBus.subscribe(channel, (payload) => handler(payload));
        cleanups.push(stop);
        return stop;
      },
      onDispose: (cleanup: () => void) => {
        cleanups.push(cleanup);
      },
    };

    this.installedPlugins.set(validated.id, { plugin: validated, trust, cleanups });

    try {
      for (const spec of validated.mounts ?? []) {
        mountForPlugin(spec);
      }
      for (const [cmdKey, cmdSpec] of Object.entries(validated.commands ?? {})) {
        if (typeof cmdSpec === 'function') {
          registerPluginCommand(cmdKey, cmdSpec);
        } else {
          registerPluginCommand(cmdKey, cmdSpec.handler, {
            title: cmdSpec.title,
            description: cmdSpec.description,
          });
        }
      }
      const teardown = validated.setup?.(setupCtx);
      if (typeof teardown === 'function') {
        cleanups.push(teardown);
      }
    } catch (error) {
      this.unuse(validated.id);
      throw error;
    }

    this.emitChange();
    return () => {
      this.unuse(validated.id);
    };
  }

  /** 卸载通过 `engine.use()` 安装的插件（执行全部 setup 清理 + 回收视图/样式/命令/浮层）。 */
  unuse(pluginId: string): boolean {
    const hadPlugin = this.installedPlugins.has(pluginId);
    const removedMounts = this.disposeOwner(pluginId);
    if (hadPlugin && removedMounts === 0) {
      this.emitChange();
    }
    return hadPlugin || removedMounts > 0;
  }

  listPlugins(): Array<{ id: string; name?: string; version?: string; trust: TrustLevel }> {
    return [...this.installedPlugins.values()].map(({ plugin, trust }) => ({
      id: plugin.id,
      name: plugin.name,
      version: plugin.version,
      trust,
    }));
  }

  /** 返回当前引擎全量诊断快照（供 DevTools / Inspector 面板实时观测）。 */
  inspect(): StarsEngineSnapshot {
    return {
      theme: this.getTheme(),
      safeMode: this.safeMode,
      protectedAnchors: [...this.protectedAnchors],
      plugins: this.listPlugins(),
      liveAnchors: this.listLiveAnchors(),
      mounts: [...this.mounts.values()].map(({ mount }) => ({
        id: mount.id,
        ownerId: mount.ownerId,
        anchor: mount.anchor,
        op: mount.op,
        trust: this.effectiveTrust(mount),
        title: mount.title,
        degraded: this.degradedMounts.has(mount.id),
      })),
      commands: this.commands.list(),
      stateDomains: this.stateHub.listDomains().map((channel) => ({
        channel,
        subscribers: this.stateHub.activeSubscriberCount(channel),
      })),
      faults: this.listFaults(),
    };
  }

  getMount(mountId: string): StarMount | undefined {
    return this.mounts.get(mountId)?.mount;
  }

  listMounts(ownerId?: string): StarMount[] {
    const all = [...this.mounts.values()].map((r) => r.mount);
    return ownerId ? all.filter((m) => m.ownerId === ownerId) : all;
  }

  // ── 锚点解析与优先级回退栈 ──

  resolveAnchor(anchor: string, ctx: AnchorContext, element?: HTMLElement): ResolvedAnchorPlan {
    const empty: ResolvedAnchorPlan = {
      inserts: { before: [], after: [], prepend: [], append: [] },
      layers: { backdrop: [], overlay: [] },
      activeReplace: null,
      fallbackReplaceCount: 0,
      faultedMounts: [],
    };
    if (this.safeMode || this.protectedAnchors.has(anchor)) {
      return empty;
    }

    let delegatedId: string | undefined;
    if (element && this.hostId && this.getProtectedSelectors().some(sel => element.closest(sel))) {
      delegatedId = this.protectedSlotMountId?.(element);
      if (!delegatedId) return empty;
    }
    const candidates: MountRecord[] = [];
    for (const record of this.mounts.values()) {
      const { mount } = record;
      if (delegatedId && mount.id !== delegatedId) continue;
      if (mount.anchor !== anchor || mount.selector?.trim()) continue;
      if (mount.op === 'style' || mount.op === 'popover') continue;
      if (mount.scopeId !== undefined && mount.scopeId !== ctx.scopeId) continue;
      if (!evaluateWhen(mount.when, ctx)) continue;
      candidates.push(record);
    }

    const replaceCandidates: MountRecord[] = [];
    const insertCandidates: MountRecord[] = [];
    const layerCandidates: MountRecord[] = [];

    for (const record of candidates) {
      const fault = this.degradedMounts.get(record.mount.id);
      if (fault) {
        empty.faultedMounts.push({ mount: record.mount, fault });
        continue;
      }
      if (record.mount.op === 'replace') replaceCandidates.push(record);
      else if (record.mount.op === 'insert') insertCandidates.push(record);
      else if (record.mount.op === 'layer') layerCandidates.push(record);
    }

    insertCandidates.sort(compareByOrder);
    for (const { mount } of insertCandidates) {
      const ins = mount as InsertMount;
      empty.inserts[ins.position].push(ins);
    }

    layerCandidates.sort(compareByOrder);
    for (const { mount } of layerCandidates) {
      const layer = mount as LayerMount;
      empty.layers[layer.layer].push(layer);
    }

    replaceCandidates.sort((a, b) => {
      const pDiff = (b.mount.priority ?? 10) - (a.mount.priority ?? 10);
      if (pDiff !== 0) return pDiff;
      const oDiff = (a.mount.order ?? 0) - (b.mount.order ?? 0);
      if (oDiff !== 0) return oDiff;
      return b.seq - a.seq;
    });
    if (replaceCandidates.length > 0) {
      empty.activeReplace = replaceCandidates[0].mount as ReplaceMount;
      empty.fallbackReplaceCount = replaceCandidates.length - 1;
    }

    return empty;
  }

  // ── 交互式咨询闭环（沙箱提交 & 崩溃兜底原生框提交）──

  /**
   * 处理咨询答复或取消（单次幂等锁 + 可选真实用户手势校验，防脚本 onload 静默自提交）。
   */
  submitInteraction(
    ctx: BridgeCallContext,
    status: 'responded' | 'cancelled',
    payload: { data?: unknown; reason?: string; userActivated?: boolean | null },
    source: 'sandbox' | 'fallback' = 'sandbox',
  ): InteractionResponseEvent {
    const mount = this.mounts.get(ctx.mountId)?.mount;
    const requireActivation = mount?.interaction?.requireUserActivation ?? true;
    if (source === 'sandbox' && requireActivation && payload.userActivated === false) {
      throw new Error('安全拦截：咨询提交必须由真实用户点击或按键触发，禁止脚本自动提交');
    }
    if (this.settledInteractions.has(ctx.mountId)) {
      throw new Error(`咨询挂载项 "${ctx.mountId}" 已提交过答复，禁止重复提交`);
    }

    this.settledInteractions.add(ctx.mountId);
    const event: InteractionResponseEvent = {
      mountId: ctx.mountId,
      ownerId: ctx.ownerId,
      anchor: ctx.anchor,
      scopeId: ctx.scopeId,
      status,
      ...(status === 'responded' ? { data: payload.data } : {}),
      ...(status === 'cancelled' && payload.reason ? { reason: payload.reason } : {}),
      source,
      timestamp: Date.now(),
    };

    try {
      this.onInteractionCallback?.(event);
    } finally {
      const autoDismiss = mount?.interaction?.autoDismiss ?? true;
      if (autoDismiss && this.mounts.has(ctx.mountId)) {
        this.unmount(ctx.mountId);
      }
    }
    return event;
  }

  /** 供宿主原生兜底答复卡片直接提交结果（不经沙箱，天然可信）。 */
  submitFallbackInteraction(
    mountId: string,
    status: 'responded' | 'cancelled',
    payload: { data?: unknown; reason?: string },
  ): InteractionResponseEvent | null {
    const mount = this.mounts.get(mountId)?.mount;
    if (!mount) return null;
    return this.submitInteraction(
      {
        ownerId: mount.ownerId,
        mountId: mount.id,
        anchor: mount.anchor,
        scopeId: mount.scopeId,
        trust: mount.trust ?? 'sandboxed',
      },
      status,
      { ...payload, userActivated: true },
      'fallback',
    );
  }

  // ── 故障上报、自动回退、熔断与重试 ──

  reportFault(mountId: string, code: StarFaultCode, message: string): StarFault | null {
    const record = this.mounts.get(mountId);
    if (!record) return null;

    const prevCount = this.faultCounts.get(mountId) ?? 0;
    const nextCount = prevCount + 1;
    this.faultCounts.set(mountId, nextCount);

    const trust = this.effectiveTrust(record.mount);
    const circuitTripped = nextCount >= this.circuitBreakerThreshold || trust === 'ephemeral';
    const fault: StarFault = {
      mountId,
      ownerId: record.mount.ownerId,
      anchor: record.mount.anchor,
      code,
      message,
      timestamp: Date.now(),
      circuitTripped,
    };

    this.degradedMounts.set(mountId, fault);
    this.commands.disposeMount(mountId);
    this.faultHistory.push(fault);
    if (this.faultHistory.length > 100) this.faultHistory.shift();

    this.onFaultCallback?.(fault);
    this.refreshAnchor(record.mount.anchor);
    this.emitChange();
    return fault;
  }

  retryMount(mountId: string): boolean {
    const record = this.mounts.get(mountId);
    if (!record) return false;
    this.degradedMounts.delete(mountId);
    this.faultCounts.delete(mountId);
    this.refreshAnchor(record.mount.anchor);
    this.emitChange();
    return true;
  }

  getFault(mountId: string): StarFault | undefined {
    return this.degradedMounts.get(mountId);
  }

  listFaults(): StarFault[] {
    return [...this.faultHistory];
  }

  // ── 安全模式（一键逃生）──

  isSafeMode(): boolean {
    return this.safeMode;
  }

  setSafeMode(enabled: boolean): void {
    if (this.safeMode === enabled) return;
    this.safeMode = enabled;
    this.styleManager.setSuspended(enabled);
    this.commands.setSafeMode(enabled);
    this.eventBus.setSafeMode(enabled);
    if (enabled) {
      this.popoverController?.dismissAll();
    }
    this.refreshAllAnchors();
    this.emitChange();
  }

  // ── 统一桥接路由（信任级隔离 + UI 原语 + CommandBus + EventBus + StateHub）──

  createRuntimeBridge(ctx: BridgeCallContext, initialVisible = true): ManagedRuntimeBridgeClient {
    let disposed = false;
    let visible = initialVisible;
    const unsubs = new Set<() => void>();
    const commandUnsubs = new Set<() => void>();
    const stateHandles = new Set<StateSubscriptionHandle>();
    const pendingSubscriptions = new Set<Promise<void>>();

    return {
      call: async (method: string, payload?: unknown) => {
        if (disposed) throw new Error('桥接已随挂载容器销毁');
        if (pendingSubscriptions.size > 0) {
          await Promise.all([...pendingSubscriptions]);
        }
        if (disposed) throw new Error('桥接已随挂载容器销毁');
        const rawPayload = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
        return this.callBridge(ctx, method, rawPayload);
      },
      on: (channel: string, handler: (payload: string) => void) => {
        if (disposed) return () => {};
        let cancelled = false;
        let stopInner: (() => void) | null = null;
        let stateHandle: StateSubscriptionHandle | null = null;

        const stop = () => {
          if (cancelled) return;
          cancelled = true;
          stopInner?.();
          stopInner = null;
          if (stateHandle) {
            stateHandles.delete(stateHandle);
            stateHandle.unsubscribe();
            stateHandle = null;
          }
          unsubs.delete(stop);
        };
        unsubs.add(stop);

        const task = this.subscribeBridge(
          ctx,
          channel,
          (data) => {
            if (!cancelled && !disposed) handler(data);
          },
          visible,
        )
          .then((result) => {
            if (cancelled || disposed) {
              result.stop();
              return;
            }
            stopInner = result.stop;
            if (result.stateHandle) {
              stateHandle = result.stateHandle;
              stateHandles.add(stateHandle);
              stateHandle.setVisible(visible);
            }
          })
          .catch((error) => {
            console.warn(`[stars:bridge] 订阅 ${channel} 被拒绝:`, error);
          })
          .finally(() => {
            pendingSubscriptions.delete(task);
          });
        pendingSubscriptions.add(task);

        return stop;
      },
      handle: (
        commandId: string,
        handler: CommandHandler,
        meta?: { title?: string; description?: string },
      ) => {
        if (disposed) throw new Error('桥接已随挂载容器销毁');
        if (ctx.trust === 'ephemeral') {
          throw new Error(`权限拒绝：ephemeral 临时界面不允许注册全局命令 "${commandId}"`);
        }
        const unreg = this.commands.registerOwner(ctx.ownerId, ctx.mountId, commandId, handler, meta);
        const stop = () => {
          commandUnsubs.delete(stop);
          unreg();
        };
        commandUnsubs.add(stop);
        return stop;
      },
      execute: async (commandId: string, args?: unknown) => {
        if (disposed) throw new Error('桥接已随挂载容器销毁');
        return this.commands.execute(ctx, commandId, args, this.authorizeCommandFn);
      },
      listCommands: () => {
        if (ctx.trust === 'ephemeral') return [];
        return this.commands.list();
      },
      emit: (channel: string, payload?: unknown) => {
        if (disposed) throw new Error('桥接已随挂载容器销毁');
        this.eventBus.emitOwner(ctx, channel, payload);
      },
      respond: async (data: unknown, userActivated: boolean | null = true) => {
        if (disposed) throw new Error('桥接已随挂载容器销毁');
        this.submitInteraction(ctx, 'responded', { data, userActivated }, 'sandbox');
      },
      cancel: async (reason?: string, userActivated: boolean | null = true) => {
        if (disposed) throw new Error('桥接已随挂载容器销毁');
        this.submitInteraction(ctx, 'cancelled', { reason, userActivated }, 'sandbox');
      },
      setVisible: (nextVisible: boolean) => {
        visible = nextVisible;
        for (const handle of stateHandles) {
          handle.setVisible(nextVisible);
        }
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        for (const stop of [...unsubs]) stop();
        unsubs.clear();
        for (const stop of [...commandUnsubs]) stop();
        commandUnsubs.clear();
        stateHandles.clear();
      },
    };
  }

  async callBridge(ctx: BridgeCallContext, method: string, rawPayload: string): Promise<string> {
    if (ctx.trust === 'ephemeral' && !this.isEphemeralMethodAllowed(method)) {
      throw new Error(`权限拒绝：ephemeral 临时界面不允许调用 "${method}"`);
    }

    if (method === 'ui.dismiss') {
      this.unmount(ctx.mountId);
      return JSON.stringify({ ok: true });
    }

    if (method === 'ui.present') {
      return this.handleUiPresent(ctx, rawPayload);
    }

    if (method === 'ui.respond' || method === 'ui.cancel') {
      const parsed = safeJsonParse(rawPayload);
      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
      const status = method === 'ui.respond' ? 'responded' : 'cancelled';
      const userActivated =
        typeof obj.userActivated === 'boolean' ? obj.userActivated : null;
      const event = this.submitInteraction(
        ctx,
        status,
        {
          data: obj.data,
          reason: typeof obj.reason === 'string' ? obj.reason : undefined,
          userActivated,
        },
        'sandbox',
      );
      return JSON.stringify({ ok: true, event });
    }

    if (method === 'ui.updateSelf') {
      const parsed = safeJsonParse(rawPayload);
      const record = this.mounts.get(ctx.mountId);
      if (record && parsed && typeof parsed === 'object') {
        const obj = parsed as Record<string, unknown>;
        if (typeof obj.title === 'string') {
          record.mount = { ...record.mount, title: obj.title };
        }
        if (obj.meta && typeof obj.meta === 'object') {
          record.mount = {
            ...record.mount,
            meta: { ...record.mount.meta, ...(obj.meta as Record<string, unknown>) },
          };
        }
      }
      return JSON.stringify({ ok: true });
    }

    if (method === 'commands.execute') {
      const parsed = safeJsonParse(rawPayload);
      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
      const commandId = typeof obj.command === 'string' ? obj.command : '';
      if (!commandId) throw new Error('commands.execute 缺少 command 字段');
      const result = await this.commands.execute(ctx, commandId, obj.args, this.authorizeCommandFn);
      return JSON.stringify(result === undefined ? null : result);
    }

    if (method === 'commands.list') {
      if (ctx.trust === 'ephemeral') {
        throw new Error('权限拒绝：ephemeral 临时界面不允许枚举全局命令');
      }
      return JSON.stringify(this.commands.list());
    }

    if (method === 'events.emit') {
      const parsed = safeJsonParse(rawPayload);
      const obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
      const channel = typeof obj.channel === 'string' ? obj.channel : '';
      if (!channel) throw new Error('events.emit 缺少 channel 字段');
      this.eventBus.emitOwner(ctx, channel, obj.payload);
      return JSON.stringify({ ok: true });
    }

    if (!this.bridgeAdapter) {
      throw new Error(`宿主未配置 BridgeAdapter，无法调用 "${method}"`);
    }
    return this.bridgeAdapter.call(ctx, method, rawPayload);
  }

  async subscribeBridge(
    ctx: BridgeCallContext,
    channel: string,
    handler: (payload: string) => void,
    visible = true,
  ): Promise<{ stop: () => void; stateHandle?: StateSubscriptionHandle }> {
    if (ctx.trust === 'ephemeral' && !this.isEphemeralChannelAllowed(channel)) {
      throw new Error(`权限拒绝：ephemeral 临时界面不允许订阅 "${channel}"`);
    }

    if (channel.startsWith('state.')) {
      if (this.bridgeAdapter?.authorizeSubscribe) {
        await this.bridgeAdapter.authorizeSubscribe(ctx, channel);
      }
      const handle = this.bridgeAdapter?.subscribeState
        ? await this.bridgeAdapter.subscribeState(ctx, channel, handler, visible, this.stateHub)
        : this.stateHub.subscribe(channel, handler, visible);
      return {
        stop: () => handle.unsubscribe(),
        stateHandle: handle,
      };
    }

    // 同时接入引擎内命名空间 Pub/Sub EventBus（1 对多），若有宿主 Adapter 订阅器也一并桥接
    const stopBus = this.eventBus.subscribe(channel, (payload) => handler(payload));
    let stopHost: (() => void) | null = null;
    if (this.bridgeAdapter?.subscribe) {
      try {
        stopHost = await this.bridgeAdapter.subscribe(ctx, channel, handler);
      } catch (error) {
        stopBus();
        throw error;
      }
    }
    return {
      stop: () => {
        stopBus();
        stopHost?.();
      },
    };
  }

  resolveResource(ownerId: string, mountId: string, path: string): Promise<string> {
    if (!this.bridgeAdapter?.resolveResource) {
      return Promise.reject(new Error(`宿主未配置资源加载器，无法读取 ${path}`));
    }
    return this.bridgeAdapter.resolveResource(ownerId, mountId, path);
  }

  // ── 变更订阅与刷新 ──

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  refreshAnchor(anchor: string): void {
    for (const handle of this.liveAnchors) {
      if (handle.anchor === anchor) {
        handle.refresh();
      }
    }
  }

  refreshAllAnchors(): void {
    for (const handle of this.liveAnchors) {
      handle.refresh();
    }
  }

  notifyContextChanged(): void {
    this.refreshAllAnchors();
    this.emitChange();
  }

  dispose(): void {
    for (const pluginId of [...this.installedPlugins.keys()]) {
      this.runPluginCleanups(pluginId);
    }
    this.mounts.clear();
    this.degradedMounts.clear();
    this.faultCounts.clear();
    this.settledInteractions.clear();
    this.popoverController?.dismissAll();
    this.commands.dispose();
    this.eventBus.dispose();
    this.styleManager.dispose();
    this.stateHub.dispose();
    this.refreshAllAnchors();
    this.listeners.clear();
  }

  // ── 内部辅助 ──

  private runPluginCleanups(ownerId: string): void {
    const entry = this.installedPlugins.get(ownerId);
    if (!entry) return;
    this.installedPlugins.delete(ownerId);
    for (const cleanup of [...entry.cleanups].reverse()) {
      try {
        cleanup();
      } catch (error) {
        console.warn(`[stars:engine] 插件 ${ownerId} 清理回调异常:`, error);
      }
    }
    entry.cleanups.length = 0;
  }

  private handleUiPresent(ctx: BridgeCallContext, rawPayload: string): string {
    if (!this.popoverController) {
      throw new Error('宿主未初始化 PopoverHost，无法弹出浮层');
    }
    const parsed = safeJsonParse(rawPayload);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('ui.present 参数必须是合法 JSON 对象');
    }
    const request = parsed as PresentPopoverRequest;
    let resolvedMount: PopoverMount | undefined;
    if (request.view) {
      const candidate = this.mounts.get(request.view)?.mount;
      if (!candidate || candidate.op !== 'popover' || candidate.ownerId !== ctx.ownerId) {
        throw new Error(`未找到归属于 ${ctx.ownerId} 的 popover 贡献 "${request.view}"`);
      }
      resolvedMount = candidate;
    } else if (!request.html) {
      throw new Error('ui.present 必须指定已声明的 view 或提供 html');
    }
    this.popoverController.present(ctx, request, resolvedMount);
    return JSON.stringify({ ok: true });
  }

  private effectiveTrust(spec: StarMount): TrustLevel {
    return spec.trust ?? 'sandboxed';
  }

  private validateTrustForMount(spec: StarMount, trust: TrustLevel): void {
    if (spec.op === 'style') return;
    const render = spec.render;
    if (trust !== 'trusted' && (render.kind === 'shadow' || render.kind === 'element')) {
      const reason = `信任级别 "${trust}" 禁止使用 "${render.kind}" 载体，必须使用强隔离 "iframe"`;
      this.recordRejectFault(spec, 'trust-violation', reason);
      throw new Error(reason);
    }
    if (render.kind === 'iframe') {
      const hasHtml = typeof render.html === 'string';
      const hasUrl = typeof render.url === 'string' && render.url.trim().length > 0;
      if (!hasHtml && !hasUrl) {
        const reason = `iframe 挂载项 "${spec.id}" 必须提供 html 或 url 之一`;
        this.recordRejectFault(spec, 'mount-error', reason);
        throw new Error(reason);
      }
      if (hasUrl) {
        if (trust === 'ephemeral') {
          const reason = '安全拦截：ephemeral 临时界面绝对禁止使用直连远端 url 模式';
          this.recordRejectFault(spec, 'trust-violation', reason);
          throw new Error(reason);
        }
        try {
          this.resolveAllowedRemoteUrl(render.url!);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          this.recordRejectFault(spec, 'trust-violation', reason);
          throw new Error(reason);
        }
      }
    }
  }

  private isOriginAllowed(origin: string): boolean {
    const allowed = this.remoteIframePolicy.allowedOrigins ?? [];
    if (allowed.includes('*')) return true;
    return allowed.includes(origin);
  }

  private isEphemeralMethodAllowed(method: string): boolean {
    return this.ephemeralPolicy.allowedMethods.includes(method);
  }

  private isEphemeralChannelAllowed(channel: string): boolean {
    return this.ephemeralPolicy.allowedSubscribeChannels.includes(channel);
  }

  private recordRejectFault(spec: StarMount, code: StarFaultCode, message: string): void {
    const fault: StarFault = {
      mountId: spec.id,
      ownerId: spec.ownerId,
      anchor: spec.anchor,
      code,
      message,
      timestamp: Date.now(),
      circuitTripped: true,
    };
    this.faultHistory.push(fault);
    if (this.faultHistory.length > 100) this.faultHistory.shift();
    this.onFaultCallback?.(fault);
  }

  private detectDocumentTheme(): ThemeMode {
    if (typeof document === 'undefined') return 'light';
    return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
  }

  private emitChange(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.warn('[stars:engine] 监听器异常:', error);
      }
    }
  }
}

function compareByOrder(a: MountRecord, b: MountRecord): number {
  const oDiff = (a.mount.order ?? 0) - (b.mount.order ?? 0);
  if (oDiff !== 0) return oDiff;
  return a.seq - b.seq;
}

function safeJsonParse(raw: string): unknown {
  if (!raw || !raw.trim()) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function createStarsEngine(options?: StarsEngineOptions): StarsEngine {
  return new StarsEngine(options);
}
