import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlotContributionEntry } from '@/api/tauri';
import { PluginSandbox } from '@/components/PluginSandbox';
import { parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import { getTiangongStarsRuntime } from '@/plugin-host/tiangongStars';

const api = vi.hoisted(() => ({
  onPluginsChanged: vi.fn(),
  listSlotContributions: vi.fn(),
  pluginOpenEntry: vi.fn(),
  pluginReadEntryResource: vi.fn(),
  bridgeSubscribe: vi.fn(),
  bridgeUnsubscribe: vi.fn(),
  onBridgeEvent: vi.fn(),
  bridgeCall: vi.fn(),
}));
vi.mock('@/api/tauri', () => ({ api }));
vi.mock('@/hooks/useTheme', () => ({ useResolvedTheme: () => 'light' }));

const PROMPT_ROOT = path.resolve(import.meta.dirname, '../../../plugins/tiangong-plugin-prompt');
const promptManifest = JSON.parse(fs.readFileSync(path.join(PROMPT_ROOT, 'plugin.json'), 'utf-8'));
const promptHtml = fs.readFileSync(path.join(PROMPT_ROOT, 'app/prompt.html'), 'utf-8');

const promptEntry: SlotContributionEntry = {
  plugin_id: 'prompt',
  contribution_id: 'prompt-settings',
  title: '自定义指令',
  description: '编辑系统自定义 Prompt',
  icon: 'message-square',
  has_view: true,
  source: 'manifest',
  sandbox: 'iframe',
  context: [],
};

interface MockStarsBridge {
  call: (method: string, payload?: unknown) => Promise<unknown>;
  reportSize?: () => void;
}

/** 在当前 jsdom 文档中挂载真实 prompt.html 片段并执行其内联脚本。 */
function mountPromptScript(stars: MockStarsBridge | undefined) {
  const doc = new DOMParser().parseFromString(promptHtml, 'text/html');
  const scriptCode = doc.querySelector('script')?.textContent ?? '';
  const mount = document.createElement('div');
  for (const child of [...doc.body.children]) {
    if (child.tagName !== 'SCRIPT') {
      mount.appendChild(document.importNode(child, true));
    }
  }
  document.body.appendChild(mount);

  const prevStars = (window as unknown as { stars?: unknown }).stars;
  if (stars === undefined) {
    delete (window as unknown as { stars?: unknown }).stars;
  } else {
    (window as unknown as { stars?: unknown }).stars = stars;
  }

  // eslint-disable-next-line no-new-func
  new Function(scriptCode)();

  return {
    editor: mount.querySelector('#prompt-editor') as HTMLTextAreaElement,
    saveBtn: mount.querySelector('#save-btn') as HTMLButtonElement,
    statusEl: mount.querySelector('#status') as HTMLSpanElement,
    close() {
      window.dispatchEvent(new Event('pagehide'));
      mount.remove();
      if (prevStars === undefined) {
        delete (window as unknown as { stars?: unknown }).stars;
      } else {
        (window as unknown as { stars?: unknown }).stars = prevStars;
      }
    },
  };
}

async function flushMicrotasks() {
  await Promise.resolve();
  await Promise.resolve();
}

describe('Prompt 插件经繁星无埋点动态投射嵌入智能体配置（global.command → settings.agent）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    api.listSlotContributions.mockResolvedValue([]);
    api.pluginOpenEntry.mockResolvedValue('');
    api.onPluginsChanged.mockResolvedValue(vi.fn());
    api.onBridgeEvent.mockResolvedValue(vi.fn());
    api.bridgeSubscribe.mockResolvedValue(undefined);
    api.bridgeUnsubscribe.mockResolvedValue(undefined);
    api.bridgeCall.mockResolvedValue('{}');
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('清单走 global.command（不再占设置侧栏菜单），HTML 声明标准 settings.agent 目标', () => {
    expect(promptManifest.ui.contributions).toHaveLength(1);
    expect(promptManifest.ui.contributions[0].slot).toBe('global.command');

    const meta = parseStarsPluginMeta(promptHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBe('settings.agent');
    expect(meta?.op).toBe('insert');
    expect(meta?.position).toBe('append');
    expect(meta?.autoSize).toBe('height');
    expect(meta?.selector).toBeUndefined();
  });

  it.each(['main', 'config'] as const)(
    '在 %s 窗口中由繁星无埋点动态插入到智能体配置区（含 Portal 弹窗），启停与重开无残留',
    async (role) => {
      let enabled = true;
      api.listSlotContributions.mockImplementation(async (slot: string) =>
        slot === 'global.command' && enabled ? [promptEntry] : [],
      );
      api.pluginOpenEntry.mockResolvedValue(promptHtml);

      const render = (open: boolean) =>
        act(async () =>
          root.render(
            <TiangongStarsRoot role={role}>
              {open &&
                (role === 'main' ? (
                  createPortal(
                    <div className="fixed inset-0">
                      <div data-settings-agent="true">
                        <div className="base-fields" />
                      </div>
                    </div>,
                    document.body,
                  )
                ) : (
                  <div data-settings-agent="true">
                    <div className="base-fields" />
                  </div>
                ))}
            </TiangongStarsRoot>,
          ),
        );

      await render(true);
      const { host, engine } = getTiangongStarsRuntime();
      expect(host.root).toBe(document.body);
      expect(host.inspect().installed).toEqual(['prompt']);
      expect(host.inspect().mounts).toHaveLength(1);

      const agentPanel = document.querySelector('[data-settings-agent]') as HTMLElement;
      expect(agentPanel).toBeTruthy();

      const proxy = agentPanel.querySelector(
        'star-mount-proxy[data-star-mount-id="global:prompt:prompt-settings"]',
      ) as HTMLElement;
      expect(proxy).toBeTruthy();
      expect(proxy.getAttribute('data-star-block')).toBe('true');

      const iframe = proxy.querySelector('iframe[data-star-iframe]') as HTMLIFrameElement;
      expect(iframe).toBeTruthy();
      expect(iframe.style.width).toBe('100%');
      expect(iframe.srcdoc).toContain('data-stars-probe');
      expect(iframe.srcdoc).toContain('Content-Security-Policy');
      expect(iframe.srcdoc).toContain('id="prompt-editor"');

      // 安全模式旁路还原，退出后恢复单个视图。
      act(() => engine.setSafeMode(true));
      expect(agentPanel.querySelectorAll('star-mount-proxy')).toHaveLength(0);
      act(() => engine.setSafeMode(false));
      expect(agentPanel.querySelectorAll('star-mount-proxy')).toHaveLength(1);

      // 停用插件后经 tiangong:plugin-changed 清理挂载，无残留视图。
      enabled = false;
      await act(async () => {
        window.dispatchEvent(new CustomEvent('tiangong:plugin-changed'));
        await flushMicrotasks();
      });
      expect(agentPanel.querySelectorAll('star-mount-proxy')).toHaveLength(0);
      expect(host.inspect().installed).toEqual([]);

      // 重新启用后恢复单个视图。
      enabled = true;
      await act(async () => {
        window.dispatchEvent(new CustomEvent('tiangong:plugin-changed'));
        await flushMicrotasks();
      });
      expect(agentPanel.querySelectorAll('star-mount-proxy')).toHaveLength(1);

      // 关闭弹窗/配置页再重新打开：自动清理并只挂载 1 个新视图。
      await render(false);
      await act(async () => {
        host.refresh();
      });
      expect(document.querySelector('[data-settings-agent]')).toBeNull();
      expect(document.querySelectorAll('star-mount-proxy')).toHaveLength(0);
      expect(iframe.isConnected).toBe(false);

      await render(true);
      await act(async () => {
        host.refresh();
      });
      const reopened = document.querySelector('[data-settings-agent]') as HTMLElement;
      expect(reopened.querySelectorAll('star-mount-proxy')).toHaveLength(1);
    },
  );

  it('独立全铺满设置页（未声明 autoSize）仍为 <star-anchor> 赋予 100% 高度撑满布局', async () => {
    const fullPageHtml =
      '<!doctype html><html><head><meta name="stars-ui" content="1" /></head><body><main>full</main></body></html>';
    await act(async () =>
      root.render(
        <TiangongStarsRoot role="config">
          <PluginSandbox
            pluginId="index"
            contributionId="index-settings"
            sandbox="iframe"
            html={fullPageHtml}
          />
        </TiangongStarsRoot>,
      ),
    );
    const anchor = container.querySelector('[data-stars-slot-host="index"] star-anchor') as HTMLElement;
    expect(anchor).toBeTruthy();
    expect(anchor.style.height).toBe('100%');
    expect(anchor.style.width).toBe('100%');
    expect(anchor.style.flex).toContain('1');
  });

  it('编辑、保存后关闭配置页再重新打开能读回最新自定义指令', async () => {
    vi.useFakeTimers();
    let storedPrompt = '初始指令';
    const reportSize = vi.fn();
    const calls: Array<{ method: string; payload: unknown }> = [];
    const stars: MockStarsBridge = {
      reportSize,
      async call(method, payload) {
        calls.push({ method, payload });
        if (method === 'sidecar.get_prompt') return { content: storedPrompt };
        if (method === 'sidecar.set_prompt') {
          storedPrompt = String((payload as { content?: unknown })?.content ?? '');
          return true;
        }
        throw new Error(`unexpected method: ${method}`);
      },
    };

    const first = mountPromptScript(stars);
    await flushMicrotasks();
    expect(first.editor.value).toBe('初始指令');
    expect(first.saveBtn.disabled).toBe(false);

    first.editor.value = '总是使用简体中文回复，并保持简洁。';
    first.editor.dispatchEvent(new Event('input'));
    first.saveBtn.click();
    await flushMicrotasks();

    expect(storedPrompt).toBe('总是使用简体中文回复，并保持简洁。');
    expect(first.statusEl.textContent).toBe('已保存');
    expect(first.statusEl.className).toContain('success');
    expect(reportSize).toHaveBeenCalled();

    // 继续编辑时立即清除旧的“已保存”提示。
    first.editor.value = '临时修改未保存';
    first.editor.dispatchEvent(new Event('input'));
    expect(first.statusEl.textContent).toBe('');

    // 关闭页面并快进定时器，确保状态定时器已清理且不抛错。
    first.close();
    vi.advanceTimersByTime(5000);

    // 重新打开配置页，应读回上次已保存的内容。
    const second = mountPromptScript(stars);
    await flushMicrotasks();
    expect(second.editor.value).toBe('总是使用简体中文回复，并保持简洁。');

    // 验证 Ctrl/Cmd+S 快捷保存。
    second.editor.value = '第二轮更新';
    second.editor.dispatchEvent(new Event('input'));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, cancelable: true }));
    await flushMicrotasks();
    expect(storedPrompt).toBe('第二轮更新');
    expect(calls.filter((c) => c.method === 'sidecar.set_prompt')).toHaveLength(2);
    second.close();
  });

  it('初始加载失败时禁用保存避免空内容覆盖，用户主动编辑后允许保存', async () => {
    const setPrompt = vi.fn().mockResolvedValue(true);
    const stars: MockStarsBridge = {
      async call(method, payload) {
        if (method === 'sidecar.get_prompt') throw new Error('sidecar 暂不可用');
        if (method === 'sidecar.set_prompt') return setPrompt(payload);
        return null;
      },
    };

    const view = mountPromptScript(stars);
    await flushMicrotasks();
    expect(view.statusEl.textContent).toContain('加载失败：sidecar 暂不可用');
    expect(view.saveBtn.disabled).toBe(true);

    view.editor.value = '手动输入的新指令';
    view.editor.dispatchEvent(new Event('input'));
    expect(view.saveBtn.disabled).toBe(false);

    view.saveBtn.click();
    await flushMicrotasks();
    expect(setPrompt).toHaveBeenCalledWith({ content: '手动输入的新指令' });
    expect(view.statusEl.textContent).toBe('已保存');
    view.close();
  });
});
