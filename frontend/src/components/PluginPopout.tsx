import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Globe, Maximize, Minus, PanelRightClose, Puzzle, X } from 'lucide-react';
import { api, type PluginPopoutContext, type PluginPopoutDragTarget } from '@/api/tauri';
import { useTheme } from '@/hooks/useTheme';
import { useTiangongStarsThemeSync } from '@/plugin-host/TiangongStarsRoot';
import { PluginAppTabContent } from './PluginAppTabContent';
import { runPluginBeforeClose } from './PluginSandbox';
import { describeDragHint, useTabTitleDrag } from './tabPresentation';
import { Button } from './ui/button';

export function PluginPopout({ label }: { label: string }) {
  useTheme();
  useTiangongStarsThemeSync();
  const [context, setContext] = useState<PluginPopoutContext>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dropTarget, setDropTarget] = useState<PluginPopoutDragTarget | null>(null);
  const tabsRef = useRef<HTMLDivElement>(null);
  const isBusy = useRef(false);
  const hasNativeFrameRounding = typeof navigator !== 'undefined' && navigator.platform.includes('Mac');

  useEffect(() => {
    let disposed = false;
    let revision = 0;
    const fail = (cause: unknown) => { if (!disposed) setError(String(cause)); };
    const refresh = async () => {
      const request = ++revision;
      try {
        const snapshot = await api.pluginPopoutContext();
        if (!disposed && request === revision) setContext(snapshot);
      } catch (cause) {
        if (request === revision) fail(cause);
      }
    };
    // Subscribe first so insertions between opening and the initial read are not lost.
    const listener = api.onPluginPopoutChanged(() => { if (!disposed) void refresh(); });
    void listener.then(() => { if (!disposed) void refresh(); }, fail);
    const dragListener = api.onPluginPopoutDragTarget
      ? api.onPluginPopoutDragTarget((target) => {
        if (!disposed) setDropTarget(target.active ? target : null);
      })
      : Promise.resolve(() => {});
    return () => {
      disposed = true;
      void listener.then((stop) => stop(), () => {});
      void dragListener.then((stop) => stop(), () => {});
    };
  }, []);

  useEffect(() => {
    tabsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [context?.active]);

  const activeTab = context?.tabs.find((tab) => tab.key.instance_id === context.active) ?? context?.tabs[0];
  useEffect(() => {
    if (!activeTab) {
      document.title = '天工 App';
      return;
    }
    const count = context?.tabs.length ?? 1;
    document.title = count <= 1
      ? `${activeTab.title} — 天工 App`
      : `${activeTab.title} (+${count - 1}) — 天工 App`;
  }, [activeTab, context?.tabs.length]);

  const run = (request: Promise<void>) => { void request.catch((cause) => setError(String(cause))); };
  const activate = (id: string) => run(api.pluginPopoutActivate(id));
  const { drag, startDrag, shouldSuppressClick } = useTabTitleDrag({
    tablistRef: tabsRef,
    onReorder: (id, index) => {
      if (api.pluginPopoutReorder) run(api.pluginPopoutReorder(id, index));
    },
    onDropOutside: async (id) => {
      if (!api.pluginPopoutDropTab) return;
      setError('');
      await api.pluginPopoutDropTab(id);
    },
    onError: (cause) => setError(String(cause)),
  });
  const dragHint = describeDragHint(drag);

  const keyTabs = (event: KeyboardEvent, index: number) => {
    const buttons = tabsRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    const count = buttons?.length ?? 0;
    if (!context || !buttons || !count) return;
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? count - 1
      : event.key === 'ArrowRight' ? (index + 1) % count
      : event.key === 'ArrowLeft' ? (index + count - 1) % count : -1;
    if (next < 0) return;
    event.preventDefault();
    buttons[next].focus();
    activate(context.tabs[next].key.instance_id);
  };

  const mergeAllToMain = async () => {
    if (isBusy.current) return;
    isBusy.current = true;
    setBusy(true);
    setError('');
    try { await api.pluginPopoutReturn(label); }
    catch (cause) { setError(String(cause)); }
    finally { isBusy.current = false; setBusy(false); }
  };

  const closeTabs = async (id?: string) => {
    if (isBusy.current || !context) return;
    isBusy.current = true;
    setBusy(true);
    setError('');
    const targetIds = id ? [id] : context.tabs.map((tab) => tab.key.instance_id);
    try {
      await Promise.allSettled(targetIds.map((item) => runPluginBeforeClose(item)));
      await api.pluginPopoutClose(label, id);
    } catch (cause) {
      setError(String(cause));
    } finally {
      isBusy.current = false;
      setBusy(false);
    }
  };

  const windowControlButton = 'h-7 w-7 shrink-0 rounded-lg p-0 text-muted-foreground transition-colors hover:bg-background/80 hover:text-foreground';

  return <main
    className={`flex h-dvh min-w-0 flex-col overflow-hidden bg-background text-foreground ${
      hasNativeFrameRounding ? '' : 'rounded-xl border border-border/80 shadow-lg'
    } ${dropTarget?.active ? 'ring-2 ring-inset ring-primary/80' : ''}`}
  >
    <header
      className={`flex h-11 shrink-0 select-none items-center gap-2 border-b border-border/75 pl-2.5 pr-2 backdrop-blur-md transition-colors ${
        dropTarget?.active ? 'bg-primary/10' : 'bg-muted/45'
      }`}
      onMouseDown={(event) => {
        if (event.button === 0 && event.detail === 1 && document.hasFocus()
          && !(event.target as Element).closest('button, [role="tablist"]')) {
          run(api.pluginPopoutWindowAction('drag'));
        }
      }}
      onDoubleClick={(event) => {
        if (!(event.target as Element).closest('button, [role="tablist"]')) {
          run(api.pluginPopoutWindowAction('toggle_maximize'));
        }
      }}
    >
      {context?.tabs.length ? <div ref={tabsRef} role="tablist" aria-label="独立窗口标签页"
        className="flex min-w-0 items-center gap-1 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        {context.tabs.map((tab, index) => {
          const id = tab.key.instance_id;
          const selected = context.active === id;
          const isDragging = drag?.instanceId === id;
          const isReorderTarget = drag && !drag.outsideTabBar && drag.reorderIndex === index;
          const Icon = tab.sandbox === 'webview' ? Globe : Puzzle;
          return <div
            key={id}
            data-drag-tab-id={id}
            className={`group flex h-8 max-w-52 shrink-0 items-center gap-1 rounded-lg border px-1.5 text-xs transition-all duration-150 ${
              selected
                ? 'border-border/80 bg-background font-medium text-foreground shadow-sm'
                : 'border-transparent text-muted-foreground hover:bg-background/60 hover:text-foreground'
            } ${isDragging ? 'opacity-55' : ''} ${isReorderTarget ? 'ring-2 ring-primary/70' : ''}`}
          >
            <button
              type="button"
              role="tab"
              id={`pop-tab-${id}`}
              aria-controls={`pop-panel-${id}`}
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              title={tab.title}
              onPointerDown={(event) => startDrag(event, id, tab.title)}
              onClick={() => { if (!shouldSuppressClick(id)) activate(id); }}
              onKeyDown={(event) => keyTabs(event, index)}
              className="flex min-w-0 flex-1 cursor-grab items-center gap-1.5 rounded-md px-1 py-1 active:cursor-grabbing focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <Icon className="size-3.5 shrink-0 opacity-80" />
              <span className="min-w-0 truncate">{tab.title}</span>
            </button>
            <button
              type="button"
              disabled={busy}
              aria-label={`关闭 ${tab.title}`}
              title={`关闭 ${tab.title}`}
              onPointerDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation();
                void closeTabs(id);
              }}
              className={`flex size-5 shrink-0 items-center justify-center rounded-md text-muted-foreground/80 transition-colors hover:bg-destructive/15 hover:text-destructive ${
                selected ? 'opacity-75 hover:opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100'
              }`}
            >
              <X className="size-3" />
            </button>
          </div>;
        })}
      </div> : <span className="truncate px-2 text-xs text-muted-foreground">插件 App</span>}
      <div className="h-full min-w-6 flex-1" />
      {dropTarget?.active && (
        <span role="status" className="shrink-0 rounded-lg bg-primary px-2.5 py-1 text-xs font-medium text-primary-foreground shadow-sm">
          松手合并{dropTarget.title ? `「${dropTarget.title}」` : ''}到此窗口
        </span>
      )}
      {!dropTarget?.active && dragHint && (
        <span role="status" className="shrink-0 rounded-lg border border-border/60 bg-background/85 px-2.5 py-1 text-xs text-foreground shadow-sm">
          {dragHint}
        </span>
      )}
      <Button
        variant="ghost"
        size="sm"
        className={windowControlButton}
        aria-label="融合回主窗口"
        title="融合回主窗口（将全部标签收回主窗口）"
        disabled={!context || busy}
        onClick={() => void mergeAllToMain()}
      >
        <PanelRightClose className="size-3.5" />
      </Button>
      <div className="ml-0.5 flex shrink-0 items-center gap-0.5 border-l border-border/70 pl-1.5" aria-label="窗口控件">
        <Button variant="ghost" size="sm" className={windowControlButton} aria-label="最小化" title="最小化"
          onClick={() => run(api.pluginPopoutWindowAction('minimize'))}><Minus className="size-3.5" /></Button>
        <Button variant="ghost" size="sm" className={windowControlButton} aria-label="最大化或还原" title="最大化或还原"
          onClick={() => run(api.pluginPopoutWindowAction('toggle_maximize'))}><Maximize className="size-3.5" /></Button>
        <Button variant="ghost" size="sm" className={`${windowControlButton} hover:bg-destructive hover:text-destructive-foreground`}
          aria-label="关闭窗口" title="关闭窗口并关闭全部标签" disabled={!context || busy}
          onClick={() => void closeTabs()}><X className="size-4" /></Button>
      </div>
    </header>
    {error && <p role="alert" className="shrink-0 border-b border-destructive/20 bg-destructive/5 px-3 py-1.5 text-xs text-destructive">{error}</p>}
    <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
      {context?.tabs.map(({ key, title, sandbox, workspace }) => {
        const id = key.instance_id;
        const active = context.active === id;
        return <section role="tabpanel" id={`pop-panel-${id}`} aria-labelledby={`pop-tab-${id}`}
          key={id} hidden={!active} className={active ? 'absolute inset-0 flex min-h-0 min-w-0 flex-col' : undefined}>
          <PluginAppTabContent
            tab={{ id, kind: 'plugin', title, url: '', created_at: '', plugin_id: key.plugin_id,
              contribution_id: key.contribution_id, sandbox }}
            isActive={active} sessionId={key.session_id} workspace={workspace}
            onRequestNew={() => run(api.pluginPopoutNewTab())} />
        </section>;
      })}
      {!context && !error && <p className="p-4 text-sm text-muted-foreground">加载中…</p>}
    </div>
  </main>;
}
