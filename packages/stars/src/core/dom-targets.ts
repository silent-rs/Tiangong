import type {
  AnchorContext,
  InsertMount,
  LayerMount,
  ReplaceMount,
  StarFault,
  StarFaultCode,
  StarMount,
  StarRenderSpec,
  StyleMount,
} from '../types';
import type { StarsEngine } from './engine';
import { mountIframeHost, type MountedSandboxHandle } from '../sandbox/iframe-host';
import { mountShadowHost } from '../sandbox/shadow-host';

const VOID_ELEMENTS = new Set([
  'AREA',
  'BASE',
  'BR',
  'COL',
  'EMBED',
  'HR',
  'IMG',
  'INPUT',
  'LINK',
  'META',
  'PARAM',
  'SOURCE',
  'TRACK',
  'WBR',
  'TEXTAREA',
]);

const NON_REPLACEABLE_ROOT_TAGS = new Set(['HTML', 'HEAD', 'BODY']);

const INTERNAL_SELECTOR =
  '[data-stars-internal], star-mount-proxy, [data-stars-target-portal], [data-stars-popover-portal]';

interface ActiveTargetInstance {
  key: string;
  mountId: string;
  ownerId: string;
  anchor: string;
  op: 'insert' | 'replace' | 'layer';
  signature: string;
  target: HTMLElement;
  proxy: HTMLElement;
  handle: MountedSandboxHandle;
  extraCleanup?: () => void;
}

interface ActiveFaultProxy {
  key: string;
  mountId: string;
  target: HTMLElement;
  proxy: HTMLElement;
}

/**
 * 根部无埋点动态目标引擎（`DomTargetManager`）：
 * - 仅需宿主在应用根部初始化一次繁星，即可通过 `selector` 或根部 `targetAliases` 映射，
 *   对任意已有 DOM 节点非破坏式施加 `insert` / `replace` / `layer` / `style` 四类界面算子；
 * - **React 18 / Vue 安全保障**：绝不移动、包裹或删除宿主原有 DOM 节点；`replace` 通过
 *   `data-star-replaced` 隐藏原节点并紧邻挂载 `<star-mount-proxy>`，故障或安全模式秒级无损恢复；
 * - **零空闲开销**：无活跃选择器挂载或处于安全模式时不挂 `MutationObserver`；仅监听 `childList`
 *   （忽略 AI 流式文本 `characterData`），按帧合并刷新。
 */
export class DomTargetManager {
  private readonly instances = new Map<string, ActiveTargetInstance>();
  private readonly faultProxies = new Map<string, ActiveFaultProxy>();
  private readonly replacedTargets = new Map<HTMLElement, string>();
  private readonly stampedStyleTargets = new Map<HTMLElement, string>();
  private readonly targetIds = new WeakMap<HTMLElement, number>();
  private nextTargetId = 1;

  private styleEl: HTMLStyleElement | null = null;
  private layerPortalEl: HTMLDivElement | null = null;
  private observer: MutationObserver | null = null;
  private scheduledFrame: number | ReturnType<typeof setTimeout> | null = null;
  private scheduledViaRaf = false;
  private readonly unsubscribeEngine: () => void;
  private disposed = false;

  constructor(private readonly engine: StarsEngine) {
    this.unsubscribeEngine = this.engine.subscribe(() => {
      if (!this.disposed) this.reconcile();
    });
    this.reconcile();
  }

  /** 返回当前无埋点动态目标挂载快照（供调试台/Inspector 观测）。 */
  listActiveTargets(): Array<{ mountId: string; anchor: string; op: string; tag: string }> {
    return [...this.instances.values()].map((item) => ({
      mountId: item.mountId,
      anchor: item.anchor,
      op: item.op,
      tag: item.target.tagName.toLowerCase(),
    }));
  }

