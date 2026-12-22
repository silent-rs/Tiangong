import { useEffect, useId, useMemo, useRef } from 'react';
import type { AutoSizeMode, InsertPosition, LayerKind, StarMount, StarAnchorElement } from 'stars-ui';
import { api, type SandboxKind } from '@/api/tauri';
import { isDesktopHost } from '@/api/host';
import type { TiangongRuntime } from './tiangongStars';
import type { HostMessageContext } from '@/components/pluginHostContext';
import { bindTabPresentation, tabPresentationKey } from '@/components/tabPresentation';
import { visibleTabRect } from '@/components/tabAnchor';
import type { TabAnchor, TabPresentationHandler } from '../../../plugins/sdk/src/index';
import { entryResourceResolver } from './tiangongBridgeAdapter';
import { mountSharedComponent } from './sharedComponents';
import { registerPluginBeforeClose } from './pluginBeforeClose';

export type StarsMetaOp = 'insert' | 'replace' | 'layer';

export interface StarsPluginMeta {
  /** 目标语义锚点名（命中根部 `TIANGONG_TARGET_ALIASES` 或显式 `<star-anchor>`）。 */
  anchor?: string;
  /** 目标 DOM CSS 选择器（直达任意非受保护界面节点，无需宿主埋点）。 */
  selector?: string;
  /** 挂载算子（外部目标缺省 `insert`，原位 Slot 缺省 `replace`）。 */
  op?: StarsMetaOp;
  /** `insert` 算子插入位置（缺省 `before`）。 */
  position?: InsertPosition;
  /** `layer` 算子层级（缺省 `overlay`）。 */
  layer?: LayerKind;
  /** 同锚点排序权重（越小越靠前）。 */
  order?: number;
  autoSize?: AutoSizeMode;
  width?: number;
  height?: number;
  inline?: boolean;
  title?: string;
}

const STARS_META_FAST_RE = /<meta\b[^>]*\bname\s*=\s*["']stars-ui["']/i;
const VALID_ANCHOR_RE = /^[a-z][a-z0-9_-]*(\.[a-z0-9][a-z0-9_-]*)+$/;

function sanitizeAnchorSegment(val: string): string {
  return (
    val
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]/g, '-')
      .replace(/^(?=[^a-z])/, 's') || 'item'
  );
}

/**
 * 解析随插件 HTML 注入的 `<meta name="stars-ui" ...>` 声明。
 * 返回 `null` 表示存量非繁星插件，继续走天工原有容器兜底（Strangler Fig）。
 */
export function parseStarsPluginMeta(html: string): StarsPluginMeta | null {
  if (!html || !STARS_META_FAST_RE.test(html)) return null;

  let el: Element | null = null;
  if (typeof DOMParser !== 'undefined') {
    try {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      el = doc.querySelector('meta[name="stars-ui"]');
    } catch {
      el = null;
    }
  }
  if (!el) return {};

  const readTrimmed = (attr: string): string | undefined => {
    const raw = el?.getAttribute(attr)?.trim();
    return raw ? raw : undefined;
  };

  const rawAutoSize = readTrimmed('data-stars-auto-size');
  const autoSize: AutoSizeMode | undefined =
    rawAutoSize === 'none' || rawAutoSize === 'height' || rawAutoSize === 'both'
      ? rawAutoSize
      : undefined;

  const rawOp = readTrimmed('data-stars-op');
  const op: StarsMetaOp | undefined =
    rawOp === 'insert' || rawOp === 'replace' || rawOp === 'layer' ? rawOp : undefined;

  const rawPosition = readTrimmed('data-stars-position');
  const position: InsertPosition | undefined =
    rawPosition === 'before' ||
    rawPosition === 'after' ||
    rawPosition === 'prepend' ||
    rawPosition === 'append'
      ? rawPosition
      : undefined;

  const rawLayer = readTrimmed('data-stars-layer');
  const layer: LayerKind | undefined =
    rawLayer === 'backdrop' || rawLayer === 'overlay' ? rawLayer : undefined;

  const parsePositivePx = (attr: string): number | undefined => {
    const raw = readTrimmed(attr);
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };

  const parseOrder = (): number | undefined => {
    const raw = readTrimmed('data-stars-order');
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
  };

  const inlineAttr = readTrimmed('data-stars-inline');
  return {
    anchor: readTrimmed('data-stars-anchor'),
    selector: readTrimmed('data-stars-selector'),
    op,
    position,
    layer,
    order: parseOrder(),
    autoSize,
    width: parsePositivePx('data-stars-width'),
    height: parsePositivePx('data-stars-height'),
    inline: inlineAttr === 'true' ? true : inlineAttr === 'false' ? false : undefined,
    title: readTrimmed('data-stars-title'),
  };
}

