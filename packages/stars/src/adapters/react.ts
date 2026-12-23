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

/** React 插件组件收到的标准 Props（含 `anchorContext`、`bridge`、`mount`、`onFault`）。 */
export type StarReactProps<ExtraProps extends Record<string, unknown> = Record<string, never>> =
  StarComponentProps & ExtraProps;

export interface ReactRootLike {
  render(node: unknown): void;
  unmount(): void;
}

/** 框架视图与受控组件共用根生命周期；不要向独立组件注入插件桥接上下文。 */
export function mountReactView<View>(container: Element, create: (el: Element) => {
  render(view: View): void; unmount(): void;
}) {
  const root = create(container);
  let disposed = false;
  return {
    update(view: View) { if (!disposed) root.render(view); },
    dispose() {
      if (disposed) return;
      disposed = true;
      root.unmount();
    },
  };
}

export interface ReactAdapterRuntime {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown;
  createRoot(container: Element): ReactRootLike;
}

export interface ReactAnchorPropsInput {
  name: string;
  scope?: string;
  engine?: string;
  inline?: boolean;
  context?: Record<string, unknown>;
  className?: string;
  style?: Record<string, string | number>;
}

export interface ReactStarsAdapter<ComponentType = unknown>
  extends FrameworkAdapter<ComponentType> {
  /** 生成兼容 React 18 / 19 原生 Custom Element `<star-anchor>` 的属性对象。 */
  anchorProps(input: ReactAnchorPropsInput): Record<string, unknown>;
}

/**
 * 创建零依赖 React 插件适配器：
 * 传入宿主已有的 `{ createElement, createRoot }` 即可将任意 React 组件直接作为繁星插件视图挂载，
 * 自动同步宿主主题/上下文更新并在插件卸载时调用 `root.unmount()`。
 */
export function createReactAdapter<ComponentType = unknown>(
  runtime: ReactAdapterRuntime,
): ReactStarsAdapter<ComponentType> {
  const base = createFrameworkAdapter<ComponentType>({
    rootAttr: 'data-star-react-root',
    mount(container, Component, props) {
      const view = mountReactView(container, el => runtime.createRoot(el));
      const update = (next: Record<string, unknown>) => view.update(runtime.createElement(Component, next));
      update(props);
      return { update, unmount: view.dispose };
    },
  });

  return {
    ...base,
    anchorProps(input: ReactAnchorPropsInput): Record<string, unknown> {
      const attrs: Record<string, unknown> = { name: input.name };
      if (input.scope) attrs.scope = input.scope;
      if (input.engine) attrs.engine = input.engine;
      if (input.inline) attrs.inline = '';
      if (input.context) attrs['data-star-context'] = JSON.stringify(input.context);
      if (input.className) attrs.className = input.className;
      if (input.style) attrs.style = input.style;
      return attrs;
    },
  };
}

/** 面向沙箱 iframe / Shadow 内 React 插件的最小 Hooks 依赖结构（兼容 React 18 / 19）。 */
export interface ReactHooksRuntime {
  useState<S>(initial: S | (() => S)): [S, (next: S | ((prev: S) => S)) => void];
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void;
  useRef<T>(initial: T): { current: T };
}

export interface UseStarsResult {
  stars: StarsGuestApi | null;
  ready: boolean;
  context: StarsHostContextMessage | null;
  theme: ThemeMode;
  error: Error | null;
}

export interface ReactGuestHooks {
  /** 连接繁星沙箱桥接并响应式同步宿主主题与上下文。 */
  useStars(): UseStarsResult;
  /** 订阅 `state.*` 只读状态域或 `EventBus` 命名空间事件，卸载自动退订。 */
  useStarState<T = unknown>(channel: string, initialValue?: T): T | undefined;
  /** 向 `CommandBus` 注册归属自身命名空间的 1 对 1 命令，卸载自动注销且始终调用最新闭包。 */
  useStarCommand(
    commandId: string,
    handler: (args: unknown, caller: BridgeCallContext | null) => unknown | Promise<unknown>,
    meta?: { title?: string; description?: string },
  ): void;
}

/**
 * 为沙箱 iframe / Shadow 内的 React 插件提供开箱即用的 Hooks（`useStars` / `useStarState` / `useStarCommand`）。
 * 传入 `import * as React from 'react'` 即可零额外依赖使用。
 */
export function createReactGuestHooks(react: ReactHooksRuntime): ReactGuestHooks {
  function useStars(): UseStarsResult {
    const [stars, setStars] = react.useState<StarsGuestApi | null>(null);
    const [context, setContext] = react.useState<StarsHostContextMessage | null>(null);
    const [error, setError] = react.useState<Error | null>(null);

    react.useEffect(() => {
      let cancelled = false;
      let stopCtx: (() => void) | null = null;
      void createGuestBridge()
        .then((client) => {
          if (cancelled) return;
          setStars(client);
          const initial = client.getContext();
          if (initial) setContext(initial);
          stopCtx = client.onContextChange((nextCtx) => {
            if (!cancelled) setContext(nextCtx);
          });
        })
        .catch((err) => {
          if (!cancelled) setError(err instanceof Error ? err : new Error(String(err)));
        });
      return () => {
        cancelled = true;
        stopCtx?.();
      };
    }, []);

    return {
      stars,
      ready: stars !== null,
      context,
      theme: context?.theme ?? 'light',
      error,
    };
  }

  function useStarState<T = unknown>(channel: string, initialValue?: T): T | undefined {
    const [value, setValue] = react.useState<T | undefined>(initialValue);

    react.useEffect(() => {
      let cancelled = false;
      let stop: (() => void) | null = null;
      void createGuestBridge()
        .then((client) => {
          if (cancelled) return;
          stop = client.on(channel, (raw) => {
            if (cancelled) return;
            try {
              setValue(JSON.parse(raw) as T);
            } catch {
              setValue(raw as unknown as T);
            }
          });
        })
        .catch(() => {});
      return () => {
        cancelled = true;
        stop?.();
      };
    }, [channel]);

    return value;
  }

  function useStarCommand(
    commandId: string,
    handler: (args: unknown, caller: BridgeCallContext | null) => unknown | Promise<unknown>,
    meta?: { title?: string; description?: string },
  ): void {
    const handlerRef = react.useRef(handler);
    handlerRef.current = handler;

    react.useEffect(() => {
      let cancelled = false;
      let stop: (() => void) | null = null;
      void createGuestBridge()
        .then((client) => {
          if (cancelled) return;
          stop = client.handle(commandId, (args, caller) => handlerRef.current(args, caller), meta);
        })
        .catch(() => {});
      return () => {
        cancelled = true;
        stop?.();
      };
    }, [commandId, meta?.title, meta?.description]);
  }

  return { useStars, useStarState, useStarCommand };
}
