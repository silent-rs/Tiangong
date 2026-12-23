import type { StarsEngine } from './engine';
import type { RuntimeBridgeClient, StarRenderSpec } from '../types';
import { boundary, owns } from '../host/scope';
import { protectedUI, routeEvent, type UIHandler } from './ui-events';
import { project } from './ui-projection';

type Shadow = Extract<StarRenderSpec, { kind: 'shadow' }>;
type Cleanup = () => void;
const internal = 'star-mount-proxy,[data-stars-internal],[data-star-shadow-host],[data-stars-target-portal],[data-stars-popover-portal]';
const watchers = new WeakMap<ParentNode, { observer: MutationObserver; clients: Set<Cleanup> }>();
function watch(root: ParentNode, refresh: Cleanup) {
  let entry = watchers.get(root);
  if (!entry) {
    const clients = new Set<Cleanup>();
    const observer = new MutationObserver(records => {
      if (records.some(r => r.type === 'attributes' || [...r.addedNodes, ...r.removedNodes].some(n => n instanceof Element))) {
        for (const client of clients) client();
      }
    });
    observer.observe(root, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['id', 'class', 'role', 'type', 'data-stars-root', 'data-star-protected'] });
    watchers.set(root, entry = { clients, observer });
  }
  entry.clients.add(refresh);
  return () => {
    entry.clients.delete(refresh);
    if (!entry.clients.size) { entry.observer.disconnect(); watchers.delete(root); }
  };
}

// Preserve the original inline display through overlapping hide/replace contributions.
const hidden = new WeakMap<HTMLElement, { count: number; value: string; priority: string }>();
function patch(node: HTMLElement, tag: HTMLTemplateElement, patches: WeakSet<Element>) {
  const op = tag.getAttribute('op') ?? 'append';
  if (!['hide', 'replace', 'before', 'after', 'prepend', 'append'].includes(op)) throw Error(`Invalid UI operation: ${op}`);
  const wrapper = document.createElement('span');
  patches.add(wrapper);
  wrapper.dataset.starsInternal = 'patch';
  wrapper.style.display = 'contents';
  if (op !== 'hide') {
    wrapper.append(document.importNode(tag.content, true));
    const position = op === 'replace' ? 'after' : op as 'before' | 'after' | 'prepend' | 'append';
    node[position](wrapper);
  }
  if (op === 'hide' || op === 'replace') {
    const state = hidden.get(node) ?? { count: 0, value: node.style.display, priority: node.style.getPropertyPriority('display') };
    state.count++;
    hidden.set(node, state);
    node.style.setProperty('display', 'none', 'important');
  }
  return () => {
    wrapper.remove();
    const state = hidden.get(node);
    if ((op === 'hide' || op === 'replace') && state && --state.count === 0) {
      node.style.setProperty('display', state.value, state.priority);
      hidden.delete(node);
    }
  };
}

