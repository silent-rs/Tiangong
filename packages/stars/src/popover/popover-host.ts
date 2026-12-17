import type {
  AnchorContext,
  BridgeCallContext,
  PopoverMount,
  PopoverPlacement,
  PresentPopoverRequest,
  StarRenderSpec,
} from '../types';
import type { PopoverController, StarsEngine } from '../core/engine';
import { nearestEngine } from '../host/scope';
import { mountIframeHost, type MountedSandboxHandle } from '../sandbox/iframe-host';
import { mountShadowHost } from '../sandbox/shadow-host';

interface ActivePopover {
  id: string;
  ownerId: string;
  sourceViewId?: string;
  sourceMountId: string;
  panel: HTMLElement;
  sandbox: MountedSandboxHandle;
  anchorEl?: HTMLElement;
}

/**
 * 顶层 Portal 浮层宿主（`op: 'popover'` 与运行时 `ui.present`）：
 * 彻底解决行内小微件（如 20px 工具栏分支切换器）被父容器 `overflow: hidden` 裁剪的问题。
 * - 自动按源锚点 `getBoundingClientRect()` 计算视口内安全坐标；
 * - 点击外部、按 `Escape`、归属插件停用或进入安全模式时自动关闭销毁。
 */
export class PopoverHost implements PopoverController {
  private layer: HTMLElement | null = null;
  private readonly active = new Map<string, ActivePopover>();
  private readonly onDocPointerDown: (ev: PointerEvent | MouseEvent) => void;
  private readonly onDocKeyDown: (ev: KeyboardEvent) => void;

  constructor(private readonly engine: StarsEngine) {
    const belongsHere = (event: Event) => {
      const el = event.target;
      if (!(el instanceof Element)) return !engine.scopeKey;
      const portal = el.closest('[data-stars-portal]');
      if (portal) return portal.getAttribute('data-stars-portal') === engine.scopeKey;
      const owner = nearestEngine(el);
      return owner === engine || (owner === undefined && !engine.scopeKey);
    };
    this.onDocPointerDown = (ev) => {
      if (this.active.size === 0 || !belongsHere(ev)) return;
      const target = ev.target as Node | null;
      for (const [id, pop] of [...this.active.entries()]) {
        if (target && (pop.panel.contains(target) || pop.anchorEl?.contains(target))) {
          continue;
        }
        this.close(id);
      }
    };
    this.onDocKeyDown = (ev) => {
      if (ev.key === 'Escape' && this.active.size > 0 && belongsHere(ev)) {
        this.dismissAll();
      }
    };
    if (typeof document !== 'undefined') {
      document.addEventListener('pointerdown', this.onDocPointerDown, true);
      document.addEventListener('keydown', this.onDocKeyDown);
    }
    this.engine.setPopoverController(this);
  }

  present(
    ctx: BridgeCallContext,
    request: PresentPopoverRequest,
    resolvedMount?: PopoverMount,
  ): void {
    if (typeof document === 'undefined') return;

    // 同一来源重复调用 ui.present 视为切换/刷新，避免浮层堆叠
    const popId = `${ctx.ownerId}:${ctx.instanceId ?? ctx.mountId}:${request.view ?? 'inline'}`;
    if (this.active.has(popId)) {
      this.close(popId);
    }

    const placement: PopoverPlacement = request.placement ?? resolvedMount?.placement ?? 'bottom-start';
    const width = request.width ?? resolvedMount?.width ?? 280;
    const height = request.height ?? resolvedMount?.height ?? 260;

    const panel = document.createElement('div');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('data-star-popover', popId);
    panel.style.position = 'fixed';
    panel.style.pointerEvents = 'auto';
    panel.style.width = `${Math.min(Math.max(width, 140), 720)}px`;
    panel.style.height = `${Math.min(Math.max(height, 80), 640)}px`;
    panel.style.borderRadius = 'var(--radius, 10px)';
    panel.style.border = '1px solid hsl(var(--border, 214 32% 91%))';
    panel.style.background = 'hsl(var(--popover, 0 0% 100%))';
    panel.style.color = 'hsl(var(--popover-foreground, 222 47% 11%))';
    panel.style.boxShadow = '0 12px 32px rgba(0, 0, 0, 0.18)';
    panel.style.overflow = 'hidden';

    positionPanel(panel, ctx.anchorElement, placement, width, height);
    this.ensureLayer().appendChild(panel);

    const renderSpec: StarRenderSpec = resolvedMount
      ? resolvedMount.render
      : {
          kind: 'iframe',
          html: request.html ?? '',
          autoSize: 'none',
        };

    const initialContext: AnchorContext = {
      anchor: ctx.anchor,
      scopeId: ctx.scopeId,
      theme: this.engine.getTheme(),
      tokens: this.engine.collectHostTokens(),
      fontFamily: this.engine.getFontFamily(),
      data: request.data,
    };

    const onFault = (_code: string, message: string) => {
      panel.innerHTML = `<div style="padding:12px;font-size:12px;color:#ef4444;">浮层加载失败：${escapeHtml(message)}</div>`;
    };

    let sandbox: MountedSandboxHandle;
    if (renderSpec.kind === 'shadow' && ctx.trust === 'trusted') {
      sandbox = mountShadowHost({
        engine: this.engine,
        container: panel,
        mountId: popId,
        ownerId: ctx.ownerId,
        anchor: ctx.anchor,
        scopeId: ctx.scopeId,
        trust: ctx.trust,
        spec: renderSpec,
        anchorElement: ctx.anchorElement,
        initialContext,
        onFault,
      });
    } else if (renderSpec.kind === 'iframe') {
      sandbox = mountIframeHost({
        engine: this.engine,
        container: panel,
        mountId: popId,
        ownerId: ctx.ownerId,
        anchor: ctx.anchor,
        scopeId: ctx.scopeId,
        trust: ctx.trust,
        title: resolvedMount?.title ?? '浮层',
        spec: renderSpec,
        anchorElement: ctx.anchorElement,
        initialContext,
        onFault,
      });
    } else {
      onFault('trust-violation', '浮层载体不受当前信任级别支持');
      sandbox = { updateContext() {}, setVisible() {}, focus() { return false; }, dispose() {} };
    }

    this.active.set(popId, {
      id: popId,
      ownerId: ctx.ownerId,
      sourceViewId: ctx.instanceId,
      sourceMountId: ctx.mountId,
      panel,
      sandbox,
      anchorEl: ctx.anchorElement,
    });
  }