  /** 立即同步无埋点目标挂载状态。 */
  reconcile(): void {
    if (this.disposed || typeof document === 'undefined') return;

    // 1. 清理宿主已卸载（脱离文档树）的残留代理实例
    for (const [key, inst] of [...this.instances.entries()]) {
      if (!inst.target.isConnected) {
        this.disposeInstance(key);
      }
    }
    for (const [key, fp] of [...this.faultProxies.entries()]) {
      if (!fp.target.isConnected) {
        fp.proxy.remove();
        this.faultProxies.delete(key);
      }
    }
    for (const [el] of [...this.replacedTargets.entries()]) {
      if (!el.isConnected) {
        this.replacedTargets.delete(el);
      }
    }
    for (const [el] of [...this.stampedStyleTargets.entries()]) {
      if (!el.isConnected) {
        this.stampedStyleTargets.delete(el);
      }
    }

    // 2. 安全模式：立刻旁路并完全还原 DOM，停止监听
    if (this.engine.isSafeMode()) {
      this.teardownAllMounts();
      this.stopObserver();
      return;
    }

    // 3. 收集所有应由 DomTargetManager 承接的挂载项
    const targetMounts = this.collectSelectorMounts();
    if (targetMounts.length === 0) {
      this.teardownAllMounts();
      this.stopObserver();
      return;
    }

    this.ensureGlobalStyle();
    this.ensureObserver();

    const root = this.engine.getTargetRoot() ?? document.body ?? document;
    const desiredKeys = new Set<string>();
    const newlyMountedKeys = new Set<string>();
    const desiredFaultKeys = new Set<string>();
    const desiredStyleStamps = new Map<HTMLElement, string>();
    const replaceCandidatesByTarget = new Map<HTMLElement, ReplaceMount[]>();
    const faultedByTarget = new Map<HTMLElement, Array<{ mount: StarMount; fault: StarFault }>>();

    // 4. 解析目标节点、校验受保护安全区，并按算子归类
    for (const { mount, selector } of targetMounts) {
      const matched = this.queryElements(root, selector, mount);
      if (matched.length === 0) continue;

      const fault = this.engine.getFault(mount.id);
      let safeMatchedCount = 0;
      let blockedCount = 0;

      for (const target of matched) {
        if (this.isProtectedTarget(target, mount.op)) {
          blockedCount += 1;
          continue;
        }
        if (
          (mount.op === 'replace' ||
            (mount.op === 'insert' && (mount.position === 'before' || mount.position === 'after'))) &&
          NON_REPLACEABLE_ROOT_TAGS.has(target.tagName)
        ) {
          blockedCount += 1;
          continue;
        }
        safeMatchedCount += 1;

        if (fault) {
          let list = faultedByTarget.get(target);
          if (!list) {
            list = [];
            faultedByTarget.set(target, list);
          }
          list.push({ mount, fault });
          continue;
        }

        if (mount.op === 'style') {
          if (target.tagName !== 'STAR-ANCHOR') {
            desiredStyleStamps.set(target, mount.anchor);
          }
          continue;
        }

        if (mount.op === 'replace') {
          let list = replaceCandidatesByTarget.get(target);
          if (!list) {
            list = [];
            replaceCandidatesByTarget.set(target, list);
          }
          list.push(mount);
          continue;
        }

        if (mount.op === 'insert') {
          if (
            (mount.position === 'prepend' || mount.position === 'append') &&
            VOID_ELEMENTS.has(target.tagName)
          ) {
            this.engine.reportFault(
              mount.id,
              'mount-error',
              `目标元素 <${target.tagName.toLowerCase()}> 为空元素，无法执行 ${mount.position} 插入`,
            );
            continue;
          }
          const key = this.instanceKey(mount.id, target);
          desiredKeys.add(key);
          if (this.ensureMounted(key, mount, target)) newlyMountedKeys.add(key);
          continue;
        }

        if (mount.op === 'layer') {
          const key = this.instanceKey(mount.id, target);
          desiredKeys.add(key);
          if (this.ensureMounted(key, mount, target)) newlyMountedKeys.add(key);
        }
      }

      if (safeMatchedCount === 0 && blockedCount > 0 && !fault) {
        this.engine.reportFault(
          mount.id,
          'trust-violation',
          `目标选择器 "${selector}" 命中受保护安全区或受限根元素，已拦截`,
        );
      }
    }

    // 5. 解析每个目标的 replace 优先级栈（高优先级生效，故障自动回退下一层或还原原 React 节点）
    const desiredReplacedTargets = new Map<HTMLElement, string>();
    for (const [target, candidates] of replaceCandidatesByTarget.entries()) {
      candidates.sort((a, b) => {
        const pDiff = (b.priority ?? 10) - (a.priority ?? 10);
        if (pDiff !== 0) return pDiff;
        return (a.order ?? 0) - (b.order ?? 0);
      });
      const winner = candidates[0];
      if (!winner) continue;
      desiredReplacedTargets.set(target, winner.id);
      const key = this.instanceKey(winner.id, target);
      desiredKeys.add(key);
      if (this.ensureMounted(key, winner, target)) newlyMountedKeys.add(key);
    }

    // 6. 清理不再需要的实例与替换隐藏属性（还原原 React 元素）
    for (const key of [...this.instances.keys()]) {
      if (!desiredKeys.has(key)) {
        this.disposeInstance(key);
      }
    }

    for (const [el] of [...this.replacedTargets.entries()]) {
      if (!desiredReplacedTargets.has(el)) {
        el.removeAttribute('data-star-replaced');
        this.replacedTargets.delete(el);
      }
    }
    for (const [el, mountId] of desiredReplacedTargets.entries()) {
      if (this.replacedTargets.get(el) !== mountId) {
        el.setAttribute('data-star-replaced', mountId);
        this.replacedTargets.set(el, mountId);
      }
    }

    // 7. 同步 style 挂载的目标属性标记（卸载/安全模式自动摘除，不留脏属性）
    for (const [el, anchor] of [...this.stampedStyleTargets.entries()]) {
      if (desiredStyleStamps.get(el) !== anchor) {
        if (el.getAttribute(this.engine.anchorAttribute) === anchor) {
          el.removeAttribute(this.engine.anchorAttribute);
        }
        this.stampedStyleTargets.delete(el);
      }
    }
    for (const [el, anchor] of desiredStyleStamps.entries()) {
      if (this.stampedStyleTargets.get(el) !== anchor) {
        if (!el.hasAttribute(this.engine.anchorAttribute)) {
          el.setAttribute(this.engine.anchorAttribute, anchor);
          this.stampedStyleTargets.set(el, anchor);
        }
      }
    }

    // 8. 渲染非静默故障兜底条 / LLM 咨询原生兜底卡片
    for (const [target, items] of faultedByTarget.entries()) {
      for (const { mount, fault } of items) {
        const shouldShowFallback =
          Boolean(mount.interaction) ||
          mount.op !== 'replace' ||
          mount.trust === 'ephemeral';
        if (!shouldShowFallback) continue;
        const key = `fault::${this.instanceKey(mount.id, target)}`;
        desiredFaultKeys.add(key);
        if (!this.faultProxies.has(key)) {
          const proxy = this.createFaultProxy(mount, fault, target);
          if (proxy) {
            this.faultProxies.set(key, { key, mountId: mount.id, target, proxy });
          }
        }
      }
    }
    for (const [key, fp] of [...this.faultProxies.entries()]) {
      if (!desiredFaultKeys.has(key)) {
        fp.proxy.remove();
        this.faultProxies.delete(key);
      }
    }

    // 9. 向已有存活实例推送最新主题/上下文（新建实例刚携带 initialContext 挂载，跳过冗余推送）
    for (const inst of this.instances.values()) {
      if (newlyMountedKeys.has(inst.key)) continue;
      inst.handle.updateContext(this.buildContext(inst.anchor));
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubscribeEngine();
    this.stopObserver();
    this.teardownAllMounts();
    this.styleEl?.remove();
    this.styleEl = null;
    this.layerPortalEl?.remove();
    this.layerPortalEl = null;
  }

  // ── 内部挂载与清理 ──

  private collectSelectorMounts(): Array<{ mount: StarMount; selector: string }> {
    const liveAnchorNames = new Set(this.engine.listLiveAnchors().map((a) => a.anchor));
    const result: Array<{ mount: StarMount; selector: string }> = [];
    for (const mount of this.engine.listMounts()) {
      if (mount.op === 'popover') continue;
      if (mount.op === 'style' && !(mount as StyleMount).css?.trim()) continue;
      const explicitSelector = mount.selector?.trim();
      if (explicitSelector) {
        result.push({ mount, selector: explicitSelector });
        continue;
      }
      if (!liveAnchorNames.has(mount.anchor)) {
        const alias = this.engine.getTargetAlias(mount.anchor);
        if (alias) {
          result.push({ mount, selector: alias });
        }
      }
    }
    return result;
  }

  private queryElements(root: ParentNode, selector: string, mount: StarMount): HTMLElement[] {
    try {
      const list = root.querySelectorAll<HTMLElement>(selector);
      const out: HTMLElement[] = [];
      for (const el of list) {
        if (el.closest(INTERNAL_SELECTOR)) continue;
        if (el.tagName === 'STAR-ANCHOR') continue;
        out.push(el);
      }
      return out;
    } catch {
      if (!this.engine.getFault(mount.id)) {
        this.engine.reportFault(mount.id, 'mount-error', `无埋点目标选择器语法非法: "${selector}"`);
      }
      return [];
    }
  }

  private isProtectedTarget(el: HTMLElement, op: StarMount['op']): boolean {
    if (el.closest(INTERNAL_SELECTOR)) return true;
    const selectors = this.engine.getProtectedSelectors();
    for (const sel of selectors) {
      if (!sel.trim()) continue;
      try {
        if (el.matches(sel) || el.closest(sel)) return true;
        if (op === 'replace' && el.querySelector(sel)) return true;
      } catch {
        // 忽略无效的受保护选择器配置
      }
    }
    return false;
  }

  private ensureMounted(
    key: string,
    mount: InsertMount | ReplaceMount | LayerMount,
    target: HTMLElement,
  ): boolean {
    const signature = computeMountSignature(mount);
    const existing = this.instances.get(key);
    if (existing && existing.signature === signature && existing.proxy.isConnected) {
      return false;
    }
    if (existing) {
      this.disposeInstance(key);
    }

    if (mount.op === 'layer') {
      this.mountLayer(key, mount, target, signature);
      return true;
    }

    const proxy = document.createElement('star-mount-proxy');
    proxy.setAttribute('data-stars-internal', 'true');
    proxy.setAttribute('data-star-mount-id', mount.id);
    proxy.setAttribute('data-star-owner', mount.ownerId);
    proxy.setAttribute('data-star-role', mount.op);

    if (mount.op === 'insert') {
      if (mount.render.kind === 'iframe' && mount.render.autoSize !== 'both') {
        proxy.setAttribute('data-star-block', 'true');
      }
      this.insertProxy(proxy, target, mount.position);
    } else {
      proxy.setAttribute('data-star-block', 'true');
      const parent = target.parentElement;
      if (!parent) return false;
      // 若原节点处于 Flex 伸缩项中，温和同步 flex 占位避免布局塌陷
      try {
        const computed = typeof getComputedStyle === 'function' ? getComputedStyle(target) : null;
        if (computed && computed.flexGrow && computed.flexGrow !== '0') {
          proxy.style.flex = computed.flex;
        }
      } catch {
        // ignore
      }
      parent.insertBefore(proxy, target.nextSibling);
    }

    const handle = this.mountSpecInto(proxy, mount, target);
    this.instances.set(key, {
      key,
      mountId: mount.id,
      ownerId: mount.ownerId,
      anchor: mount.anchor,
      op: mount.op,
      signature,
      target,
      proxy,
      handle,
    });
    return true;
  }

  private mountLayer(
    key: string,
    mount: LayerMount,
    target: HTMLElement,
    signature: string,
  ): void {
    const portal = this.ensureLayerPortal();
    if (!portal) return;

    const proxy = document.createElement('div');
    proxy.setAttribute('data-stars-internal', 'true');
    proxy.setAttribute('data-star-mount-id', mount.id);
    proxy.setAttribute('data-star-owner', mount.ownerId);
    proxy.setAttribute('data-star-role', `layer-${mount.layer}`);
    proxy.style.position = 'fixed';
    proxy.style.overflow = 'hidden';
    proxy.style.pointerEvents = mount.pointerEvents ?? (mount.layer === 'overlay' ? 'auto' : 'none');
    proxy.style.zIndex = mount.layer === 'overlay' ? '45' : '5';

    const syncRect = () => {
      if (!target.isConnected) return;
      const rect = target.getBoundingClientRect();
      proxy.style.left = `${rect.left}px`;
      proxy.style.top = `${rect.top}px`;
      proxy.style.width = `${rect.width}px`;
      proxy.style.height = `${rect.height}px`;
      proxy.style.display = rect.width <= 0 && rect.height <= 0 ? 'none' : 'block';
    };

    portal.appendChild(proxy);
    syncRect();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      ro = new ResizeObserver(syncRect);
      ro.observe(target);
    }
    const onViewportChange = () => syncRect();
    window.addEventListener('resize', onViewportChange, { passive: true });
    window.addEventListener('scroll', onViewportChange, { passive: true, capture: true });

    const handle = this.mountSpecInto(proxy, mount, target);
    this.instances.set(key, {
      key,
      mountId: mount.id,
      ownerId: mount.ownerId,
      anchor: mount.anchor,
      op: 'layer',
      signature,
      target,
      proxy,
      handle,
      extraCleanup: () => {
        ro?.disconnect();
        window.removeEventListener('resize', onViewportChange);
        window.removeEventListener('scroll', onViewportChange, true);
      },
    });
  }

