import type { TabAnchor, TabPresentationStatus } from '../../../plugins/sdk/src/index';

export type NativeTabStatus = { mode: 'tracked' | 'hidden' | 'window'; follow: boolean };

export function tabPresentationStatus(status: NativeTabStatus): TabPresentationStatus {
  return status.follow ? 'docked' : status.mode === 'hidden' ? 'window-hidden' : 'window';
}

export function tabStatusMessage(status: NativeTabStatus | null, error: string): string {
  if (error) return error;
  if (!status) return '正在连接原生窗口…';
  if (status.mode === 'window') return '此标签页在独立窗口中。';
  // Hidden is a valid reply (e.g. after switching apps), not a pending connection.
  return '';
}

/** Compare layout rather than absolute position when the sidecar can follow the host natively. */
export function anchorLayout(anchor: TabAnchor) {
  if (anchor.state !== 'tracked' || !anchor.host_frame) return anchor;
  const { host_frame: host, rect, window_number, host_pid } = anchor;
  // Avoid insignificant floating-point differences after subtracting screen positions.
  const offset = (value: number) => Math.round(value * 64) / 64;
  return [anchor.state, window_number, host_pid, host.width, host.height,
    offset(rect.x - host.x), offset(rect.y - host.y), rect.width, rect.height];
}