/** Trusted Shadow only. No React imports, global DOM discovery, or evaluation of attribute values. */
export function createUI(engine: StarsEngine, shadow: ShadowRoot, spec: Shadow, bridge: RuntimeBridgeClient,
  fail: (error: unknown) => void) {
  const root = engine.getTargetRoot();
  const cleanups: Cleanup[] = [];
  const refreshers: Cleanup[] = [];
  const sources = new Map<string, HTMLElement>();
  const handlers = new Map<string, UIHandler>();
  const bindings = new Map<string, { provider: object; state: unknown; update?: (state: unknown) => void }>();
  let closed = false;
  const active = () => !closed && !engine.isSafeMode() && shadow.host.isConnected;
  const api = {
    handlers(actions: Record<string, UIHandler>) {
      for (const [name, action] of Object.entries(actions)) handlers.set(name, action);
    },
    bind(name: string, provider: object, state: unknown) {
      if (bindings.has(name)) throw Error(`Duplicate binding: ${name}`);
      bindings.set(name, { provider, state });
    },
    update(name: string, state: unknown) {
      if (closed) return;
      const binding = bindings.get(name);
      if (!binding) throw Error(`Unknown binding: ${name}`);
      binding.state = state;
      binding.update?.(state);
    },
  };
  const patches = new WeakSet<Element>();
  function resolve(scope: ParentNode, selector: string, external: boolean, includePatches = false) {
    const css = selector.startsWith('@') ? engine.getTargetAlias(selector.slice(1)) : selector;
    if (!css) return null;
    const nodes = [...scope.querySelectorAll(css)].filter((node): node is HTMLElement => {
      if (!(node instanceof HTMLElement) || !owns(engine, node)) return false;
      const wrapper = node.closest('[data-stars-internal="patch"]');
      if (wrapper) return includePatches && patches.has(wrapper);
      return !external || !node.closest(internal);
    });
    const ownPatch = includePatches ? nodes.filter(node => node.closest('[data-stars-internal="patch"]')) : [];
    const candidates = ownPatch.length ? ownPatch : nodes;
    const node = candidates[0];
    if (candidates.length !== 1 || protectedUI(engine, node, true) || node.querySelector(boundary)) return null;
    return node;
  }
  function target(address: string, includePatches = false) {
    const split = address.indexOf(':');
    const name = split < 0 ? address : address.slice(0, split);
    const selector = address.slice(split + 1);
    const scope = name === 'host' ? root : name === 'self' ? shadow : sources.get(name);
    if (!scope) return null;
    if (split < 0) return scope instanceof HTMLElement && scope !== root ? scope : null;
    return resolve(scope, selector, name === 'host', includePatches);
  }
  function track(find: () => HTMLElement | null, apply: (node: HTMLElement) => Cleanup) {
    let current: HTMLElement | null = null;
    let undo: Cleanup | undefined;
    refreshers.push(() => {
      const next = find();
      if (next === current) return;
      undo?.();
      undo = undefined;
      current = next;
      if (next) undo = apply(next);
    });
    cleanups.push(() => undo?.());
  }
  function instance(slot: HTMLSlotElement, ref: string) {
    const binding = bindings.get(slot.getAttribute('bind') ?? slot.name);
    if (!binding || !spec.mountComponent) throw Error(`Missing component or binding: ${ref}`);
    const provider = { ...binding.provider } as Record<string, unknown>;
    for (const attr of slot.attributes) {
      if (!attr.name.startsWith('on:')) continue;
      const action = attr.name.slice(3);
      provider[action] = (value: unknown) => {
        if (active()) void bridge.execute(attr.value, value).catch(fail);
      };
    }
    const node = document.createElement('div');
    node.slot = slot.name;
    node.dataset.starsComponent = ref;
    shadow.host.append(node);
    cleanups.push(() => node.remove());
    const view = spec.mountComponent(ref, node, provider);
    cleanups.push(() => view.dispose());
    sources.set(slot.name, node);
    binding.update = value => view.update(value);
    view.update(binding.state);
  }
  function refresh() {
    if (!active()) return;
    try { for (const sync of refreshers) sync(); }
    catch (error) { dispose(); fail(error); }
  }
  function start() {
    if (!root || closed) return;
    const slots = shadow.querySelectorAll<HTMLSlotElement>('slot[ref]');
    const templates = shadow.querySelectorAll<HTMLTemplateElement>('template[target][op]');
    const events = shadow.querySelectorAll('star-event[target]');
    if (!(slots.length || templates.length || events.length)) return;
    const names = new Set<string>(['host', 'self']);
    for (const slot of slots) {
      const name = slot.name;
      const mode = slot.getAttribute('mode') ?? 'target';
      const ref = slot.getAttribute('ref')!.replace(/^host:/, '');
      if (!name || names.has(name) || !['target', 'project', 'instance'].includes(mode)) throw Error(`Invalid UI slot: ${name}`);
      names.add(name);
      if (mode === 'instance') instance(slot, ref.replace(/^@/, ''));
      else track(() => resolve(root, ref, true), node => {
        const release = mode === 'project' ? project(node, slot) : undefined;
        sources.set(name, node);
        slot.dataset.resolved = 'true';
        return () => { release?.(); sources.delete(name); delete slot.dataset.resolved; };
      });
    }
    for (const tag of templates) track(() => target(tag.getAttribute('target')!), node => patch(node, tag, patches));
    for (const tag of events) {
      const address = tag.getAttribute('target')!;
      const handler = handlers.get(tag.getAttribute('handler') ?? '');
      const command = tag.getAttribute('command');
      if (!handler && !command && tag.getAttribute('mode') !== 'prevent') throw Error(`Missing handler: ${address}`);
      const route = routeEvent(engine, address.startsWith('self:') ? shadow : root, tag, {
        active, fail: error => { if (active()) fail(error); },
        invoke: info => command ? bridge.execute(command, { type: info.type, key: info.key, value: info.value }) : handler?.(info),
      });
      cleanups.push(route.dispose);
      track(() => target(address, true), node => { route.point(node); return () => route.point(null); });
    }
    refresh();
    if (closed || !refreshers.length) return;
    cleanups.push(watch(root, refresh), watch(shadow, refresh));
  }
  function dispose() {
    if (closed) return;
    closed = true;
    for (const stop of cleanups.reverse()) {
      try { stop(); } catch (error) { console.warn('[stars:ui] cleanup', error); }
    }
    sources.clear();
    bindings.clear();
    handlers.clear();
  }
  return { api, start, dispose };
}