  private mountSpecInto(
    container: HTMLElement,
    mount: InsertMount | ReplaceMount | LayerMount,
    target: HTMLElement,
  ): MountedSandboxHandle {
    const trust = mount.trust ?? 'sandboxed';
    const initialContext = this.buildContext(mount.anchor);
    const onFault = (code: StarFaultCode, message: string) => {
      this.engine.reportFault(mount.id, code, message);
    };
    const render: StarRenderSpec = mount.render;

    if (render.kind === 'iframe') {
      return mountIframeHost({
        engine: this.engine,
        container,
        mountId: mount.id,
        ownerId: mount.ownerId,
        anchor: mount.anchor,
        scopeId: mount.scopeId,
        trust,
        title: mount.title,
        spec: render,
        anchorElement: target,
        initialContext,
        onFault,
      });
    }

    if (render.kind === 'shadow') {
      return mountShadowHost({
        engine: this.engine,
        container,
        mountId: mount.id,
        ownerId: mount.ownerId,
        anchor: mount.anchor,
        scopeId: mount.scopeId,
        trust,
        spec: render,
        anchorElement: target,
        initialContext,
        onFault,
      });
    }

    // element 载体
    const bridge = this.engine.createRuntimeBridge(
      {
        ownerId: mount.ownerId,
        mountId: mount.id,
        anchor: mount.anchor,
        scopeId: mount.scopeId,
        trust,
        anchorElement: target,
        getContext: () => this.buildContext(mount.anchor),
      },
      true,
    );
    let elementCleanup: (() => void) | null = null;
    let updateContextFn: ((ctx: AnchorContext) => void) | null = null;
    try {
      const result = render.render({
        mount,
        anchorElement: target,
        anchorContext: initialContext,
        bridge,
        onFault,
      });
      if (typeof result === 'function') {
        elementCleanup = result;
      } else if (result instanceof HTMLElement) {
        container.appendChild(result);
      } else if (result && typeof result === 'object' && 'element' in result) {
        container.appendChild(result.element);
        updateContextFn = result.updateContext ?? null;
        elementCleanup = result.cleanup ?? null;
      }
    } catch (error) {
      onFault('mount-error', error instanceof Error ? error.message : String(error));
    }

    return {
      updateContext(ctx: AnchorContext) {
        try {
          updateContextFn?.(ctx);
        } catch (error) {
          onFault('runtime-error', error instanceof Error ? error.message : String(error));
        }
      },
      setVisible(visible: boolean) {
        bridge.setVisible(visible);
      },
      dispose() {
        try {
          elementCleanup?.();
        } catch {
          // ignore
        }
        bridge.dispose();
        container.innerHTML = '';
      },
    };
  }

