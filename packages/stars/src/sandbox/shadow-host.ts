import { createUI } from '../core/ui-references';
import type {
  AnchorContext,
  BridgeCallContext,
  ViewIdentity,
  StarFaultCode,
  StarRenderSpec,
  TrustLevel,
} from '../types';
import type { ManagedRuntimeBridgeClient, StarsEngine } from '../core/engine';
import { focusFirstInRoot } from './focus';
import type { MountedSandboxHandle } from './iframe-host';

export type ShadowRenderSpec = Extract<StarRenderSpec, { kind: 'shadow' }>;

export interface ShadowHostOptions {
  engine: StarsEngine;
  identity?: ViewIdentity;
  container: HTMLElement;
  mountId: string;
  ownerId: string;
  anchor: string;
  scopeId?: string;
  trust: TrustLevel;
  spec: ShadowRenderSpec;
  anchorElement?: HTMLElement;
  initialContext: AnchorContext;
  visible?: boolean;
  onFault: (code: StarFaultCode, message: string) => void;
}

/**
 * 受信任插件的 Shadow DOM 容器（仅 `trust: 'trusted'` 放行）：
 * - 向受控脚本注入 `(bridge, pluginRoot, hostContext, onHostContextChange, registerCleanup, registerBeforeClose, registerTabPresentation, sampleTabAnchor, mountComponent)`；
 * - Shadow 内可以直接写 `<star-anchor name="...">` 递归声明子锚点，由浏览器原生 CustomElement 接入同一引擎。
 */
