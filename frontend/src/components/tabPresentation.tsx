import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, PanelRightClose } from 'lucide-react';
import { api, type PluginPopoutKey, type TabState } from '@/api/tauri';
import { isDesktopHost } from '@/api/host';
import { Button } from './ui/button';

export function useTabPopouts(sessionId: string) {
  const [windows, setWindows] = useState<Record<string, string>>({});
  const current = useRef<Record<string, string>>({});
  const ready = useRef<Promise<() => void> | null>(null);
  const mounted = useRef(false);
  const opening = useRef(new Map<string, Promise<void>>());
  const returnedDuringOpen = useRef(new Set<string>());
  const session = useRef(sessionId);
  session.current = sessionId;
  const update = useCallback((next: Record<string, string>) => {
    current.current = next;
    if (mounted.current) setWindows(next);
  }, []);
  useEffect(() => {
    if (!isDesktopHost()) return;
    mounted.current = true;
    const listening = api.onPluginPopoutReturned((label) => {
      if (opening.current.size) returnedDuringOpen.current.add(label);
      const next = Object.fromEntries(Object.entries(current.current).filter(([, value]) => value !== label));
      if (Object.keys(next).length !== Object.keys(current.current).length) update(next);
    });
    // Attach an error handler even if the user never presses Pop.
    void listening.catch(console.error);
    ready.current = listening;
    return () => {
      mounted.current = false;
      ready.current = null;
      void listening.then((stop) => stop()).catch(() => {});
      for (const label of Object.values(current.current)) void api.pluginPopoutReturn(label).catch(console.error);
      current.current = {};
    };
  }, [update]);
  const returnTab = useCallback(async (id: string) => {
    // Failed window creation leaves the docked tab closable.
    await opening.current.get(id)?.catch(() => {});
    const label = current.current[id];
    if (!label) return;
    await api.pluginPopoutReturn(label);
    if (current.current[id] === label) {
      const next = { ...current.current };
      delete next[id];
      update(next);
    }
  }, [update]);
  const open = useCallback(async (key: PluginPopoutKey, workspace: string | null) => {
    const id = key.instance_id;
    const pending = opening.current.get(id);
    if (pending) return pending;
    const listening = ready.current;
    if (!listening) throw new Error('窗口监听尚未初始化');
    const task = (async () => {
      await listening;
      if (!mounted.current || ready.current !== listening || key.session_id !== session.current) return;
      const label = await api.pluginPopoutOpen(key, workspace);
      if (returnedDuringOpen.current.has(label)) return;
      if (!mounted.current || ready.current !== listening || key.session_id !== session.current) {
        await api.pluginPopoutReturn(label);
        return;
      }
      update({ ...current.current, [id]: label });
    })();
    opening.current.set(id, task);
    try { await task; }
    finally {
      opening.current.delete(id);
      if (!opening.current.size) returnedDuringOpen.current.clear();
    }
  }, [update]);
  // The host returns the old session's windows in pluginInstancesDetach.
  const clear = useCallback(() => update({}), [update]);
  return { windows, open, returnTab, clear };
}

export function popoutKey(tab: TabState | null, sessionId: string): PluginPopoutKey | null {
  return isDesktopHost() && sessionId && tab?.kind === 'plugin' && tab.plugin_id && tab.contribution_id
    ? { plugin_id: tab.plugin_id, contribution_id: tab.contribution_id, session_id: sessionId, instance_id: tab.id }
    : null;
}

export function TabPresentationButton({ popped, onToggle }: { popped: boolean; onToggle: () => Promise<void> }) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const label = popped ? '收回标签页' : '弹出标签页';
  async function request() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    try { await onToggle(); }
    catch (cause) { setError(`${label}失败：${String(cause)}`); }
    finally { pending.current = false; setBusy(false); }
  }
  return <>
    <Button type="button" size="sm" variant="ghost" className="h-7 w-7 p-0" aria-label={label}
      title={error || label} disabled={busy} onClick={() => void request()}>
      {popped ? <PanelRightClose className="h-3.5 w-3.5" /> : <ExternalLink className="h-3.5 w-3.5" />}
    </Button>
    {error && <span className="sr-only" role="alert">{error}</span>}
  </>;
}

export function PopoutPlaceholder({ onReturn }: { onReturn: () => Promise<void> }) {
  return <div className="grid h-full place-content-center text-center text-sm text-muted-foreground">
    <p>此 App 正在独立窗口中显示</p>
    <div className="mt-2 flex justify-center"><Button variant="outline" size="sm" onClick={() => void onReturn().catch(console.error)}>收回到主窗口</Button></div>
  </div>;
}