  private createFaultProxy(
    mount: StarMount,
    fault: StarFault,
    target: HTMLElement,
  ): HTMLElement | null {
    const proxy = document.createElement('star-mount-proxy');
    proxy.setAttribute('data-stars-internal', 'true');
    proxy.setAttribute('data-star-role', 'fault');
    proxy.setAttribute('data-star-block', 'true');

    if (mount.interaction) {
      proxy.appendChild(this.buildInteractionFallbackCard(mount, fault));
    } else {
      const custom = this.engine.getFaultFallbackRenderer()?.(mount, fault, {
        retry: () => this.engine.retryMount(mount.id),
        dismiss: () => this.engine.unmount(mount.id),
      });
      if (custom) {
        proxy.appendChild(custom);
      } else {
        const pill = document.createElement('div');
        pill.style.cssText =
          'display:flex;align-items:center;justify-content:space-between;gap:8px;padding:6px 10px;margin:4px 0;border-radius:8px;border:1px solid rgba(239,68,68,0.4);background:rgba(239,68,68,0.08);font-size:12px;';
        const msg = document.createElement('span');
        msg.textContent = `繁星模块「${mount.title || mount.id}」已自动回退：${fault.message}`;
        const actions = document.createElement('span');
        actions.style.cssText = 'display:inline-flex;gap:6px;flex-shrink:0;';

        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.textContent = '重试';
        retryBtn.style.cssText =
          'border:1px solid currentColor;background:transparent;color:inherit;border-radius:6px;padding:2px 8px;font-size:11px;cursor:pointer;';
        retryBtn.addEventListener('click', () => this.engine.retryMount(mount.id));

        const dismissBtn = document.createElement('button');
        dismissBtn.type = 'button';
        dismissBtn.textContent = '关闭';
        dismissBtn.style.cssText = retryBtn.style.cssText;
        dismissBtn.addEventListener('click', () => this.engine.unmount(mount.id));

        actions.append(retryBtn, dismissBtn);
        pill.append(msg, actions);
        proxy.appendChild(pill);
      }
    }

    // 与原挂载算子保持完全一致的 DOM 插入位置，防止 prepend/append 故障卡溢出到外层横排容器破坏宿主布局
    if (mount.op === 'insert') {
      this.insertProxy(proxy, target, mount.position);
      if (!proxy.parentElement) return null;
    } else {
      const parent = target.parentElement;
      if (!parent) return null;
      parent.insertBefore(proxy, target.nextSibling);
    }
    return proxy;
  }