export function mountShadowHost(options: ShadowHostOptions): MountedSandboxHandle {
  const {
    engine,
    container,
    mountId,
    ownerId,
    anchor,
    scopeId,
    trust,
    spec,
    anchorElement,
    onFault,
  } = options;

  if (trust !== 'trusted') {
    onFault('trust-violation', `ShadowHost 仅允许 trusted 级别，当前为 "${trust}"`);
    return {
      updateContext() {},
      setVisible() {},
      focus() {
        return false;
      },
      dispose() {},
    };
  }

  let currentContext = options.initialContext;
  let disposed = false;
  let tabPresentationBinding: { dispose: () => void } | undefined;
  const cleanups: Array<() => void> = [];
  const contextHandlers = new Set<(ctx: AnchorContext) => void>();

  const callCtx: BridgeCallContext = {
    ...options.identity,
    ownerId,
    mountId,
    anchor,
    scopeId,
    trust,
    anchorElement,
    getContext: () => currentContext,
  };
  const bridge: ManagedRuntimeBridgeClient = engine.createRuntimeBridge(
    callCtx,
    options.visible ?? true,
  );

  const hostEl = document.createElement('div');
  hostEl.setAttribute('data-star-shadow-host', `${ownerId}:${mountId}`);
  hostEl.style.display = 'contents';
  const shadow = hostEl.attachShadow({ mode: 'open' });
  container.appendChild(hostEl);

  const registerCleanup = (fn: () => void) => {
    if (disposed) {
      try {
        fn();
      } catch {
        // ignore
      }
      return;
    }
    cleanups.push(fn);
  };

  const onHostContextChange = (handler: (ctx: AnchorContext) => void) => {
    if (disposed) return () => {};
    contextHandlers.add(handler);
    try {
      handler(currentContext);
    } catch (error) {
      onFault('runtime-error', error instanceof Error ? error.message : String(error));
    }
    return () => contextHandlers.delete(handler);
  };

  const resolveText = (path: string): Promise<string> => {
    if (spec.resolveResource) return spec.resolveResource(path);
    return engine.resolveResource(ownerId, mountId, path);
  };

  void (async () => {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(spec.html, 'text/html');
      const nodes = [...doc.head.childNodes, ...doc.body.childNodes];
      const scripts: string[] = [];

      for (const node of nodes) {
        if (disposed) return;
        if (!(node instanceof Element)) {
          if (node.textContent?.trim()) shadow.appendChild(document.importNode(node, true));
          continue;
        }
        if (node.tagName === 'SCRIPT') {
          const src = node.getAttribute('src');
          if (src) {
            const code = await resolveText(src);
            if (disposed) return;
            scripts.push(code);
          } else if (node.textContent) {
            scripts.push(node.textContent);
          }
          continue;
        }
        if (node.tagName === 'LINK' && node.getAttribute('rel')?.toLowerCase() === 'stylesheet') {
          const href = node.getAttribute('href');
          if (href) {
            const css = await resolveText(href);
            if (disposed) return;
            const style = document.createElement('style');
            style.setAttribute('data-source-href', href);
            style.textContent = css;
            shadow.appendChild(style);
          }
          continue;
        }
        shadow.appendChild(document.importNode(node, true));
      }

      if (disposed) return;
      const ui = createUI(engine, shadow, spec, bridge, error => {
        if (!disposed) onFault('runtime-error', error instanceof Error ? error.message : String(error));
      });
      registerCleanup(ui.dispose);
      if (scripts.length === 0) { ui.start(); return; }

      const registerTabPresentation = spec.registerTabPresentation
        ? (handler: (presentation: 'docked' | 'window') => Promise<void>) => {
            if (disposed) return () => {};
            tabPresentationBinding?.dispose();
            const binding = spec.registerTabPresentation!(handler);
            tabPresentationBinding = binding;
            return binding.report;
          }
        : undefined;
      const sampleTabAnchor = spec.sampleTabAnchor
        ? async () => {
            if (disposed) return { state: 'hidden' };
            return spec.sampleTabAnchor!();
          }
        : undefined;

      // Project light DOM through a local slot: existing host styles and focus semantics
      // apply to just this component, not to the plugin's Shadow DOM.
      const targets = new Set<HTMLElement>();
      let serial = 0;
      const mountComponent = spec.mountComponent && ((name: string, target: HTMLElement, provider: unknown) => {
        if (disposed || !(target instanceof HTMLElement) || target.getRootNode() !== shadow || targets.has(target)) {
          throw new Error('Invalid or occupied component target');
        }
        const slot = document.createElement('slot');
        slot.name = `stars-view-${++serial}`;
        const node = document.createElement('div');
        node.slot = slot.name;
        node.dataset.starsComponent = name;
        target.append(slot);
        hostEl.append(node);
        targets.add(target);
        const release = () => { targets.delete(target); node.remove(); slot.remove(); };
        let view;
        try { view = spec.mountComponent!(name, node, provider); }
        catch (error) { release(); throw error; }
        let closed = false;
        const dispose = () => {
          if (closed) return;
          closed = true;
          // 主动卸载时释放对视图和回调的引用；宿主卸载时由外层统一清空，避免修改迭代中的数组。
          if (!disposed) {
            const index = cleanups.indexOf(dispose);
            if (index !== -1) cleanups.splice(index, 1);
          }
          try { view.dispose(); } finally { release(); }
        };
        registerCleanup(dispose);
        return {
          update(state: unknown) { if (!disposed && !closed) view.update(state); },
          dispose,
        };
      });
      const combined = scripts.join('\n;\n');
      const runner = new Function(
        'bridge',
        'pluginRoot',
        'hostContext',
        'onHostContextChange',
        'registerCleanup',
        'registerBeforeClose',
        'registerTabPresentation',
        'sampleTabAnchor',
        'mountComponent',
        'starsUI',
        `"use strict";\n${combined}`,
      );
      const returned = runner.call(
        shadow,
        bridge,
        shadow,
        currentContext,
        onHostContextChange,
        registerCleanup,
        (handler: () => void | Promise<void>) => {
          if (!disposed && spec.registerBeforeClose) registerCleanup(spec.registerBeforeClose(handler));
        },
        registerTabPresentation,
        sampleTabAnchor,
        mountComponent,
        ui.api,
      );
      ui.start();
      if (typeof returned === 'function') {
        registerCleanup(returned as () => void);
      }
    } catch (error) {
      if (!disposed) {
        onFault('runtime-error', error instanceof Error ? error.message : String(error));
      }
    }
  })();

  return {
    updateContext(nextCtx: AnchorContext) {
      currentContext = nextCtx;
      for (const handler of contextHandlers) {
        try {
          handler(nextCtx);
        } catch (error) {
          onFault('runtime-error', error instanceof Error ? error.message : String(error));
        }
      }
    },
    setVisible(nextVisible: boolean) {
      bridge.setVisible(nextVisible);
    },
    focus(focusOptions?: FocusOptions): boolean {
      if (disposed || !hostEl.isConnected) return false;
      return focusFirstInRoot(shadow, focusOptions);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      tabPresentationBinding?.dispose();
      tabPresentationBinding = undefined;
      for (const fn of cleanups.reverse()) {
        try {
          fn();
        } catch {
          // ignore
        }
      }
      cleanups.length = 0;
      contextHandlers.clear();
      bridge.dispose();
      shadow.innerHTML = '';
      hostEl.remove();
    },
  };
}
