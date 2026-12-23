import {
  Stars,
  type StarsHost,
  type StarMount,
  type InteractionResponseEvent,
  type StarFault,
  type StarsEngine,
} from 'stars-ui';
import { createContext } from 'react';
import { mountComposer } from './sharedComponents';
import { createStarsContributions } from './starsContributions';
import { collectHostTokens } from '@/components/pluginHostContext';
import { createTiangongBridgeAdapter } from './tiangongBridgeAdapter';
import { createTiangongHostState } from './tiangongHostState';
import { isWebHost } from '@/api/host';

export type StarsWindow = 'main' | 'config' | 'popout';
export interface TiangongRuntime {
  host: StarsHost;
  engine: StarsEngine;
  hostState: ReturnType<typeof createTiangongHostState>;
  mount(spec: StarMount, localAnchor?: HTMLElement): () => void;
  dispose(): void;
}

// undefined 表示 Host 尚在启动；null 表示没有 Host，使用旧容器。
export const StarsRuntimeContext = createContext<TiangongRuntime | null | undefined>(null);

/**
 * 根部集中维护的语义目标映射表（无需在 MainApp / StatusPanel / MessageInput 中埋 `<star-anchor>`）。
 * 插件既可按语义名挂载，也可直接指定 `selector` 靶向任意非受保护 DOM 节点。
 */
export const TIANGONG_TARGET_ALIASES: Record<string, string> = {
  'app.titlebar': 'header',
  'app.titlebar.right': 'header > div.ml-auto',
  'workbench.body': '[data-workbench-body]',
  'workbench.main': '[data-workbench-body] > main',
  'workbench.sidebar': '[data-sidebar="sidebar"]',
  'chat.composer': 'main textarea',
  'chat.composer.container': '[data-chat-composer]',
  'chat.composer.actions': 'button[title="添加图片、音视频或文件"]',
  'session.input-action': 'button[title="添加图片、音视频或文件"]',
  'settings.agent': '[data-settings-agent]',
};

/** 受保护安全区选择器黑名单：插件/A2UI 绝不可篡改设置页、插件管理弹窗或权限确认框。 */
export const TIANGONG_PROTECTED_SELECTORS = [
  '[data-star-protected]',
  '[role="dialog"]',
  '[role="alertdialog"]',
] as const;

export interface TiangongStarsDebugHandle {
  runtime: TiangongRuntime;
  engine: StarsEngine;
  inspect: () => ReturnType<StarsHost['inspect']>;
  setSafeMode: (enabled: boolean) => void;
  listInteractions: () => InteractionResponseEvent[];
}

declare global {
  interface Window {
    __TIANGONG_STARS__?: TiangongStarsDebugHandle;
  }
}

const interactionLog: InteractionResponseEvent[] = [];
const interactionListeners = new Set<() => void>();
const composerBlockers = new Set<string>();
const composerBlockedListeners = new Set<() => void>();

export function getInteractionLog(): InteractionResponseEvent[] {
  return [...interactionLog];
}

export function subscribeInteractionLog(listener: () => void): () => void {
  interactionListeners.add(listener);
  return () => interactionListeners.delete(listener);
}

export function isStarsComposerBlocked(): boolean {
  return composerBlockers.size > 0;
}

export function subscribeStarsComposerBlocked(listener: () => void): () => void {
  composerBlockedListeners.add(listener);
  return () => composerBlockedListeners.delete(listener);
}

function notifyComposerBlocked() {
  for (const listener of composerBlockedListeners) {
    try {
      listener();
    } catch {
      // ignore
    }
  }
}

function setComposerBlocker(mountId: string, blocked: boolean) {
  const prev = composerBlockers.size > 0;
  if (blocked) composerBlockers.add(mountId);
  else composerBlockers.delete(mountId);
  if ((composerBlockers.size > 0) !== prev) {
    notifyComposerBlocked();
  }
}

function clearAllComposerBlockers() {
  if (composerBlockers.size === 0) return;
  composerBlockers.clear();
  notifyComposerBlocked();
}

