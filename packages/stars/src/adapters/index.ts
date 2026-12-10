export {
  createFrameworkAdapter,
  buildBundledIframeSpec,
  type StarComponentProps,
  type FrameworkMountHandle,
  type FrameworkDriver,
  type FrameworkAdapter,
  type BundledIframeSpecOptions,
} from './universal';
export {
  createReactAdapter,
  createReactGuestHooks,
  type StarReactProps,
  type ReactRootLike,
  type ReactAdapterRuntime,
  type ReactAnchorPropsInput,
  type ReactStarsAdapter,
  type ReactHooksRuntime,
  type UseStarsResult,
  type ReactGuestHooks,
} from './react';
export {
  createVueAdapter,
  createVueGuestComposables,
  type StarVueProps,
  type VueAppLike,
  type VueAdapterRuntime,
  type VueRefLike,
  type VueCompositionRuntime,
  type VueUseStarsResult,
  type VueGuestComposables,
} from './vue';