  private buildInteractionFallbackCard(mount: StarMount, fault: StarFault): HTMLElement {
    const cfg = mount.interaction!;
    const card = document.createElement('div');
    card.setAttribute('data-star-interaction-fallback', mount.id);
    card.style.cssText =
      'display:flex;flex-direction:column;gap:8px;padding:12px 14px;margin:6px 0;border-radius:10px;border:1px solid rgba(245,158,11,0.45);background:rgba(245,158,11,0.08);font-size:13px;';

    const header = document.createElement('div');
    header.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px;opacity:0.9;';
    header.textContent = `交互界面已自动降级为原生答复（${fault.message}）`;

    const prompt = document.createElement('div');
    prompt.style.fontWeight = '500';
    prompt.textContent = cfg.fallbackPrompt;

    const input = document.createElement('textarea');
    input.placeholder = '在此直接输入你的答复…';
    input.style.cssText =
      'width:100%;min-height:60px;box-sizing:border-box;border-radius:8px;border:1px solid rgba(128,128,128,0.35);padding:8px;font:inherit;background:transparent;color:inherit;';

    const actions = document.createElement('div');
    actions.style.cssText = 'display:flex;gap:8px;align-items:center;';

    const submit = document.createElement('button');
    submit.type = 'button';
    submit.textContent = cfg.submitLabel ?? '提交答复';
    submit.style.cssText =
      'border:1px solid rgba(59,130,246,0.7);background:rgba(59,130,246,0.16);color:inherit;border-radius:6px;padding:4px 12px;font-size:12px;cursor:pointer;';
    submit.addEventListener('click', () => {
      const value = input.value.trim();
      if (!value) return;
      this.engine.submitFallbackInteraction(mount.id, 'responded', { data: { text: value } });
    });

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.textContent = cfg.cancelLabel ?? '取消';
    cancel.style.cssText =
      'border:1px solid currentColor;background:transparent;color:inherit;border-radius:6px;padding:4px 10px;font-size:12px;cursor:pointer;';
    cancel.addEventListener('click', () => {
      this.engine.submitFallbackInteraction(mount.id, 'cancelled', { reason: 'user-cancelled-fallback' });
    });

    const retry = document.createElement('button');
    retry.type = 'button';
    retry.textContent = '重试界面';
    retry.style.cssText = cancel.style.cssText;
    retry.addEventListener('click', () => this.engine.retryMount(mount.id));

    actions.append(submit, cancel, retry);
    card.append(header, prompt, input, actions);
    return card;
  }