  close(popId: string): void {
    const entry = this.active.get(popId);
    if (!entry) return;
    this.active.delete(popId);
    entry.sandbox.dispose();
    const restore = entry.panel.contains(document.activeElement);
    entry.panel.remove();
    if (restore && entry.anchorEl?.isConnected) entry.anchorEl.focus({ preventScroll: true });
    if (!this.active.size) this.layer?.remove();
  }

  dismissByOwner(ownerId: string): void {
    for (const [id, entry] of [...this.active.entries()]) {
      if (entry.ownerId === ownerId) this.close(id);
    }
  }

  dismissByView(id: string): void {
    for (const entry of this.active.values()) {
      if (entry.sourceViewId === id) this.close(entry.id);
    }
  }

  dismissByMount(mountId: string): void {
    for (const [id, entry] of [...this.active.entries()]) {
      if (entry.sourceMountId === mountId || entry.id === mountId) this.close(id);
    }
  }

  dismissAll(): void {
    for (const id of [...this.active.keys()]) {
      this.close(id);
    }
  }

  dispose(): void {
    this.dismissAll();
    if (typeof document !== 'undefined') {
      document.removeEventListener('pointerdown', this.onDocPointerDown, true);
      document.removeEventListener('keydown', this.onDocKeyDown);
    }
    this.layer?.remove();
    this.layer = null;
    this.engine.setPopoverController(null);
  }

  private ensureLayer(): HTMLElement {
    if (this.layer && this.layer.isConnected) return this.layer;
    const layer = document.createElement('div');
    layer.setAttribute('data-star-popover-layer', 'true');
    layer.style.position = 'fixed';
    layer.style.inset = '0';
    layer.style.zIndex = '2147483000';
    layer.style.pointerEvents = 'none';
    layer.dataset.starsInternal = 'true';
    if (this.engine.scopeKey) layer.dataset.starsPortal = this.engine.scopeKey;
    document.body.appendChild(layer);
    this.layer = layer;
    return layer;
  }
}

function positionPanel(
  panel: HTMLElement,
  anchorEl: HTMLElement | undefined,
  placement: PopoverPlacement,
  width: number,
  height: number,
): void {
  const vw = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const vh = typeof window !== 'undefined' ? window.innerHeight : 768;
  const margin = 8;

  if (!anchorEl || typeof anchorEl.getBoundingClientRect !== 'function') {
    panel.style.left = `${Math.max(margin, Math.round((vw - width) / 2))}px`;
    panel.style.top = `${Math.max(margin, Math.round((vh - height) / 2))}px`;
    return;
  }

  const rect = anchorEl.getBoundingClientRect();
  let left = rect.left;
  let top = rect.bottom + 6;

  switch (placement) {
    case 'top-start':
      left = rect.left;
      top = rect.top - height - 6;
      break;
    case 'top-end':
      left = rect.right - width;
      top = rect.top - height - 6;
      break;
    case 'bottom-end':
      left = rect.right - width;
      top = rect.bottom + 6;
      break;
    case 'left-start':
      left = rect.left - width - 6;
      top = rect.top;
      break;
    case 'right-start':
      left = rect.right + 6;
      top = rect.top;
      break;
    case 'bottom-start':
    default:
      left = rect.left;
      top = rect.bottom + 6;
      break;
  }

  // 视口防溢出自动钳位
  left = Math.max(margin, Math.min(vw - width - margin, Math.round(left)));
  top = Math.max(margin, Math.min(vh - height - margin, Math.round(top)));
  panel.style.left = `${left}px`;
  panel.style.top = `${top}px`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
