// A live DOM node stays under its original owner. Only the measured presentation changes.
const projected = new WeakSet<HTMLElement>();
export function project(source: HTMLElement, dockTarget: HTMLElement) {
  if (projected.has(source)) throw Error('Stars projection already active');
  if (source.contains(dockTarget.getRootNode() instanceof ShadowRoot ? (dockTarget.getRootNode() as ShadowRoot).host : dockTarget)) {
    throw Error('Recursive Stars projection');
  }
  projected.add(source);
  const original = new Map<string, [string, string]>();
  const put = (key: string, value: string) => {
    if (!original.has(key)) original.set(key, [source.style.getPropertyValue(key), source.style.getPropertyPriority(key)]);
    source.style.setProperty(key, value, 'important');
  };
  const placeholder = document.createElement('div');
  placeholder.dataset.starsInternal = 'placeholder';
  placeholder.setAttribute('aria-hidden', 'true');
  placeholder.style.height = `${source.getBoundingClientRect().height}px`;
  const dock = document.createElement('div');
  // Keep our measuring element out of selectors such as self:div.
  dock.dataset.starsInternal = 'dock';
  dock.style.minHeight = placeholder.style.height;
  dockTarget.append(dock);
  source.before(placeholder);
  function sync() {
    const rect = dock.getBoundingClientRect();
    put('position', 'fixed');
    put('box-sizing', 'border-box');
    put('z-index', '10');
    put('visibility', rect.width > 0 ? 'visible' : 'hidden');
    put('left', `${rect.left}px`);
    put('top', `${rect.top}px`);
    put('width', `${rect.width}px`);
    const height = `${source.getBoundingClientRect().height}px`;
    if (dock.style.minHeight !== height) dock.style.minHeight = height;
  }
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(sync) : null;
  resize?.observe(dock);
  resize?.observe(source);
  window.addEventListener('resize', sync);
  window.addEventListener('scroll', sync, true);
  sync();
  return () => {
    resize?.disconnect();
    window.removeEventListener('resize', sync);
    window.removeEventListener('scroll', sync, true);
    for (const [key, [value, priority]] of original) source.style.setProperty(key, value, priority);
    placeholder.remove();
    dock.remove();
    projected.delete(source);
  };
}
