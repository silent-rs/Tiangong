import type {
  AnchorContext,
  InsertMount,
  LayerMount,
  LiveAnchorHandle,
  ReplaceMount,
  StarFault,
  StarFaultCode,
  StarMount,
  StarRenderSpec,
} from '../types';
import type { StarsEngine } from '../core/engine';
import { mountIframeHost, type MountedSandboxHandle } from '../sandbox/iframe-host';
import { mountShadowHost } from '../sandbox/shadow-host';

interface ActiveRenderedMount {
  key: string;
  signature: string;
  wrapper: HTMLElement;
  handle: MountedSandboxHandle;
  slotKey: string;
}

let defaultEngine: StarsEngine | null = null;
const namedEngines = new Map<string, StarsEngine>();
const connectedAnchors = new Set<StarAnchorElement>();

/** 更新全局默认繁星引擎（新挂载且未显式绑定 engine 的 `<star-anchor>` 自动接入）。 */
export function setDefaultStarsEngine(engine: StarsEngine | null): void {
  defaultEngine = engine;
  for (const anchor of connectedAnchors) {
    if (!anchor.hasAttribute('engine')) {
      anchor.rebindEngine();
    }
  }
}

export function getDefaultStarsEngine(): StarsEngine | null {
  return defaultEngine;
}

/**
 * 按具名 ID 注册繁星引擎，供 `<star-anchor name="..." engine="<id>">` 声明式绑定，
 * 适用于同页面并存多个隔离引擎（例如外层门户引擎 + 内嵌 Playground 引擎）。
 */
export function registerStarsEngine(name: string, engine: StarsEngine): () => void {
  const key = name.trim();
  if (!key) throw new Error('registerStarsEngine 缺少合法引擎名称');
  namedEngines.set(key, engine);
  for (const anchor of connectedAnchors) {
    if (anchor.getAttribute('engine')?.trim() === key) {
      anchor.rebindEngine();
    }
  }
  return () => {
    if (namedEngines.get(key) === engine) {
      namedEngines.delete(key);
      for (const anchor of connectedAnchors) {
        if (anchor.getAttribute('engine')?.trim() === key) {
          anchor.rebindEngine();
        }
      }
    }
  };
}

export function getRegisteredStarsEngine(name: string): StarsEngine | null {
  return namedEngines.get(name.trim()) ?? null;
}

const ANCHOR_SHADOW_STYLES = `
:host {
  display: block;
  position: relative;
  min-width: 0;
}
:host([inline]) {
  display: inline-flex;
  align-items: center;
}
:host([data-star-has-layer="true"]) {
  isolation: isolate;
}
.star-slot-before,
.star-slot-prepend,
.star-slot-default,
.star-slot-replace,
.star-slot-append,
.star-slot-after {
  display: contents;
}
.star-slot-default[hidden],
.star-slot-replace[hidden],
.star-slot-before:empty,
.star-slot-prepend:empty,
.star-slot-append:empty,
.star-slot-after:empty,
.star-slot-backdrop:empty,
.star-slot-overlay:empty,
.star-slot-faults:empty {
  display: none;
}
.star-slot-backdrop {
  position: absolute;
  inset: 0;
  z-index: -1;
  overflow: hidden;
  border-radius: inherit;
  pointer-events: none;
}
.star-slot-overlay {
  position: absolute;
  inset: 0;
  z-index: 20;
  overflow: hidden;
  border-radius: inherit;
  pointer-events: none;
}
.star-layer-item {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
}
.star-replace-item {
  display: block;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}
.star-insert-item {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  max-width: 100%;
}
.star-insert-item[data-star-block="true"] {
  display: block;
  width: 100%;
}
.star-slot-faults {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin: 4px 0;
}
.star-fault-pill {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 10px;
  border-radius: 8px;
  border: 1px solid rgba(239, 68, 68, 0.35);
  background: rgba(239, 68, 68, 0.08);
  color: inherit;
  font-size: 12px;
  line-height: 1.4;
}
.star-fault-msg {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.star-fault-actions {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.star-fault-btn {
  appearance: none;
  border: 1px solid currentColor;
  background: transparent;
  color: inherit;
  border-radius: 6px;
  padding: 2px 8px;
  font-size: 11px;
  cursor: pointer;
  opacity: 0.85;
}
.star-fault-btn:hover {
  opacity: 1;
}
.star-interaction-fallback {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid rgba(245, 158, 11, 0.45);
  background: rgba(245, 158, 11, 0.08);
  color: inherit;
  font-size: 13px;
  line-height: 1.45;
}
.star-interaction-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  font-size: 12px;
  opacity: 0.9;
}
.star-interaction-badge {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 999px;
  border: 1px solid rgba(245, 158, 11, 0.5);
  flex-shrink: 0;
}
.star-interaction-prompt {
  white-space: pre-wrap;
  font-weight: 500;
}
.star-interaction-input {
  width: 100%;
  min-height: 64px;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  background: rgba(128, 128, 128, 0.06);
  color: inherit;
  font: inherit;
  padding: 8px 10px;
  resize: vertical;
}
.star-interaction-input:focus {
  outline: 2px solid rgba(59, 130, 246, 0.45);
  outline-offset: 1px;
}
.star-interaction-hint {
  font-size: 11px;
  color: rgba(239, 68, 68, 0.95);
}
.star-interaction-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.star-interaction-btn-primary {
  appearance: none;
  border: 1px solid rgba(59, 130, 246, 0.7);
  background: rgba(59, 130, 246, 0.16);
  color: inherit;
  border-radius: 6px;
  padding: 4px 12px;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
}
.star-interaction-btn-primary:hover {
  background: rgba(59, 130, 246, 0.25);
}
`;

