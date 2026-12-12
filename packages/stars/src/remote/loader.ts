import { buildBundledIframeSpec } from '../adapters/universal';
import { isValidAnchorId } from '../core/engine';
import { defineStarPlugin } from '../core/plugin';
import type {
  AutoSizeMode,
  DeclarativeCondition,
  InsertPosition,
  LayerKind,
  PointerEventsMode,
  PopoverPlacement,
  StarPlugin,
  StarPluginMountSpec,
  ThemeTokenPatch,
} from '../types';
import type { CachedRemotePluginRecord, RemotePluginCache } from './cache';
import { computeSha256Integrity, verifyIntegrity } from './integrity';

export interface RemoteMountEntry {
  id?: string;
  anchor: string;
  scopeId?: string;
  op: 'insert' | 'replace' | 'layer' | 'popover' | 'style';
  position?: InsertPosition;
  layer?: LayerKind;
  pointerEvents?: PointerEventsMode;
  placement?: PopoverPlacement;
  width?: number;
  height?: number;
  order?: number;
  priority?: number;
  title?: string;
  when?: DeclarativeCondition;
  /** 方案 1：自包含 HTML（或 `op: 'style'` 时的 CSS）资源路径。 */
  entry?: string;
  /** 方案 1（React/Vue 等框架打包产物）：脚本路径（可配 `css` 与 `rootHtml`）。 */
  js?: string;
  /** 方案 1（框架打包产物）：样式路径。 */
  css?: string;
  rootHtml?: string;
  /** 方案 2（直连托管站点）：远端 HTTPS URL（需宿主同时配置 `remoteIframePolicy`）。 */
  url?: string;
  allowForms?: boolean;
  allowPopups?: boolean;
  /** `entry` 对应的 SHA-256 SRI 摘要（格式 `sha256-<base64>`）。 */
  integrity?: string;
  jsIntegrity?: string;
  cssIntegrity?: string;
  cssTokens?: ThemeTokenPatch;
  autoSize?: AutoSizeMode;
  minWidth?: number;
  minHeight?: number;
  maxWidth?: number;
  maxHeight?: number;
  renderTimeoutMs?: number;
  allowEmpty?: boolean;
}

export interface RemotePluginPermissions {
  commands?: string[];
  events?: string[];
  stateDomains?: string[];
  remoteUrls?: string[];
}

export interface RemotePluginManifest {
  schemaVersion: 1;
  id: string;
  name?: string;
  version: string;
  description?: string;
  permissions?: RemotePluginPermissions;
  mounts: RemoteMountEntry[];
}

export interface RemoteFetchResult {
  ok: boolean;
  status: number;
  text: () => Promise<string>;
}

/** 可插拔拉取器：纯 Web 默认用 `fetch`，桌面端可注入 Rust/Tauri 代理绕过 CORS。 */
export type RemoteFetcher = (
  url: string,
  init: { signal?: AbortSignal },
) => Promise<RemoteFetchResult>;

export interface LoadRemotePluginOptions {
  /** 自定义拉取器（默认 `globalThis.fetch`）。 */
  fetcher?: RemoteFetcher;
  /** 可选缓存层（命中后可离线加载并防御远端静默篡改）。 */
  cache?: RemotePluginCache;
  /** 跳过缓存强制重新拉取。 */
  bypassCache?: boolean;
  /** 允许加载清单的 Origin 白名单（为空或含 `'*'` 表示放行任意 HTTPS Origin）。 */
  allowedOrigins?: readonly string[];
  /** 是否放行 `http://localhost` / `http://127.0.0.1`（开发调试用，默认 false）。 */
  allowLocalhost?: boolean;
  /** 是否放行与当前宿主同源的相对/绝对 URL（默认 true）。 */
  allowSameOrigin?: boolean;
  /** 是否允许 `entry`/`js`/`css` 指向与清单不同的 Origin（默认 false，防跳转劫持）。 */
  allowCrossOriginAssets?: boolean;
  /** 是否强制要求清单中每个拉取资源都提供合法 `sha256-...` 摘要（生产建议 true，默认 false）。 */
  requireIntegrity?: boolean;
  /** 可选：锁定 `star.json` 清单本身的 SHA-256 摘要（防远端清单静默篡改）。 */
  expectedManifestIntegrity?: string;
  /** 单次请求超时毫秒数（默认 10000ms）。 */
  timeoutMs?: number;
  /** 单文件最大字节数（默认 2MB）。 */
  maxFileBytes?: number;
  /** 插件总资源最大字节数（默认 5MB）。 */
  maxTotalBytes?: number;
  /** 安装前宿主审批钩子（返回 `false` 中止装载，可用于展示权限确认弹窗）。 */
  onBeforeInstall?: (
    manifest: RemotePluginManifest,
    meta: { manifestUrl: string; hasRemoteIframe: boolean; totalBytes: number; fromCache: boolean },
  ) => Promise<boolean> | boolean;
}

