import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PluginSandbox } from '@/components/PluginSandbox';
import { ToastProvider } from '@/components/Toast';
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

const IMAGE_ROOT = path.resolve(
  import.meta.dirname,
  '../../../plugins/tiangong-plugin-generate-image-openai',
);
const imageManifest = JSON.parse(fs.readFileSync(path.join(IMAGE_ROOT, 'plugin.json'), 'utf-8'));
const imageHtml = fs.readFileSync(path.join(IMAGE_ROOT, 'app/settings.html'), 'utf-8');

interface MockStarsBridge {
  call: (method: string, payload?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
  execute?: (commandId: string, args?: unknown) => Promise<unknown>;
}

const activeCleanups: Array<() => void> = [];

/** 在 jsdom 文档中挂载真实 plugins/tiangong-plugin-generate-image-openai/app/settings.html DOM 并执行其内联脚本。 */
function mountImageSettingsScript(stars: MockStarsBridge | undefined) {
  const doc = new DOMParser().parseFromString(imageHtml, 'text/html');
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

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    window.dispatchEvent(new Event('pagehide'));
    mount.remove();
    if (prevStars === undefined) {
      delete (window as unknown as { stars?: unknown }).stars;
    } else {
      (window as unknown as { stars?: unknown }).stars = prevStars;
    }
  };
  activeCleanups.push(close);

  return {
    mount,
    byId: <T extends HTMLElement = HTMLElement>(id: string) => mount.querySelector(`#${id}`) as T,
    close,
  };
}

