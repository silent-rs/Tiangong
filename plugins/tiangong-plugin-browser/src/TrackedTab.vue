<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  createTiangongBridge,
  getShadowHostRuntime,
  type HostBridge,
  type TabAnchor,
  type TabPresentation,
  type TabPresentationStatus,
} from '../../sdk/src/index';
import {
  isDisposedBridgeError,
  isGenericBackgroundShell,
  readHostContext,
  type BrowserHostContext,
} from './host-context';
import {
  anchorLayout,
  tabPresentationStatus,
  tabStatusMessage,
  type BrowserTabStatus,
} from './tabSync';

const status = ref<BrowserTabStatus | null>(null);
const error = ref('');
const message = computed(() => tabStatusMessage(status.value, error.value));

type Anchor = TabAnchor;
const HIDDEN: Anchor = { state: 'hidden' };

let disposeView: (() => void) | null = null;

onMounted(async () => {
  const runtime = getShadowHostRuntime();
  if (!runtime) return;

  const hostRuntime = runtime;
  let disposed = false;
  let context: BrowserHostContext = readHostContext(hostRuntime.context);
  let timer = 0;
  let lastWire = '';
  let lastSent = 0;
  let inFlight: Promise<void> | undefined;
  let presentationTask: Promise<void> | undefined;
  let stopContext: (() => void) | null = null;

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    stopContext?.();
    stopContext = null;
    window.clearTimeout(timer);
    // Unmount can dispose the bridge before any queued report is sent. The sidecar
    // expires the anchor lease independently; explicit tab removal uses instanceClosed.
  };
  disposeView = cleanup;
  hostRuntime.registerCleanup(cleanup);

  let bridge: HostBridge;
  try {
    bridge = await createTiangongBridge();
  } catch (cause) {
    if (!disposed && !isDisposedBridgeError(cause)) {
      error.value = `无法同步浏览器窗口：${String(cause)}`;
    }
    return;
  }
  if (disposed) return;

  const scope = () => (
    !isGenericBackgroundShell(context) && context.instanceId
      ? { session_id: context.scopeId, instance_id: context.instanceId }
      : null
  );

  let reportPresentation: ((presentation: TabPresentationStatus) => void) | undefined;
  function updateStatus(raw: string) {
    status.value = JSON.parse(raw) as BrowserTabStatus;
    reportPresentation?.(tabPresentationStatus(status.value));
    error.value = '';
  }

  // Shadow content inherits live CSS variables, but the separate native toolbar needs explicit theme sync.
  const currentTheme = (): 'light' | 'dark' => (
    document.documentElement.classList.contains('dark') ? 'dark' : context.theme
  );

  async function report(
    anchor: Anchor,
    key: NonNullable<ReturnType<typeof scope>>,
    theme = currentTheme(),
  ) {
    const result = await bridge.call(
      'sidecar.syncAnchor',
      JSON.stringify({ ...key, anchor, theme }),
    );
    const active = scope();
    if (
      !disposed
      && active
      && key.instance_id === active.instance_id
      && key.session_id === active.session_id
    ) {
      updateStatus(result);
    }
  }

  async function sample(force = false) {
    const key = scope();
    if (!key || disposed) return;
    const anchor: Anchor = context.visible
      ? (await hostRuntime.sampleTabAnchor?.()) ?? { state: 'unavailable' }
      : HIDDEN;
    const active = scope();
    if (
      disposed
      || !active
      || key.instance_id !== active.instance_id
      || key.session_id !== active.session_id
    ) {
      return;
    }
    const currentAnchor = context.visible ? anchor : HIDDEN;
    const theme = currentTheme();
    const wire = JSON.stringify([key, anchorLayout(currentAnchor), theme]);
    const now = performance.now();
    if (
      force
      || error.value
      || wire !== lastWire
      || (currentAnchor.state !== 'hidden' && now - lastSent > 400)
    ) {
      await report(currentAnchor, key, theme);
      if (disposed) return;
      lastWire = wire;
      lastSent = now;
    }
  }

  function schedule(delay: number) {
    if (disposed) return;
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      if (disposed || inFlight || presentationTask) return;
      inFlight = sample()
        .catch((cause) => {
          if (!disposed && !isDisposedBridgeError(cause)) {
            error.value = `无法同步浏览器窗口：${String(cause)}`;
          }
        })
        .finally(() => {
          inFlight = undefined;
          schedule(context.visible ? (error.value ? 600 : 35) : 350);
        });
    }, delay);
  }

  async function setPresentation(presentation: TabPresentation) {
    const key = scope();
    const isCurrent = () => {
      const active = scope();
      return (
        !disposed
        && context.visible
        && Boolean(
          key
          && active
          && key.instance_id === active.instance_id
          && key.session_id === active.session_id,
        )
      );
    };
    if (!key || !isCurrent()) throw new Error('标签页不再可见');
    await inFlight;
    if (!isCurrent()) throw new Error('标签页不再可见');
    // Refresh the anchor before either action; the first click can precede initial sampling.
    await sample(true);
    if (!isCurrent()) throw new Error('标签页不再可见');
    const result = await bridge.call(
      'sidecar.setPresentation',
      JSON.stringify({ ...key, presentation }),
    );
    if (isCurrent()) updateStatus(result);
  }

  const ensurePresentationRegistered = () => {
    if (reportPresentation || !scope()) return;
    reportPresentation = hostRuntime.registerTabPresentation?.((presentation) => {
      presentationTask ??= setPresentation(presentation).finally(() => {
        presentationTask = undefined;
        schedule(0);
      });
      return presentationTask;
    });
  };
  ensurePresentationRegistered();

  stopContext = hostRuntime.onContextChange((raw) => {
    context = readHostContext(raw);
    ensurePresentationRegistered();
    schedule(0);
  });

  hostRuntime.registerBeforeClose(async () => {
    const key = scope();
    disposed = true;
    stopContext?.();
    stopContext = null;
    window.clearTimeout(timer);
    await inFlight;
    await presentationTask?.catch(() => {});
    if (key) await report(HIDDEN, key).catch(() => {});
  });
});

onBeforeUnmount(() => {
  disposeView?.();
  disposeView = null;
});
</script>

<template>
  <div class="browser-anchor">
    <section v-if="message" class="browser-proxy">
      <p role="status">{{ message }}</p>
    </section>
  </div>
</template>

<style scoped>
:global(#app) {
  display: block;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.browser-anchor {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.browser-proxy {
  display: grid;
  place-content: center;
  justify-items: center;
  min-height: 120px;
  padding: 12px;
  color: hsl(var(--foreground, 222.2 47.4% 11.2%));
}
</style>