export interface LoadedRemotePlugin {
  plugin: StarPlugin;
  manifest: RemotePluginManifest;
  manifestUrl: string;
  manifestIntegrity: string;
  fromCache: boolean;
  hasRemoteIframe: boolean;
  totalBytes: number;
}

const MAX_MOUNTS_PER_MANIFEST = 32;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 5 * 1024 * 1024;

/**
 * 方案 1 + 方案 2 统一在线插件加载器：
 * 1. 拉取并校验 `star.json` 清单协议、Origin 白名单、体积与可选清单 SRI 摘要；
 * 2. 方案 1 资源（`entry` HTML/CSS 或框架打包 `js`+`css`）经宿主拉取并做 SHA-256 校验后转为离线 `srcDoc` 沙箱执行；
 * 3. 方案 2 托管页面（`url`）标记 `hasRemoteIframe: true`，装载到引擎时受宿主 `remoteIframePolicy` 二次守卫；
 * 4. 强制锁定 `trust: 'sandboxed'`，永不接受远端提权为 `trusted`、`shadow` 或 `element`。
 */
export async function loadRemotePlugin(
  rawManifestUrl: string,
  options: LoadRemotePluginOptions = {},
): Promise<LoadedRemotePlugin> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes = options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;

  const manifestUrl = resolveSafeUrl(rawManifestUrl, {
    allowedOrigins: options.allowedOrigins,
    allowLocalhost: options.allowLocalhost ?? false,
    allowSameOrigin: options.allowSameOrigin ?? true,
    label: '插件清单 URL',
  });

  // 1. 尝试命中缓存（若开启且未要求 bypassCache）
  if (options.cache && !options.bypassCache) {
    const cached = await options.cache.get(manifestUrl.href);
    if (
      cached &&
      (!options.expectedManifestIntegrity ||
        cached.manifestIntegrity === options.expectedManifestIntegrity)
    ) {
      const built = await buildPluginFromAssets(
        cached.manifest,
        manifestUrl,
        cached.assets,
        options,
      );
      if (options.onBeforeInstall) {
        const approved = await options.onBeforeInstall(cached.manifest, {
          manifestUrl: manifestUrl.href,
          hasRemoteIframe: built.hasRemoteIframe,
          totalBytes: cached.totalBytes,
          fromCache: true,
        });
        if (!approved) throw new Error(`用户取消安装在线插件 "${cached.manifest.id}"`);
      }
      return {
        plugin: built.plugin,
        manifest: cached.manifest,
        manifestUrl: manifestUrl.href,
        manifestIntegrity: cached.manifestIntegrity,
        fromCache: true,
        hasRemoteIframe: built.hasRemoteIframe,
        totalBytes: cached.totalBytes,
      };
    }
  }

  const fetcher: RemoteFetcher =
    options.fetcher ??
    (typeof fetch === 'function'
      ? (url, init) => fetch(url, init)
      : () => Promise.reject(new Error('当前环境缺少 fetch 实现，请通过 options.fetcher 注入拉取器')));

  let totalBytes = 0;
  const fetchTextChecked = async (url: string, label: string): Promise<string> => {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer =
      timeoutMs > 0
        ? setTimeout(() => {
            controller?.abort();
          }, timeoutMs)
        : null;
    try {
      const res = await fetcher(url, { signal: controller?.signal });
      if (!res.ok) {
        throw new Error(`拉取 ${label} 失败（HTTP ${res.status}）：${url}`);
      }
      const text = await res.text();
      const byteLen = new TextEncoder().encode(text).byteLength;
      if (byteLen > maxFileBytes) {
        throw new Error(`${label} 体积超出单文件上限（${byteLen} > ${maxFileBytes} 字节）`);
      }
      totalBytes += byteLen;
      if (totalBytes > maxTotalBytes) {
        throw new Error(`在线插件总资源体积超出上限（${totalBytes} > ${maxTotalBytes} 字节）`);
      }
      return text;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error(`拉取 ${label} 超时（>${timeoutMs}ms）：${url}`);
      }
      throw error;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };

  // 2. 拉取并校验 star.json 清单
  const manifestRaw = await fetchTextChecked(manifestUrl.href, 'star.json 清单');
  const manifestIntegrity = options.expectedManifestIntegrity
    ? await verifyIntegrity(manifestRaw, options.expectedManifestIntegrity, 'star.json 清单')
    : await computeSha256Integrity(manifestRaw);

  let parsed: unknown;
  try {
    parsed = JSON.parse(manifestRaw);
  } catch {
    throw new Error(`插件清单 JSON 解析失败：${manifestUrl.href}`);
  }
  const manifest = validateManifest(parsed);

  // 3. 收集并拉取方案 1 静态资源（同源约束 + SHA-256 SRI 校验）
  const assets: Record<string, string> = {};
  const fetchAsset = async (
    rawAssetPath: string,
    integrity: string | undefined,
    label: string,
  ): Promise<string> => {
    const assetUrl = resolveAssetUrl(rawAssetPath, manifestUrl, {
      allowCrossOriginAssets: options.allowCrossOriginAssets ?? false,
      allowLocalhost: options.allowLocalhost ?? false,
      label,
    });
    if (options.requireIntegrity && !integrity) {
      throw new Error(`安全策略要求 ${label} 必须声明 sha256 integrity 摘要`);
    }
    const content =
      assets[assetUrl.href] ?? (await fetchTextChecked(assetUrl.href, label));
    if (integrity) {
      await verifyIntegrity(content, integrity, label);
    }
    assets[assetUrl.href] = content;
    return assetUrl.href;
  };

  for (let i = 0; i < manifest.mounts.length; i += 1) {
    const entry = manifest.mounts[i];
    const tag = `mount[${i}](${entry.id ?? entry.anchor})`;
    if (entry.op === 'style') {
      if (entry.entry) {
        await fetchAsset(entry.entry, entry.integrity, `${tag}.css`);
      }
      continue;
    }
    if (entry.url) {
      // 方案 2 托管直连 URL：不拉取内容，仅校验协议格式（装载进引擎时再由 remoteIframePolicy 守卫）
      resolveSafeUrl(entry.url, {
        allowLocalhost: options.allowLocalhost ?? false,
        allowSameOrigin: options.allowSameOrigin ?? true,
        label: `${tag}.url`,
      });
      continue;
    }
    if (entry.js) {
      await fetchAsset(entry.js, entry.jsIntegrity ?? entry.integrity, `${tag}.js`);
      if (entry.css) {
        await fetchAsset(entry.css, entry.cssIntegrity, `${tag}.css`);
      }
      continue;
    }
    if (entry.entry) {
      await fetchAsset(entry.entry, entry.integrity, `${tag}.entry`);
      continue;
    }
    throw new Error(`挂载项 ${tag} 缺少 entry / js / url 任一内容来源`);
  }

  // 4. 组装为强制 trust: 'sandboxed' 的标准 StarPlugin
  const built = await buildPluginFromAssets(manifest, manifestUrl, assets, options);

  if (options.onBeforeInstall) {
    const approved = await options.onBeforeInstall(manifest, {
      manifestUrl: manifestUrl.href,
      hasRemoteIframe: built.hasRemoteIframe,
      totalBytes,
      fromCache: false,
    });
    if (!approved) {
      throw new Error(`用户取消安装在线插件 "${manifest.id}"`);
    }
  }

  if (options.cache) {
    const record: CachedRemotePluginRecord = {
      manifestUrl: manifestUrl.href,
      manifestIntegrity,
      manifest,
      assets,
      totalBytes,
      cachedAt: Date.now(),
    };
    await options.cache.set(manifestUrl.href, record);
  }

  return {
    plugin: built.plugin,
    manifest,
    manifestUrl: manifestUrl.href,
    manifestIntegrity,
    fromCache: false,
    hasRemoteIframe: built.hasRemoteIframe,
    totalBytes,
  };
}

