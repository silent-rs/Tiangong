import { useEffect, useState, type DetailedHTMLProps, type HTMLAttributes, type ReactNode } from 'react';
import { api } from '@/api/tauri';
import { useOptionalToast } from '@/components/Toast';
import { useResolvedTheme } from '@/hooks/useTheme';
import { getTiangongStarsRuntime } from './tiangongStars';
import {
  buildStarsMountSpec,
  hasExternalStarsTarget,
  parseStarsPluginMeta,
} from './StarsSlotView';
import starsIconUrl from './stars-icon.png';

/**
 * 根部无埋点全局繁星插件入口 Slot（复用既有内置 Slot `global.command`，无旧 React 宿主重复渲染）。
 * 凡在此入口下返回含 `<meta name="stars-ui" data-stars-anchor|data-stars-selector=...>` 的插件，
 * 均由根部 `DomTargetManager` 直接投射到天工 UI 任意非受保护位置。
 */
const GLOBAL_STARS_ENTRY_SLOT = 'global.command';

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
    const mountedGlobalIds = new Set<string>();
    let syncQueue = Promise.resolve();

    const syncGlobalStarsPlugins = () => {
      if (
        typeof api.listSlotContributions !== 'function' ||
        typeof api.pluginOpenEntry !== 'function'
      ) {
        return;
      }
      syncQueue = syncQueue
        .then(async () => {
          if (disposed) return;
          const contributions = await api.listSlotContributions(GLOBAL_STARS_ENTRY_SLOT);
          if (disposed) return;

          const desiredIds = new Set<string>();
          const mounts = await Promise.all(
            contributions.map(async (item) => {
              if (item.sandbox === 'native' || item.sandbox === 'webview') return null;
              try {
                const html = await api.pluginOpenEntry(item.plugin_id, item.contribution_id);
                const meta = parseStarsPluginMeta(html);
                if (!meta || !hasExternalStarsTarget(meta)) return null;
                const mountId = `global:${item.plugin_id}:${item.contribution_id}`;
                desiredIds.add(mountId);
                return buildStarsMountSpec({
                  mountId,
                  pluginId: item.plugin_id,
                  contributionId: item.contribution_id,
                  sandbox: item.sandbox,
                  html,
                  meta,
                  fallbackAnchor: `custom.${item.plugin_id}.${item.contribution_id}`,
                  defaultAutoSize: 'both',
                  title: item.title,
                });
              } catch (error) {
                console.warn(
                  `[tiangong:stars] 加载全局繁星插件 ${item.plugin_id}:${item.contribution_id} 失败`,
                  error,
                );
                return null;
              }
            }),
          );

          if (disposed) return;

          for (const oldId of [...mountedGlobalIds]) {
            if (!desiredIds.has(oldId)) {
              engine.unmount(oldId);
              mountedGlobalIds.delete(oldId);
            }
          }
          for (const spec of mounts) {
            if (!spec) continue;
            engine.mount(spec);
            mountedGlobalIds.add(spec.id);
          }
        })
        .catch((error) => {
          if (!disposed) {
            console.warn('[tiangong:stars] 同步全局繁星插件失败', error);
          }
        });
    };

    syncGlobalStarsPlugins();
    const onPluginChanged = () => syncGlobalStarsPlugins();
    window.addEventListener('tiangong:plugin-changed', onPluginChanged);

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
      window.removeEventListener('tiangong:plugin-changed', onPluginChanged);
      window.removeEventListener('keydown', onKeyDown);
      for (const id of [...mountedGlobalIds]) {
        engine.unmount(id);
      }
      mountedGlobalIds.clear();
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