  private insertProxy(
    proxy: HTMLElement,
    target: HTMLElement,
    position: InsertMount['position'],
  ): void {
    if (position === 'before') {
      target.parentElement?.insertBefore(proxy, target);
    } else if (position === 'after') {
      target.parentElement?.insertBefore(proxy, target.nextSibling);
    } else if (position === 'prepend') {
      target.insertBefore(proxy, target.firstChild);
    } else {
      target.appendChild(proxy);
    }
  }

  private disposeInstance(key: string): void {
    const inst = this.instances.get(key);
    if (!inst) return;
    this.instances.delete(key);
    try {
      inst.extraCleanup?.();
    } catch {
      // ignore
    }
    try {
      inst.handle.dispose();
    } catch {
      // ignore
    }
    inst.proxy.remove();
  }

  private teardownAllMounts(): void {
    for (const key of [...this.instances.keys()]) {
      this.disposeInstance(key);
    }
    for (const [, fp] of this.faultProxies) {
      fp.proxy.remove();
    }
    this.faultProxies.clear();
    for (const [el] of this.replacedTargets) {
      el.removeAttribute('data-star-replaced');
    }
    this.replacedTargets.clear();
    for (const [el, anchor] of this.stampedStyleTargets) {
      if (el.getAttribute(this.engine.anchorAttribute) === anchor) {
        el.removeAttribute(this.engine.anchorAttribute);
      }
    }
    this.stampedStyleTargets.clear();
  }

