import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { ExternalLink, PanelRightClose } from 'lucide-react';
import type {
  TabPresentation,
  TabPresentationHandler,
  TabPresentationStatus,
} from '../../../plugins/sdk/src/index';
import {
  api,
  type PluginPopoutDragHover,
  type PluginPopoutKey,
  type PluginPopoutOpenOptions,
  type TabState,
} from '@/api/tauri';
import { isDesktopHost } from '@/api/host';
import { Button } from './ui/button';

export interface RegisteredTabPresentationEntry {
  handler: TabPresentationHandler;
  presentation: TabPresentationStatus;
}

const registeredEntries = new Map<string, RegisteredTabPresentationEntry>();
let registeredSnapshot: ReadonlyMap<string, RegisteredTabPresentationEntry> = new Map();
const registeredListeners = new Set<() => void>();

function notifyRegistered() {
  registeredSnapshot = new Map(registeredEntries);
  registeredListeners.forEach((listener) => listener());
}

function subscribeRegistered(listener: () => void) {
  registeredListeners.add(listener);
  return () => {
    registeredListeners.delete(listener);
  };
}

export function tabPresentationKey(
  pluginId: string,
  contributionId: string,
  sessionId: string | null | undefined,
  instanceId: string,
) {
  return JSON.stringify([pluginId, contributionId, sessionId || '__global__', instanceId]);
}

/** Owned by one mounted plugin tab. Late responses cannot change a replacement registration. */
export function bindTabPresentation(key: string, handler: TabPresentationHandler) {
  let entry: RegisteredTabPresentationEntry = { handler, presentation: 'docked' };
  registeredEntries.set(key, entry);
  notifyRegistered();
  return {
    report(presentation: TabPresentationStatus) {
      if (registeredEntries.get(key) !== entry || entry.presentation === presentation) return;
      entry = { handler, presentation };
      registeredEntries.set(key, entry);
      notifyRegistered();
    },
    dispose() {
      if (registeredEntries.get(key) !== entry) return;
      registeredEntries.delete(key);
      notifyRegistered();
    },
  };
}

export function useRegisteredTabPresentations(): ReadonlyMap<string, RegisteredTabPresentationEntry> {
  return useSyncExternalStore(subscribeRegistered, () => registeredSnapshot);
}

export function useRegisteredTabPresentation(
  key: string | null,
): RegisteredTabPresentationEntry | undefined {
  return useSyncExternalStore(
    subscribeRegistered,
    () => (key ? registeredEntries.get(key) : undefined),
  );
}

export function RegisteredTabPresentationButton({
  presentationKey,
}: {
  presentationKey: string;
}) {
  const entry = useRegisteredTabPresentation(presentationKey);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!entry) return null;
  const popped = entry.presentation !== 'docked';
  const label = popped ? '收回标签页' : '弹出标签页';
  async function request(presentation: TabPresentation, action: string) {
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
      <Button
        type="button"
        size="sm"
        variant="ghost"
        className="h-7 w-7 p-0"
        aria-label={label}
        title={error || label}
        disabled={busy}
        onClick={() => void request(popped ? 'docked' : 'window', label)}
      >
        {popped ? <PanelRightClose className="h-3.5 w-3.5" /> : <ExternalLink className="h-3.5 w-3.5" />}
      </Button>
      {entry.presentation === 'window-hidden' && (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="h-7 w-7 p-0"
          aria-label="显示独立窗口"
          title="显示独立窗口"
          disabled={busy}
          onClick={() => void request('window', '显示独立窗口')}
        >
          <ExternalLink className="h-3.5 w-3.5" />
        </Button>
      )}
      {error && <span className="sr-only" role="alert">{error}</span>}
    </>
  );
}