export function hasExternalStarsTarget(meta: StarsPluginMeta): boolean {
  return Boolean(meta.anchor || meta.selector);
}

export interface BuildStarsMountOptions {
  mountId: string;
  instanceId?: string;
  pluginId: string;
  contributionId: string;
  sandbox: SandboxKind;
  html: string;
  meta: StarsPluginMeta;
  /** 未声明外部 `data-stars-anchor` / `data-stars-selector` 时的回落锚点名。 */
  fallbackAnchor: string;
  defaultAutoSize?: AutoSizeMode;
  sessionId?: string | null;
  title?: string;
  registerTabPresentation?: (handler: TabPresentationHandler) => {
    report: (presentation: 'docked' | 'window' | 'window-hidden') => void;
    dispose: () => void;
  };
  sampleTabAnchor?: () => Promise<TabAnchor>;
}

/**
 * 将解析出的 `<meta name="stars-ui">` 与插件入口 HTML 组装为标准 `StarMount`：
 * - 若指定 `anchor` / `selector`：直接交由根部 `DomTargetManager` 投射到任意非受保护 DOM 节点；
 * - 否则：落入调用方提供的局部 `<star-anchor>`（原 Slot 位置兜底）。
 */
export function buildStarsMountSpec(options: BuildStarsMountOptions): StarMount {
  const {
    mountId,
    pluginId,
    contributionId,
    sandbox,
    html,
    meta,
    fallbackAnchor,
    defaultAutoSize = 'both',
    sessionId,
    title,
  } = options;

  const external = hasExternalStarsTarget(meta);
  const candidateAnchor = meta.anchor?.trim();
  const anchor =
    candidateAnchor && VALID_ANCHOR_RE.test(candidateAnchor)
      ? candidateAnchor
      : external
        ? `custom.${sanitizeAnchorSegment(pluginId)}.${sanitizeAnchorSegment(contributionId)}`
        : fallbackAnchor;

  const autoSize: AutoSizeMode = meta.autoSize ?? defaultAutoSize;
  // webview 贡献的管理界面（如浏览器地址栏/工具栏）需要与主文档同坐标系
  // 以同步原生子 webview 位置，与 shadow 同路径走受信任 Shadow 容器渲染。
  const isShadowHost = sandbox === 'shadow' || sandbox === 'webview';
  const render =
    isShadowHost
      ? {
          kind: 'shadow' as const,
          mountComponent: mountSharedComponent,
          html,
          resolveResource: entryResourceResolver(pluginId, contributionId, options.instanceId),
          registerBeforeClose: options.instanceId
            ? (handler: () => void | Promise<void>) => registerPluginBeforeClose(options.instanceId!, handler)
            : undefined,
          registerTabPresentation: options.registerTabPresentation,
          sampleTabAnchor: options.sampleTabAnchor,
        }
      : {
          kind: 'iframe' as const,
          html,
          autoSize,
          ...(meta.width ? { minWidth: meta.width, maxWidth: meta.width } : {}),
          ...(meta.height ? { minHeight: meta.height, maxHeight: meta.height } : {}),
          renderTimeoutMs: 5000,
        };

  const base = {
    id: mountId,
    ownerId: pluginId,
    contributionId,
    anchor,
    ...(meta.selector ? { selector: meta.selector } : {}),
    ...(sessionId && !external ? { scopeId: sessionId } : {}),
    trust: isShadowHost ? ('trusted' as const) : ('sandboxed' as const),
    ...(typeof meta.order === 'number' ? { order: meta.order } : {}),
    title: meta.title || title || contributionId,
  };

  const op: StarsMetaOp = meta.op ?? (external ? 'insert' : 'replace');
  if (op === 'replace') {
    return { ...base, op: 'replace', render };
  }
  if (op === 'layer') {
    return { ...base, op: 'layer', layer: meta.layer ?? 'overlay', render };
  }
  return {
    ...base,
    op: 'insert',
    position: meta.position ?? 'before',
    render,
  };
}

export interface StarsSlotViewProps {
  runtime: TiangongRuntime;
  instanceId?: string;
  message?: HostMessageContext;
  workspace?: string | null;
  pluginId: string;
  contributionId: string;
  sandbox: SandboxKind;
  html: string;
  meta: StarsPluginMeta;
  className?: string;
  sessionId?: string | null;
  visible?: boolean;
}

/**
 * 繁星 Slot 视图承载层：
 * - 未声明 `data-stars-anchor` / `data-stars-selector` 时，在原 Slot 位置用局部 `<star-anchor>` 就地渲染；
 * - 声明了外部目标时，不在原 Slot 留空占位（返回 `null`），交由根部 `DomTargetManager` 投射到任意位置。
 */