async function flushMicrotasks(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('Generate-Image-OpenAI 插件繁星化（settings.plugin-page 原位全铺满 iframe 视图）', () => {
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
    while (activeCleanups.length > 0) {
      activeCleanups.pop()?.();
    }
    await act(async () => root.unmount());
    container.remove();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('清单保持原位 settings.plugin-page 与最小权限，HTML 声明 stars-ui 且移除旧 postMessage 样板', () => {
    expect(imageManifest.version).toBe('0.3.1');
    expect(imageManifest.permissions).toEqual([
      'model-config.read',
      'sidecar.invoke',
      'tool.provide',
      'bridge.call',
    ]);
    expect(imageManifest.ui.contributions).toHaveLength(1);
    expect(imageManifest.ui.contributions[0]).toMatchObject({
      slot: 'settings.plugin-page',
      id: 'generate-image-openai-settings',
      entry: 'app/settings.html',
      sandbox: 'iframe',
    });

    const meta = parseStarsPluginMeta(imageHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBeUndefined();
    expect(meta?.selector).toBeUndefined();
    expect(meta?.autoSize).toBeUndefined();

    expect(imageHtml).not.toContain('tiangong_host_context');
    expect(imageHtml).not.toContain('plugin_host_ready');
    expect(imageHtml).not.toContain('window.parent.postMessage');
  });

  it.each(['main', 'config'] as const)(
    '在 %s 窗口（含 role="dialog" 设置弹窗）中原位全铺满挂载，支持宿主 Toast 且启停无残留',
    async (role) => {
      const render = (open: boolean) =>
        act(async () =>
          root.render(
            <ToastProvider>
              <TiangongStarsRoot role={role}>
                {open &&
                  (role === 'main' ? (
                    createPortal(
                      <div role="dialog" className="fixed inset-0 flex flex-col">
                        <PluginSandbox
                          pluginId="generate-image-openai"
                          contributionId="generate-image-openai-settings"
                          sandbox="iframe"
                          html={imageHtml}
                        />
                      </div>,
                      document.body,
                    )
                  ) : (
                    <div className="flex flex-col">
                      <PluginSandbox
                        pluginId="generate-image-openai"
                        contributionId="generate-image-openai-settings"
                        sandbox="iframe"
                        html={imageHtml}
                      />
                    </div>
                  ))}
              </TiangongStarsRoot>
            </ToastProvider>,
          ),
        );

      await render(true);
      const { host, engine } = getTiangongStarsRuntime();
      expect(host.inspect().mounts).toHaveLength(1);

      const anchor = document.querySelector(
        '[data-stars-slot-host="generate-image-openai"] star-anchor',
      ) as HTMLElement;
      expect(anchor).toBeTruthy();
      expect(anchor.style.height).toBe('100%');
      expect(anchor.style.width).toBe('100%');
      expect(anchor.style.flex).toContain('1');

      const getIframes = () =>
        anchor.shadowRoot?.querySelectorAll<HTMLIFrameElement>('iframe[data-star-iframe]') ?? [];
      expect(getIframes()).toHaveLength(1);

      const iframe = getIframes()[0];
      expect(iframe.style.width).toBe('100%');
      expect(iframe.style.height).toBe('100%');
      expect(iframe.srcdoc).toContain('Content-Security-Policy');
      expect(iframe.srcdoc).toContain('data-stars-probe');
      expect(iframe.srcdoc).toContain('id="manual-api-key"');

      await act(async () => {
        await engine.commands.execute(
          {
            ownerId: 'generate-image-openai',
            mountId: host.inspect().mounts[0].id,
            anchor: anchor.getAttribute('name') || 'slot.generate-image-openai',
            trust: 'sandboxed',
          },
          'host.notify',
          { type: 'success', title: '生图配置已保存', message: '模型配置 · gpt-api' },
        );
      });
      expect(document.body.textContent).toContain('生图配置已保存');
      expect(document.body.textContent).toContain('模型配置 · gpt-api');

      act(() => engine.setSafeMode(true));
      expect(getIframes()).toHaveLength(0);
      act(() => engine.setSafeMode(false));
      expect(getIframes()).toHaveLength(1);

      await render(false);
      expect(document.querySelector('[data-stars-slot-host="generate-image-openai"]')).toBeNull();
      expect(host.inspect().mounts).toHaveLength(0);

      await render(true);
      expect(host.inspect().mounts).toHaveLength(1);
    },
  );

  it('回显全局模型、ChatGPT 账号与脱敏手动端点配置，不将历史密钥写入 DOM 并支持三种来源保存', async () => {
    const calls: Array<{ method: string; payload: unknown; options?: { timeoutMs?: number } }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload, options) {
        calls.push({ method, payload, options });
        if (method === 'sidecar.get_config') {
          return {
            config: {
              source: 'global',
              global_model_key: 'removed-model',
              chatgpt_model: 'gpt-5.6',
              manual_endpoint: {
                protocol: 'chat_completions',
                base_url: 'https://openrouter.ai/api/v1',
                model: 'openai/gpt-image-1',
                has_api_key: true,
              },
              extra_prompt: '保持胶片质感',
            },
            models: [
              { key: 'gpt-api', provider: 'openai', model: 'gpt-5.4', configured: true },
              { key: 'gpt-chatgpt', provider: 'codex', model: 'gpt-5.6', configured: true },
            ],
            chatgpt: {
              logged_in: true,
              email: 'dev@example.com',
              models: ['gpt-5.5', 'gpt-5.6'],
            },
          };
        }
        if (method === 'sidecar.set_config') {
          return {};
        }
        if (method === 'sidecar.codex_auth_usage') {
          return {
            plan_type: 'plus',
            allowed: true,
            limit_reached: false,
            windows: [{ used_percent: 25, window_seconds: 18000 }],
            extra_limits: [],
            credits_unlimited: false,
          };
        }
        throw new Error(`unexpected method: ${method}`);
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountImageSettingsScript(stars);
    await flushMicrotasks();

    expect(calls[0]).toEqual({
      method: 'sidecar.get_config',
      payload: {},
      options: { timeoutMs: 65000 },
    });

    // 1. 已失效的旧 global_model_key 仍保留在下拉中提示用户，不静默丢失。
    const globalSelect = view.byId<HTMLSelectElement>('global-model');
    expect(globalSelect.value).toBe('removed-model');
    expect(globalSelect.selectedOptions[0]?.textContent).toContain('已不在当前模型配置中');
    expect(view.byId('global-hint').textContent).toBe('共 2 个 chat 模型可选');
    expect(view.byId('chatgpt-status').textContent).toContain('dev@example.com');
    expect(view.byId<HTMLTextAreaElement>('extra-prompt').value).toBe('保持胶片质感');

    // 2. 切到有效 global 模型并保存。
    globalSelect.value = 'gpt-api';
    view.byId<HTMLButtonElement>('save-btn').click();
    await flushMicrotasks();

    expect(calls[1]).toEqual({
      method: 'sidecar.set_config',
      payload: {
        source: 'global',
        global_model_key: 'gpt-api',
        chatgpt_model: 'gpt-5.6',
        manual_endpoint: {
          protocol: 'chat_completions',
          base_url: 'https://openrouter.ai/api/v1',
          api_key: '',
          model: 'openai/gpt-image-1',
        },
        extra_prompt: '保持胶片质感',
      },
      options: { timeoutMs: 65000 },
    });
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: '生图配置已保存',
        message: '模型配置 · gpt-api',
      },
    });

    // 3. 切到 ChatGPT 账号模式并保存。
    const sourceChatgpt = view.byId<HTMLInputElement>('source-chatgpt');
    sourceChatgpt.checked = true;
    sourceChatgpt.dispatchEvent(new Event('change'));
    expect(view.byId('chatgpt-section').hidden).toBe(false);
    expect(view.byId('global-section').hidden).toBe(true);

    view.byId<HTMLButtonElement>('save-btn').click();
    await flushMicrotasks();
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: '生图配置已保存',
        message: 'ChatGPT 账号 · gpt-5.6',
      },
    });

    // 4. 切到手动端点：已保存密钥不回填明文，展示“已保存”徽章，且留空 api_key 可直接保存其他修改。
    const sourceManual = view.byId<HTMLInputElement>('source-manual');
    sourceManual.checked = true;
    sourceManual.dispatchEvent(new Event('change'));
    expect(view.byId('manual-section').hidden).toBe(false);

    const apiKeyInput = view.byId<HTMLInputElement>('manual-api-key');
    expect(apiKeyInput.type).toBe('password');
    expect(apiKeyInput.value).toBe('');
    expect(view.byId('manual-api-key-badge').hidden).toBe(false);
    expect(apiKeyInput.placeholder).toContain('留空保留原值');

    view.byId<HTMLInputElement>('manual-model').value = 'gpt-5.4';
    view.byId<HTMLButtonElement>('save-btn').click();
    await flushMicrotasks();

    const lastCall = calls[calls.length - 1];
    expect(lastCall.method).toBe('sidecar.set_config');
    expect(lastCall.payload).toMatchObject({
      source: 'manual',
      manual_endpoint: {
        protocol: 'chat_completions',
        base_url: 'https://openrouter.ai/api/v1',
        api_key: '',
        model: 'gpt-5.4',
      },
    });
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: '生图配置已保存',
        message: '手动端点 · gpt-5.4',
      },
    });

    view.close();
  });

  it('手动端点首次未保存密钥时校验拦截空 API Key，输入新密钥支持显隐切换且保存后自动清空并隐藏', async () => {
    const calls: Array<{ method: string; payload: unknown }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload) {
        calls.push({ method, payload });
        if (method === 'sidecar.get_config') {
          return {
            config: {
              source: 'manual',
              manual_endpoint: {
                protocol: 'responses',
                base_url: 'https://api.openai.com/v1',
                model: 'gpt-5.4',
                has_api_key: false,
              },
            },
            models: [],
            chatgpt: { logged_in: false, models: [] },
          };
        }
        return {};
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountImageSettingsScript(stars);
    await flushMicrotasks();

    expect(view.byId('manual-api-key-badge').hidden).toBe(true);

    // 1. 尚无已保存密钥且未填写时拦截保存。
    view.byId<HTMLButtonElement>('save-btn').click();
    await flushMicrotasks();
    expect(calls.some((c) => c.method === 'sidecar.set_config')).toBe(false);
    expect(view.byId('status').textContent).toContain('手动端点缺少 API Key');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'error',
        title: '生图配置校验失败',
        message: '手动端点缺少 API Key',
      },
    });

    // 2. 显隐切换仅作用于当前输入的临时内容；保存成功后清空输入框并恢复 password 掩码态。
    const apiKeyInput = view.byId<HTMLInputElement>('manual-api-key');
    const toggleBtn = view.byId<HTMLButtonElement>('toggle-api-key-btn');
    apiKeyInput.value = 'sk-fresh-secret';
    toggleBtn.click();
    expect(apiKeyInput.type).toBe('text');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');

    view.byId<HTMLButtonElement>('save-btn').click();
    await flushMicrotasks();

    expect(calls).toContainEqual({
      method: 'sidecar.set_config',
      payload: expect.objectContaining({
        source: 'manual',
        manual_endpoint: expect.objectContaining({
          api_key: 'sk-fresh-secret',
        }),
      }),
    });
    expect(apiKeyInput.value).toBe('');
    expect(apiKeyInput.type).toBe('password');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');
    expect(view.byId('manual-api-key-badge').hidden).toBe(false);

    view.close();
  });

  it('初始加载失败时禁用保存按钮防覆盖，点击刷新可恢复；并发刷新旧响应不覆盖新结果', async () => {
    let attempt = 0;
    const staleLoad = deferred<Record<string, unknown>>();
    const freshLoad = deferred<Record<string, unknown>>();

    const stars: MockStarsBridge = {
      async call(method) {
        if (method !== 'sidecar.get_config') return {};
        attempt += 1;
        if (attempt === 1) throw new Error('sidecar 启动中');
        if (attempt === 2) return staleLoad.promise;
        return freshLoad.promise;
      },
      execute: vi.fn().mockResolvedValue({ shown: true }),
    };

    const view = mountImageSettingsScript(stars);
    await flushMicrotasks();

    expect(view.byId('status').textContent).toContain('加载失败：sidecar 启动中');
    expect(view.byId<HTMLButtonElement>('save-btn').disabled).toBe(true);
    expect(view.byId<HTMLButtonElement>('reload-btn').disabled).toBe(false);

    // 连续触发两次刷新，后发请求先返回。
    view.byId<HTMLButtonElement>('reload-btn').click();
    view.byId<HTMLButtonElement>('reload-btn').disabled = false;
    view.byId<HTMLButtonElement>('reload-btn').click();

    freshLoad.resolve({
      config: {
        source: 'chatgpt',
        chatgpt_model: 'gpt-new',
        manual_endpoint: { protocol: 'responses', base_url: '', model: '', has_api_key: false },
      },
      models: [],
      chatgpt: { logged_in: true, models: ['gpt-new'] },
    });
    await flushMicrotasks();
    expect(view.byId<HTMLInputElement>('chatgpt-model').value).toBe('gpt-new');
    expect(view.byId<HTMLButtonElement>('save-btn').disabled).toBe(false);

    // 旧响应迟到不得覆盖最新结果。
    staleLoad.resolve({
      config: {
        source: 'chatgpt',
        chatgpt_model: 'gpt-stale',
        manual_endpoint: { protocol: 'responses', base_url: '', model: '', has_api_key: false },
      },
      models: [],
      chatgpt: { logged_in: false, models: [] },
    });
    await flushMicrotasks();
    expect(view.byId<HTMLInputElement>('chatgpt-model').value).toBe('gpt-new');

    view.close();
  });

  it('缺少 window.stars 时展示错误，pagehide 后解绑监听、清理定时器并忽略迟到响应', async () => {
    vi.useFakeTimers();

    const missingView = mountImageSettingsScript(undefined);
    await flushMicrotasks();
    expect(missingView.byId('status').textContent).toContain('未检测到繁星（Stars）桥接环境');
    expect(missingView.byId<HTMLButtonElement>('save-btn').disabled).toBe(true);
    missingView.close();

    const pending = deferred<Record<string, unknown>>();
    const call = vi.fn().mockReturnValue(pending.promise);
    const view = mountImageSettingsScript({ call });
    expect(call).toHaveBeenCalledTimes(1);

    view.close();
    pending.resolve({
      config: {
        source: 'chatgpt',
        chatgpt_model: 'gpt-late',
        manual_endpoint: { protocol: 'responses', base_url: '', model: '', has_api_key: false },
      },
      models: [],
      chatgpt: { logged_in: true, models: [] },
    });
    await flushMicrotasks();
    expect(view.byId<HTMLInputElement>('chatgpt-model').value).toBe('');

    view.byId<HTMLButtonElement>('reload-btn').disabled = false;
    view.byId<HTMLButtonElement>('reload-btn').click();
    await vi.advanceTimersByTimeAsync(5000);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('支持插件独立仿 Codex 浏览器/设备码登录、状态轮询、模型拉取与退出，并标示全局 SIWC 不支持原因', async () => {
    vi.useFakeTimers();
    const calls: Array<{ method: string; payload: unknown }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];
    let pollCount = 0;

    const stars: MockStarsBridge = {
      async call(method, payload) {
        calls.push({ method, payload });
        if (method === 'sidecar.get_config') {
          return {
            config: {
              source: 'chatgpt',
              chatgpt_model: '',
              manual_endpoint: { protocol: 'responses', base_url: '', model: '', has_api_key: false },
            },
            models: [
              {
                key: 'gpt-siwc',
                provider: 'ChatGPT',
                model: 'gpt-5.4',
                configured: false,
                unsupported_reason: 'ChatGPT 官方 OAuth（SIWC）当前不支持内置生图工具',
              },
            ],
            chatgpt: {
              logged_in: false,
              login_pending: false,
              models: ['gpt-5.5'],
            },
          };
        }
        if (method === 'sidecar.codex_auth_start') {
          const req = payload as { method?: string };
          if (req.method === 'device') {
            return { url: 'https://auth.openai.com/codex/device', user_code: 'ABCD-1234' };
          }
          return { url: 'https://auth.openai.com/oauth/authorize?client_id=app_test' };
        }
        if (method === 'sidecar.codex_auth_status') {
          pollCount += 1;
          if (pollCount === 1) {
            return { logged_in: false, login_pending: true };
          }
          return {
            logged_in: true,
            email: 'artist@example.com',
            plan_type: 'plus',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            login_pending: false,
          };
        }
        if (method === 'sidecar.codex_models') {
          return ['gpt-5.6-sol', 'gpt-5.5'];
        }
        if (method === 'sidecar.codex_auth_logout') {
          return { logged_in: false, login_pending: false };
        }
        return {};
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { ok: true };
      },
    };

    const view = mountImageSettingsScript(stars);
    await flushMicrotasks();

    // 1. 全局模型中 SIWC 模型明确提示不支持生图
    const globalSelect = view.byId<HTMLSelectElement>('global-model');
    expect(globalSelect.options[1]?.textContent).toContain('不支持生图');
    globalSelect.value = 'gpt-siwc';
    globalSelect.dispatchEvent(new Event('change'));
    expect(view.byId('global-hint').textContent).toContain('SIWC');

    // 2. 点击设备码登录：调用 sidecar.codex_auth_start + host.openExternal + 展示验证码
    view.byId<HTMLButtonElement>('codex-device-login-btn').click();
    await flushMicrotasks();
    expect(calls).toContainEqual({ method: 'sidecar.codex_auth_start', payload: { method: 'device' } });
    expect(executes).toContainEqual({
      commandId: 'host.openExternal',
      args: { url: 'https://auth.openai.com/codex/device' },
    });
    expect(view.byId('codex-pending-panel').hidden).toBe(false);
    expect(view.byId('codex-user-code').textContent).toBe('ABCD-1234');

    // 3. 轮询两次后登录完成：自动展示已登录邮箱并拉取模型列表
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    expect(view.byId('codex-pending-panel').hidden).toBe(false);

    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    expect(view.byId('codex-logged-in-panel').hidden).toBe(false);
    expect(view.byId('codex-email').textContent).toBe('artist@example.com');
    expect(calls).toContainEqual({ method: 'sidecar.codex_models', payload: {} });
    expect(view.byId<HTMLInputElement>('chatgpt-model').value).toBe('gpt-5.6-sol');

    // 4. 退出登录恢复未登录面板
    view.byId<HTMLButtonElement>('codex-logout-btn').click();
    await flushMicrotasks();
    expect(calls).toContainEqual({ method: 'sidecar.codex_auth_logout', payload: {} });
    expect(view.byId('codex-logged-out-panel').hidden).toBe(false);
    expect(view.byId('codex-usage-panel').hidden).toBe(true);

    view.close();
  });

  it('生图插件仿 Codex 已登录时自动加载并支持刷新用量额度与异常展示', async () => {
    let usageAttempt = 0;
    const calls: Array<{ method: string; payload: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload) {
        calls.push({ method, payload });
        if (method === 'sidecar.get_config') {
          return {
            config: {
              source: 'chatgpt',
              chatgpt_model: 'gpt-5.5',
              manual_endpoint: { protocol: 'responses', base_url: '', model: '', has_api_key: false },
            },
            models: [],
            chatgpt: {
              logged_in: true,
              email: 'quota@example.com',
              plan_type: 'pro',
              login_pending: false,
              models: ['gpt-5.5'],
            },
          };
        }
        if (method === 'sidecar.codex_auth_usage') {
          usageAttempt += 1;
          if (usageAttempt === 1) {
            return {
              plan_type: 'pro',
              allowed: true,
              limit_reached: false,
              windows: [
                { used_percent: 12.5, window_seconds: 18000, reset_at: Math.floor(Date.now() / 1000) + 3600 },
                { used_percent: 78, window_seconds: 604800 },
              ],
              extra_limits: [
                { name: '代码审查', windows: [], limit_reached: true },
              ],
              credits_balance: '12.50',
              credits_unlimited: false,
            };
          }
          if (usageAttempt === 2) {
            return {
              plan_type: 'pro',
              allowed: false,
              limit_reached: true,
              windows: [{ used_percent: 100, window_seconds: 18000 }],
              extra_limits: [],
              credits_unlimited: true,
            };
          }
          throw new Error('网络超时');
        }
        return {};
      },
      execute: vi.fn().mockResolvedValue({ ok: true }),
    };

    const view = mountImageSettingsScript(stars);
    await flushMicrotasks();

    // 1. 首次自动查询并渲染 5 小时 / 7 天窗口、附加限额与点数
    expect(calls.filter((c) => c.method === 'sidecar.codex_auth_usage')).toHaveLength(1);
    const usagePanel = view.byId('codex-usage-panel');
    expect(usagePanel.hidden).toBe(false);
    expect(view.byId('codex-usage-limit-badge').hidden).toBe(true);
    const bodyText = view.byId('codex-usage-body').textContent ?? '';
    expect(bodyText).toContain('5 小时额度');
    expect(bodyText).toContain('7 天额度');
    expect(bodyText).toContain('代码审查：已达上限');
    expect(bodyText).toContain('点数：12.50');

    // 2. 手动刷新：更新为已达上限与不限量点数
    view.byId<HTMLButtonElement>('codex-usage-refresh-btn').click();
    await flushMicrotasks();
    expect(calls.filter((c) => c.method === 'sidecar.codex_auth_usage')).toHaveLength(2);
    expect(view.byId('codex-usage-limit-badge').hidden).toBe(false);
    expect(view.byId('codex-usage-body').textContent).toContain('点数：不限量');

    // 3. 查询失败时展示错误提示
    view.byId<HTMLButtonElement>('codex-usage-refresh-btn').click();
    await flushMicrotasks();
    expect(view.byId('codex-usage-error').hidden).toBe(false);
    expect(view.byId('codex-usage-error').textContent).toContain('网络超时');

    view.close();
  });
});
