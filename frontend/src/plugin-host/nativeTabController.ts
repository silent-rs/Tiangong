import type { TabAnchor } from '../../../plugins/sdk/src/index';
import { registerPluginBeforeClose } from './pluginBeforeClose';
import { anchorLayout, tabStatusMessage, type NativeTabStatus } from './nativeTabSync';
import { visibleTabRect } from '@/components/tabAnchor';

interface NativeTabOptions {
  slot: HTMLElement;
  sessionId: string;
  instanceId: string;
  visible: boolean;
  theme: 'dark' | 'light';
  call(method: string, payload: string): Promise<string>;
  message(text: string): void;
  requestNew(): void;
}

// Each shell document has one active native tab. A late cleanup from the previous
// connection (including StrictMode remounts) must never close its successor's mask.
let apertureOwner: symbol | undefined;
const apertureLeaseMs = 1500; // expire before the sidecar's 1800 ms anchor lease

// Layout belongs to the host. A pure NSWindow move does not change the DOM rect:
// only renew the lease in that case, never stream screen positions through JS.
export function connectNativeTab(options: NativeTabOptions) {
  const { slot, instanceId, sessionId, call, message } = options;
  const key = { session_id: sessionId, instance_id: instanceId };
  const hidden: TabAnchor = { state: 'hidden' };
  let disposed = false;
  let visible = options.visible;
  let theme = options.theme;
  let lastLayout = '';
  let lastRect = '';
  let lastSent = -Infinity;
  let frame = 0;
  let heartbeat = 0;
  let retryAt = 0;
  let revision = 0;
  let dirty = false;
  let pending: Promise<void> | undefined;
  const owner = Symbol(instanceId);
  let expiry = 0;
  function closeAperture() {
    window.clearTimeout(expiry);
    if (apertureOwner !== owner) return;
    apertureOwner = undefined;
    document.body.removeAttribute('data-native-aperture');
    document.body.style.removeProperty('--native-slot');
  }
  let confirmed = '';
  let validUntil = 0;
  let dragging = false;
  function revoke() {
    confirmed = '';
    closeAperture();
  }
  // A lease permits a brief activation mask; a heartbeat must never paint one.
  function protectActivation() {
    const remaining = validUntil - performance.now();
    if (dragging || !confirmed || remaining <= 0) return;
    const rect = visibleTabRect(slot, visible);
    const root = document.getElementById('root');
    if (!rect || !root?.contains(slot) || JSON.stringify([rect, theme]) !== confirmed) return revoke();
    const bounds = root.getBoundingClientRect();
    const position = `${rect.x - bounds.left}px ${rect.y - bounds.top}px / ${rect.width}px ${rect.height}px`;
    const body = document.body;
    if (body.style.getPropertyValue('--native-slot') !== position) body.style.setProperty('--native-slot', position);
    if (apertureOwner !== owner) body.setAttribute('data-native-aperture', '');
    apertureOwner = owner;
    window.clearTimeout(expiry);
    expiry = window.setTimeout(closeAperture, Math.min(remaining, 100));
  }
  function down() {
    dragging = false;
    protectActivation();
  }
  function drag() {
    dragging = true;
    closeAperture();
  }
  function move(event: PointerEvent) {
    if (event.buttons) drag();
    else dragging = false;
  }
  function finish() {
    dragging = false;
    closeAperture();
  }
  const listeners = new AbortController();
  const capture = { capture: true, signal: listeners.signal };
  window.addEventListener('focus', protectActivation, { signal: listeners.signal });
  window.addEventListener('pointerdown', down, capture);
  window.addEventListener('pointermove', move, capture);
  window.addEventListener('dragstart', drag, capture);
  window.addEventListener('tiangong:window-drag', drag, capture);
  for (const type of ['pointerup', 'pointercancel', 'dragend', 'click']) {
    window.addEventListener(type, finish, capture);
  }
  window.addEventListener('blur', finish, { signal: listeners.signal });
  // Native tabs use the same host-owned Pop groups and drag/drop as every App.
  function status(value: NativeTabStatus) {
    message(tabStatusMessage(value, ''));
    if (visible && value.request_new === true) options.requestNew();
  }
  function send(anchor: TabAnchor) {
    return call('sidecar.syncAnchor', JSON.stringify({ ...key, anchor, theme }));
  }
  async function sample() {
    const generation = revision;
    const rect = visibleTabRect(slot, visible);
    const wire = JSON.stringify([rect, theme]);
    const renew = rect && performance.now() - lastSent >= 400;
    if (wire === lastRect && !renew) return;
    if (wire !== lastRect) revoke();
    const anchor: TabAnchor = rect
      ? JSON.parse(await call('window-anchor.sample', JSON.stringify(rect)))
      : hidden;
    if (disposed || generation !== revision) return;
    const layout = JSON.stringify([anchorLayout(anchor), theme]);
    if (renew || layout !== lastLayout) {
      if (anchor.state !== 'tracked') revoke();
      const sent = performance.now();
      const raw = await send(anchor);
      if (disposed || generation !== revision) return;
      const value = JSON.parse(raw) as NativeTabStatus;
      status(value);
      if (rect && anchor.state === 'tracked' && value.mode === 'tracked' && value.follow === true
          && wire === JSON.stringify([visibleTabRect(slot, visible), theme])) {
        confirmed = wire;
        validUntil = sent + apertureLeaseMs;
      } else {
        revoke();
      }
      lastSent = sent;
      lastLayout = layout;
    }
    lastRect = wire;
  }
  function tick() {
    if (disposed) return;
    // A slow renewal must not leave a hole at the previous split position.
    if (pending && apertureOwner === owner
        && JSON.stringify([visibleTabRect(slot, visible), theme]) !== lastRect) revoke();
    if (!pending && performance.now() >= retryAt) {
      dirty = false;
      pending = sample().catch(error => {
        revoke();
        retryAt = dirty ? 0 : performance.now() + 600;
        lastLayout = '';
        lastRect = '';
        if (!disposed) message(`无法同步原生窗口：${String(error)}`);
      }).finally(() => {
        pending = undefined;
        if (dirty) tick();
      });
    }
    // WebKit may suspend rAF while a native window is in front. Keep the
    // lease alive without driving native window motion through the bridge.
    if (visible && !heartbeat) heartbeat = window.setInterval(tick, 450);
    if (visible && !frame) {
      frame = requestAnimationFrame(() => { frame = 0; tick(); });
    }
  }
  function invalidate() {
    revoke();
    lastLayout = '';
    lastRect = '';
    revision++;
    dirty = true;
    retryAt = 0;
    tick();
  }
  function stop() {
    disposed = true;
    listeners.abort();
    revoke();
    cancelAnimationFrame(frame);
    window.clearInterval(heartbeat);
    document.removeEventListener('visibilitychange', invalidate);
    unregister();
  }
  const unregister = registerPluginBeforeClose(instanceId, async () => {
    stop();
    await pending;
    await send(hidden).catch(() => {});
  });
  document.addEventListener('visibilitychange', invalidate);
  tick();
  return {
    update(active: boolean, nextTheme: 'dark' | 'light') {
      if (active === visible && theme === nextTheme) return;
      visible = active;
      theme = nextTheme;
      if (!visible) {
        cancelAnimationFrame(frame);
        window.clearInterval(heartbeat);
        frame = 0;
        heartbeat = 0;
      }
      invalidate();
    },
    dispose() {
      if (disposed) return;
      stop();
      // Enqueue before removing the slot so the adapter captures this instance.
      if (visible) void send(hidden).catch(() => {});
    },
  };
}
