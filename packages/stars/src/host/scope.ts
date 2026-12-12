import type { StarsEngine } from '../core/engine';

// DOM attributes are for CSS/inspection only. A plugin cannot claim ownership by writing one.
const roots = new Map<HTMLElement, StarsEngine>();
export const boundary = 'stars-host,[data-stars-root]:not(script)';

export function nearestEngine(node: Element): StarsEngine | null | undefined {
  let current: Element | null = node;
  while (current) {
    const engine = roots.get(current as HTMLElement);
    if (engine) return engine;
    if (current.matches(boundary)) return null; // container waiting for a root/profile
    const root = current.getRootNode();
    current = current.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
  }
  return undefined;
}

export function owns(engine: StarsEngine, target: Element): boolean {
  const owner = nearestEngine(target);
  return owner === engine || (owner === undefined && !engine.hostId);
}

export function bindRoot(root: HTMLElement, engine: StarsEngine, key: string) {
  if (roots.has(root) || root.hasAttribute('data-stars-root')) throw new Error('host-conflict: root');
  roots.set(root, engine);
  root.setAttribute('data-stars-root', key);
  return () => {
    if (roots.get(root) !== engine) return;
    roots.delete(root);
    root.removeAttribute('data-stars-root');
  };
}

export function refreshBoundaries() {
  for (const engine of roots.values()) engine.notifyContextChanged();
}
