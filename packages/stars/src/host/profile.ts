import { isValidAnchorId } from '../core/engine';
import { loadRemotePlugin, type LoadRemotePluginOptions } from '../remote/loader';
import type { StarPlugin } from '../types';

export interface SiteProfile {
  schemaVersion: 1;
  id: string;
  version: string;
  host?: { mode?: 'attach' | 'standalone'; root?: string };
  targets?: Record<string, { selector: string; match?: 'one' | 'all' }>;
  protectedSelectors?: string[];
  routes?: Record<string, string>;
  plugins: Array<{
    id: string;
    source?: string;
    integrity?: string;
    enabled?: boolean;
    route?: string;
    overrides?: Record<string, { anchor?: string; order?: number }>;
  }>;
}

export interface ProfileOptions {
  profile?: string | SiteProfile;
  builtins?: readonly StarPlugin[];
  remote?: LoadRemotePluginOptions;
}

export interface ProfilePlan {
  profile: SiteProfile;
  plugins: { plugin: StarPlugin; enabled: boolean; route?: string }[];
}

function check(condition: unknown, path: string): asserts condition {
  if (!condition) throw new Error(`invalid-profile: ${path}`);
}
function object(value: unknown, path: string, allowed?: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value), path);
  for (const key of Object.keys(value)) {
    check(!['__proto__', 'prototype', 'constructor'].includes(key) && (!allowed || allowed.includes(key)), `${path}.${key}`);
  }
}
function selector(value: unknown, path: string) {
  check(typeof value === 'string' && value.trim(), path);
  try { document.createDocumentFragment().querySelector(value); }
  catch { throw new Error(`invalid-selector: ${path}`); }
}

/** 只接受数据，不解释函数或表达式。跨对象引用由运行时校验，Schema 负责结构。 */
export function parseProfile(value: unknown): SiteProfile {
  object(value, 'profile', ['schemaVersion', 'id', 'version', 'host', 'routes', 'targets', 'plugins', 'protectedSelectors']);
  check(value.schemaVersion === 1, 'schemaVersion');
  check(typeof value.id === 'string' && value.id.trim(), 'id');
  check(typeof value.version === 'string' && value.version.trim(), 'version');
  if (value.host !== undefined) {
    object(value.host, 'host', ['mode', 'root']);
    const { root, mode } = value.host;
    if (root !== undefined) selector(root, 'host.root');
    check(mode === undefined || mode === 'attach' || mode === 'standalone', 'host.mode');
  }
  if (value.protectedSelectors !== undefined) {
    check(Array.isArray(value.protectedSelectors), 'protectedSelectors');
    value.protectedSelectors.forEach((sel, i) => selector(sel, `protectedSelectors[${i}]`));
  }
  const routes = value.routes === undefined ? {} : value.routes;
  object(routes, 'routes');
  for (const [key, pattern] of Object.entries(routes)) {
    check(key && typeof pattern === 'string' && pattern.startsWith('/'), `routes.${key}`);
  }
  if (value.targets !== undefined) {
    object(value.targets, 'targets');
    for (const [key, target] of Object.entries(value.targets)) {
      const path = `targets.${key}`;
      check(isValidAnchorId(key), path);
      object(target, path, ['selector', 'match']);
      selector(target.selector, `${path}.selector`);
      check(target.match === undefined || target.match === 'one' || target.match === 'all', `${path}.match`);
    }
  }
  const ids = new Set<string>();
  check(Array.isArray(value.plugins), 'plugins');
  for (const [i, item] of value.plugins.entries()) {
    const path = `plugins[${i}]`;
    object(item, path, ['id', 'source', 'integrity', 'enabled', 'route', 'overrides']);
    check(typeof item.id === 'string' && /^[a-z][a-z0-9_-]*$/.test(item.id) && !ids.has(item.id), `${path}.id`);
    ids.add(item.id);
    check(item.source === undefined || (typeof item.source === 'string' && item.source.trim()), `${path}.source`);
    check(item.integrity === undefined || (item.source && typeof item.integrity === 'string' && /^sha256-[A-Za-z0-9+/]{43}=$/.test(item.integrity)), `${path}.integrity`);
    check(item.enabled === undefined || typeof item.enabled === 'boolean', `${path}.enabled`);
    check(item.route === undefined || (typeof item.route === 'string' && Object.prototype.hasOwnProperty.call(routes, item.route)), `${path}.route`);
    if (item.overrides !== undefined) {
      object(item.overrides, `${path}.overrides`);
      for (const [id, rule] of Object.entries(item.overrides)) {
        const field = `${path}.overrides.${id}`;
        object(rule, field, ['anchor', 'order']);
        check(rule.anchor === undefined || (typeof rule.anchor === 'string' && isValidAnchorId(rule.anchor)), `${field}.anchor`);
        check(rule.order === undefined || Number.isFinite(rule.order), `${field}.order`);
      }
    }
  }
  return value as unknown as SiteProfile;
}

