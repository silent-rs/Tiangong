import { useEffect, useState, type DetailedHTMLProps, type HTMLAttributes, type ReactNode } from 'react';
import { api } from '@/api/tauri';
import { useOptionalToast } from '@/components/Toast';
import { useResolvedTheme } from '@/hooks/useTheme';
import { getTiangongStarsRuntime } from './tiangongStars';
import starsIconUrl from './stars-icon.png';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace JSX {
    interface IntrinsicElements {
      'star-anchor': DetailedHTMLProps<HTMLAttributes<HTMLElement>, HTMLElement> & {
        name?: string;
        engine?: string;
        scope?: string;
        'scope-id'?: string;
        inline?: boolean;
      };
    }
  }
}

/**
 * 轻量主题同步钩子：供独立插件弹窗（PluginPopout）等副窗口使用，保持主题一致。
 */
export function useTiangongStarsThemeSync() {
  const theme = useResolvedTheme();
  useEffect(() => {
    const { engine } = getTiangongStarsRuntime();
    engine.setTheme(theme);
  }, [theme]);
}

/**
 * 天工根部繁星（Stars）单一接入层（仅挂在 App.tsx 根部，业务组件零 `<star-anchor>` 埋点）：
 * 1. 将天工现有 React 界面包裹在 `<star-anchor name="app.root">` 中作为默认兜底层（绞杀者模式）；
 * 2. 同步宿主主题与 Token 至繁星引擎，并桥接后端 Tauri `plugins_changed` 事件至全局热刷新；
 * 3. 绑定安全模式快捷键（`Cmd/Ctrl+Shift+Alt+R`），开启时在受保护安全区内显示一键恢复横幅。
 */
export function TiangongStarsRoot({ children }: { children?: ReactNode }) {
  useTiangongStarsThemeSync();

  const runtime = getTiangongStarsRuntime();
  const [safeMode, setSafeMode] = useState(() => runtime.engine.isSafeMode());
  const toast = useOptionalToast();

  useEffect(() => {
    if (!toast) return;
    const onNotify = (event: Event) => {
      const detail = (
        event as CustomEvent<{
          type?: 'success' | 'error' | 'warning' | 'info';
          title?: string;
          message?: string;
        }>
      ).detail;
      if (!detail?.title) return;
      if (detail.type === 'success') toast.showSuccess(detail.title, detail.message);
      else if (detail.type === 'error') toast.showError(detail.title, detail.message);
      else if (detail.type === 'warning') toast.showWarning(detail.title, detail.message);
      else toast.showInfo(detail.title, detail.message);
    };
    window.addEventListener('tiangong:stars-notify', onNotify);
    return () => window.removeEventListener('tiangong:stars-notify', onNotify);
  }, [toast]);

  useEffect(() => {
    const { engine } = getTiangongStarsRuntime();
    setSafeMode(engine.isSafeMode());
    const stopEngine = engine.subscribe(() => setSafeMode(engine.isSafeMode()));

    // 统一桥接 Tauri 后端 plugins_changed → 前端全量热刷新事件
    let disposed = false;
    let stopPluginsChanged: (() => void) | null = null;
    if (typeof api.onPluginsChanged === 'function') {
      void Promise.resolve(
        api.onPluginsChanged(() => {
          if (disposed) return;
          window.dispatchEvent(new CustomEvent('tiangong:plugin-changed', { detail: {} }));
        }),
      )
        .then((unlisten) => {
          if (disposed) unlisten?.();
          else stopPluginsChanged = unlisten ?? null;
        })
        .catch(() => {});
    }

    // 全局安全模式快捷键（Cmd/Ctrl + Shift + Alt + R）
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || !event.altKey) return;
      if (event.key.toLowerCase() === 'r') {
        event.preventDefault();
        engine.setSafeMode(!engine.isSafeMode());
      }
    };
    window.addEventListener('keydown', onKeyDown);

    return () => {
      disposed = true;
      stopEngine();
      stopPluginsChanged?.();
      window.removeEventListener('keydown', onKeyDown);
    };
  }, []);

  return (
    <>
      {/* 天工现有 React 界面直接作为繁星根锚点 app.root 的默认兜底层（Strangler Fig 模式） */}
      <star-anchor name="app.root" style={{ display: 'contents' }}>
        {children}
      </star-anchor>

      {/* 安全模式逃生横幅（受保护安全区，绝不可被插件隐藏或篡改） */}
      {safeMode && (
        <div
          data-star-protected="true"
          role="status"
          className="fixed inset-x-0 top-0 z-[130] flex items-center justify-between gap-3 border-b border-amber-500/40 bg-amber-500/15 px-4 py-1.5 text-xs text-foreground backdrop-blur-md"
        >
          <div className="flex items-center gap-2 font-medium">
            <img src={starsIconUrl} alt="繁星" className="h-4 w-4 rounded-sm" />
            <span>繁星安全模式已开启：全部动态界面改造、换肤与插件命令已旁路还原</span>
          </div>
          <button
            type="button"
            onClick={() => runtime.engine.setSafeMode(false)}
            className="rounded-md border border-amber-500/50 bg-background/80 px-2.5 py-0.5 text-xs font-medium hover:bg-background"
          >
            退出安全模式
          </button>
        </div>
      )}
    </>
  );
}
