import { describe, expect, it } from 'vitest';
import type { TabAnchor } from '../../../plugins/sdk/src/index';
import {
  anchorLayout, tabPresentationStatus, tabStatusMessage,
} from '../../../plugins/tiangong-plugin-browser/src/tabSync';

const tracked = {
  state: 'tracked', window_number: 42, host_pid: 123,
  host_frame: { x: 20, y: 40, width: 900, height: 750 },
  rect: { x: 320, y: 40, width: 600, height: 700 },
} satisfies TabAnchor;

const moved = {
  ...tracked,
  host_frame: { ...tracked.host_frame, x: -480, y: 200 },
  rect: { ...tracked.rect, x: -180, y: 200 },
};

describe('浏览器停靠状态', () => {
  it('首次连接显示提示，失焦隐藏和再次显示不显示连接中', () => {
    expect(tabStatusMessage(null, '')).toBe('正在连接浏览器窗口…');
    for (const mode of ['tracked', 'hidden', 'tracked'] as const) {
      expect(tabStatusMessage({ mode, follow: true }, '')).toBe('');
      expect(tabPresentationStatus({ mode, follow: true })).toBe('docked');
    }
  });

  it('独立窗状态与同步错误和正常隐藏区分', () => {
    const floating = { mode: 'window', follow: false } as const;
    const closed = { mode: 'hidden', follow: false } as const;
    expect(tabStatusMessage(floating, '')).toContain('独立窗口');
    expect(tabPresentationStatus(floating)).toBe('window');
    expect(tabPresentationStatus(closed)).toBe('window-hidden');
    expect(tabStatusMessage(closed, '')).toBe('');
    expect(tabStatusMessage(closed, '同步失败')).toBe('同步失败');
  });
});

describe('浏览器停靠布局同步', () => {
  it('原生跟随时，跨屏纯位移不被视为布局变化', () => {
    expect(anchorLayout(moved)).toEqual(anchorLayout(tracked));
    expect(anchorLayout({ ...moved, rect: { ...moved.rect, x: moved.rect.x + 1e-8 } }))
      .toEqual(anchorLayout(tracked));
  });

  it('分栏、尺寸、窗口身份和可见性变化仍会触发同步', () => {
    const original = anchorLayout(tracked);
    expect(anchorLayout({ ...moved, rect: { ...moved.rect, x: -150 } })).not.toEqual(original);
    expect(anchorLayout({ ...moved, rect: { ...moved.rect, height: 600 } })).not.toEqual(original);
    expect(anchorLayout({ ...moved, host_frame: { ...moved.host_frame, width: 920 } })).not.toEqual(original);
    expect(anchorLayout({ ...moved, window_number: 43 })).not.toEqual(original);
    expect(anchorLayout({ state: 'hidden' })).not.toEqual(original);
  });

  it('旧宿主没有原生主窗锚点时仍用绝对坐标同步', () => {
    const { host_frame: _frame, ...legacy } = tracked;
    const { host_frame: _movedFrame, ...legacyMoved } = moved;
    expect(anchorLayout(legacy)).toEqual(legacy);
    expect(anchorLayout(legacyMoved)).not.toEqual(anchorLayout(legacy));
  });
});