/** Profile 不能自行扩大来源或信任范围。先完整加载、校验，再将候选计划交给 Host。 */
export async function prepareProfile(input: string | SiteProfile, options: ProfileOptions, signal: AbortSignal): Promise<ProfilePlan> {
  const policy = options.remote ?? {};
  const base = new URL(typeof input === 'string' ? input : '.', document.baseURI);
  // Profile 能引用内置插件与 DOM 目标，因此比单个网络插件更可信，只能同源提供。
  if (typeof input === 'string' && base.origin !== location.origin) throw new Error(`blocked-origin: ${base.origin}`);
  const fetcher: NonNullable<LoadRemotePluginOptions['fetcher']> = async (url, init) => {
    const from = new URL(url);
    const local = from.origin === location.origin && policy.allowSameOrigin !== false;
    const allowed = policy.allowedOrigins?.includes(from.origin) || policy.allowedOrigins?.includes('*');
    const dev = policy.allowLocalhost && ['localhost', '127.0.0.1', '[::1]'].includes(from.hostname);
    if ((!local && !allowed) || (from.protocol !== 'https:' && !(from.protocol === 'http:' && (dev || local)))) {
      throw new Error(`blocked-origin: ${from.origin}`);
    }
    const combined = init.signal ? AbortSignal.any([signal, init.signal]) : signal;
    if (combined.aborted) throw new Error('profile-aborted');
    return policy.fetcher ? policy.fetcher(url, { signal: combined })
      : fetch(url, { signal: combined, redirect: 'error', credentials: 'omit' });
  };
  let raw: unknown = input;
  if (typeof input === 'string') {
    const res = await fetcher(base.href, { signal: AbortSignal.timeout(policy.timeoutMs ?? 10000) });
    if (!res.ok) throw new Error(`profile-http: ${res.status}`);
    const text = await res.text();
    check(new TextEncoder().encode(text).length <= (policy.maxFileBytes ?? 2_000_000), 'size');
    raw = JSON.parse(text);
  }
  const profile = parseProfile(raw);
  const mounts = new Set<string>();
  const plugins: ProfilePlan['plugins'] = [];
  for (const item of profile.plugins) {
    if (signal.aborted) throw new Error('profile-aborted');
    let plugin: StarPlugin | undefined;
    if (item.source) {
      const url = new URL(item.source, base);
      const remote = url.origin !== location.origin;
      const pin = policy.expectedManifestIntegrity ?? item.integrity;
      if (remote && !pin) throw new Error(`missing-integrity: ${item.id}`);
      plugin = (await loadRemotePlugin(url.href, {
        ...policy, fetcher, expectedManifestIntegrity: pin,
        requireIntegrity: remote || policy.requireIntegrity,
        allowedOrigins: policy.allowedOrigins ?? [location.origin],
        // 不复用未经当前策略验证的缓存。
        bypassCache: true,
      })).plugin;
    } else plugin = options.builtins?.find(p => p.id === item.id);
    check(plugin && plugin.id === item.id, `plugins.${item.id}.id`);
    const overrides = new Map(Object.entries(item.overrides ?? {}));
    const specs = plugin.mounts?.map((mount, index) => {
      const id = mount.id?.trim() || `${item.id}.mount-${index + 1}`;
      check(!mounts.has(id), `duplicate-mount: ${id}`);
      mounts.add(id);
      const rule = overrides.get(id);
      overrides.delete(id);
      return { ...mount, id, ...rule, ...(rule?.anchor ? { selector: undefined } : {}) };
    });
    check(!overrides.size, `plugins.${item.id}.overrides`);
    plugins.push({ plugin: { ...plugin, mounts: specs }, enabled: item.enabled ?? true,
      route: item.route ? profile.routes![item.route] : undefined });
  }
  return { profile, plugins };
}
