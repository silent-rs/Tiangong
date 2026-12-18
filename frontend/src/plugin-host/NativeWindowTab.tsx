import { useLayoutEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { useResolvedTheme } from '@/hooks/useTheme';
import type { TiangongRuntime } from './tiangongStars';
import { connectNativeTab } from './nativeTabController';

/** Declarative native tab: no plugin HTML, script, Shadow root or Stars view is mounted. */
export function isNativeWindowEntry(html: string) {
  if (!html.includes('stars-data')) return false;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return !!doc.head.querySelector('meta[name="stars-data"][content="native-window-v1"]');
}

interface Props {
  runtime: TiangongRuntime;
  pluginId: string;
  contributionId: string;
  instanceId: string;
  sessionId: string;
  visible: boolean;
}

export function NativeWindowTab(props: Props) {
  const { engine } = props.runtime;
  const safe = useSyncExternalStore(cb => engine.subscribe(cb), () => engine.isSafeMode());
  return safe ? null : <NativeSlot {...props} />;
}

function NativeSlot({ runtime, pluginId, contributionId, instanceId, sessionId, visible }: Props) {
  const mountId = 'native:' + useId();
  const slot = useRef<HTMLDivElement>(null);
  const theme = useResolvedTheme();
  const [message, setMessage] = useState('');
  const controller = useRef<ReturnType<typeof connectNativeTab> | null>(null);
  const current = useRef({ visible, theme });
  useLayoutEffect(() => {
    current.current = { visible, theme };
    runtime.hostState.setSlot(mountId, sessionId, visible, instanceId);
    controller.current?.update(visible, theme);
  }, [runtime, mountId, instanceId, sessionId, visible, theme]);
  useLayoutEffect(() => {
    if (!slot.current) return;
    const ctx = { ownerId: pluginId, mountId, anchor: 'extension.tab', scopeId: sessionId, trust: 'trusted' as const };
    // Only the host can issue the two fixed protocol calls, never the entry document.
    const connection = connectNativeTab({
      ...current.current, sessionId, instanceId, slot: slot.current,
      message: setMessage,
      requestNew: () => window.dispatchEvent(new CustomEvent('tiangong:plugin-request-new', {
        detail: { plugin_id: pluginId, contribution_id: contributionId, instance_id: instanceId },
      })),
      call: (method, payload) => runtime.engine.callBridge(ctx, method, payload),
    });
    controller.current = connection;
    return () => {
      connection.dispose();
      controller.current = null;
      runtime.hostState.removeSlot(mountId);
    };
  }, [runtime, mountId, pluginId, contributionId, sessionId, instanceId]);
  return (
    <div ref={slot} data-native-tab={instanceId} className="h-full min-h-0 w-full min-w-0 flex-1">
      {message && <p role="status" className="p-4 text-center text-sm text-muted-foreground">{message}</p>}
    </div>
  );
}
