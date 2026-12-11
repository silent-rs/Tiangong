<template>
  <button
    type="button"
    class="screenshot-btn"
    :class="{ 'is-error': Boolean(lastError) }"
    :disabled="capturing || !ready"
    :aria-busy="capturing"
    :title="buttonTitle"
    :aria-label="buttonTitle"
    @click="onCapture"
  >
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      :class="{ spinning: capturing }"
    >
      <path d="M14.5 4 16 7h3a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h3l1.5-3z" />
      <circle cx="12" cy="13" r="3" />
    </svg>
  </button>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue';
import { createVueGuestComposables } from 'stars-ui/adapters/vue';

interface CaptureResponse {
  cancelled?: boolean;
  source?: string;
  original_name?: string;
}

const { useStars } = createVueGuestComposables({ ref, onMounted, onUnmounted });
const { stars, ready, error: bridgeError } = useStars();

const capturing = ref(false);
const lastError = ref<string | null>(null);
let errorTimer: ReturnType<typeof setTimeout> | null = null;

const buttonTitle = computed(() => {
  if (capturing.value) return '正在截图…';
  if (lastError.value) return `截图失败：${lastError.value}`;
  if (bridgeError.value) return `繁星连接失败：${bridgeError.value.message}`;
  return '截图并添加为附件';
});

function showFailure(message: string) {
  lastError.value = message;
  if (errorTimer) clearTimeout(errorTimer);
  errorTimer = setTimeout(() => {
    lastError.value = null;
  }, 4000);

  if (stars.value) {
    void stars.value
      .execute('host.notify', {
        type: 'error',
        title: '截图失败',
        message,
      })
      .catch(() => {});
    void stars.value.emit('screenshot-input.error', { message }).catch(() => {});
  }
}

async function onCapture() {
  if (capturing.value || !ready.value || !stars.value) return;
  capturing.value = true;
  lastError.value = null;
  try {
    const result = await stars.value.call<CaptureResponse>('sidecar.capture', {});
    if (!result || result.cancelled || !result.source) return;
    if (!result.source.startsWith('data:image/png;base64,')) {
      throw new Error('截图返回的不是有效的 PNG 数据');
    }
    await stars.value.call('session.input.addAttachment', {
      source: result.source,
      original_name: result.original_name || 'screenshot.png',
      mime_type: 'image/png',
    });
    void stars.value
      .emit('screenshot-input.captured', {
        original_name: result.original_name || 'screenshot.png',
      })
      .catch(() => {});
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    showFailure(message);
  } finally {
    capturing.value = false;
  }
}

onUnmounted(() => {
  if (errorTimer) {
    clearTimeout(errorTimer);
    errorTimer = null;
  }
});
</script>

<style scoped>
.screenshot-btn {
  display: inline-flex;
  box-sizing: border-box;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  padding: 0;
  border: 0;
  border-radius: calc(var(--host-radius, 0.5rem) - 2px);
  background: transparent;
  color: hsl(var(--host-muted-foreground, 215.4 16.3% 46.9%));
  cursor: pointer;
  transition: color 150ms ease, background-color 150ms ease, opacity 150ms ease, box-shadow 150ms ease;
}

.screenshot-btn:hover:not(:disabled) {
  color: hsl(var(--host-foreground, 222.2 84% 4.9%));
  background: hsl(var(--host-accent, 210 40% 96.1%));
}

.screenshot-btn:focus-visible {
  outline: none;
  box-shadow: inset 0 0 0 2px hsl(var(--host-ring, 221.2 83.2% 53.3%));
}

.screenshot-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.screenshot-btn[aria-busy='true'] {
  cursor: wait;
}

.screenshot-btn svg {
  width: 16px;
  height: 16px;
  flex: 0 0 auto;
}

.screenshot-btn.is-error {
  color: hsl(var(--host-destructive, 0 84.2% 60.2%));
  box-shadow: inset 0 0 0 1px hsl(var(--host-destructive, 0 84.2% 60.2%) / 0.6);
}

.spinning {
  animation: capture-pulse 1.1s ease-in-out infinite;
}

@keyframes capture-pulse {
  0%,
  100% {
    opacity: 1;
    transform: scale(1);
  }
  50% {
    opacity: 0.45;
    transform: scale(0.92);
  }
}
</style>
