import { useState, useEffect, useSyncExternalStore } from 'react';
import { invoke, isDesktopHost, listen } from '@/api/host';

export type Theme = 'light' | 'dark' | 'system';

const THEME_STORAGE_KEY = 'tiangong-theme';
const LOCAL_THEME_EVENT = 'tiangong:theme-local';
const POPOUT_THEME_EVENT = 'plugin_popout_theme';

function parseTheme(raw: unknown): Theme | null {
  return raw === 'light' || raw === 'dark' || raw === 'system' ? raw : null;
}

function hasTauriRuntime(): boolean {
  return typeof window !== 'undefined' && isDesktopHost() && '__TAURI_INTERNALS__' in window;
}

function getSystemTheme(): 'light' | 'dark' {
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme(theme: Theme) {
  const resolved = theme === 'system' ? getSystemTheme() : theme;
  document.documentElement.classList.toggle('dark', resolved === 'dark');
}

// 共享的 resolvedTheme 订阅，基于 DOM class 变化
function subscribeTheme(callback: () => void) {
  const observer = new MutationObserver(callback);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class'],
  });
  return () => observer.disconnect();
}

function getThemeSnapshot(): 'light' | 'dark' {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

export function useResolvedTheme(): 'light' | 'dark' {
  return useSyncExternalStore(subscribeTheme, getThemeSnapshot, () => 'dark');
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(() => {
    const stored = parseTheme(localStorage.getItem(THEME_STORAGE_KEY));
    return stored || 'dark';
  });

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  // 监听系统主题变化
  useEffect(() => {
    if (theme !== 'system') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handler = () => applyTheme('system');
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, [theme]);

  // 同窗多组件同步 + 跨窗 storage / Tauri 主题广播同步
  useEffect(() => {
    const onLocal = (event: Event) => {
      const next = parseTheme((event as CustomEvent<Theme>).detail);
      if (next) setThemeState(next);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      const next = parseTheme(event.newValue);
      if (next) setThemeState(next);
    };
    window.addEventListener(LOCAL_THEME_EVENT, onLocal);
    window.addEventListener('storage', onStorage);

    let disposed = false;
    let stopTauri: (() => void) | null = null;
    if (hasTauriRuntime()) {
      void listen<Theme>(POPOUT_THEME_EVENT, (event) => {
        const next = parseTheme(event.payload);
        if (next) setThemeState(next);
      })
        .then((unlisten) => {
          if (disposed) unlisten();
          else stopTauri = unlisten;
        })
        .catch(() => {});
    }
    return () => {
      disposed = true;
      window.removeEventListener(LOCAL_THEME_EVENT, onLocal);
      window.removeEventListener('storage', onStorage);
      stopTauri?.();
    };
  }, []);

  const setTheme = (newTheme: Theme) => {
    setThemeState(newTheme);
    localStorage.setItem(THEME_STORAGE_KEY, newTheme);
    window.dispatchEvent(new CustomEvent<Theme>(LOCAL_THEME_EVENT, { detail: newTheme }));
    if (hasTauriRuntime()) {
      void invoke('plugin_popout_sync_theme', { theme: newTheme }).catch(() => {});
    }
  };

  const resolvedTheme = theme === 'system' ? getSystemTheme() : theme;

  return { theme, setTheme, resolvedTheme };
}
