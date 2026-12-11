import { useEffect, useId, useMemo } from 'react';
import type { AutoSizeMode, StarMount } from 'stars-ui';
import type { SandboxKind } from '@/api/tauri';
import { getTiangongStarsRuntime } from './tiangongStars';

export interface StarsPluginMeta {
  autoSize?: AutoSizeMode;
  width?: number;
  height?: number;
  inline?: boolean;
}

const STARS_META_FAST_RE = /<meta\b[^>]*\bname\s*=\s*["']stars-ui["']/i;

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

  const rawAutoSize = el.getAttribute('data-stars-auto-size')?.trim();
  const autoSize: AutoSizeMode | undefined =
    rawAutoSize === 'none' || rawAutoSize === 'height' || rawAutoSize === 'both'
      ? rawAutoSize
      : undefined;

  const parsePx = (attr: string): number | undefined => {
    const raw = el?.getAttribute(attr)?.trim();
    if (!raw) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? n : undefined;
  };

  const inlineAttr = el.getAttribute('data-stars-inline')?.trim();
  return {
    autoSize,
    width: parsePx('data-stars-width'),
    height: parsePx('data-stars-height'),
    inline: inlineAttr === 'true' ? true : inlineAttr === 'false' ? false : undefined,
  };
}

export interface StarsSlotViewProps {
  pluginId: string;
  contributionId: string;
  sandbox: SandboxKind;
  html: string;
  meta: StarsPluginMeta;
  className?: string;
  sessionId?: string | null;
}

/**
 * 繁星 Slot 视图承载层：保持原 Slot 位置与宿主容器契约不变，
 * 识别 HTML 中的 `<meta name="stars-ui">` 后自动切入 `StarsEngine` + `<star-anchor>`。
 */
export function StarsSlotView({
  pluginId,
  contributionId,
  sandbox,
  html,
  meta,
  className,
  sessionId,
}: StarsSlotViewProps) {
  const uid = useId().replace(/[^a-zA-Z0-9]/g, '') || 'inst';
  const sanitizeSeg = (val: string) =>
    val.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/^[^a-z0-9]+/, 's') || 'item';
  const anchorName = `slot.${sanitizeSeg(pluginId)}.${sanitizeSeg(contributionId)}.${uid}`;
  const mountId = `slot:${pluginId}:${contributionId}:${uid}`;
  const isInline = meta.inline ?? meta.autoSize === 'both';

  const mountSpec = useMemo<StarMount>(() => {
    const autoSize: AutoSizeMode = meta.autoSize ?? (className ? 'both' : 'none');
    return {
      id: mountId,
      ownerId: pluginId,
      anchor: anchorName,
      ...(sessionId ? { scopeId: sessionId } : {}),
      op: 'replace',
      trust: sandbox === 'shadow' ? 'trusted' : 'sandboxed',
      title: contributionId,
      render:
        sandbox === 'shadow'
          ? { kind: 'shadow', html }
          : {
              kind: 'iframe',
              html,
              autoSize,
              ...(meta.width ? { minWidth: meta.width, maxWidth: meta.width } : {}),
              ...(meta.height ? { minHeight: meta.height, maxHeight: meta.height } : {}),
              renderTimeoutMs: 5000,
            },
    };
  }, [
    anchorName,
    className,
    contributionId,
    html,
    meta.autoSize,
    meta.height,
    meta.width,
    mountId,
    pluginId,
    sandbox,
    sessionId,
  ]);

  useEffect(() => {
    const { engine } = getTiangongStarsRuntime();
    engine.mount(mountSpec);
    return () => {
      engine.unmount(mountSpec.id);
    };
  }, [mountSpec]);

  return (
    <div
      className={className}
      style={className ? undefined : { display: 'contents' }}
      data-stars-slot-host={pluginId}
    >
      <star-anchor
        name={anchorName}
        scope={sessionId ?? undefined}
        inline={isInline ? true : undefined}
      />
    </div>
  );
}
