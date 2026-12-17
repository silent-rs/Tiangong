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
  // Native tabs use the same host-owned Pop groups and drag/drop as every App.
  function status(raw: string) {
    if (disposed) return;
    const value = JSON.parse(raw) as NativeTabStatus;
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
    const anchor: TabAnchor = rect
      ? JSON.parse(await call('window-anchor.sample', JSON.stringify(rect)))
      : hidden;
    if (disposed || generation !== revision) return;
    const layout = JSON.stringify([anchorLayout(anchor), theme]);
    if (renew || layout !== lastLayout) {
      status(await send(anchor));
      lastSent = performance.now();
      lastLayout = layout;
    }
    lastRect = wire;
  }
  function tick() {
    if (disposed) return;
    if (!pending && performance.now() >= retryAt) {
      dirty = false;
      pending = sample().catch(error => {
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
    revision++;
    dirty = true;
    retryAt = 0;
    tick();
  }
  function stop() {
    disposed = true;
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