export function StarsSlotView({
  runtime,
  instanceId,
  message,
  workspace,
  pluginId,
  contributionId,
  sandbox,
  html,
  meta,
  className,
  sessionId,
  visible = true,
}: StarsSlotViewProps) {
  const uid = 'v' + useId().replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const anchorRef = useRef<HTMLElement>(null);
  const external = hasExternalStarsTarget(meta);
  const localAnchorName = `slot.${sanitizeAnchorSegment(pluginId)}.${sanitizeAnchorSegment(contributionId)}.${uid}`;
  const mountId = `slot:${pluginId}:${contributionId}:${uid}`;
  const isInline = meta.inline ?? meta.autoSize === 'both';
  const effectiveAutoSize = meta.autoSize ?? (className ? 'both' : 'none');
  const isFullBleed = !isInline && effectiveAutoSize === 'none';
  const desktopTabControls = isDesktopHost() && Boolean(instanceId) && typeof visible === 'boolean';
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const mountSpec = useMemo<StarMount>(
    () =>
      buildStarsMountSpec({
        mountId,
        instanceId,
        pluginId,
        contributionId,
        sandbox,
        html,
        meta,
        fallbackAnchor: localAnchorName,
        defaultAutoSize: className ? 'both' : 'none',
        sessionId,
        registerTabPresentation: desktopTabControls && instanceId
          ? (handler) => bindTabPresentation(
              tabPresentationKey(pluginId, contributionId, sessionIdRef.current, instanceId),
              handler,
            )
          : undefined,
        sampleTabAnchor: desktopTabControls && instanceId
          ? async () => {
              const host = anchorRef.current;
              const rect = host ? visibleTabRect(host, visibleRef.current === true) : null;
              if (!rect) return { state: 'hidden' };
              const sid = sessionIdRef.current ?? undefined;
              const result = await api.bridgeCall(
                pluginId,
                'window-anchor.sample',
                JSON.stringify(rect),
                sid,
                instanceId,
              );
              return visibleRef.current === true
                ? (JSON.parse(result) as TabAnchor)
                : { state: 'hidden' };
            }
          : undefined,
      }),
    [
      className,
      contributionId,
      desktopTabControls,
      html,
      instanceId,
      localAnchorName,
      meta,
      mountId,
      pluginId,
      sandbox,
      sessionId,
    ],
  );

  // 只传递调用方已授予此 Slot 的上下文。不能从选择器推断消息或从全局 Store 补路径。
  const data = useMemo(() => ({
    ...(sessionId || workspace ? { session: { id: sessionId ?? undefined, workspace: workspace ?? undefined } } : {}),
    ...(instanceId ? { app: { instance_id: instanceId, visible } } : {}),
    ...(message ? { message } : {}),
  }), [instanceId, message, sessionId, visible, workspace]);
  const context = useRef(data);

  useEffect(() => {
    context.current = data;
    if (runtime.host.disposed) return;
    runtime.hostState.setSlot(mountId, sessionId, visible, instanceId);
    if (runtime.engine.getMount(mountId)) {
      if (external) {
        // Host.refresh 同步 DOM 目标；显式语义锚点由引擎独立更新。
        if (!mountSpec.selector) runtime.engine.refreshAnchor(mountSpec.anchor);
        runtime.host.refresh();
      } else (anchorRef.current as StarAnchorElement | null)?.refresh();
    }
  }, [runtime, mountSpec, mountId, sessionId, visible, instanceId, data, external]);

  useEffect(() => {
    if (runtime.host.disposed) return;
    const anchor = anchorRef.current as StarAnchorElement | null;
    // React Portal 中的本地锚点可能位于窗口根外，显式关联所属引擎，不扩大 DOM 查询根。
    if (anchor) anchor.engine = runtime.engine;
    let release: (() => void) | undefined;
    try {
      release = runtime.mount({ ...mountSpec, getContextData: () => context.current }, anchor ?? undefined);
    } catch (error) {
      console.warn(`[tiangong:stars] 无法挂载 ${mountId}`, error);
    }
    return () => {
      release?.();
      runtime.hostState.removeSlot(mountId);
      if (anchor) anchor.engine = null;
    };
  }, [runtime, mountSpec, mountId]);

  if (external) return null;

  return (
    <div
      className={className}
      style={className ? undefined : { display: 'contents' }}
      data-stars-slot-host={pluginId}
    >
      <star-anchor
        ref={anchorRef}
        name={localAnchorName}
        scope={sessionId ?? undefined}
        inline={isInline ? true : undefined}
        style={isFullBleed ? { flex: '1 1 0%', minHeight: 0, width: '100%', height: '100%' } : undefined}
      />
    </div>
  );
}
