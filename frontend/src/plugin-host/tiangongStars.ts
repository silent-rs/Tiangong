import {
  bootstrapStars,
  type InteractionResponseEvent,
  type StarFault,
  type StarsEngine,
  type StarsRuntime,
} from 'stars-ui';
import { collectHostTokens } from '@/components/pluginHostContext';
import { createTiangongBridgeAdapter } from './tiangongBridgeAdapter';
import { createTiangongHostState } from './tiangongHostState';

type TiangongRuntime = StarsRuntime & { hostState: ReturnType<typeof createTiangongHostState> };

/**
 * 根部集中维护的语义目标映射表（无需在 MainApp / StatusPanel / MessageInput 中埋 `<star-anchor>`）。
 * 插件既可按语义名挂载，也可直接指定 `selector` 靶向任意非受保护 DOM 节点。
 */
export const TIANGONG_TARGET_ALIASES: Record<string, string> = {
  'app.titlebar': 'header',
  'app.titlebar.right': 'header > div.ml-auto',
  'workbench.body': '[data-central-body]',
  'workbench.main': '[data-central-body] > main',
  'workbench.sidebar': '[data-sidebar="sidebar"]',
  'chat.composer': 'main textarea',
  'chat.composer.actions': 'button[title="添加图片、音视频或文件"]',
  'session.input-action': 'button[title="添加图片、音视频或文件"]',
};

/** 受保护安全区选择器黑名单：插件/A2UI 绝不可篡改设置页、插件管理弹窗或权限确认框。 */
export const TIANGONG_PROTECTED_SELECTORS = [
  '[data-star-protected]',
  '[role="dialog"]',
  '[role="alertdialog"]',
] as const;

export interface TiangongStarsDebugHandle {
  runtime: StarsRuntime;
  engine: StarsEngine;
  inspect: () => ReturnType<StarsEngine['inspect']>;
  setSafeMode: (enabled: boolean) => void;
  listInteractions: () => InteractionResponseEvent[];
}

declare global {
  interface Window {
    __TIANGONG_STARS__?: TiangongStarsDebugHandle;
  }
}

let singletonRuntime: TiangongRuntime | null = null;
const interactionLog: InteractionResponseEvent[] = [];
const interactionListeners = new Set<() => void>();

export function getInteractionLog(): InteractionResponseEvent[] {
  return [...interactionLog];
}

export function subscribeInteractionLog(listener: () => void): () => void {
  interactionListeners.add(listener);
  return () => interactionListeners.delete(listener);
}

/** 温和向当前可见的聊天输入框插入文本（排除繁星内部兜底输入框，兼容 React 受控 textarea）。 */
export function insertTextIntoComposer(text: string): boolean {
  if (typeof document === 'undefined' || !text) return false;
  const textarea = [...document.querySelectorAll<HTMLTextAreaElement>('main textarea')].find(
    (el) => !el.closest('[data-stars-internal], star-mount-proxy'),
  );
  if (!textarea) return false;
  const nativeSetter = Object.getOwnPropertyDescriptor(
    window.HTMLTextAreaElement.prototype,
    'value',
  )?.set;
  const nextValue = textarea.value ? `${textarea.value}\n${text}` : text;
  if (nativeSetter) {
    nativeSetter.call(textarea, nextValue);
  } else {
    textarea.value = nextValue;
  }
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  textarea.focus();
  return true;
}

/** 切换天工当前主题（复用 useTheme 的 tiangong:theme-local 同窗同步机制）。 */
export function toggleTiangongTheme(): 'light' | 'dark' {
  const isDark = document.documentElement.classList.contains('dark');
  const next: 'light' | 'dark' = isDark ? 'light' : 'dark';
  try {
    localStorage.setItem('tiangong-theme', next);
  } catch {
    // ignore storage errors
  }
  document.documentElement.classList.toggle('dark', next === 'dark');
  window.dispatchEvent(new CustomEvent('tiangong:theme-local', { detail: next }));
  return next;
}

/**
 * 获取天工全局唯一繁星运行时（懒初始化，零业务组件侵入）。
 */