/** 温和向当前可见的聊天输入框插入文本（排除繁星内部兜底输入框，兼容 React 受控 textarea）。 */
export function insertTextIntoComposer(text: string, root: ParentNode = document): boolean {
  if (typeof document === 'undefined' || !text) return false;
  const textarea = [...root.querySelectorAll<HTMLTextAreaElement>('main textarea')].find(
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

/** 仅在已连接的窗口根上附着，不创建全局默认引擎。 */
export async function attachTiangongStars(
  root: HTMLElement,
  role: StarsWindow,
  signal?: AbortSignal,
): Promise<TiangongRuntime> {
  const contributions = createStarsContributions();
  const localSlots = new WeakMap<HTMLElement, string>();
  const hostState = createTiangongHostState(contributions.pluginId);
  const host = await Stars.attach(root, {
    name: `tiangong-${role}`,
    signal,
    rootAnchor: 'app.root',
    components: { 'chat.composer': mountComposer },
    targetAliases: TIANGONG_TARGET_ALIASES,
    protectedSelectors: TIANGONG_PROTECTED_SELECTORS,
    // 只认 React 交给宿主的实际节点，HTML Meta、同名锚点和 DOM 属性不能自行授权。
    protectedSlotMountId(element) {
      if (element.closest('[data-star-protected], [role="alertdialog"]')) return undefined;
      return localSlots.get(element);
    },
    getTheme: () =>
      typeof document !== 'undefined' && document.documentElement.classList.contains('dark')
        ? 'dark'
        : 'light',
    collectTokens: () => (typeof document !== 'undefined' ? collectHostTokens() : {}),
    bridge: createTiangongBridgeAdapter(hostState, contributions.pluginId),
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
        insertTextIntoComposer(text, root);
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('tiangong:stars-interaction', { detail: event }));
      }
    },
    onFault: (fault: StarFault) => {
      console.warn(`[tiangong:stars] 模块故障回退 ${fault.mountId} (${fault.code}): ${fault.message}`);
    },
  });

  if (host.disposed || signal?.aborted) throw new Error('attach-aborted');
  let disposed = false;
  const runtime: TiangongRuntime = {
    host,
    engine: host.engine,
    hostState,
    mount(spec, localAnchor) {
      const releaseWithCleanup = (release: () => void) => () => {
        setComposerBlocker(spec.id, false);
        release();
      };
      if (!localAnchor) return releaseWithCleanup(contributions.mount(host, spec));
      localSlots.set(localAnchor, spec.id);
      try {
        const release = contributions.mount(host, spec);
        return releaseWithCleanup(() => {
          localSlots.delete(localAnchor);
          release();
        });
      } catch (error) {
        localSlots.delete(localAnchor);
        throw error;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopBlockerGuard();
      clearAllComposerBlockers();
      signal?.removeEventListener('abort', runtime.dispose);
      hostState.dispose();
      host.dispose();
      contributions.clear();
      if (window.__TIANGONG_STARS__?.runtime === runtime) delete window.__TIANGONG_STARS__;
    },
  };
  const stopBlockerGuard = host.engine.subscribe(() => {
    if (composerBlockers.size === 0) return;
    if (host.engine.isSafeMode()) {
      clearAllComposerBlockers();
      return;
    }
    const prev = composerBlockers.size > 0;
    for (const id of [...composerBlockers]) {
      if (!host.engine.getMount(id) || host.engine.getFault(id)) {
        composerBlockers.delete(id);
      }
    }
    if ((composerBlockers.size > 0) !== prev) {
      notifyComposerBlocked();
    }
  });
  try {
    hostState.attach(host.engine);
    registerCommands(runtime, root);
    signal?.addEventListener('abort', runtime.dispose, { once: true });
    window.__TIANGONG_STARS__ = {
      runtime, engine: host.engine,
      inspect: () => host.inspect(),
      setSafeMode: enabled => host.engine.setSafeMode(enabled),
      listInteractions: getInteractionLog,
    };
    return runtime;
  } catch (error) {
    runtime.dispose();
    throw error;
  }
}

function registerCommands(runtime: TiangongRuntime, root: HTMLElement) {
  // 注册首批宿主工作台命令（供繁星插件经 CommandBus 1 对 1 安全调用）
  runtime.engine.commands.registerHost(
    'host.theme.toggle',
    () => ({ theme: toggleTiangongTheme() }),
    { title: '切换明暗主题', description: '在深色与浅色主题之间即时切换' },
  );
  runtime.engine.commands.registerHost(
    'host.stars.inspect',
    () => {
      // 诊断命令对普通插件开放，其他 Slot 的 scopeId 可能是真实会话 ID。
      const snapshot = runtime.host.inspect();
      return { ...snapshot, liveAnchors: snapshot.liveAnchors.map(({ anchor }) => ({ anchor })) };
    },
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
      return { inserted: insertTextIntoComposer(text, root) };
    },
    { title: '写入聊天草稿', description: '向当前会话输入框追加文本内容' },
  );
  runtime.engine.commands.registerHost(
    'host.composer.setBlocked',
    (args, caller) => {
      const blocked = Boolean(
        args && typeof args === 'object' && (args as { blocked?: unknown }).blocked,
      );
      if (blocked && (runtime.engine.isSafeMode() || !runtime.engine.getMount(caller.mountId))) {
        return { blocked: isStarsComposerBlocked() };
      }
      setComposerBlocker(caller.mountId, blocked);
      return { blocked: isStarsComposerBlocked() };
    },
    { title: '切换输入区锁定态', description: '交互插件展示时锁定底层输入区并抑制输入覆盖层' },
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
  runtime.engine.commands.registerHost(
    'host.openExternal',
    async (args) => {
      const rawUrl =
        typeof args === 'string'
          ? args
          : args && typeof args === 'object' && typeof (args as { url?: unknown }).url === 'string'
            ? (args as { url: string }).url
            : '';
      const trimmed = rawUrl.trim();
      let parsed: URL;
      try {
        parsed = new URL(trimmed);
      } catch {
        throw new Error('无效的外部链接地址');
      }
      if (parsed.protocol !== 'https:') {
        throw new Error('仅允许在系统浏览器打开 HTTPS 链接');
      }
      if (isWebHost()) {
        window.open(parsed.toString(), '_blank', 'noopener,noreferrer');
      } else {
        const { open } = await import('@tauri-apps/plugin-shell');
        await open(parsed.toString());
      }
      return { opened: true };
    },
    { title: '打开外部链接', description: '在系统浏览器中安全打开受限 HTTPS 链接' },
  );

}

/** 只读诊断：绝不在渲染或查询期间隐式启动。 */
export function getTiangongStarsRuntime(): TiangongRuntime {
  const runtime = window.__TIANGONG_STARS__?.runtime;
  if (!runtime || runtime.host.disposed) throw new Error('Stars Host 尚未就绪');
  return runtime;
}

export function resetTiangongStarsRuntimeForTests(): void {
  window.__TIANGONG_STARS__?.runtime.dispose();
  interactionLog.length = 0;
  interactionListeners.clear();
  clearAllComposerBlockers();
  composerBlockedListeners.clear();
}
