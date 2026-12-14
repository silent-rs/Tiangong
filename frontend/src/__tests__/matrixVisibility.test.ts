import { expect, it, vi } from 'vitest';
import { listMatrixApps } from '@/plugin-host/matrixVisibility';

const api = vi.hoisted(() => ({ listExtensionApps: vi.fn(), pluginOpenEntry: vi.fn() }));
vi.mock('@/api/tauri', () => ({ api }));

it('仅隐藏显式声明的繁星入口；不改变完整目录，热更新后重新读取', async () => {
  const entries = ['diff', 'legacy', 'webview', 'broken'].map(id => ({
    plugin_id: 'demo', contribution_id: id, sandbox: id === 'webview' ? 'webview' : 'shadow',
  }));
  api.listExtensionApps.mockResolvedValue(entries);
  api.pluginOpenEntry.mockImplementation(async (_, id) => {
    if (id === 'broken') throw new Error('missing');
    return `<meta name="${id === 'diff' ? 'stars-ui' : 'legacy'}" data-stars-hide-from-matrix="true">`;
  });
  expect(await listMatrixApps()).toEqual(entries.slice(1));
  expect(entries).toHaveLength(4);
  expect(api.pluginOpenEntry).toHaveBeenCalledTimes(3);
  api.pluginOpenEntry.mockResolvedValue('<meta name="stars-ui">');
  expect(await listMatrixApps()).toEqual(entries.slice(1));
  expect(api.pluginOpenEntry).toHaveBeenCalledTimes(4);
  window.dispatchEvent(new Event('tiangong:plugin-changed'));
  expect(await listMatrixApps()).toEqual(entries);
});
