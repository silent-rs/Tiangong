import type { AnchorContext, InsertMount, LayerMount, ReplaceMount, StarFaultCode, ViewIdentity } from '../types';
import type { StarsEngine } from './engine';
import { focusFirstInRoot } from '../sandbox/focus';
import { mountIframeHost, type MountedSandboxHandle } from '../sandbox/iframe-host';
import { mountShadowHost } from '../sandbox/shadow-host';

const ids = new WeakMap<HTMLElement, number>();
let sequence = 0;

/** 定位、几何布局由调用方负责；每个实际渲染实例独立持有 Bridge 与浮层。 */
export function mountView(
  engine: StarsEngine,
  mount: InsertMount | ReplaceMount | LayerMount,
  container: HTMLElement,
  anchorElement: HTMLElement,
  initialContext: AnchorContext,
): MountedSandboxHandle {
  if (!ids.has(anchorElement)) ids.set(anchorElement, ++sequence);
  const identity: ViewIdentity = {
    hostId: engine.hostId,
    pluginId: mount.ownerId,
    contributionId: mount.contributionId ?? mount.id,
    mountId: mount.id,
    targetId: `t${ids.get(anchorElement)}`,
    instanceId: `v${++sequence}`,
  };
  container.dataset.starInstance = identity.instanceId;
  const trust = mount.trust ?? 'sandboxed';
  const scopeId = initialContext.scopeId ?? mount.scopeId;
  const project = (ctx: AnchorContext) => mount.getContextData
    ? { ...ctx, scopeId, data: mount.getContextData() }
    : ctx;
  initialContext = project(initialContext);
  let disposed = false;
  const onFault = (code: StarFaultCode, message: string) => {
    // 初始化失败时等调用方登记句柄再回退，避免重入后留下孤儿实例。
    queueMicrotask(() => { if (!disposed) engine.reportFault(mount.id, code, message); });
  };
  const base = { engine, identity, container, anchorElement, initialContext, scopeId, trust, onFault,
    ownerId: mount.ownerId, mountId: mount.id, anchor: mount.anchor };
  const render = mount.render;
  let view: MountedSandboxHandle;
  if (render.kind === 'iframe') {
    view = mountIframeHost({ ...base, title: mount.title, spec: render });
  } else if (render.kind === 'shadow') {
    view = mountShadowHost({ ...base, spec: render });
  } else {
    if (trust !== 'trusted') throw new Error('element 仅允许 trusted 视图');
    let context = initialContext;
    const bridge = engine.createRuntimeBridge({ ...identity, ownerId: mount.ownerId, anchor: mount.anchor,
      anchorElement, scopeId, trust, getContext: () => context });
    let cleanup: (() => void) | undefined;
    let update: ((ctx: AnchorContext) => void) | undefined;
    try {
      const result = render.render({ identity, mount, anchorElement, anchorContext: context, bridge, onFault });
      if (typeof result === 'function') cleanup = result;
      else if (result instanceof HTMLElement) container.appendChild(result);
      else if (result) {
        cleanup = result.cleanup;
        update = result.updateContext;
        container.appendChild(result.element);
      }
    } catch (error) { onFault('mount-error', String(error)); }
    view = {
      updateContext(next) {
        context = next;
        try { update?.(next); } catch (error) { onFault('runtime-error', String(error)); }
      },
      setVisible: bridge.setVisible,
      focus(options?: FocusOptions): boolean {
        if (disposed || !container.isConnected) return false;
        return focusFirstInRoot(container, options);
      },
      dispose() {
        try { cleanup?.(); } catch (error) { console.warn('[stars:cleanup]', error); }
        bridge.dispose();
        container.replaceChildren();
      },
    };
  }
  return {
    updateContext: next => view.updateContext(project(next)),
    setVisible: visible => view.setVisible(visible),
    focus: options => (disposed ? false : view.focus(options)),
    dispose() {
      if (disposed) return;
      disposed = true;
      engine.dismissView(identity.instanceId);
      view.dispose();
    },
  };
}