export function useTabPopouts(
  sessionId: string,
  onReturnFocus?: (instanceIds: string[]) => void,
  onClosed?: (instanceIds: string[]) => void,
) {
  const [windows, setWindows] = useState<Record<string, string>>({});
  const current = useRef<Record<string, string>>({});
  const ready = useRef<Promise<() => void> | null>(null);
  const mounted = useRef(false);
  const opening = useRef(new Map<string, Promise<string | null>>());
  const returnedDuringOpen = useRef(new Map<string, string>());
  const closedDuringOpen = useRef(new Map<string, string>());
  const movedDuringOpen = useRef(new Map<string, { from: string; to: string }>());
  const session = useRef(sessionId);
  session.current = sessionId;
  const onReturnFocusRef = useRef(onReturnFocus);
  onReturnFocusRef.current = onReturnFocus;
  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;

  const update = useCallback((next: Record<string, string>) => {
    current.current = next;
    if (mounted.current) setWindows(next);
  }, []);

  useEffect(() => {
    if (!isDesktopHost()) return;
    mounted.current = true;
    const listeningReturned = api.onPluginPopoutReturned(({ label, instance_ids, focus }) => {
      const next = { ...current.current };
      for (const id of instance_ids) {
        if (opening.current.has(id)) returnedDuringOpen.current.set(id, label);
        if (next[id] === label) delete next[id];
      }
      if (Object.keys(next).length !== Object.keys(current.current).length) update(next);
      if (focus && instance_ids.length > 0) onReturnFocusRef.current?.(instance_ids);
    });
    const listeningClosed = api.onPluginPopoutClosed
      ? api.onPluginPopoutClosed(({ label, instance_ids }) => {
        const next = { ...current.current };
        for (const id of instance_ids) {
          if (opening.current.has(id)) closedDuringOpen.current.set(id, label);
          if (next[id] === label) delete next[id];
        }
        if (Object.keys(next).length !== Object.keys(current.current).length) update(next);
        if (instance_ids.length > 0) onClosedRef.current?.(instance_ids);
      })
      : Promise.resolve(() => {});
    const listeningMoved = api.onPluginPopoutMoved
      ? api.onPluginPopoutMoved(({ instance_id, from_label, to_label }) => {
        if (opening.current.has(instance_id)) {
          movedDuringOpen.current.set(instance_id, { from: from_label, to: to_label });
        }
        if (current.current[instance_id] === from_label) {
          update({ ...current.current, [instance_id]: to_label });
        }
      })
      : Promise.resolve(() => {});
    const listening = Promise.all([listeningReturned, listeningClosed, listeningMoved]).then(
      ([stopReturned, stopClosed, stopMoved]) => () => {
        stopReturned();
        stopClosed();
        stopMoved();
      },
    );
    // Attach an error handler even if the user never presses Pop.
    void listening.catch(console.error);
    ready.current = listening;
    return () => {
      mounted.current = false;
      ready.current = null;
      void listening.then((stop) => stop()).catch(() => {});
      for (const label of new Set(Object.values(current.current))) void api.pluginPopoutReturn(label).catch(console.error);
      current.current = {};
    };
  }, [update]);

  const returnTab = useCallback(async (id: string) => {
    // Failed window creation leaves the docked tab closable.
    await opening.current.get(id)?.catch(() => {});
    const label = current.current[id];
    if (!label) return;
    await api.pluginPopoutReturn(label, id);
    if (current.current[id] === label) {
      const next = { ...current.current };
      delete next[id];
      update(next);
    }
  }, [update]);

  const runOpen = useCallback(async (
    key: PluginPopoutKey,
    request: () => Promise<string | null>,
  ): Promise<string | null> => {
    const id = key.instance_id;
    const pending = opening.current.get(id);
    if (pending) return pending;
    const listening = ready.current;
    if (!listening) throw new Error('窗口监听尚未初始化');
    const task = (async (): Promise<string | null> => {
      await listening;
      if (!mounted.current || ready.current !== listening || key.session_id !== session.current) return null;
      const initialLabel = await request();
      if (!initialLabel) return null;
      const moved = movedDuringOpen.current.get(id);
      const label = moved && moved.from === initialLabel ? moved.to : initialLabel;
      if (returnedDuringOpen.current.get(id) === label || closedDuringOpen.current.get(id) === label) return null;
      if (!mounted.current || ready.current !== listening || key.session_id !== session.current) {
        await api.pluginPopoutReturn(label, id);
        return null;
      }
      update({ ...current.current, [id]: label });
      return label;
    })();
    opening.current.set(id, task);
    try { return await task; }
    finally {
      opening.current.delete(id);
      returnedDuringOpen.current.delete(id);
      closedDuringOpen.current.delete(id);
      movedDuringOpen.current.delete(id);
    }
  }, [update]);

  const open = useCallback(async (
    key: PluginPopoutKey,
    workspace: string | null,
    options?: PluginPopoutOpenOptions,
  ) => {
    await runOpen(key, () => (
      options ? api.pluginPopoutOpen(key, workspace, options) : api.pluginPopoutOpen(key, workspace)
    ));
  }, [runOpen]);

  const dropFromMain = useCallback(async (
    key: PluginPopoutKey,
    workspace: string | null,
    title?: string,
  ): Promise<string | null> => {
    return runOpen(key, () => api.pluginPopoutDropFromMain(key, workspace, title));
  }, [runOpen]);

  // The host returns the old session's windows in pluginInstancesDetach.
  const clear = useCallback(() => update({}), [update]);
  const isPopped = useCallback((id: string) => Boolean(current.current[id]), []);
  return { windows, open, dropFromMain, returnTab, clear, isPopped };
}

