import type {
  AnchorContext,
  AutoSizeMode,
  ElementMountContext,
  RuntimeBridgeClient,
  StarFaultCode,
  StarMount,
  StarRenderSpec,
} from '../types';

/** 注入到任意前端框架（React / Vue / Svelte / Solid 等）插件组件的标准 Props。 */
export interface StarComponentProps {
  anchorContext: AnchorContext;
  bridge: RuntimeBridgeClient;
  mount: StarMount;
  anchorElement: HTMLElement;
  onFault: (code: StarFaultCode, message: string) => void;
}

export interface FrameworkMountHandle<Props> {
  update?: (nextProps: Props) => void;
  unmount: () => void;
}

export interface FrameworkDriver<ComponentType> {
  /** 容器自定义标识属性名（默认 `data-star-framework-root`）。 */
  rootAttr?: string;
  mount(
    container: HTMLElement,
    component: ComponentType,
    props: Record<string, unknown>,
  ): FrameworkMountHandle<Record<string, unknown>>;
}

export interface FrameworkAdapter<ComponentType> {
  /** 将框架组件一键包装为繁星 `StarRenderSpec`（仅 `trust: 'trusted'` 可用）。 */
  component<ExtraProps extends Record<string, unknown> = Record<string, never>>(
    Component: ComponentType,
    extraProps?: ExtraProps,
  ): Extract<StarRenderSpec, { kind: 'element' }>;
}

/**
 * 通用框架适配器工厂：
 * 只需提供 1 个 `mount(container, Component, props) => { update?, unmount }` 驱动函数，
 * 即可将 React、Vue、Svelte、Solid、Preact 等任意框架组件零依赖接入繁星 `defineStarPlugin`。
 */
export function createFrameworkAdapter<ComponentType>(
  driver: FrameworkDriver<ComponentType>,
): FrameworkAdapter<ComponentType> {
  const attr = driver.rootAttr ?? 'data-star-framework-root';

  return {
    component<ExtraProps extends Record<string, unknown> = Record<string, never>>(
      Component: ComponentType,
      extraProps?: ExtraProps,
    ): Extract<StarRenderSpec, { kind: 'element' }> {
      return {
        kind: 'element',
        render(ctx: ElementMountContext) {
          const container = document.createElement('div');
          container.setAttribute(attr, ctx.mount.id);
          container.style.display = 'contents';

          const buildProps = (anchorContext: AnchorContext): Record<string, unknown> => ({
            ...(extraProps ?? {}),
            anchorContext,
            bridge: ctx.bridge,
            mount: ctx.mount,
            anchorElement: ctx.anchorElement,
            onFault: ctx.onFault,
          });

          const handle = driver.mount(container, Component, buildProps(ctx.anchorContext));

          return {
            element: container,
            updateContext(nextCtx: AnchorContext) {
              handle.update?.(buildProps(nextCtx));
            },
            cleanup() {
              handle.unmount();
            },
          };
        },
      };
    },
  };
}

export interface BundledIframeSpecOptions {
  /** 已由 Vite / Rollup / esbuild 打包为自包含 IIFE / ESM 的插件脚本源码。 */
  js: string;
  /** 可选打包产物 CSS。 */
  css?: string;
  /** 可选根节点 HTML（默认 `<div id="app"></div>`）。 */
  rootHtml?: string;
  /** 脚本类型（默认 `classic`；若为 ESM 可设 `module`）。 */
  scriptType?: 'classic' | 'module';
  autoSize?: AutoSizeMode;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
  renderTimeoutMs?: number;
  allowEmpty?: boolean;
}

/**
 * 将 React / Vue / Svelte 等框架构建出的自包含 JS + CSS 产物快速组装为强隔离 `iframe` 渲染规格，
 * 适用于第三方 `trust: 'sandboxed'` 插件。
 */
export function buildBundledIframeSpec(
  options: BundledIframeSpecOptions,
): Extract<StarRenderSpec, { kind: 'iframe' }> {
  const safeCss = (options.css ?? '').replace(/<\/style/gi, '<\\/style');
  const safeJs = (options.js ?? '').replace(/<\/script/gi, '<\\/script');
  const rootHtml = options.rootHtml ?? '<div id="app"></div>';
  const typeAttr = options.scriptType === 'module' ? ' type="module"' : '';

  const html = [
    safeCss ? `<style>${safeCss}</style>` : '',
    rootHtml,
    `<script${typeAttr}>${safeJs}</script>`,
  ]
    .filter(Boolean)
    .join('\n');

  return {
    kind: 'iframe',
    html,
    autoSize: options.autoSize ?? 'height',
    minWidth: options.minWidth,
    minHeight: options.minHeight,
    maxWidth: options.maxWidth,
    maxHeight: options.maxHeight,
    renderTimeoutMs: options.renderTimeoutMs,
    allowEmpty: options.allowEmpty,
  };
}
