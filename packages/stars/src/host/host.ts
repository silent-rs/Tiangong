import { prepareProfile, type ProfileOptions, type ProfilePlan, type SiteProfile } from './profile';
import { StarsEngine } from '../core/engine';
import { DomTargetManager } from '../core/dom-targets';
import { PopoverHost } from '../popover/popover-host';
import { StarAnchorElement, updateAnchorOwners } from '../element/star-anchor';
import { bindRoot, refreshBoundaries } from './scope';
import type { StarPlugin, StarsEngineOptions } from '../types';

export interface HostOptions extends ProfileOptions, Omit<StarsEngineOptions, 'hostScope' | 'targetRoot'> {
  name?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  rediscover?: boolean;
  /** 传入 SPA 路由订阅函数；默认不改写 History。 */
  subscribeRoute?: (notify: () => void) => () => void;
}

interface Installed {
  plugin: StarPlugin;
  enabled: boolean;
  route?: string;
  stop?: () => void;
}

const byRoot = new WeakMap<HTMLElement, StarsHost>();
const names = new Set<string>();
let serial = 0;

// JSON 配置按内容判等，函数、AbortSignal、缓存对象等有状态依赖按引用判等。
function equivalent(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => equivalent(v, b[i]));
  if (Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.prototype.hasOwnProperty.call(b, k)
    && equivalent((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

function unique(selector: string): HTMLElement | null {
  const matches = document.querySelectorAll(selector);
  if (matches.length > 1) throw new Error(`ambiguous-root: ${selector}`);
  return matches[0] instanceof HTMLElement ? matches[0] : null;
}

function waitForRoot(selector: string, { timeoutMs = 5000, signal }: HostOptions): Promise<HTMLElement> {
  return new Promise((resolve, reject) => {
    const abort = () => { stop(); reject(new Error('attach-aborted')); };
    const observer = new MutationObserver(() => {
      try {
        const root = unique(selector);
        if (root) { stop(); resolve(root); }
      } catch (error) { stop(); reject(error); }
    });
    const timer = setTimeout(() => { stop(); reject(new Error(`root-timeout: ${selector}`)); }, timeoutMs);
    function stop() {
      observer.disconnect();
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    }
    signal?.addEventListener('abort', abort, { once: true });
    observer.observe(document, { childList: true, subtree: true, attributes: true });
  });
}

function routeMatches(pattern?: string) {
  if (!pattern) return true;
  const path = location.pathname.split('/');
  const parts = pattern.split('/');
  return path.length === parts.length && parts.every((part, i) =>
    part.startsWith(':') ? !!path[i] : part === path[i]);
}

/** 一个根对应一个引擎。实例不占用旧 bootstrapStars 的默认锚点注册位。 */
export class StarsHost {
  readonly engine: StarsEngine;
  readonly domTargets: DomTargetManager;
  readonly popovers: PopoverHost;
  readonly id: string;
  private readonly key = `scope-${++serial}`;
  private readonly installed = new Map<string, Installed>();
  private plan?: ProfilePlan;
  private readonly failures = new Map<string, string>();
  private pending?: AbortController;
  private ready: Promise<void> = Promise.resolve();
  private fallback?: HTMLElement;
  private readonly life = new AbortController();
  private readonly observer = new MutationObserver(() => this.checkRoot());
  private stopRoute?: () => void;
  private release?: () => void;
  private element: HTMLElement | null = null;
  private outerRoot?: HTMLElement;
  private waiting = false;
  private readonly initialFocus = document.activeElement;

  get root() { return this.element; }
  get disposed() { return this.life.signal.aborted; }

  private constructor(root: HTMLElement, private readonly selector: string | undefined,
    private readonly options: HostOptions) {
    this.id = options.name?.trim() || this.key;
    if (names.has(this.id)) throw new Error(`host-conflict: ${this.id}`);
    this.engine = new StarsEngine({ ...options, hostScope: { id: this.id, key: this.key },
      targetRoot: () => this.element });
    this.domTargets = new DomTargetManager(this.engine);
    this.popovers = new PopoverHost(this.engine);
    names.add(this.id);
    try {
      this.bind(root);
      this.stopRoute = options.subscribeRoute?.(this.refresh);
      window.addEventListener('popstate', this.refresh);
      window.addEventListener('hashchange', this.refresh);
      options.signal?.addEventListener('abort', this.dispose, { once: true });
    } catch (error) { this.dispose(); throw error; }
  }

  static async attach(target: string | HTMLElement, options: HostOptions = {}): Promise<StarsHost> {
    if (options.signal?.aborted) throw new Error('attach-aborted');
    const selector = typeof target === 'string' ? target : undefined;
    const root = typeof target === 'string' ? unique(target) ?? await waitForRoot(target, options) : target;
    if (options.signal?.aborted || !root.isConnected || root.ownerDocument !== document) {
      throw new Error('invalid-root: use the runtime inside the target document');
    }
    const previous = byRoot.get(root);
    if (previous) {
      if (!equivalent(previous.options, options)) throw new Error('host-conflict: options');
      await previous.ready;
      return previous;
    }
    if (!customElements.get('star-anchor')) customElements.define('star-anchor', class extends StarAnchorElement {});
    const host = new StarsHost(root, selector, options);
    if (options.profile) {
      host.ready = host.updateProfile(options.profile);
      try { await host.ready; } catch (error) { host.dispose(); throw error; }
    }
    return host;
  }

  /** 候选配置先完成校验与资源加载，失败时不拆除当前视图。 */
  async updateProfile(input: string | SiteProfile): Promise<void> {
    if (this.disposed) throw new Error('host-disposed');
    this.pending?.abort();
    const request = this.pending = new AbortController();
    const next = await prepareProfile(input, this.options, request.signal);
    if (this.disposed || request.signal.aborted) throw new Error('profile-aborted');
    const root = this.element;
    if (!root?.isConnected) throw new Error('profile-root-unavailable');
    const { host } = next.profile;
    if (host?.root && !root.matches(host.root)) {
      // 只允许首次加载在声明容器内部收窄；不能把已运行实例重定向到别的应用。
      const children = root.querySelectorAll(host.root);
      if (this.plan || this.installed.size || children.length !== 1 || !(children[0] instanceof HTMLElement)
        || children[0].closest('stars-host,[data-stars-root]') !== root) throw new Error('profile-root-conflict');
      this.unbind();
      this.outerRoot = root;
      byRoot.set(root, this);
      this.bind(children[0]);
    }
    // 回退必须使用实时启停状态，而不是重新加载旧 Profile 的默认值。
    const old = this.plan && {
      profile: this.plan.profile,
      plugins: this.plan.plugins.flatMap(item => {
        const live = this.installed.get(item.plugin.id);
        return live?.plugin === item.plugin ? [{ ...item, enabled: live.enabled }] : [];
      }),
    };
    const managed = new Set(old?.plugins.map(item => item.plugin.id));
    for (const { plugin } of next.plugins) {
      if (this.installed.has(plugin.id) && !managed.has(plugin.id)) throw new Error(`plugin-conflict: ${plugin.id}`);
    }
    this.clearPlan(old);
    try {
      this.activate(next);
      this.plan = next;
    } catch (error) {
      this.clearPlan(next);
      this.activate(old);
      throw error;
    }
  }

  private clearPlan(plan?: ProfilePlan) {
    for (const { plugin } of plan?.plugins ?? []) {
      if (this.installed.get(plugin.id)?.plugin === plugin) this.uninstall(plugin.id);
    }
    this.fallback?.remove();
    this.fallback = undefined;
  }

  private activate(plan?: ProfilePlan) {
    const aliases = { ...this.options.targetAliases };
    const single: string[] = [];
    for (const [key, target] of Object.entries(plan?.profile.targets ?? {})) {
      aliases[key] = target.selector;
      if (target.match === 'one') single.push(key);
    }
    this.engine.configureTargets(aliases, single,
      [...(this.options.protectedSelectors ?? []), ...(plan?.profile.protectedSelectors ?? [])]);
    if (plan?.profile.host?.mode === 'standalone') this.ensureShell();
    for (const item of plan?.plugins ?? []) this.install(item.plugin, item);
  }

  private ensureShell() {
    const root = this.element!;
    if (root.querySelector('star-anchor[name="app.root"]')) return;
    const anchor = this.fallback = document.createElement('star-anchor');
    anchor.setAttribute('name', 'app.root');
    const retry = document.createElement('button');
    retry.textContent = '重新加载应用';
    retry.onclick = () => location.reload();
    anchor.appendChild(retry);
    root.appendChild(anchor);
  }

  private bind(root: HTMLElement) {
    updateAnchorOwners(() => {
      this.release = bindRoot(root, this.engine, this.key);
      this.element = root;
      byRoot.set(root, this);
    });
    refreshBoundaries();
    this.watchPath(root);
  }

  private watchPath(root: HTMLElement) {
    // 只观察祖先的直接子节点变化；流式内容变化不触发全页查询。
    this.observer.disconnect();
    for (let node = root.parentNode; node; node = node.parentNode) {
      this.observer.observe(node, { childList: true });
    }
  }

  private unbind() {
    if (!this.element) return;
    this.observer.disconnect();
    if (this.outerRoot) {
      byRoot.delete(this.outerRoot);
      this.outerRoot = undefined;
    }
    byRoot.delete(this.element);
    updateAnchorOwners(() => {
      this.element = null;
      this.release?.();
    });
    this.domTargets.reconcile();
    refreshBoundaries();
  }

  private checkRoot() {
    if (this.disposed || this.waiting) return;
    if (this.element?.isConnected) {
      this.watchPath(this.element);
      return;
    }
    this.fallback?.remove();
    this.unbind();
    if (!this.selector || !this.options.rediscover) return this.dispose();
    this.waiting = true;
    const reconnect = async () => {
      const selector = this.selector!;
      const root = unique(selector) ?? await waitForRoot(selector, { ...this.options, signal: this.life.signal });
      if (this.disposed) return;
      this.waiting = false;
      if (this.plan?.profile.host?.root && !root.matches(this.plan.profile.host.root)) {
        throw new Error('profile-root-conflict');
      }
      this.bind(root);
      if (this.plan?.profile.host?.mode === 'standalone') this.ensureShell();
      this.refresh();
    };
    void reconnect().catch(error => {
      if (!this.disposed) console.warn('[stars:root]', error);
      this.dispose();
    });
  }

  private sync(item: Installed) {
    if (item.enabled && routeMatches(item.route)) {
      item.stop ??= this.engine.use(item.plugin);
    } else {
      item.stop?.();
      item.stop = undefined;
    }
  }

  refresh = () => {
    if (this.disposed) return;
    for (const item of this.installed.values()) {
      try {
        this.sync(item);
        this.failures.delete(item.plugin.id);
      } catch (error) {
        this.failures.set(item.plugin.id, String(error));
      }
    }
    this.domTargets.reconcile();
  };

  install(plugin: StarPlugin, config: { route?: string; enabled?: boolean } = {}) {
    if (this.disposed) throw new Error('host-disposed');
    if (this.installed.has(plugin.id) || this.engine.listPlugins().some(p => p.id === plugin.id)) throw new Error(`plugin-conflict: ${plugin.id}`);
    const item: Installed = { plugin, enabled: config.enabled ?? true, route: config.route };
    this.sync(item);
    this.installed.set(plugin.id, item);
    return () => { if (this.installed.get(plugin.id) === item) this.uninstall(plugin.id); };
  }

  enable(id: string) { this.toggle(id, true); }
  disable(id: string) { this.toggle(id, false); }
  private toggle(id: string, enabled: boolean) {
    const item = this.installed.get(id);
    if (!item) throw new Error(`unknown-plugin: ${id}`);
    item.enabled = enabled;
    this.sync(item);
  }
  uninstall(id: string) {
    const item = this.installed.get(id);
    this.installed.delete(id);
    this.failures.delete(id);
    item?.stop?.();
  }
  inspect() {
    return {
      hostId: this.id, profile: this.plan?.profile.id, installed: [...this.installed.keys()],
      activationErrors: Object.fromEntries(this.failures),
      ambiguousTargets: [...this.domTargets.ambiguousTargets],
      ...this.engine.inspect(),
    };
  }

  dispose = () => {
    if (this.disposed) return;
    const active = document.activeElement;
    const restore = this.initialFocus instanceof HTMLElement && this.element?.contains(this.initialFocus)
      && active && ((this.element.contains(active) && active.closest('[data-stars-internal],star-anchor'))
        || active.closest(`[data-stars-portal="${this.key}"]`));
    this.life.abort();
    this.pending?.abort();
    this.fallback?.remove();
    this.options.signal?.removeEventListener('abort', this.dispose);
    window.removeEventListener('popstate', this.refresh);
    window.removeEventListener('hashchange', this.refresh);
    try { this.stopRoute?.(); } catch (error) { console.warn('[stars:route-cleanup]', error); }
    this.observer.disconnect();
    this.installed.clear();
    this.failures.clear();
    this.domTargets.dispose();
    this.popovers.dispose();
    this.engine.dispose();
    this.unbind();
    names.delete(this.id);
    if (restore && this.initialFocus instanceof HTMLElement) this.initialFocus.focus({ preventScroll: true });
  };
}

export const Stars = { attach: StarsHost.attach };
