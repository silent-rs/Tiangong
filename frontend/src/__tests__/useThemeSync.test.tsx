import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const hostMocks = vi.hoisted(() => ({
  invoke: vi.fn(async () => {}),
  listen: vi.fn(),
}));

vi.mock('@/api/host', () => ({
  invoke: hostMocks.invoke,
  listen: hostMocks.listen,
  isDesktopHost: () => true,
}));

const { useTheme, useResolvedTheme } = await import('@/hooks/useTheme');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function mockMatchMedia(prefersDark: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn(() => ({
      matches: prefersDark,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })),
  });
}

afterEach(() => {
  localStorage.clear();
  document.documentElement.classList.remove('dark');
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  vi.clearAllMocks();
});

describe('useTheme 跨窗口主题同步', () => {
  it('同窗切换、storage 跨窗事件与 Tauri 独立窗主题广播均实时生效', async () => {
    mockMatchMedia(true);
    (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    let emitTheme: ((event: { payload: 'light' | 'dark' | 'system' }) => void) | null = null;
    hostMocks.listen.mockImplementation(async (_event: string, handler: (event: { payload: 'light' | 'dark' | 'system' }) => void) => {
      emitTheme = handler;
      return () => { emitTheme = null; };
    });

    let switchTheme: ((next: 'light' | 'dark' | 'system') => void) | null = null;
    function Harness() {
      const { theme, setTheme } = useTheme();
      const resolved = useResolvedTheme();
      switchTheme = setTheme;
      return <div data-theme={theme} data-resolved={resolved} />;
    }

    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<Harness />));
      expect(document.documentElement.classList.contains('dark')).toBe(true);

      await act(async () => switchTheme!('light'));
      expect(document.documentElement.classList.contains('dark')).toBe(false);
      expect(localStorage.getItem('tiangong-theme')).toBe('light');
      expect(hostMocks.invoke).toHaveBeenCalledWith('plugin_popout_sync_theme', { theme: 'light' });

      // 模拟跨窗口 storage 事件
      await act(async () => {
        window.dispatchEvent(new StorageEvent('storage', { key: 'tiangong-theme', newValue: 'dark' }));
      });
      expect(document.documentElement.classList.contains('dark')).toBe(true);

      // 模拟宿主向独立窗推送主题广播事件
      await act(async () => {
        emitTheme?.({ payload: 'light' });
      });
      expect(document.documentElement.classList.contains('dark')).toBe(false);
      expect(container.querySelector('[data-theme="light"]')).toBeTruthy();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