/**
 * 原生 Web Component `<star-anchor>`：
 * - 零框架依赖，可在 React / Vue / Svelte / 原生 HTML / 插件视图内部递归使用；
 * - Light DOM 默认子树由 `<slot>` 原样投影，触发 `replace` 时仅隐藏默认槽，绝不破坏 React Fiber；
 * - 自动维护在线锚点登记、增量 diff 更新上下文与故障自动回退。
 */
export class StarAnchorElement extends HTMLElement {
  static get observedAttributes(): string[] {
    return ['name', 'scope', 'engine', 'data-star-context'];
  }

  private boundEngine: StarsEngine | null = null;
  private unregisterHandle: (() => void) | null = null;
  private connected = false;
  private customContextData: Record<string, unknown> | undefined;
  private readonly rendered = new Map<string, ActiveRenderedMount>();

  private readonly shadow: ShadowRoot;
  private readonly slotBefore: HTMLDivElement;
  private readonly slotBackdrop: HTMLDivElement;
  private readonly slotPrepend: HTMLDivElement;
  private readonly slotDefault: HTMLDivElement;
  private readonly slotReplace: HTMLDivElement;
  private readonly slotAppend: HTMLDivElement;
  private readonly slotOverlay: HTMLDivElement;
  private readonly slotAfter: HTMLDivElement;
  private readonly slotFaults: HTMLDivElement;

  constructor() {
    super();
    this.shadow = this.attachShadow({ mode: 'open' });
    this.shadow.innerHTML = `<style>${ANCHOR_SHADOW_STYLES}</style>
      <div class="star-slot-before" part="before"></div>
      <div class="star-slot-backdrop" part="backdrop"></div>
      <div class="star-slot-prepend" part="prepend"></div>
      <div class="star-slot-default" part="default"><slot></slot></div>
      <div class="star-slot-replace" part="replace" hidden></div>
      <div class="star-slot-append" part="append"></div>
      <div class="star-slot-overlay" part="overlay"></div>
      <div class="star-slot-after" part="after"></div>
      <div class="star-slot-faults" part="faults"></div>`;

    this.slotBefore = this.shadow.querySelector('.star-slot-before')!;
    this.slotBackdrop = this.shadow.querySelector('.star-slot-backdrop')!;
    this.slotPrepend = this.shadow.querySelector('.star-slot-prepend')!;
    this.slotDefault = this.shadow.querySelector('.star-slot-default')!;
    this.slotReplace = this.shadow.querySelector('.star-slot-replace')!;
    this.slotAppend = this.shadow.querySelector('.star-slot-append')!;
    this.slotOverlay = this.shadow.querySelector('.star-slot-overlay')!;
    this.slotAfter = this.shadow.querySelector('.star-slot-after')!;
    this.slotFaults = this.shadow.querySelector('.star-slot-faults')!;
  }

  get anchorName(): string {
    return (this.getAttribute('name') ?? '').trim();
  }

  set anchorName(value: string) {
    this.setAttribute('name', value);
  }

  get scopeId(): string | undefined {
    const raw = this.getAttribute('scope')?.trim();
    return raw || undefined;
  }

