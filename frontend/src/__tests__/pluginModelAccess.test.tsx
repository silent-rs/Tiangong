import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { api, type PluginStatus } from '@/api/tauri';
import { PluginManagerSettings } from '@/components/PluginManagerSettings';

vi.mock('@/api/tauri', () => ({
  api: {
    onPluginInstallProgress: vi.fn(async () => () => {}),
    listSlotContributions: vi.fn(async () => []),
    setPluginEnabled: vi.fn(),
  },
}));
vi.mock('@/components/Toast', () => ({
  useToast: () => ({ showSuccess: vi.fn(), showError: vi.fn() }),
}));

function plugin(id: string, model_access?: PluginStatus['model_access']): PluginStatus {
  return {
    id, name: id, model_access, manifest_version: '1.0.0', loaded_version: null,
    enabled: true, state: 'loaded', generation: 1, can_rollback: false,
    has_sidecar: false, sidecar_running: false, last_error: null,
  };
}

it('仅为可调用模型的插件展示天工 LLM 标签，停用后仍保留提示', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  const memory = plugin('memory', 'config');
  const plugins = [memory, plugin('chat', 'invoke'), plugin('list', 'catalog'), plugin('other')];
  vi.mocked(api.setPluginEnabled).mockResolvedValueOnce({ ...memory, enabled: false, state: 'disabled' });
  try {
    await act(async () => root.render(
      <PluginManagerSettings initialPlugins={plugins} initialAvailable={[]} initialCatalogError={null}
        onContributionsChanged={vi.fn()} onRefreshStateChange={vi.fn()} />,
    ));
    const text = () => container.textContent ?? '';
    expect(text().match(/使用天工 LLM/g)).toHaveLength(2);
    expect(text()).not.toMatch(/读取模型目录|需要读取模型配置|可能消耗额度|如不同意/);
    expect(container.querySelectorAll('[role="switch"]')).toHaveLength(plugins.length);
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="停用 memory"]')!;
    await act(async () => toggle.click());
    expect(api.setPluginEnabled).toHaveBeenCalledWith('memory', false);
    expect(container.querySelector('[aria-label="启用 memory"]')).not.toBeNull();
    expect(text().match(/使用天工 LLM/g)).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