async function buildPluginFromAssets(
  manifest: RemotePluginManifest,
  manifestUrl: URL,
  assets: Record<string, string>,
  options: LoadRemotePluginOptions,
): Promise<{ plugin: StarPlugin; hasRemoteIframe: boolean }> {
  const mounts: StarPluginMountSpec[] = [];
  let hasRemoteIframe = false;

  for (let i = 0; i < manifest.mounts.length; i += 1) {
    const m = manifest.mounts[i];
    const base = {
      id: m.id,
      anchor: m.anchor,
      scopeId: m.scopeId,
      // 安全红线：在线插件无论清单如何声明，一律锁定为 sandboxed，绝不允许 trusted
      trust: 'sandboxed' as const,
      order: m.order,
      priority: m.priority,
      when: m.when,
      title: m.title ?? manifest.name,
      meta: {
        remoteManifestUrl: manifestUrl.href,
        remoteVersion: manifest.version,
        permissions: manifest.permissions,
      },
    };

    if (m.op === 'style') {
      let cssText: string | undefined;
      if (m.entry) {
        const assetUrl = resolveAssetUrl(m.entry, manifestUrl, {
          allowCrossOriginAssets: options.allowCrossOriginAssets ?? false,
          allowLocalhost: options.allowLocalhost ?? false,
          label: `mount[${i}].css`,
        });
        cssText = assets[assetUrl.href];
      }
      mounts.push({
        ...base,
        op: 'style',
        css: cssText,
        cssTokens: m.cssTokens,
      });
      continue;
    }

    let renderSpec: Extract<StarPluginMountSpec, { op: 'insert' }>['render'];
    if (m.url) {
      hasRemoteIframe = true;
      const resolved = resolveSafeUrl(m.url, {
        allowLocalhost: options.allowLocalhost ?? false,
        allowSameOrigin: options.allowSameOrigin ?? true,
        label: `mount[${i}].url`,
      });
      renderSpec = {
        kind: 'iframe',
        url: resolved.href,
        allowForms: m.allowForms,
        allowPopups: m.allowPopups,
        autoSize: m.autoSize,
        minWidth: m.minWidth,
        minHeight: m.minHeight,
        maxWidth: m.maxWidth,
        maxHeight: m.maxHeight,
        renderTimeoutMs: m.renderTimeoutMs,
        allowEmpty: m.allowEmpty,
      };
    } else if (m.js) {
      const jsUrl = resolveAssetUrl(m.js, manifestUrl, {
        allowCrossOriginAssets: options.allowCrossOriginAssets ?? false,
        allowLocalhost: options.allowLocalhost ?? false,
        label: `mount[${i}].js`,
      });
      const jsCode = assets[jsUrl.href] ?? '';
      let cssCode = '';
      if (m.css) {
        const cssUrl = resolveAssetUrl(m.css, manifestUrl, {
          allowCrossOriginAssets: options.allowCrossOriginAssets ?? false,
          allowLocalhost: options.allowLocalhost ?? false,
          label: `mount[${i}].css`,
        });
        cssCode = assets[cssUrl.href] ?? '';
      }
      renderSpec = buildBundledIframeSpec({
        js: jsCode,
        css: cssCode,
        rootHtml: m.rootHtml,
        autoSize: m.autoSize,
        minWidth: m.minWidth,
        minHeight: m.minHeight,
        maxWidth: m.maxWidth,
        maxHeight: m.maxHeight,
        renderTimeoutMs: m.renderTimeoutMs,
        allowEmpty: m.allowEmpty,
      });
    } else {
      const htmlUrl = resolveAssetUrl(m.entry!, manifestUrl, {
        allowCrossOriginAssets: options.allowCrossOriginAssets ?? false,
        allowLocalhost: options.allowLocalhost ?? false,
        label: `mount[${i}].entry`,
      });
      renderSpec = {
        kind: 'iframe',
        html: assets[htmlUrl.href] ?? '',
        autoSize: m.autoSize,
        minWidth: m.minWidth,
        minHeight: m.minHeight,
        maxWidth: m.maxWidth,
        maxHeight: m.maxHeight,
        renderTimeoutMs: m.renderTimeoutMs,
        allowEmpty: m.allowEmpty,
      };
    }

    if (m.op === 'insert') {
      mounts.push({
        ...base,
        op: 'insert',
        position: m.position ?? 'append',
        render: renderSpec,
      });
    } else if (m.op === 'replace') {
      mounts.push({
        ...base,
        op: 'replace',
        render: renderSpec,
      });
    } else if (m.op === 'layer') {
      mounts.push({
        ...base,
        op: 'layer',
        layer: m.layer ?? 'overlay',
        pointerEvents: m.pointerEvents,
        render: renderSpec,
      });
    } else if (m.op === 'popover') {
      mounts.push({
        ...base,
        op: 'popover',
        placement: m.placement,
        width: m.width,
        height: m.height,
        render: renderSpec,
      });
    }
  }

  const plugin = defineStarPlugin({
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    trust: 'sandboxed',
    mounts,
  });

  return { plugin, hasRemoteIframe };
}