export function getTiangongStarsRuntime(): TiangongRuntime {
  if (singletonRuntime) return singletonRuntime;

  const hostState = createTiangongHostState();
  const stars = bootstrapStars({
    rootAnchor: 'app.root',
    targetAliases: TIANGONG_TARGET_ALIASES,
    protectedSelectors: TIANGONG_PROTECTED_SELECTORS,
    getTheme: () =>
      typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
        ? 'dark'
        : 'light',
    collectTokens: () => (typeof document !== 'undefined' ? collectHostTokens() : {}),
    bridge: { ...createTiangongBridgeAdapter(), subscribeState: hostState.subscribeState },
    onInteraction: (event: InteractionResponseEvent) => {
      interactionLog.unshift(event);
      if (interactionLog.length > 30) interactionLog.pop();
      for (const listener of interactionListeners) {
        try {
          listener();
        } catch {
          // ignore
        }
      }
      if (event.status === 'responded' && event.data !== undefined) {
        const text =
          typeof event.data === 'string'
            ? event.data
            : typeof (event.data as { summary?: unknown }).summary === 'string'
              ? String((event.data as { summary: string }).summary)
              : typeof (event.data as { text?: unknown }).text === 'string'
                ? String((event.data as { text: string }).text)
                : JSON.stringify(event.data);
        insertTextIntoComposer(text);
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('tiangong:stars-interaction', { detail: event }));
      }
    },
    onFault: (fault: StarFault) => {
      console.warn(`[tiangong:stars] 模块故障回退 ${fault.mountId} (${fault.code}): ${fault.message}`);
    },
  });

  hostState.attach(stars.engine);
  const runtime: TiangongRuntime = {
    ...stars,
    hostState,
    dispose() {
      hostState.dispose();
      stars.dispose();
    },
  };

  // 注册首批宿主工作台命令（供繁星插件经 CommandBus 1 对 1 安全调用）
  runtime.engine.commands.registerHost(
    'host.theme.toggle',
    () => ({ theme: toggleTiangongTheme() }),
    { title: '切换明暗主题', description: '在深色与浅色主题之间即时切换' },
  );
  runtime.engine.commands.registerHost(
    'host.stars.inspect',
    () => runtime.engine.inspect(),
    { title: '读取繁星诊断快照', description: '返回在线插件、挂载、命令与故障列表' },
  );
  runtime.engine.commands.registerHost(
    'host.stars.safeMode',
    (args) => {
      const enabled =
        args && typeof args === 'object' && typeof (args as { enabled?: unknown }).enabled === 'boolean'
          ? (args as { enabled: boolean }).enabled
          : !runtime.engine.isSafeMode();
      runtime.engine.setSafeMode(enabled);
      return { safeMode: runtime.engine.isSafeMode() };
    },
    { title: '切换繁星安全模式', description: '一键旁路或恢复所有繁星界面改造' },
  );
  runtime.engine.commands.registerHost(
    'host.composer.insertText',
    (args) => {
      const text =
        typeof args === 'string'
          ? args
          : args && typeof args === 'object' && typeof (args as { text?: unknown }).text === 'string'
            ? (args as { text: string }).text
            : '';
      return { inserted: insertTextIntoComposer(text) };
    },
    { title: '写入聊天草稿', description: '向当前会话输入框追加文本内容' },
  );
  runtime.engine.commands.registerHost(
    'host.notify',
    (args) => {
      const payload =
        args && typeof args === 'object' ? (args as Record<string, unknown>) : {};
      const type =
        payload.type === 'success' ||
        payload.type === 'error' ||
        payload.type === 'warning' ||
        payload.type === 'info'
          ? payload.type
          : 'info';
      const title =
        typeof payload.title === 'string' && payload.title.trim()
          ? payload.title.trim()
          : '插件通知';
      const message =
        typeof payload.message === 'string' && payload.message.trim()
          ? payload.message.trim()
          : undefined;
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('tiangong:stars-notify', { detail: { type, title, message } }),
        );
      }
      return { shown: true };
    },
    { title: '显示宿主通知', description: '以天工原生 Toast 提示成功、警告或错误信息' },
  );

  singletonRuntime = runtime;

  if (typeof window !== 'undefined') {
    window.__TIANGONG_STARS__ = {
      runtime,
      engine: runtime.engine,
      inspect: () => runtime.engine.inspect(),
      setSafeMode: (enabled: boolean) => runtime.engine.setSafeMode(enabled),
      listInteractions: getInteractionLog,
    };
  }

  return runtime;
}

/** 测试辅助：销毁单例并重置，保证跨用例完全隔离。 */
export function resetTiangongStarsRuntimeForTests(): void {
  if (singletonRuntime) {
    singletonRuntime.dispose();
    singletonRuntime = null;
  }
  interactionLog.length = 0;
  interactionListeners.clear();
  if (typeof window !== 'undefined') {
    delete window.__TIANGONG_STARS__;
  }
}
