import type { StarsEngine } from './engine';
import type { RuntimeBridgeClient } from '../types';
import { boundary, owns } from '../host/scope';
import { internal, protectedUI, routeEvent, type UIHandler } from './ui-events';
import { project } from './ui-projection';
import { templateSlot } from './ui-template';

type Cleanup = () => void;
type Refresh = (records?: MutationRecord[]) => void;
const watchers = new WeakMap<ParentNode, { observer: MutationObserver; clients: Set<Refresh> }>();
function watch(root: ParentNode, refresh: Refresh) {
  let entry = watchers.get(root);
  if (!entry) {
    const clients = new Set<Refresh>();
    const observer = new MutationObserver(records => {
      if (records.some(r => r.type === 'attributes' || [...r.addedNodes, ...r.removedNodes].some(n => n instanceof Element))) {
        for (const client of clients) client(records);
      }
    });
    observer.observe(root, { childList: true, subtree: true, attributes: true,
      attributeFilter: ['hidden', 'contenteditable', 'autocomplete', 'for', 'id', 'class', 'role', 'type', 'data-stars-root', 'data-star-protected'] });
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
export function createUI(engine: StarsEngine, shadow: ShadowRoot, bridge: RuntimeBridgeClient,
  fail: (error: unknown) => void) {
  const root = engine.getTargetRoot();
  const cleanups: Cleanup[] = [];
  const refreshers: Refresh[] = [];
  const handlers = new Map<string, UIHandler>();
  const patches = new WeakSet<Element>();
  const copies = new Map<string, ReturnType<typeof templateSlot>>();
  let closed = false;
  const active = () => !closed && !engine.isSafeMode() && shadow.host.isConnected;
  const scope = (name: string) => name === 'host' ? root : name === 'self' ? shadow : copies.get(name)?.tree;

  // Only explicit host: addresses can modify the original. A ref is a read-only source.
  function resolve(parent: ParentNode, selector: string, includePatches = false) {
    const css = selector.startsWith('@') ? engine.getTargetAlias(selector.slice(1)) : selector;
    if (!css) return null;
    const nodes: HTMLElement[] = [], inserted: HTMLElement[] = [];
    for (const node of parent.querySelectorAll(css)) {
      if (!(node instanceof HTMLElement) || !owns(engine, node)) continue;
      const wrapper = node.closest(internal);
      if (!wrapper) nodes.push(node);
      else if (includePatches && patches.has(wrapper)) inserted.push(node);
    }
    const candidates = inserted.length ? inserted : nodes;
    const node = candidates[0];
    if (candidates.length !== 1 || protectedUI(engine, node, true) || node.querySelector(boundary)) return null;
    return node;
  }
  function target(address: string, includePatches = false) {
    const split = address.indexOf(':');
    if (split < 1) return null;
    const parent = scope(address.slice(0, split));
    return parent ? resolve(parent, address.slice(split + 1), includePatches) : null;
  }
  function track(find: () => HTMLElement | null, apply: (node: HTMLElement) => Cleanup,
    changed?: (node: HTMLElement, records: MutationRecord[]) => boolean) {
    let current: HTMLElement | null = null;
    let undo: Cleanup | undefined;
    refreshers.push(records => {
      const next = find();
      if (next === current && !(next && changed?.(next, records ?? []))) return;
      undo?.();
      undo = undefined;
      current = next;
      if (next) undo = apply(next);
    });
    cleanups.push(() => undo?.());
  }
  for (const slot of shadow.querySelectorAll<HTMLSlotElement>('slot[ref]')) {
    const name = slot.name;
    if (slot.hasAttribute('mode') || !name || name.includes(':') || ['host', 'self'].includes(name) || copies.has(name)) {
      throw Error(`Invalid UI slot: ${name}; use a unique name and ref without mode`);
    }
    const fields = [...shadow.querySelectorAll('star-bind[target]')].filter(tag =>
      tag.getAttribute('target')!.startsWith(`${name}:`));
    const copy = templateSlot(slot, engine, fields);
    copies.set(name, copy);
    cleanups.push(copy.dispose);
    const ref = slot.getAttribute('ref')!.replace(/^host:/, '');
    track(() => root && resolve(root, ref), node => {
      copy.attach(node);
      return copy.reset;
    }, (node, records) => records.some(record => {
      const el = record.target;
      if (!(el instanceof Element) || !node.contains(el) || el.closest(internal)) return false;
      if (record.type === 'attributes') return true;
      // Editing a host textbox must not rebuild the plugin's input or steal its focus.
      return !el.closest('[contenteditable][role="textbox"]') &&
        [...record.addedNodes, ...record.removedNodes].some(n => n instanceof Element && !n.matches(internal));
    }));
  }
  function getCopy(name: string) {
    const copy = copies.get(name);
    if (!copy) throw Error(`Unknown slot: ${name}`);
    return copy;
  }
  const api = {
    read(name: string) { return closed ? {} : getCopy(name).read(); },
    update(name: string, state: unknown) { if (!closed) getCopy(name).update(state); },
    query(address: string) { return active() ? target(address, true) : null; },
    handlers(actions: Record<string, UIHandler>) {
      if (!closed) for (const [name, action] of Object.entries(actions)) handlers.set(name, action);
    },
  };
  function refresh(records?: MutationRecord[]) {
    if (!active()) return;
    try { for (const sync of refreshers) sync(records); }
    catch (error) { dispose(); fail(error); }
  }
  function start() {
    if (!root || closed) return;
    for (const tag of shadow.querySelectorAll<HTMLTemplateElement>('template[target][op]')) {
      const address = tag.getAttribute('target')!;
      if (tag.getAttribute('op') !== 'project') {
        track(() => target(address), node => patch(node, tag, patches));
        continue;
      }
      const to = tag.getAttribute('to') ?? '';
      if (!address.startsWith('host:') || !to.startsWith('self:')) throw Error('Projection requires host: → self:');
      let dock: HTMLElement | null = null;
      track(() => target(address), node => {
        dock = target(to);
        return dock ? project(node, dock) : () => {};
      }, () => dock !== target(to));
    }
    for (const tag of shadow.querySelectorAll('star-event[target]')) {
      const address = tag.getAttribute('target')!;
      const eventRoot = scope(address.split(':', 1)[0]);
      if (!eventRoot || !address.includes(':')) throw Error(`Unknown event scope: ${address}`);
      const handler = handlers.get(tag.getAttribute('handler') ?? '');
      const command = tag.getAttribute('command');
      if (!handler && !command && tag.getAttribute('op') !== 'prevent') throw Error(`Missing handler: ${address}`);
      const route = routeEvent(engine, eventRoot, tag, {
        active, patches, fail: error => { if (active()) fail(error); },
        invoke: info => command ? bridge.execute(command, { type: info.type, key: info.key, value: info.value }) : handler?.(info),
      });
      cleanups.push(route.dispose);
      track(() => target(address, true), node => { route.point(node); return () => route.point(null); });
    }
    refresh();
    if (closed || !refreshers.length) return;
    cleanups.push(watch(root, refresh), watch(shadow, refresh));
    for (const copy of copies.values()) cleanups.push(watch(copy.tree, refresh));
  }
  function dispose() {
    if (closed) return;
    closed = true;
    for (const stop of cleanups.reverse()) {
      try { stop(); } catch (error) { console.warn('[stars:ui] cleanup', error); }
    }
    copies.clear();
    handlers.clear();
  }
  return { api, start, dispose };
}