function validateManifest(raw: unknown): RemotePluginManifest {
  if (!raw || typeof raw !== 'object') {
    throw new Error('插件清单必须是合法 JSON 对象');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== 1) {
    throw new Error(`不支持的清单版本 schemaVersion: ${String(obj.schemaVersion)}（仅支持 1）`);
  }
  if (typeof obj.id !== 'string' || !obj.id.trim()) {
    throw new Error('插件清单缺少合法 id');
  }
  if (typeof obj.version !== 'string' || !obj.version.trim()) {
    throw new Error(`插件 "${obj.id}" 缺少合法 version`);
  }
  if (!Array.isArray(obj.mounts) || obj.mounts.length === 0) {
    throw new Error(`插件 "${obj.id}" 的 mounts 不能为空`);
  }
  if (obj.mounts.length > MAX_MOUNTS_PER_MANIFEST) {
    throw new Error(`插件 "${obj.id}" 挂载项数量超过上限（最多 ${MAX_MOUNTS_PER_MANIFEST} 条）`);
  }

  const validOps = new Set(['insert', 'replace', 'layer', 'popover', 'style']);
  for (let i = 0; i < obj.mounts.length; i += 1) {
    const m = obj.mounts[i] as Record<string, unknown> | null;
    if (!m || typeof m !== 'object') {
      throw new Error(`mounts[${i}] 必须是对象`);
    }
    if (typeof m.anchor !== 'string' || !isValidAnchorId(m.anchor)) {
      throw new Error(`mounts[${i}].anchor "${String(m.anchor)}" 格式非法`);
    }
    for (const field of ['id', 'entry', 'url', 'js', 'css', 'integrity', 'jsIntegrity', 'cssIntegrity']) {
      const value = m[field];
      if (value !== undefined && (typeof value !== 'string' || !value.trim())) {
        throw new Error(`mounts[${i}].${field} 必须是非空字符串`);
      }
    }
    if (m.op !== 'style' && [m.entry, m.js, m.url].filter(Boolean).length > 1) {
      throw new Error(`mounts[${i}] 只能指定一个 entry / js / url`);
    }
    if (m.position !== undefined && !['before', 'after', 'prepend', 'append'].includes(String(m.position))) {
      throw new Error(`mounts[${i}].position 非法`);
    }
    if (m.layer !== undefined && m.layer !== 'overlay' && m.layer !== 'backdrop') {
      throw new Error(`mounts[${i}].layer 非法`);
    }
    if (typeof m.op !== 'string' || !validOps.has(m.op)) {
      throw new Error(`mounts[${i}].op "${String(m.op)}" 不被支持`);
    }
  }

  return obj as unknown as RemotePluginManifest;
}

