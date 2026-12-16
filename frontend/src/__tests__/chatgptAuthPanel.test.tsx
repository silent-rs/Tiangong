import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CHATGPT_PROVIDER_CONFIG,
  ChatGptAuthPanel,
  isChatGptOAuthProtocol,
} from '@/components/ChatGptAuthPanel';

const api = vi.hoisted(() => ({
  chatgptAuthStatus: vi.fn(),
  chatgptAuthStart: vi.fn(),
  chatgptAuthCompleteCallback: vi.fn(),
  chatgptAuthWait: vi.fn(),
  chatgptAuthCancel: vi.fn(),
  chatgptAuthLogout: vi.fn(),
  chatgptAuthRefresh: vi.fn(),
}));

const host = vi.hoisted(() => ({
  isWebHost: vi.fn(() => false),
  isRemoteWebHost: vi.fn(() => false),
}));

vi.mock('@/api/tauri', () => ({ api }));
vi.mock('@/api/host', () => host);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('ChatGptAuthPanel（Sign in with ChatGPT 官方 OAuth）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    host.isWebHost.mockReturnValue(false);
    host.isRemoteWebHost.mockReturnValue(false);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('协议常量与旧配置兼容判断正确', () => {
    expect(CHATGPT_PROVIDER_CONFIG.base_url).toBe('https://api.openai.com/v1');
    expect(CHATGPT_PROVIDER_CONFIG.protocol).toBe('chatgpt');
    expect(isChatGptOAuthProtocol('chatgpt')).toBe(true);
    expect(isChatGptOAuthProtocol('chatgpt_oauth')).toBe(true);
    expect(isChatGptOAuthProtocol('codex')).toBe(true);
    expect(isChatGptOAuthProtocol('openai')).toBe(false);
  });

  it('已登录且具备订阅权限时展示订阅标识、管理用量按钮，不支持旧设备码入口', async () => {
    api.chatgptAuthStatus.mockResolvedValue({
      logged_in: true,
      email: 'user@example.com',
      plan_type: 'plus',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      plan_usage_enabled: true,
      login_pending: false,
    });

    await act(async () => {
      root.render(<ChatGptAuthPanel />);
    });

    expect(container.textContent).toContain('user@example.com');
    expect(container.textContent).toContain('使用 ChatGPT 订阅额度');
    expect(container.textContent).toContain('管理用量');
    expect(container.textContent).not.toContain('设备码');
  });

  it('未授予 chatgpt.tokens.use.direct 权限时展示明确告警与重新授权入口', async () => {
    api.chatgptAuthStatus.mockResolvedValue({
      logged_in: true,
      email: 'limited@example.com',
      plan_usage_enabled: false,
      login_pending: false,
    });

    await act(async () => {
      root.render(<ChatGptAuthPanel />);
    });

    expect(container.textContent).toContain('chatgpt.tokens.use.direct');
    expect(container.textContent).toContain('重新授权');
  });

  it('远程配置模式下支持粘贴完整回调 URL 手动完成 SIWC 登录', async () => {
    host.isWebHost.mockReturnValue(true);
    host.isRemoteWebHost.mockReturnValue(true);
    vi.spyOn(window, 'open').mockImplementation(() => null);

    api.chatgptAuthStatus.mockResolvedValue({
      logged_in: false,
      plan_usage_enabled: false,
      login_pending: false,
    });
    api.chatgptAuthStart.mockResolvedValue({
      url: 'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client',
      redirect_uri: 'http://127.0.0.1:54321/auth/callback',
    });
    const waitPending = deferred<unknown>();
    api.chatgptAuthWait.mockReturnValue(waitPending.promise);
    api.chatgptAuthCompleteCallback.mockResolvedValue({
      logged_in: true,
      email: 'remote@example.com',
      plan_usage_enabled: true,
      login_pending: false,
    });

    const onStatusChange = vi.fn();
    await act(async () => {
      root.render(<ChatGptAuthPanel onStatusChange={onStatusChange} />);
    });

    const loginBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('登录 ChatGPT'),
    );
    expect(loginBtn).toBeTruthy();

    await act(async () => {
      loginBtn!.click();
    });

    const input = container.querySelector('input') as HTMLInputElement | null;
    expect(input).toBeTruthy();
    const nativeSetter = Object.getOwnPropertyDescriptor(
      window.HTMLInputElement.prototype,
      'value',
    )?.set;
    await act(async () => {
      nativeSetter?.call(
        input,
        'http://127.0.0.1:54321/auth/callback?code=c1&state=s1&client_id=oaiapp_1',
      );
      input!.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const completeBtn = [...container.querySelectorAll('button')].find((btn) =>
      btn.textContent?.includes('完成登录'),
    );
    expect(completeBtn).toBeTruthy();
    await act(async () => {
      completeBtn!.click();
    });

    expect(api.chatgptAuthCompleteCallback).toHaveBeenCalledWith(
      'http://127.0.0.1:54321/auth/callback?code=c1&state=s1&client_id=oaiapp_1',
    );
    expect(container.textContent).toContain('remote@example.com');
    expect(onStatusChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ logged_in: true, email: 'remote@example.com' }),
    );
  });
});
