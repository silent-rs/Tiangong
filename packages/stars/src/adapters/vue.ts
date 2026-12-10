import { createGuestBridge } from '../guest/bridge';
import type {
  BridgeCallContext,
  StarsGuestApi,
  StarsHostContextMessage,
  ThemeMode,
} from '../types';
import {
  createFrameworkAdapter,
  type FrameworkAdapter,
  type StarComponentProps,
} from './universal';

/** Vue 3 插件组件收到的标准 Props。 */
export type StarVueProps<ExtraProps extends Record<string, unknown> = Record<string, never>> =
  StarComponentProps & ExtraProps;

export interface VueAppLike {
  mount(container: Element): unknown;
  unmount(): void;
}

export interface VueAdapterRuntime {
  createApp(rootComponent: unknown, rootProps?: Record<string, unknown> | null): VueAppLike;
  h(type: unknown, props?: Record<string, unknown> | null, children?: unknown): unknown;
  reactive?<T extends Record<string, unknown>>(target: T): T;
}

/**
 * 创建零依赖 Vue 3 插件适配器：
 * 传入宿主已有的 `{ createApp, h, reactive }` 即可将任意 Vue SFC 组件一键挂载为繁星插件视图，
 * 宿主题/上下文变化时通过 `reactive` 精细响应式更新，卸载时自动 `app.unmount()`。
 */
export function createVueAdapter<ComponentType = unknown>(
  runtime: VueAdapterRuntime,
): FrameworkAdapter<ComponentType> {
  return createFrameworkAdapter<ComponentType>({
    rootAttr: 'data-star-vue-root',
    mount(container, Component, initialProps) {
      const reactiveState = runtime.reactive ? runtime.reactive({ ...initialProps }) : { ...initialProps };
      const app = runtime.createApp({
        render() {
          return runtime.h(Component, reactiveState);
        },
      });
      app.mount(container);

      return {
        update(nextProps) {
          Object.assign(reactiveState, nextProps);
        },
        unmount() {
          try {
            app.unmount();
          } catch {
            // ignore unmount race
          }
        },
      };
    },
  });
}

export interface VueRefLike<T> {
  value: T;
}

/** 面向沙箱 iframe / Shadow 内 Vue 3 插件的最小 Composition API 依赖结构。 */
export interface VueCompositionRuntime {
  ref<T>(initial: T): VueRefLike<T>;
  onMounted(fn: () => void): void;
  onUnmounted(fn: () => void): void;
}

export interface VueUseStarsResult {
  stars: VueRefLike<StarsGuestApi | null>;
  ready: VueRefLike<boolean>;
  context: VueRefLike<StarsHostContextMessage | null>;
  theme: VueRefLike<ThemeMode>;
  error: VueRefLike<Error | null>;
}

export interface VueGuestComposables {
  /** 连接繁星沙箱桥接并暴露响应式 `stars` / `ready` / `context` / `theme` Refs。 */
  useStars(): VueUseStarsResult;
  /** 订阅 `state.*` 只读状态域或 `EventBus` 事件，返回响应式 `Ref<T | undefined>`，卸载自动退订。 */
  useStarState<T = unknown>(channel: string, initialValue?: T): VueRefLike<T | undefined>;
  /** 注册归属自身命名空间的 1 对 1 `CommandBus` 命令，组件卸载自动注销。 */
  useStarCommand(
    commandId: string,
    handler: (args: unknown, caller: BridgeCallContext | null) => unknown | Promise<unknown>,
    meta?: { title?: string; description?: string },
  ): void;
}

/**
 * 为沙箱 iframe / Shadow 内的 Vue 3 插件提供开箱即用的 Composables
 * （`useStars` / `useStarState` / `useStarCommand`），零额外依赖。
 */
export function createVueGuestComposables(vue: VueCompositionRuntime): VueGuestComposables {
  function useStars(): VueUseStarsResult {
    const stars = vue.ref<StarsGuestApi | null>(null);
    const ready = vue.ref(false);
    const context = vue.ref<StarsHostContextMessage | null>(null);
    const theme = vue.ref<ThemeMode>('light');
    const error = vue.ref<Error | null>(null);

    let disposed = false;
    let stopCtx: (() => void) | null = null;

    vue.onMounted(() => {
      void createGuestBridge()
        .then((client) => {
          if (disposed) return;
          stars.value = client;
          ready.value = true;
          const initial = client.getContext();
          if (initial) {
            context.value = initial;
            theme.value = initial.theme;
          }
          stopCtx = client.onContextChange((nextCtx) => {
            if (disposed) return;
            context.value = nextCtx;
            theme.value = nextCtx.theme;
          });
        })
        .catch((err) => {
          if (!disposed) error.value = err instanceof Error ? err : new Error(String(err));
        });
    });

    vue.onUnmounted(() => {
      disposed = true;
      stopCtx?.();
    });

    return { stars, ready, context, theme, error };
  }

  function useStarState<T = unknown>(channel: string, initialValue?: T): VueRefLike<T | undefined> {
    const state = vue.ref<T | undefined>(initialValue);
    let disposed = false;
    let stop: (() => void) | null = null;

    vue.onMounted(() => {
      void createGuestBridge()
        .then((client) => {
          if (disposed) return;
          stop = client.on(channel, (raw) => {
            if (disposed) return;
            try {
              state.value = JSON.parse(raw) as T;
            } catch {
              state.value = raw as unknown as T;
            }
          });
        })
        .catch(() => {});
    });

    vue.onUnmounted(() => {
      disposed = true;
      stop?.();
    });

    return state;
  }

  function useStarCommand(
    commandId: string,
    handler: (args: unknown, caller: BridgeCallContext | null) => unknown | Promise<unknown>,
    meta?: { title?: string; description?: string },
  ): void {
    let disposed = false;
    let stop: (() => void) | null = null;

    vue.onMounted(() => {
      void createGuestBridge()
        .then((client) => {
          if (disposed) return;
          stop = client.handle(commandId, handler, meta);
        })
        .catch(() => {});
    });

    vue.onUnmounted(() => {
      disposed = true;
      stop?.();
    });
  }

  return { useStars, useStarState, useStarCommand };
}