  private buildContext(anchor: string): AnchorContext {
    return {
      anchor,
      theme: this.engine.getTheme(),
      tokens: this.engine.collectHostTokens(),
      fontFamily: this.engine.getFontFamily(),
    };
  }

  private instanceKey(mountId: string, target: HTMLElement): string {
    let tid = this.targetIds.get(target);
    if (!tid) {
      tid = this.nextTargetId++;
      this.targetIds.set(target, tid);
    }
    return `${mountId}::t${tid}`;
  }

  private ensureGlobalStyle(): void {
    if (this.styleEl || typeof document === 'undefined') return;
    const style = document.createElement('style');
    style.setAttribute('data-stars-dom-targets', 'true');
    style.textContent = [
      '[data-star-replaced] { display: none !important; }',
      'star-mount-proxy { display: inline-flex; align-items: center; min-width: 0; max-width: 100%; }',
      'star-mount-proxy[data-star-block="true"] { display: block; width: 100%; flex-shrink: 0; }',
      'star-mount-proxy[data-star-role="replace"] { display: block; min-width: 0; max-width: 100%; }',
    ].join('\n');
    document.head.appendChild(style);
    this.styleEl = style;
  }

  private ensureLayerPortal(): HTMLDivElement | null {
    if (typeof document === 'undefined' || !document.body) return null;
    if (this.layerPortalEl && this.layerPortalEl.isConnected) return this.layerPortalEl;
    const portal = document.createElement('div');
    portal.setAttribute('data-stars-target-portal', 'true');
    portal.setAttribute('data-stars-internal', 'true');
    portal.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:40;';
    document.body.appendChild(portal);
    this.layerPortalEl = portal;
    return portal;
  }

