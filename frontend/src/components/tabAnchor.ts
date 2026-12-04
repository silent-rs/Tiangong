/** Sample only the mounted desktop slot. Native positioning remains the provider's responsibility. */
export function visibleTabRect(host: HTMLElement, visible: boolean) {
  if (!visible || !host.isConnected || document.hidden) return null;
  // An external window cannot be clipped by a dialog or context menu.
  if (document.querySelector('[aria-modal="true"], [data-state="open"][role="menu"]')) return null;
  const rect = host.getBoundingClientRect();
  const x = Math.max(0, rect.left);
  const y = Math.max(0, rect.top);
  const width = Math.min(window.innerWidth, rect.right) - x;
  const height = Math.min(window.innerHeight, rect.bottom) - y;
  if (width < 1 || height < 1) return null;
  const center = document.elementFromPoint(x + width / 2, y + height / 2);
  return center && host.contains(center) ? { x, y, width, height } : null;
}