function resolveSafeUrl(
  rawUrl: string,
  opts: {
    allowedOrigins?: readonly string[];
    allowLocalhost: boolean;
    allowSameOrigin: boolean;
    label: string;
  },
): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) throw new Error(`${opts.label} 不能为空`);

  const baseHref =
    typeof window !== 'undefined' && window.location?.href && window.location.origin !== 'null'
      ? window.location.href
      : 'https://stars.local/';

  let parsed: URL;
  try {
    parsed = new URL(trimmed, baseHref);
  } catch {
    throw new Error(`${opts.label} 格式非法: "${trimmed}"`);
  }

  const hostOrigin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '';
  const isSameOrigin = Boolean(hostOrigin) && parsed.origin === hostOrigin;

  const isLocalhost =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');

  const allowHttp =
    parsed.protocol === 'http:' &&
    ((isLocalhost && opts.allowLocalhost) || (isSameOrigin && opts.allowSameOrigin));
  if (parsed.protocol !== 'https:' && !allowHttp) {
    throw new Error(`${opts.label} 仅允许 HTTPS 协议（当前为 "${parsed.protocol}"）`);
  }

  if (opts.allowedOrigins && opts.allowedOrigins.length > 0 && !opts.allowedOrigins.includes('*')) {
    const allowed =
      opts.allowedOrigins.includes(parsed.origin) || (isSameOrigin && opts.allowSameOrigin);
    if (!allowed) {
      throw new Error(`${opts.label} 的来源 "${parsed.origin}" 不在允许白名单内`);
    }
  }

  return parsed;
}

