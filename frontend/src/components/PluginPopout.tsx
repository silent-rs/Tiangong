import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { Maximize, Minus, PanelRightClose, X } from 'lucide-react';
import { api, type PluginPopoutContext } from '@/api/tauri';
import { useTheme } from '@/hooks/useTheme';
import { PluginAppTabContent } from './PluginAppTabContent';
import { Button } from './ui/button';

export function PluginPopout({ label }: { label: string }) {
  useTheme();
  const [context, setContext] = useState<PluginPopoutContext>();
  const [error, setError] = useState('');
  const [returning, setReturning] = useState(false);
  const tabsRef = useRef<HTMLDivElement>(null);
  const isReturning = useRef(false);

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
    return () => { disposed = true; void listener.then((stop) => stop(), () => {}); };
  }, []);

  useEffect(() => {
    tabsRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [context?.active]);

  const run = (request: Promise<void>) => { void request.catch((cause) => setError(String(cause))); };
  const activate = (id: string) => run(api.pluginPopoutActivate(id));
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
  const returnTabs = async (id?: string) => {
    if (isReturning.current) return;
    isReturning.current = true;
    setReturning(true);
    setError('');
    try { await api.pluginPopoutReturn(label, id); }
    catch (cause) { setError(String(cause)); }
    finally { isReturning.current = false; setReturning(false); }
  };
  const iconButton = 'h-7 w-7 shrink-0 p-0 text-muted-foreground hover:text-foreground';

  return <main className="flex h-dvh min-w-0 flex-col overflow-hidden bg-background text-foreground">
    <header className="flex h-10 shrink-0 select-none items-center gap-1.5 border-b bg-muted/45 px-2"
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
      }}>
      {context?.tabs.length ? <div ref={tabsRef} role="tablist" aria-label="独立窗口标签页"
        className="flex min-w-0 items-center gap-1 overflow-x-auto [scrollbar-width:none]">
        {context.tabs.map((tab, index) => {
          const id = tab.key.instance_id;
          const selected = context.active === id;
          return <button type="button" role="tab" id={`pop-tab-${id}`} aria-controls={`pop-panel-${id}`}
            aria-selected={selected} tabIndex={selected ? 0 : -1} key={id} title={tab.title}
            onClick={() => activate(id)} onKeyDown={(event) => keyTabs(event, index)}
            className={`h-7 max-w-44 shrink-0 truncate rounded-md border px-2.5 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring ${selected
              ? 'border-border bg-background font-medium text-foreground' : 'border-transparent text-muted-foreground hover:bg-accent hover:text-foreground'}`}>
            {tab.title}
          </button>;
        })}
      </div> : <span className="truncate px-2 text-xs text-muted-foreground">插件 App</span>}
      <div className="h-full min-w-6 flex-1" />
      {context && context.tabs.length > 1 && <Button variant="ghost" size="sm" className={iconButton}
        aria-label="仅收回当前标签" title="仅收回当前标签" disabled={returning}
        onClick={() => void returnTabs(context.active)}><PanelRightClose className="size-3.5" /></Button>}
      <Button variant="ghost" size="sm" className="h-7 shrink-0 gap-1.5 px-2 text-xs"
        aria-label="融合回主窗口" title="将此窗口全部标签融合回主窗口" disabled={!context || returning}
        onClick={() => void returnTabs()}>
        <PanelRightClose className="size-3.5" /><span>融合回主窗</span>
      </Button>
      <div className="ml-1 flex shrink-0 items-center gap-0.5 border-l pl-1" aria-label="窗口控件">
        <Button variant="ghost" size="sm" className={iconButton} aria-label="最小化" title="最小化"
          onClick={() => run(api.pluginPopoutWindowAction('minimize'))}><Minus className="size-3.5" /></Button>
        <Button variant="ghost" size="sm" className={iconButton} aria-label="最大化或还原" title="最大化或还原"
          onClick={() => run(api.pluginPopoutWindowAction('toggle_maximize'))}><Maximize className="size-3.5" /></Button>
        <Button variant="ghost" size="sm" className={`${iconButton} hover:bg-destructive hover:text-destructive-foreground`}
          aria-label="关闭窗口" title="关闭窗口并收回全部标签" disabled={returning}
          onClick={() => void returnTabs()}><X className="size-4" /></Button>
      </div>
    </header>
    {error && <p role="alert" className="shrink-0 px-3 py-1 text-xs text-destructive">{error}</p>}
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