  set scopeId(value: string | undefined) {
    if (value) this.setAttribute('scope', value);
    else this.removeAttribute('scope');
  }

  get engine(): StarsEngine | null {
    if (this.boundEngine) return this.boundEngine;
    const engineId = this.getAttribute('engine')?.trim();
    if (engineId) return namedEngines.get(engineId) ?? null;
    return defaultEngine;
  }

  set engine(next: StarsEngine | null) {
    if (this.boundEngine === next) return;
    this.boundEngine = next;
    this.rebindEngine();
  }

  /** 当具名/默认引擎变更时重新登记锚点并刷新投影。 */
  rebindEngine(): void {
    this.teardownAllRendered();
    this.unregister();
    if (this.connected) {
      this.syncAnchorAttributes();
      this.register();
      this.refresh();
    }
  }

  get contextData(): Record<string, unknown> | undefined {
    return this.customContextData ?? this.parseContextAttr();
  }

  set contextData(data: Record<string, unknown> | undefined) {
    this.customContextData = data;
    if (this.isConnected) this.refresh();
  }

  connectedCallback(): void {
    this.connected = true;
    connectedAnchors.add(this);
    this.syncAnchorAttributes();
    this.register();
    this.refresh();
  }

  disconnectedCallback(): void {
    this.connected = false;
    connectedAnchors.delete(this);
    this.teardownAllRendered();
    this.unregister();
  }

  attributeChangedCallback(name: string, oldValue: string | null, newValue: string | null): void {
    if (oldValue === newValue) return;
    if (name === 'name' || name === 'scope' || name === 'engine') {
      this.syncAnchorAttributes();
      if (this.connected) {
        this.teardownAllRendered();
        this.unregister();
        this.register();
        this.refresh();
      }
      return;
    }
    if (name === 'data-star-context' && this.connected) {
      this.refresh();
    }
  }

  getContext(): AnchorContext {
    const engine = this.engine;
    return {
      anchor: this.anchorName,
      scopeId: this.scopeId,
      theme: engine?.getTheme() ?? 'light',
      tokens: engine?.collectHostTokens() ?? {},
      fontFamily: engine?.getFontFamily() ?? '',
      data: this.contextData,
    };
  }

  /** 根据当前引擎状态增量同步本锚点的五算子投影与故障回退。 */
  refresh(): void {
    const engine = this.engine;
    const anchor = this.anchorName;
    if (!engine || !anchor) {
      this.teardownAllRendered();
      this.slotDefault.hidden = false;
      this.slotReplace.hidden = true;
      this.removeAttribute('data-star-has-layer');
      this.slotFaults.innerHTML = '';
      return;
    }

    const ctx = this.getContext();
    const plan = engine.resolveAnchor(anchor, ctx);

    const desired: Array<{
      mount: InsertMount | ReplaceMount | LayerMount;
      slotKey: string;
      container: HTMLElement;
    }> = [];

    for (const m of plan.inserts.before) {
      desired.push({ mount: m, slotKey: 'before', container: this.slotBefore });
    }
    for (const m of plan.inserts.prepend) {
      desired.push({ mount: m, slotKey: 'prepend', container: this.slotPrepend });
    }
    if (plan.activeReplace) {
      desired.push({ mount: plan.activeReplace, slotKey: 'replace', container: this.slotReplace });
    }
    for (const m of plan.inserts.append) {
      desired.push({ mount: m, slotKey: 'append', container: this.slotAppend });
    }
    for (const m of plan.inserts.after) {
      desired.push({ mount: m, slotKey: 'after', container: this.slotAfter });
    }
    for (const m of plan.layers.backdrop) {
      desired.push({ mount: m, slotKey: 'backdrop', container: this.slotBackdrop });
    }
    for (const m of plan.layers.overlay) {
      desired.push({ mount: m, slotKey: 'overlay', container: this.slotOverlay });
    }

    // replace 激活态切换：仅隐藏/恢复默认 <slot>，Light DOM 零破坏
    const hasReplace = plan.activeReplace !== null;
    this.slotDefault.hidden = hasReplace;
    this.slotReplace.hidden = !hasReplace;

    // 是否存在 backdrop/overlay 叠层
    const hasLayers = plan.layers.backdrop.length > 0 || plan.layers.overlay.length > 0;
    if (hasLayers) this.setAttribute('data-star-has-layer', 'true');
    else this.removeAttribute('data-star-has-layer');

    const desiredIds = new Set(desired.map((d) => d.mount.id));
    for (const [id, active] of [...this.rendered.entries()]) {
      if (!desiredIds.has(id)) {
        active.handle.dispose();
        active.wrapper.remove();
        this.rendered.delete(id);
      }
    }

    const containerIndices = new Map<HTMLElement, number>();
    const placeInOrder = (container: HTMLElement, wrapper: HTMLElement) => {
      const idx = containerIndices.get(container) ?? 0;
      containerIndices.set(container, idx + 1);
      const currentAtIdx = container.children[idx] ?? null;
      if (currentAtIdx !== wrapper) {
        container.insertBefore(wrapper, currentAtIdx);
      }
    };

    for (const item of desired) {
      const sig = computeMountSignature(item.mount, item.slotKey);
      const existing = this.rendered.get(item.mount.id);
      if (existing && existing.signature === sig) {
        placeInOrder(item.container, existing.wrapper);
        existing.handle.updateContext(ctx);
        continue;
      }

      if (existing) {
        existing.handle.dispose();
        existing.wrapper.remove();
        this.rendered.delete(item.mount.id);
      }

      const wrapper = this.createWrapper(item.mount, item.slotKey);
      placeInOrder(item.container, wrapper);

      const handle = this.mountRenderSpec(engine, item.mount, wrapper, ctx);
      this.rendered.set(item.mount.id, {
        key: item.mount.id,
        signature: sig,
        wrapper,
        handle,
        slotKey: item.slotKey,
      });
    }

    this.renderFaultFallbacks(engine, plan.faultedMounts);
  }

