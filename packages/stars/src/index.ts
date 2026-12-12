export * from './types';
export {
  StarsEngine,
  createStarsEngine,
  isValidAnchorId,
  DEFAULT_EPHEMERAL_POLICY,
  type PopoverController,
  type ManagedRuntimeBridgeClient,
} from './core/engine';
export { evaluateWhen } from './core/condition';
export { defineStarPlugin, normalizePluginNamespace } from './core/plugin';
export { StarsCommandBus, HOST_COMMAND_OWNER } from './core/command-bus';
export { StarsEventBus } from './core/event-bus';
export { DomTargetManager } from './core/dom-targets';
export {
  validateScopedCss,
  validateCssTokenValue,
  sanitizeCssNamespace,
  type CssValidationOptions,
  type CssValidationResult,
} from './style/css-guard';
export { StyleManager, DEFAULT_ALLOWED_THEME_TOKENS, type StyleManagerOptions } from './style/style-manager';
export {
  StarsStateHub,
  type StateDomainProvider,
  type StateSubscriptionHandle,
} from './state/state-hub';
export { DEFAULT_STRICT_CSP, buildSandboxedSrcDoc, type BuildIframeDocumentOptions } from './sandbox/csp';
export {
  mountIframeHost,
  type IframeHostOptions,
  type IframeRenderSpec,
  type MountedSandboxHandle,
} from './sandbox/iframe-host';
export { mountShadowHost, type ShadowHostOptions, type ShadowRenderSpec } from './sandbox/shadow-host';
export { PopoverHost } from './popover/popover-host';
export {
  StarAnchorElement,
  defineStarAnchor,
  setDefaultStarsEngine,
  getDefaultStarsEngine,
  registerStarsEngine,
  getRegisteredStarsEngine,
} from './element/star-anchor';
export { createGuestBridge, type GuestBridge } from './guest/bridge';
export * from './adapters';
export * from './remote';

import type { StarsEngineOptions } from './types';
import { createStarsEngine, type StarsEngine } from './core/engine';
import { DomTargetManager } from './core/dom-targets';
import { PopoverHost } from './popover/popover-host';
import { defineStarAnchor } from './element/star-anchor';

export interface StarsRuntime {
  engine: StarsEngine;
  popovers: PopoverHost;
  domTargets: DomTargetManager;
  dispose(): void;
}

/**
 * 一站式启动繁星（Stars）纯前端运行时：
 * 创建 `StarsEngine` + 挂载顶层 `PopoverHost` + 启动根部无埋点 `DomTargetManager` + 注册 `<star-anchor>`。
 */
export function bootstrapStars(
  options?: StarsEngineOptions & { tagName?: string; engineId?: string },
): StarsRuntime {
  const engine = createStarsEngine(options);
  const popovers = new PopoverHost(engine);
  const domTargets = new DomTargetManager(engine);
  const unregisterEngine = defineStarAnchor(engine, options?.tagName ?? 'star-anchor', options?.engineId);
  return {
    engine,
    popovers,
    domTargets,
    dispose() {
      domTargets.dispose();
      popovers.dispose();
      engine.dispose();
      unregisterEngine();
    },
  };
}

export { Stars, StarsHost, type HostOptions } from './host/host';
export { defineStarsHost } from './host/element';
export { parseProfile, type SiteProfile, type ProfileOptions } from './host/profile';