export function popoutKey(tab: TabState | null, sessionId: string): PluginPopoutKey | null {
  return isDesktopHost() && sessionId && tab?.kind === 'plugin' && tab.plugin_id && tab.contribution_id
    ? { plugin_id: tab.plugin_id, contribution_id: tab.contribution_id, session_id: sessionId, instance_id: tab.id }
    : null;
}

export function TabPresentationButton({
  popped,
  hasExistingPopout = false,
  onToggle,
}: {
  popped: boolean;
  hasExistingPopout?: boolean;
  onToggle: () => Promise<void>;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const label = popped ? '收回标签页' : '弹出标签页';
  const title = error || (
    !popped && hasExistingPopout
      ? '弹出到已有独立窗口（拖动标签标题可独立拆分或合并）'
      : label
  );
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
      title={title} disabled={busy} onClick={() => void request()}>
      {popped ? <PanelRightClose className="h-3.5 w-3.5" /> : <ExternalLink className="h-3.5 w-3.5" />}
    </Button>
    {error && <span className="sr-only" role="alert">{error}</span>}
  </>;
}

const DRAG_THRESHOLD_PX = 8;
const TAB_BAR_VERTICAL_SLACK_PX = 20;
const TAB_BAR_HORIZONTAL_SLACK_PX = 12;

export interface TabDragState {
  instanceId: string;
  title: string;
  outsideTabBar: boolean;
  reorderIndex: number | null;
  hover: PluginPopoutDragHover | null;
}

export function describeDragHint(drag: TabDragState | null): string {
  if (!drag || !drag.outsideTabBar) return '';
  if (!drag.hover) return '拖动到窗口外拆分，或拖动到其他窗口合并';
  switch (drag.hover.kind) {
    case 'popout':
      return '松手合并到目标独立窗口';
    case 'main':
      return '松手融合回主窗口';
    case 'desktop':
      return drag.hover.can_split ? '松手拆分为新独立窗口' : '松手移动当前独立窗口';
    case 'same':
      return '拖动到窗口外拆分，或拖动到其他窗口合并';
  }
}

export function useTabTitleDrag({
  tablistRef,
  sessionId,
  enabled = true,
  onReorder,
  onDropOutside,
  onError,
}: {
  tablistRef: RefObject<HTMLElement | null>;
  sessionId?: string;
  enabled?: boolean;
  onReorder: (instanceId: string, targetIndex: number) => void;
  onDropOutside: (instanceId: string) => Promise<void> | void;
  onError?: (cause: unknown) => void;
}) {
  const [drag, setDrag] = useState<TabDragState | null>(null);
  const suppressClickId = useRef<string | null>(null);
  const callbacksRef = useRef({ sessionId, onReorder, onDropOutside, onError });
  callbacksRef.current = { sessionId, onReorder, onDropOutside, onError };

  const shouldSuppressClick = useCallback((instanceId: string) => {
    if (suppressClickId.current === instanceId) {
      suppressClickId.current = null;
      return true;
    }
    return false;
  }, []);

  const startDrag = useCallback((
    event: ReactPointerEvent<HTMLElement>,
    instanceId: string,
    title: string,
  ) => {
    if (!enabled || !isDesktopHost() || event.button !== 0) return;
    const captureTarget = event.currentTarget;
    const pointerId = event.pointerId;
    const startX = event.clientX;
    const startY = event.clientY;
    let active = false;
    let outsideTabBar = false;
    let reorderIndex: number | null = null;
    let hoverInFlight = false;
    let queuedHover = false;
    let finished = false;

    const computeReorderIndex = (clientX: number): number | null => {
      const container = tablistRef.current;
      if (!container) return null;
      const items = [...container.querySelectorAll<HTMLElement>('[data-drag-tab-id]')];
      if (items.length <= 1) return null;
      const fromIndex = items.findIndex((el) => el.dataset.dragTabId === instanceId);
      if (fromIndex < 0) return null;
      let nextIndex = items.length - 1;
      for (let i = 0; i < items.length; i += 1) {
        const box = items[i].getBoundingClientRect();
        if (clientX < box.left + box.width / 2) {
          nextIndex = i;
          break;
        }
      }
      return nextIndex === fromIndex ? null : nextIndex;
    };

    const isInsideTabBar = (clientX: number, clientY: number): boolean => {
      if (
        clientX < 0
        || clientX > window.innerWidth
        || clientY < 0
        || clientY > window.innerHeight
      ) {
        return false;
      }
      const rect = tablistRef.current?.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return false;
      return clientX >= rect.left - TAB_BAR_HORIZONTAL_SLACK_PX
        && clientX <= rect.right + TAB_BAR_HORIZONTAL_SLACK_PX
        && clientY >= rect.top - TAB_BAR_VERTICAL_SLACK_PX
        && clientY <= rect.bottom + TAB_BAR_VERTICAL_SLACK_PX;
    };

    const pollHover = () => {
      if (finished || !outsideTabBar || !api.pluginPopoutDragHover) return;
      if (hoverInFlight) {
        queuedHover = true;
        return;
      }
      hoverInFlight = true;
      queuedHover = false;
      const sid = callbacksRef.current.sessionId;
      void api.pluginPopoutDragHover(instanceId, { sessionId: sid || undefined, title })
        .then((result) => {
          if (finished || !outsideTabBar) return;
          setDrag((prev) => (prev && prev.instanceId === instanceId ? { ...prev, hover: result } : prev));
        })
        .catch(() => {})
        .finally(() => {
          hoverInFlight = false;
          if (queuedHover && !finished && outsideTabBar) pollHover();
        });
    };

    const cleanup = () => {
      finished = true;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      window.removeEventListener('keydown', onKeyDown);
      if (active) {
        try { captureTarget.releasePointerCapture?.(pointerId); } catch {}
      }
      setDrag(null);
    };

    const cancelDrag = () => {
      const wasActive = active;
      cleanup();
      if (wasActive) void api.pluginPopoutDragCancel?.().catch(() => {});
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (finished) return;
      if (!active) {
        if (Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY) < DRAG_THRESHOLD_PX) {
          return;
        }
        active = true;
        suppressClickId.current = instanceId;
        try { captureTarget.setPointerCapture?.(pointerId); } catch {}
      }
      const inside = isInsideTabBar(moveEvent.clientX, moveEvent.clientY);
      if (inside) {
        if (outsideTabBar) {
          outsideTabBar = false;
          void api.pluginPopoutDragCancel?.().catch(() => {});
        }
        reorderIndex = computeReorderIndex(moveEvent.clientX);
        setDrag({ instanceId, title, outsideTabBar: false, reorderIndex, hover: null });
      } else {
        reorderIndex = null;
        const enteredOutside = !outsideTabBar;
        outsideTabBar = true;
        if (enteredOutside) {
          setDrag({ instanceId, title, outsideTabBar: true, reorderIndex: null, hover: null });
        }
        pollHover();
      }
    };

    const onUp = () => {
      if (finished) return;
      const wasActive = active;
      const wasOutside = outsideTabBar;
      const targetIndex = reorderIndex;
      cleanup();
      if (!wasActive) return;
      window.setTimeout(() => {
        if (suppressClickId.current === instanceId) suppressClickId.current = null;
      }, 0);
      if (!wasOutside) {
        void api.pluginPopoutDragCancel?.().catch(() => {});
        if (targetIndex !== null) callbacksRef.current.onReorder(instanceId, targetIndex);
        return;
      }
      void Promise.resolve(callbacksRef.current.onDropOutside(instanceId))
        .catch((cause) => callbacksRef.current.onError?.(cause));
    };

    const onCancel = () => cancelDrag();
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape') cancelDrag();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('keydown', onKeyDown);
  }, [enabled, tablistRef]);

  return { drag, startDrag, shouldSuppressClick };
}