  private createWrapper(
    mount: InsertMount | ReplaceMount | LayerMount,
    slotKey: string,
  ): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-star-mount', mount.id);
    wrapper.setAttribute('data-star-owner', mount.ownerId);
    wrapper.setAttribute('data-star-op', mount.op);

    if (mount.op === 'layer') {
      wrapper.className = 'star-layer-item';
      const defaultPointer = mount.layer === 'backdrop' ? 'none' : 'auto';
      wrapper.style.pointerEvents = mount.pointerEvents ?? defaultPointer;
    } else if (mount.op === 'replace') {
      wrapper.className = 'star-replace-item';
    } else {
      wrapper.className = 'star-insert-item';
      const isBlockSlot = slotKey === 'before' || slotKey === 'after';
      const isHeightOnly = mount.render.kind === 'iframe' && mount.render.autoSize === 'height';
      if (isBlockSlot || isHeightOnly) {
        wrapper.setAttribute('data-star-block', 'true');
      }
    }
    return wrapper;
  }

  private mountRenderSpec(
    engine: StarsEngine,
    mount: InsertMount | ReplaceMount | LayerMount,
    wrapper: HTMLElement,
    ctx: AnchorContext,
  ): MountedSandboxHandle {
    const trust = mount.trust ?? 'sandboxed';
    const onFault = (code: StarFaultCode, message: string) => {
      engine.reportFault(mount.id, code, message);
    };

    const render: StarRenderSpec = mount.render;
    if (render.kind === 'iframe') {
      return mountIframeHost({
        engine,
        container: wrapper,
        mountId: mount.id,
        ownerId: mount.ownerId,
        anchor: mount.anchor,
        scopeId: ctx.scopeId,
        trust,
        title: mount.title,
        spec: render,
        anchorElement: this,
        initialContext: ctx,
        onFault,
      });
    }

    if (render.kind === 'shadow') {
      return mountShadowHost({
        engine,
        container: wrapper,
        mountId: mount.id,
        ownerId: mount.ownerId,
        anchor: mount.anchor,
        scopeId: ctx.scopeId,
        trust,
        spec: render,
        anchorElement: this,
        initialContext: ctx,
        onFault,
      });
    }

    // 原生 DOM / 框架适配载体（仅 trusted 可用）
    if (trust !== 'trusted') {
      onFault('trust-violation', `信任级别 "${trust}" 不允许使用 element 载体`);
      return { updateContext() {}, setVisible() {}, dispose() {} };
    }

    const bridge = engine.createRuntimeBridge(
      {
        ownerId: mount.ownerId,
        mountId: mount.id,
        anchor: mount.anchor,
        scopeId: ctx.scopeId,
        trust,
        anchorElement: this,
      },
      true,
    );
    let cleanup: (() => void) | undefined;
    let updateCtxFn: ((nextCtx: AnchorContext) => void) | undefined;
    let mountedEl: HTMLElement | null = null;
    try {
      const result = render.render({
        mount,
        anchorElement: this,
        anchorContext: ctx,
        bridge,
        onFault,
      });
      if (typeof result === 'function') {
        cleanup = result;
      } else if (result instanceof HTMLElement) {
        mountedEl = result;
        wrapper.appendChild(result);
      } else if (result && typeof result === 'object' && 'element' in result) {
        mountedEl = result.element;
        updateCtxFn = result.updateContext;
        cleanup = result.cleanup;
        wrapper.appendChild(result.element);
      }
    } catch (error) {
      onFault('mount-error', error instanceof Error ? error.message : String(error));
    }

    return {
      updateContext(nextCtx: AnchorContext) {
        try {
          updateCtxFn?.(nextCtx);
        } catch (error) {
          onFault('runtime-error', error instanceof Error ? error.message : String(error));
        }
      },
      setVisible(visible: boolean) {
        bridge.setVisible(visible);
      },
      dispose() {
        try {
          cleanup?.();
        } catch {
          // ignore cleanup failure
        }
        mountedEl?.remove();
        bridge.dispose();
      },
    };
  }

  private renderFaultFallbacks(
    engine: StarsEngine,
    faultedMounts: Array<{ mount: StarMount; fault: StarFault }>,
  ): void {
    this.slotFaults.innerHTML = '';
    if (faultedMounts.length === 0) return;

    const customRenderer = engine.getFaultFallbackRenderer();
    for (const { mount, fault } of faultedMounts) {
      const actions = {
        retry: () => {
          engine.retryMount(mount.id);
        },
        dismiss: () => {
          engine.unmount(mount.id);
        },
      };
      if (customRenderer) {
        const node = customRenderer(mount, fault, actions);
        if (node) this.slotFaults.appendChild(node);
        continue;
      }

      // 若为咨询式交互组件崩溃，降级为宿主原生答复卡片，保障用户回复不断链
      if (mount.interaction) {
        this.slotFaults.appendChild(this.createInteractionFallbackCard(engine, mount, fault, actions));
        continue;
      }

      const pill = document.createElement('div');
      pill.className = 'star-fault-pill';
      pill.setAttribute('data-star-fault', mount.id);
      const label = mount.title || mount.id;
      const suffix = mount.op === 'replace' ? '（已自动回退默认界面）' : '（已自动降级）';

      const msg = document.createElement('span');
      msg.className = 'star-fault-msg';
      msg.textContent = `⚠ ${label} 渲染失败${suffix}：${fault.message}`;
      msg.title = fault.message;

      const btnGroup = document.createElement('span');
      btnGroup.className = 'star-fault-actions';

      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'star-fault-btn';
      retryBtn.textContent = '重试';
      retryBtn.addEventListener('click', actions.retry);

      const dismissBtn = document.createElement('button');
      dismissBtn.type = 'button';
      dismissBtn.className = 'star-fault-btn';
      dismissBtn.textContent = '关闭';
      dismissBtn.addEventListener('click', actions.dismiss);

      btnGroup.append(retryBtn, dismissBtn);
      pill.append(msg, btnGroup);
      this.slotFaults.appendChild(pill);
    }
  }

  private createInteractionFallbackCard(
    engine: StarsEngine,
    mount: StarMount,
    fault: StarFault,
    actions: { retry: () => void; dismiss: () => void },
  ): HTMLElement {
    const interaction = mount.interaction!;
    const card = document.createElement('div');
    card.className = 'star-interaction-fallback';
    card.setAttribute('data-star-fault', mount.id);
    card.setAttribute('data-star-interaction-fallback', mount.id);

    const header = document.createElement('div');
    header.className = 'star-interaction-header';
    const title = document.createElement('strong');
    title.textContent = mount.title || '需要您的确认';
    const badge = document.createElement('span');
    badge.className = 'star-interaction-badge';
    badge.textContent = '动态界面异常，已切换宿主原生答复框';
    badge.title = `${fault.code}: ${fault.message}`;
    header.append(title, badge);

    const promptEl = document.createElement('div');
    promptEl.className = 'star-interaction-prompt';
    promptEl.textContent = interaction.fallbackPrompt;

    const input = document.createElement('textarea');
    input.className = 'star-interaction-input';
    input.placeholder = '请输入您的答复内容…';
    input.setAttribute('data-star-fallback-input', mount.id);

    const hint = document.createElement('div');
    hint.className = 'star-interaction-hint';
    hint.hidden = true;

    const btnRow = document.createElement('div');
    btnRow.className = 'star-interaction-actions';

    const submitBtn = document.createElement('button');
    submitBtn.type = 'button';
    submitBtn.className = 'star-interaction-btn-primary';
    submitBtn.setAttribute('data-star-fallback-submit', mount.id);
    submitBtn.textContent = interaction.submitLabel || '提交答复';
    submitBtn.addEventListener('click', () => {
      const text = input.value.trim();
      if (!text) {
        hint.textContent = '请先输入答复内容，或点击取消';
        hint.hidden = false;
        input.focus();
        return;
      }
      hint.hidden = true;
      engine.submitFallbackInteraction(mount.id, 'responded', { data: { text } });
    });

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'star-fault-btn';
    cancelBtn.setAttribute('data-star-fallback-cancel', mount.id);
    cancelBtn.textContent = interaction.cancelLabel || '取消';
    cancelBtn.addEventListener('click', () => {
      engine.submitFallbackInteraction(mount.id, 'cancelled', { reason: 'user-cancelled' });
    });

    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'star-fault-btn';
    retryBtn.textContent = '重试动态界面';
    retryBtn.addEventListener('click', actions.retry);

    btnRow.append(submitBtn, cancelBtn, retryBtn);
    card.append(header, promptEl, input, hint, btnRow);
    return card;
  }

  private syncAnchorAttributes(): void {
    const attr = this.engine?.anchorAttribute ?? 'data-star-anchor';
    const name = this.anchorName;
    if (name) this.setAttribute(attr, name);
    else this.removeAttribute(attr);

    const scope = this.scopeId;
    if (scope) this.setAttribute('data-star-scope', scope);
    else this.removeAttribute('data-star-scope');
  }

  private register(): void {
    this.unregister();
    const engine = this.engine;
    const anchor = this.anchorName;
    if (!engine || !anchor) return;
    const handle: LiveAnchorHandle = {
      element: this,
      anchor,
      scopeId: this.scopeId,
      getContext: () => this.getContext(),
      refresh: () => this.refresh(),
    };
    this.unregisterHandle = engine.registerAnchor(handle);
  }

  private unregister(): void {
    this.unregisterHandle?.();
    this.unregisterHandle = null;
  }

  private teardownAllRendered(): void {
    for (const active of this.rendered.values()) {
      active.handle.dispose();
      active.wrapper.remove();
    }
    this.rendered.clear();
  }

  private parseContextAttr(): Record<string, unknown> | undefined {
    const raw = this.getAttribute('data-star-context');
    if (!raw) return undefined;
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
}

