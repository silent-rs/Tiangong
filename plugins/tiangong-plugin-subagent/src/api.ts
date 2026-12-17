// sidecar 通信封装：bridge.call("sidecar.<op>") + subagent.event 通知订阅 + 宿主通知。
import { createTiangongBridge, type HostBridge } from '@tiangong/plugin-sdk';

export interface StarsHostBridge extends HostBridge {
  execute?: (commandId: string, args?: unknown) => Promise<unknown>;
}

let bridgePromise: Promise<StarsHostBridge> | null = null;

export function getBridge(): Promise<StarsHostBridge> {
  bridgePromise ??= createTiangongBridge() as Promise<StarsHostBridge>;
  return bridgePromise;
}

export async function sidecarCall<T = Record<string, unknown>>(
  operation: string,
  payload: Record<string, unknown>,
): Promise<T> {
  const bridge = await getBridge();
  const raw = await bridge.call(`sidecar.${operation}`, JSON.stringify(payload ?? {}));
  const parsed = (raw ? JSON.parse(raw) : {}) as Record<string, unknown>;
  if (parsed.ok === false) {
    throw new Error(String(parsed.summary ?? '操作失败'));
  }
  return parsed as T;
}

export async function notifyHost(
  type: 'info' | 'success' | 'warning' | 'error',
  title: string,
  message?: string,
): Promise<void> {
  try {
    const bridge = await getBridge();
    if (typeof bridge.execute !== 'function') return;
    const args = message ? { type, title, message } : { type, title };
    await bridge.execute('host.notify', args);
  } catch {
    // 宿主不支持或已卸载时静默忽略
  }
}

export interface SubagentNotification {
  kind: string;
  agent_id?: string;
  run_id?: string;
  session_id?: string;
  status?: string;
}

/** 订阅 sidecar 状态通知（channel=subagent.event 经宿主 sidecar.event 到达）。 */
export async function subscribeSubagentEvents(
  handler: (notification: SubagentNotification) => void,
): Promise<() => void> {
  const bridge = await getBridge();
  return bridge.on('sidecar.event', (payload) => {
    try {
      const outer = JSON.parse(payload) as { channel?: string; payload?: string };
      if (outer.channel && outer.channel !== 'subagent.event') return;
      const body = outer.payload ? JSON.parse(outer.payload) : outer;
      handler(body as SubagentNotification);
    } catch {
      // 非法通知忽略，不影响页面
    }
  });
}
