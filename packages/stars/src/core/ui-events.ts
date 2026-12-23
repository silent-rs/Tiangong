import type { StarsEngine } from './engine';
import { owns } from '../host/scope';

const sensitive = '[data-star-protected],[role="dialog"],[role="alertdialog"],input[type="password"],[autocomplete="one-time-code"]';
export function protectedUI(engine: StarsEngine, el: Element, descendants = false): boolean {
  return [sensitive, ...engine.getProtectedSelectors()].some(selector => {
    try { return !!el.closest(selector) || (descendants && !!el.querySelector(selector)); }
    catch { return true; }
  });
}

export interface UIEventInfo {
  type: string;
  key?: string;
  value?: string;
  cancel(): void;
}
export type UIHandler = (event: UIEventInfo) => unknown;
interface Rule {
  mode: string;
  priority: number;
  key: string | null;
  once: boolean;
  active: () => boolean;
  invoke: UIHandler;
  fail: (error: unknown) => void;
}
const modes = ['listen', 'before', 'after', 'replace', 'prevent', 'redirect'];
const types = new Set(['click', 'dblclick', 'keydown', 'keyup', 'input', 'beforeinput', 'change', 'submit',
  'focusin', 'focusout', 'contextmenu', 'dragover', 'drop', 'paste']);

// One capture listener per root/type. Match only the current composed path, not the whole page.
const roots = new WeakMap<EventTarget, Map<string, Set<Rule>>>();
const targets = new WeakMap<Rule, HTMLElement>();
function dispatch(engine: StarsEngine, rules: Set<Rule>, event: Event) {
  if (engine.isSafeMode() || event.defaultPrevented) return;
  const path = event.composedPath().filter((node): node is Element => node instanceof Element);
  const source = path[0];
  if (!source || !owns(engine, source) || path.some(el => protectedUI(engine, el) || el.matches(':disabled,[inert],[aria-disabled="true"]'))) return;
  const key = event instanceof KeyboardEvent ? event : undefined;
  if (key && (key.isComposing || key.keyCode === 229 || key.repeat || key.shiftKey || key.metaKey || key.ctrlKey || key.altKey)) return;
  const matches = [...rules].filter(rule => {
    const target = targets.get(rule);
    return target && path.includes(target) && rule.active() && (!rule.key || rule.key === key?.key);
  }).sort((a, b) => b.priority - a.priority);
  if (!matches.length) return;
  let stopped = false;
  const cancel = () => {
    stopped = true;
    if (event.cancelable) event.preventDefault();
    event.stopPropagation();
  };
  const info = {
    type: event.type, key: key?.key,
    value: source instanceof HTMLInputElement || source instanceof HTMLTextAreaElement || source instanceof HTMLSelectElement
      ? source.value : undefined,
  };
  function run(rule: Rule) {
    if (!rules.has(rule) || !rule.active() || engine.isSafeMode()) return;
    if (rule.once) targets.delete(rule);
    try {
      const result = rule.invoke({ ...info, cancel: rule.mode === 'before' ? cancel : () => {} });
      Promise.resolve(result).catch(rule.fail);
    } catch (error) { rule.fail(error); }
  }
  for (const rule of matches) if (rule.mode === 'listen') run(rule);
  for (const rule of matches) {
    if (rule.mode === 'before') run(rule);
    if (stopped) return;
  }
  const winner = matches.find(rule => ['replace', 'prevent', 'redirect'].includes(rule.mode) && rule.active());
  if (winner) {
    cancel(); // Never fall through to a second send, even if the command later fails.
    run(winner);
  }
  for (const rule of matches) if (rule.mode === 'after') queueMicrotask(() => run(rule));
}

export function routeEvent(engine: StarsEngine, root: EventTarget, tag: Element, rule: Pick<Rule, 'active' | 'invoke' | 'fail'>) {
  const type = tag.getAttribute('type') ?? '';
  const mode = tag.getAttribute('mode') ?? 'listen';
  const priority = Number(tag.getAttribute('priority') ?? 0);
  const key = tag.getAttribute('key');
  if (!types.has(type) || !modes.includes(mode) || !Number.isFinite(priority) || (type.startsWith('key') && !key)) {
    throw Error(`Invalid Stars event: ${type}/${mode}`);
  }
  let table = roots.get(root);
  if (!table) roots.set(root, table = new Map());
  let bucket = table.get(type);
  if (!bucket) {
    bucket = new Set();
    table.set(type, bucket);
    const list = bucket;
    const listener = (event: Event) => dispatch(engine, list, event);
    root.addEventListener(type, listener, { capture: true, passive: false });
    releases.set(list, () => root.removeEventListener(type, listener, true));
  }
  const entry = { ...rule, mode, priority, key, once: tag.hasAttribute('once') };
  let consumed = false;
  const invoke = rule.invoke;
  entry.invoke = info => {
    if (entry.once) consumed = true;
    return invoke(info);
  };
  bucket.add(entry);
  return {
    point(node: HTMLElement | null) {
      if (node && !consumed) targets.set(entry, node);
      else targets.delete(entry);
    },
    dispose() {
      if (!bucket.delete(entry) || bucket.size) return;
      releases.get(bucket)?.();
      table.delete(type);
    },
  };
}
const releases = new WeakMap<Set<Rule>, () => void>();