function computeMountSignature(
  mount: InsertMount | ReplaceMount | LayerMount,
  slotKey: string,
): string {
  const trust = mount.trust ?? 'sandboxed';
  const layerMeta = mount.op === 'layer' ? `${mount.layer}:${mount.pointerEvents ?? ''}` : '';
  if (mount.render.kind === 'iframe') {
    return `iframe|${mount.id}|${slotKey}|${trust}|${layerMeta}|${mount.render.autoSize ?? 'none'}|${mount.render.csp ?? ''}|${mount.render.url ?? ''}|${mount.render.html ?? ''}`;
  }
  if (mount.render.kind === 'shadow') {
    return `shadow|${mount.id}|${slotKey}|${trust}|${layerMeta}|${mount.render.html}`;
  }
  return `element|${mount.id}|${slotKey}|${trust}|${layerMeta}`;
}

/**
 * 向浏览器注册 `<star-anchor>`（或宿主自定义别名如 `<tg-anchor>`）原生 Web Component。
 * 传 `engineId` 时注册为具名引擎而不覆盖默认全局引擎。
 */
export function defineStarAnchor(
  engine: StarsEngine,
  tagName = 'star-anchor',
  engineId?: string,
): () => void {
  const unregister = engineId ? registerStarsEngine(engineId, engine) : (setDefaultStarsEngine(engine), () => {});
  if (typeof customElements !== 'undefined' && !customElements.get(tagName)) {
    customElements.define(tagName, class extends StarAnchorElement {});
  }
  return unregister;
}

declare global {
  interface HTMLElementTagNameMap {
    'star-anchor': StarAnchorElement;
  }
}