function resolveAssetUrl(
  rawAssetPath: string,
  manifestUrl: URL,
  opts: { allowCrossOriginAssets: boolean; allowLocalhost: boolean; label: string },
): URL {
  const trimmed = rawAssetPath.trim();
  if (!trimmed) throw new Error(`${opts.label} 路径不能为空`);
  if (/(^|\/)\.\.(\/|$)/.test(trimmed)) {
    throw new Error(`${opts.label} 禁止包含上级目录穿越路径 ".."`);
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed, manifestUrl);
  } catch {
    throw new Error(`${opts.label} 路径非法: "${trimmed}"`);
  }
  const hostOrigin =
    typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
      ? window.location.origin
      : '';
  const isHostSameOrigin = Boolean(hostOrigin) && parsed.origin === hostOrigin;
  const isLocalhost =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '[::1]');
  const allowHttp =
    parsed.protocol === 'http:' && ((isLocalhost && opts.allowLocalhost) || isHostSameOrigin);
  if (parsed.protocol !== 'https:' && !allowHttp) {
    throw new Error(`${opts.label} 仅允许 HTTPS 资源协议（当前为 "${parsed.protocol}"）`);
  }
  if (!opts.allowCrossOriginAssets && parsed.origin !== manifestUrl.origin) {
    throw new Error(
      `${opts.label} 来源 "${parsed.origin}" 与清单来源 "${manifestUrl.origin}" 不一致（已拦截跨源跳转）`,
    );
  }
  return parsed;
}
