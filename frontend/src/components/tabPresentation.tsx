import { useState, useSyncExternalStore } from 'react';
import { ExternalLink, PanelRightClose } from 'lucide-react';
import { Button } from './ui/button';

import type { TabPresentationHandler, TabPresentationStatus } from '../../../plugins/sdk/src/index';

export function tabPresentationKey(pluginId: string, contributionId: string, sessionId: string | null | undefined, instanceId: string) {
  return JSON.stringify([pluginId, contributionId, sessionId || null, instanceId]);
}

type Entry = { handler: TabPresentationHandler; presentation: TabPresentationStatus };
const entries = new Map<string, Entry>();
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Owned by one mounted plugin tab. Late responses cannot change a replacement registration. */
export function bindTabPresentation(instanceId: string, handler: TabPresentationHandler) {
  let entry: Entry = { handler, presentation: 'docked' };
  entries.set(instanceId, entry);
  notify();
  return {
    report(presentation: TabPresentationStatus) {
      if (entries.get(instanceId) !== entry || entry.presentation === presentation) return;
      entry = { handler, presentation };
      entries.set(instanceId, entry);
      notify();
    },
    dispose() {
      if (entries.get(instanceId) !== entry) return;
      entries.delete(instanceId);
      notify();
    },
  };
}

export function TabPresentationButton({ presentationKey }: { presentationKey: string }) {
  const entry = useSyncExternalStore(subscribe, () => entries.get(presentationKey));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!entry) return null;
  const popped = entry.presentation !== 'docked';
  const label = popped ? '收回标签页' : '弹出标签页';
  async function request(presentation: 'window' | 'docked', action: string) {
    if (!entry || busy) return;
    setBusy(true);
    setError('');
    try {
      await entry.handler(presentation);
    } catch (cause) {
      setError(`${action}失败：${String(cause)}`);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <Button type="button" size="sm" variant="ghost" className="h-7 w-7 p-0"
        aria-label={label} title={error || label} disabled={busy}
        onClick={() => void request(popped ? 'docked' : 'window', label)}
      >
        {popped ? <PanelRightClose className="h-3.5 w-3.5" /> : <ExternalLink className="h-3.5 w-3.5" />}
      </Button>
      {entry.presentation === 'window-hidden' && (
        <Button type="button" size="sm" variant="ghost" className="h-7 w-7 p-0"
          aria-label="显示独立窗口" title="显示独立窗口" disabled={busy}
          onClick={() => void request('window', '显示独立窗口')}
        >
          <ExternalLink className="h-3.5 w-3.5" />
        </Button>
      )}
      {error && <span className="sr-only" role="alert">{error}</span>}
    </>
  );
}