  private ensureObserver(): void {
    if (this.observer || typeof MutationObserver !== 'function' || typeof document === 'undefined') return;
    const root = this.engine.getTargetRoot() ?? document.body ?? document.documentElement;
    if (!root) return;
    this.observer = new MutationObserver((records) => {
      // 忽略繁星自身代理节点变动，防止自触发递归
      let hasExternalMutation = false;
      for (const rec of records) {
        if (rec.target instanceof Element && rec.target.closest(INTERNAL_SELECTOR)) continue;
        const nodes = [...rec.addedNodes, ...rec.removedNodes];
        if (nodes.length === 0) continue;
        for (const node of nodes) {
          if (node instanceof Element && (node.matches(INTERNAL_SELECTOR) || node.closest(INTERNAL_SELECTOR))) {
            continue;
          }
          hasExternalMutation = true;
          break;
        }
        if (hasExternalMutation) break;
      }
      if (!hasExternalMutation) return;
      this.scheduleReconcile();
    });
    // 仅监听 childList（绝不监听 characterData），保障 AI 流式输出零额外开销
    this.observer.observe(root, { childList: true, subtree: true });
  }

  private stopObserver(): void {
    if (this.observer) {
      this.observer.disconnect();
      this.observer = null;
    }
    if (this.scheduledFrame !== null) {
      if (this.scheduledViaRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(this.scheduledFrame as number);
      } else {
        clearTimeout(this.scheduledFrame as ReturnType<typeof setTimeout>);
      }
      this.scheduledFrame = null;
    }
  }

  private scheduleReconcile(): void {
    if (this.scheduledFrame !== null || this.disposed) return;
    const run = () => {
      this.scheduledFrame = null;
      if (!this.disposed) this.reconcile();
    };
    if (typeof requestAnimationFrame === 'function') {
      this.scheduledViaRaf = true;
      this.scheduledFrame = requestAnimationFrame(run);
    } else {
      this.scheduledViaRaf = false;
      this.scheduledFrame = setTimeout(run, 16);
    }
  }
}

function computeMountSignature(mount: InsertMount | ReplaceMount | LayerMount): string {
  const render = mount.render;
  const renderPart =
    render.kind === 'iframe'
      ? `iframe:${render.url ?? ''}:${render.html ?? ''}:${render.autoSize ?? 'none'}:${render.csp ?? ''}`
      : render.kind === 'shadow'
        ? `shadow:${render.html}`
        : `element:${mount.id}`;
  const opPart =
    mount.op === 'insert'
      ? `insert:${mount.position}`
      : mount.op === 'layer'
        ? `layer:${mount.layer}:${mount.pointerEvents ?? ''}`
        : `replace:${mount.priority ?? 10}`;
  return `${mount.id}|${mount.ownerId}|${mount.anchor}|${mount.selector ?? ''}|${mount.trust ?? 'sandboxed'}|${opPart}|${renderPart}`;
}
