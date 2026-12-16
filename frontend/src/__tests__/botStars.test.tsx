import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlotContributionEntry } from '@/api/tauri';
import { MessageRenderHost } from '@/components/MessageRenderHost';
import { PluginSandbox } from '@/components/PluginSandbox';
import { ToastProvider } from '@/components/Toast';
import type { HostMessageContext } from '@/components/pluginHostContext';
import { resetSlotContributionCache } from '@/hooks/useSlotContributions';
import { parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import { getTiangongStarsRuntime } from '@/plugin-host/tiangongStars';
import { useStore } from '@/store/useStore';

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

const BOT_ROOT = path.resolve(import.meta.dirname, '../../../plugins/tiangong-plugin-bot');
const botManifest = JSON.parse(fs.readFileSync(path.join(BOT_ROOT, 'plugin.json'), 'utf-8'));
const settingsHtml = fs.readFileSync(path.join(BOT_ROOT, 'app/settings.html'), 'utf-8');
const imMessageHtml = fs.readFileSync(path.join(BOT_ROOT, 'app/im-message.html'), 'utf-8');

const imMessageContribution: SlotContributionEntry = {
  plugin_id: 'bot',
  contribution_id: 'im-message',
  slot: 'session.message-item',
  title: 'IM 消息',
  description: '飞书 / QQ / 微信入站消息的渠道卡片',
  icon: '',
  group: '',
  has_view: true,
  open_mode: 'singleton',
  sandbox: 'shadow',
  source: 'manifest',
  render: 'replace',
};

interface MockStarsBridge {
  call: (method: string, payload?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
  execute?: (commandId: string, args?: unknown) => Promise<unknown>;
}

const activeCleanups: Array<() => void> = [];

function mountSettingsScript(stars: MockStarsBridge | undefined) {
  const doc = new DOMParser().parseFromString(settingsHtml, 'text/html');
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

async function flushMicrotasks(rounds = 16) {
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

function getAllImMessageShadows(rootEl: ParentNode): ShadowRoot[] {
  const shadows: ShadowRoot[] = [];
  for (const host of rootEl.querySelectorAll('[data-stars-slot-host="bot"]')) {
    const anchor = host.querySelector('star-anchor') as HTMLElement | null;
    const shadowHost = anchor?.shadowRoot?.querySelector('[data-star-shadow-host]') as HTMLElement | null;
    if (shadowHost?.shadowRoot) shadows.push(shadowHost.shadowRoot);
  }
  return shadows;
}

function findShadowByMessageId(rootEl: ParentNode, messageId: string): ShadowRoot | null {
  return (
    getAllImMessageShadows(rootEl).find(
      (sr) => sr.getElementById('im-card')?.dataset.messageId === messageId,
    ) ?? null
  );
}

describe('Bot 插件繁星化（settings.plugin-page 原位 iframe + session.message-item 原位 Shadow）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resetSlotContributionCache();
    useStore.setState({ activeSessionId: 'session-a' });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    api.listSlotContributions.mockImplementation(async (slot: string) =>
      slot === 'session.message-item' ? [imMessageContribution] : [],
    );
    api.pluginOpenEntry.mockImplementation(async (_pluginId: string, contributionId: string) =>
      contributionId === 'im-message' ? imMessageHtml : settingsHtml,
    );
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
    resetSlotContributionCache();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('清单保持原位入口与最小权限，两处 HTML 均声明原位 stars-ui 且移除旧 postMessage 样板', () => {
    expect(botManifest.version).toBe('0.2.0');
    expect(botManifest.permissions).toEqual(['tool.provide', 'sidecar.invoke', 'bridge.call']);
    expect(botManifest.ui.contributions).toHaveLength(2);
    expect(botManifest.ui.contributions[0]).toMatchObject({
      slot: 'settings.plugin-page',
      id: 'bot-settings',
      entry: 'app/settings.html',
      sandbox: 'iframe',
    });
    expect(botManifest.ui.contributions[1]).toMatchObject({
      slot: 'session.message-item',
      id: 'im-message',
      entry: 'app/im-message.html',
      sandbox: 'shadow',
      render: 'replace',
      context: ['session', 'message'],
    });

    const settingsMeta = parseStarsPluginMeta(settingsHtml);
    expect(settingsMeta).not.toBeNull();
    expect(settingsMeta?.anchor).toBeUndefined();
    expect(settingsMeta?.selector).toBeUndefined();
    expect(settingsMeta?.autoSize).toBeUndefined();
    expect(settingsHtml).not.toContain('tiangong_host_context');
    expect(settingsHtml).not.toContain('plugin_host_ready');
    expect(settingsHtml).not.toContain('window.parent.postMessage');
    expect(settingsHtml).not.toContain('window.confirm(');

    const imMeta = parseStarsPluginMeta(imMessageHtml);
    expect(imMeta).not.toBeNull();
    expect(imMeta?.anchor).toBeUndefined();
    expect(imMeta?.selector).toBeUndefined();
  });

  it.each(['main', 'config'] as const)(
    '设置页在 %s 窗口（含 role="dialog" 设置弹窗）原位全铺满挂载，支持 host.notify 与启停无残留',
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
                          pluginId="bot"
                          contributionId="bot-settings"
                          sandbox="iframe"
                          html={settingsHtml}
                        />
                      </div>,
                      document.body,
                    )
                  ) : (
                    <div className="flex flex-col">
                      <PluginSandbox
                        pluginId="bot"
                        contributionId="bot-settings"
                        sandbox="iframe"
                        html={settingsHtml}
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

      const anchor = document.querySelector('[data-stars-slot-host="bot"] star-anchor') as HTMLElement;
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
      expect(iframe.srcdoc).toContain('id="confirm-dialog"');

      await act(async () => {
        await engine.commands.execute(
          {
            ownerId: 'bot',
            mountId: host.inspect().mounts[0].id,
            anchor: anchor.getAttribute('name') || 'slot.bot',
            trust: 'sandboxed',
          },
          'host.notify',
          { type: 'success', title: '“飞书”已启动' },
        );
      });
      expect(document.body.textContent).toContain('“飞书”已启动');

      act(() => engine.setSafeMode(true));
      expect(getIframes()).toHaveLength(0);
      act(() => engine.setSafeMode(false));
      expect(getIframes()).toHaveLength(1);

      await render(false);
      expect(document.querySelector('[data-stars-slot-host="bot"]')).toBeNull();
      expect(host.inspect().mounts).toHaveLength(0);

      await render(true);
      expect(host.inspect().mounts).toHaveLength(1);
    },
  );

  it('设置页渲染各平台状态与 Server 告警，启停与解绑具备单平台并发锁、页内确认与 host.notify 提醒', async () => {
    let platforms = [
      {
        id: 'feishu',
        name: '飞书',
        configured: true,
        enabled: true,
        account: 'cli_a1b2c3',
        connection: 'running',
        migrated_from: { source: 'legacy-feishu', credentials: 'manual', targets: true, skipped: ['backup'] },
      },
      {
        id: 'qq',
        name: 'QQ',
        configured: true,
        enabled: false,
        account: '102030',
        connection: 'stopped',
        migrated_from: null,
      },
      {
        id: 'weixin',
        name: '微信',
        configured: false,
        enabled: true,
        account: null,
        connection: 'unconfigured',
        migrated_from: null,
      },
    ];
    let targets = [
      {
        target_id: 'fs-chat-1',
        platform: 'feishu',
        label: '研发群',
        kind: 'group',
        enabled: true,
        availability: 'ready',
        last_seen_at: '2026-12-16 19:00',
      },
      {
        target_id: 'qq-user-1',
        platform: 'qq',
        label: '张三',
        kind: 'private',
        enabled: true,
        availability: 'reply_window',
        last_seen_at: '2026-12-16 18:30',
        limitation: '剩余 3 次回复',
      },
    ];

    const stopDeferred = deferred<Record<string, unknown>>();
    const calls: Array<{ method: string; payload: unknown; options?: { timeoutMs?: number } }> = [];
    const notifies: Array<Record<string, unknown>> = [];

    const ui = mountSettingsScript({
      async call(method, payload, options) {
        calls.push({ method, payload, options });
        if (method === 'sidecar.status') {
          return {
            server_available: false,
            platforms: platforms.map((item) => ({ ...item })),
            targets: targets.map((item) => ({ ...item })),
          };
        }
        if (method === 'sidecar.set_enabled') {
          const args = payload as { platform: string; enabled: boolean };
          if (args.platform === 'feishu' && !args.enabled) {
            await stopDeferred.promise;
          }
          platforms = platforms.map((item) =>
            item.id === args.platform
              ? { ...item, enabled: args.enabled, connection: args.enabled ? 'running' : 'stopped' }
              : item,
          );
          return { platform: args.platform, enabled: args.enabled };
        }
        if (method === 'sidecar.clear_credentials') {
          const args = payload as { platform: string };
          platforms = platforms.map((item) =>
            item.id === args.platform
              ? { ...item, configured: false, account: null, connection: 'unconfigured' }
              : item,
          );
          return { cleared: true };
        }
        return {};
      },
      async execute(commandId, args) {
        if (commandId === 'host.notify') {
          notifies.push(args as Record<string, unknown>);
        }
        return { shown: true };
      },
    });

    await flushMicrotasks();

    // 1. 首屏 status 调用显式携带 65s 超时，显示 Server 告警与三平台状态。
    expect(calls[0]).toEqual({
      method: 'sidecar.status',
      payload: {},
      options: { timeoutMs: 65000 },
    });
    expect(ui.byId('server-alert').hidden).toBe(false);
    expect(ui.byId('server-alert').textContent).toContain('天工 Server 未运行');
    const feishuCard = ui.mount.querySelector('.card[data-platform="feishu"]')!;
    const qqCard = ui.mount.querySelector('.card[data-platform="qq"]')!;
    const wxCard = ui.mount.querySelector('.card[data-platform="weixin"]')!;
    expect(feishuCard.textContent).toContain('运行中');
    expect(feishuCard.textContent).toContain('cli_a1b2c3');
    expect(feishuCard.textContent).toContain('1 个推送目标');
    expect(qqCard.textContent).toContain('已停止');
    expect(wxCard.textContent).toContain('待配置');

    // 2. 停止飞书期间该平台按钮全部锁定，连击不会触发第二次 set_enabled。
    const stopBtn = feishuCard.querySelector<HTMLButtonElement>('button[data-action="stop"]')!;
    stopBtn.click();
    await flushMicrotasks(4);
    const lockedStopBtn = ui.mount.querySelector<HTMLButtonElement>(
      '.card[data-platform="feishu"] button[data-action="stop"]',
    )!;
    expect(lockedStopBtn.disabled).toBe(true);
    lockedStopBtn.click();
    expect(calls.filter((c) => c.method === 'sidecar.set_enabled')).toHaveLength(1);

    stopDeferred.resolve({});
    await flushMicrotasks();
    expect(notifies).toContainEqual({ type: 'success', title: '“飞书”已停止' });
    expect(ui.mount.querySelector('.card[data-platform="feishu"]')?.textContent).toContain('已停止');

    // 3. 解除绑定先弹页内确认框：点取消不调用 sidecar；点确定调用 clear_credentials 并刷新为待配置。
    ui.mount.querySelector<HTMLButtonElement>('.card[data-platform="qq"] button[data-action="unbind"]')!.click();
    expect(ui.byId('confirm-dialog').hidden).toBe(false);
    expect(ui.byId('confirm-text').textContent).toContain('QQ');
    ui.byId('confirm-no').click();
    await flushMicrotasks();
    expect(ui.byId('confirm-dialog').hidden).toBe(true);
    expect(calls.filter((c) => c.method === 'sidecar.clear_credentials')).toHaveLength(0);

    ui.mount.querySelector<HTMLButtonElement>('.card[data-platform="qq"] button[data-action="unbind"]')!.click();
    ui.byId('confirm-yes').click();
    await flushMicrotasks();
    expect(calls.filter((c) => c.method === 'sidecar.clear_credentials')).toHaveLength(1);
    expect(notifies).toContainEqual({ type: 'success', title: '已解除“QQ”绑定' });
    expect(ui.mount.querySelector('.card[data-platform="qq"]')?.textContent).toContain('待配置');
  });

  it('设置页支持手动保存校验锁定、扫码二维码净化与代际防乱序、日志与推送授权管理及 pagehide 清理', async () => {
    vi.useFakeTimers();

    let platforms = [
      {
        id: 'feishu',
        name: '飞书',
        configured: false,
        enabled: true,
        account: null,
        connection: 'unconfigured',
        migrated_from: null,
      },
      {
        id: 'weixin',
        name: '微信',
        configured: true,
        enabled: true,
        account: 'tok1****9999',
        connection: 'running',
        migrated_from: null,
      },
    ];
    let targets = [
      {
        target_id: 'wx-target-1',
        platform: 'weixin',
        label: '测试私聊',
        kind: 'private',
        enabled: true,
        availability: 'reply_window',
        last_seen_at: '2026-12-16 19:50',
        limitation: '仅最近一条消息可回复',
      },
    ];

    const saveDeferred = deferred<Record<string, unknown>>();
    const firstLogDeferred = deferred<{ content: string; truncated: boolean }>();
    const secondLogDeferred = deferred<{ content: string; truncated: boolean }>();
    let logCallCount = 0;
    let pollCount = 0;
    const staleBeginDeferred = deferred<Record<string, unknown>>();
    let beginCallCount = 0;
    const calls: Array<{ method: string; payload: unknown }> = [];
    const notifies: Array<Record<string, unknown>> = [];

    const ui = mountSettingsScript({
      async call(method, payload) {
        calls.push({ method, payload });
        if (method === 'sidecar.status') {
          return {
            server_available: true,
            platforms: platforms.map((item) => ({ ...item })),
            targets: targets.map((item) => ({ ...item })),
          };
        }
        if (method === 'sidecar.save_credentials') {
          await saveDeferred.promise;
          const args = payload as { platform: string; credentials: { app_id?: string } };
          platforms = platforms.map((item) =>
            item.id === args.platform
              ? { ...item, configured: true, account: args.credentials.app_id || 'saved', connection: 'running' }
              : item,
          );
          return { saved: true };
        }
        if (method === 'sidecar.provision_begin') {
          beginCallCount += 1;
          if (beginCallCount === 1) {
            return staleBeginDeferred.promise;
          }
          return {
            qr_svg:
              '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10" onload="alert(1)"><script>window.__xss=1</script><rect x="0" y="0" width="10" height="10" fill="#fff"/><path d="M1 1h2v2H1z" fill="#000"/></svg>',
            interval: 2,
            token: 'qr-session-2',
          };
        }
        if (method === 'sidecar.provision_poll') {
          pollCount += 1;
          if (pollCount === 1) {
            return { status: 'pending', retry_after: 2 };
          }
          platforms = platforms.map((item) =>
            item.id === 'weixin' ? { ...item, account: 'tok2****8888' } : item,
          );
          return { status: 'success' };
        }
        if (method === 'sidecar.read_log') {
          logCallCount += 1;
          return logCallCount === 1 ? firstLogDeferred.promise : secondLogDeferred.promise;
        }
        if (method === 'sidecar.delete_push_target') {
          const args = payload as { target_id: string };
          targets = targets.filter((item) => item.target_id !== args.target_id);
          return { deleted: true };
        }
        return {};
      },
      async execute(commandId, args) {
        if (commandId === 'host.notify') {
          notifies.push(args as Record<string, unknown>);
        }
        return { shown: true };
      },
    });

    await flushMicrotasks();

    // 1. 打开飞书手动配置：缺省校验不发起调用，支持密码显隐切换与提交锁定。
    ui.mount.querySelector<HTMLButtonElement>('.card[data-platform="feishu"] button[data-action="config"]')!.click();
    expect(ui.byId('config-dialog').hidden).toBe(false);
    ui.byId<HTMLButtonElement>('config-save').click();
    expect(ui.byId('config-error').hidden).toBe(false);
    expect(ui.byId('config-error').textContent).toContain('App ID');
    expect(calls.filter((c) => c.method === 'sidecar.save_credentials')).toHaveLength(0);

    const secretInput = ui.byId<HTMLInputElement>('field-app_secret');
    const toggleBtn = ui.mount.querySelector<HTMLButtonElement>('button[data-toggle-secret="field-app_secret"]')!;
    expect(secretInput.type).toBe('password');
    toggleBtn.click();
    expect(secretInput.type).toBe('text');
    toggleBtn.click();
    expect(secretInput.type).toBe('password');

    ui.byId<HTMLInputElement>('field-app_id').value = 'cli_demo';
    secretInput.value = 'sec_demo';
    ui.byId<HTMLButtonElement>('config-save').click();
    await flushMicrotasks(4);

    // 提交期间保存/取消/扫码按钮全部锁定，且 Escape 不能关闭。
    expect(ui.byId<HTMLButtonElement>('config-save').disabled).toBe(true);
    expect(ui.byId<HTMLButtonElement>('config-cancel').disabled).toBe(true);
    expect(ui.byId<HTMLButtonElement>('scan-btn').disabled).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(ui.byId('config-dialog').hidden).toBe(false);

    saveDeferred.resolve({});
    await flushMicrotasks();
    expect(ui.byId('config-dialog').hidden).toBe(true);
    expect(notifies).toContainEqual({ type: 'success', title: '“飞书”配置已保存' });

    // 2. 扫码防乱序与 SVG 净化：首次 begin 在关闭弹窗后才返回，不应污染界面；第二次正常扫码轮询完成。
    ui.mount.querySelector<HTMLButtonElement>('.card[data-platform="weixin"] button[data-action="config"]')!.click();
    ui.byId<HTMLButtonElement>('scan-btn').click();
    ui.byId<HTMLButtonElement>('config-cancel').click();
    expect(ui.byId('config-dialog').hidden).toBe(true);

    staleBeginDeferred.resolve({
      qr_svg: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg>',
      interval: 1,
      token: 'stale-session',
    });
    await flushMicrotasks();
    expect(ui.byId('qr').childElementCount).toBe(0);

    // 重新打开微信配置并发起第二次扫码。
    ui.mount.querySelector<HTMLButtonElement>('.card[data-platform="weixin"] button[data-action="config"]')!.click();
    ui.byId<HTMLButtonElement>('scan-btn').click();
    await flushMicrotasks();
    expect(ui.byId('qr-wrap').hidden).toBe(false);
    const renderedSvg = ui.byId('qr').querySelector('svg')!;
    expect(renderedSvg).toBeTruthy();
    expect(renderedSvg.getAttribute('onload')).toBeNull();
    expect(renderedSvg.querySelector('script')).toBeNull();
    expect(renderedSvg.querySelector('path')).toBeTruthy();

    // 第 1 次轮询返回 pending，第 2 次轮询返回 success 后自动刷新、通知并关闭弹窗。
    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    expect(pollCount).toBe(1);
    expect(ui.byId('config-dialog').hidden).toBe(false);

    await vi.advanceTimersByTimeAsync(2000);
    await flushMicrotasks();
    expect(pollCount).toBe(2);
    expect(ui.byId('config-dialog').hidden).toBe(true);
    expect(notifies).toContainEqual({
      type: 'success',
      title: '“微信”扫码配置完成',
      message: '已连接并启动',
    });

    // 3. 日志防乱序：打开日志弹窗后立即关闭再重开，加载期刷新按钮锁定，后发请求先返回后迟到的旧日志响应不覆写最新内容。
    const logBtn = ui.mount.querySelector<HTMLButtonElement>('.card[data-platform="weixin"] button[data-action="log"]')!;
    logBtn.click();
    expect(ui.byId<HTMLButtonElement>('log-refresh').disabled).toBe(true);
    ui.byId<HTMLButtonElement>('log-close').click();
    logBtn.click();
    secondLogDeferred.resolve({ content: 'NEW LOG LINE', truncated: true });
    await flushMicrotasks();
    expect(ui.byId('log-content').textContent).toBe('NEW LOG LINE');
    expect(ui.byId('log-truncated').hidden).toBe(false);
    expect(ui.byId<HTMLButtonElement>('log-refresh').disabled).toBe(false);

    firstLogDeferred.resolve({ content: 'STALE LOG LINE', truncated: false });
    await flushMicrotasks();
    expect(ui.byId('log-content').textContent).toBe('NEW LOG LINE');
    expect(ui.byId('log-truncated').hidden).toBe(false);
    ui.byId<HTMLButtonElement>('log-close').click();
    expect(ui.byId('log-dialog').hidden).toBe(true);

    // 4. 推送授权管理与删除确认。
    ui.mount.querySelector<HTMLButtonElement>('.card[data-platform="weixin"] button[data-action="targets"]')!.click();
    expect(ui.byId('targets-dialog').hidden).toBe(false);
    expect(ui.byId('targets').textContent).toContain('测试私聊');
    expect(ui.byId('targets').textContent).toContain('回复窗口');

    ui.byId('targets').querySelector<HTMLButtonElement>('button[data-action="delete-target"]')!.click();
    expect(ui.byId('confirm-dialog').hidden).toBe(false);
    ui.byId('confirm-yes').click();
    await flushMicrotasks();
    expect(ui.byId('targets').textContent).toContain('暂无已发现的推送目标');

    // 5. pagehide 清理：正在等待确认或轮询的定时器被立即中止，不会报错或滞留回调。
    ui.byId<HTMLButtonElement>('targets-close').click();
    ui.mount.querySelector<HTMLButtonElement>('.card[data-platform="weixin"] button[data-action="config"]')!.click();
    ui.byId<HTMLButtonElement>('scan-btn').click();
    await flushMicrotasks();
    const pollsBeforeClose = pollCount;
    ui.close();
    await vi.advanceTimersByTimeAsync(10000);
    await flushMicrotasks();
    expect(pollCount).toBe(pollsBeforeClose);
  });

  it('IM 消息卡片并发渲染飞书/QQ/微信渠道来源、多媒体附件与协议安全过滤，支持就地更新', async () => {
    const feishuMessage: HostMessageContext = {
      id: 'msg-feishu',
      role: 'user',
      text: '请帮我汇总周报',
      attachments: [
        { kind: 'image', path: '/tmp/chart.png', url: 'https://asset.localhost/chart.png', name: '周报图表.png' },
        { kind: 'file', path: '/tmp/report.pdf', url: 'https://asset.localhost/report.pdf', name: 'report.pdf' },
      ],
    };
    const qqMessage: HostMessageContext = {
      id: 'msg-qq',
      role: 'user',
      text: '查一下今天日程',
      attachments: [
        { kind: 'audio', path: '/tmp/voice.ogg', url: 'blob:https://tiangong.local/voice-1', name: '语音.ogg' },
        { kind: 'file', path: 'javascript:alert(1)', url: 'javascript:alert(1)', name: '恶意链接.txt' },
      ],
    };
    const weixinMessage: HostMessageContext = {
      id: 'msg-weixin',
      role: 'user',
      text: '',
      attachments: [
        { kind: 'video', path: '/tmp/clip.mp4', url: 'https://asset.localhost/clip.mp4', name: 'clip.mp4' },
      ],
    };

    const renderCards = (feishuText: string) =>
      act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <MessageRenderHost
              render={{
                plugin: 'bot',
                view: 'im-message',
                data: { platform: 'feishu', channel: '飞书私聊', target_id: 't-fs-1', limited: false },
              }}
              message={{ ...feishuMessage, text: feishuText }}
              fallback={<div>fallback-feishu</div>}
            />
            <MessageRenderHost
              render={{
                plugin: 'bot',
                view: 'im-message',
                data: { platform: 'qq', channel: 'QQ 私聊', target_id: 't-qq-1', limited: true },
              }}
              message={qqMessage}
              fallback={<div>fallback-qq</div>}
            />
            <MessageRenderHost
              render={{
                plugin: 'bot',
                view: 'im-message',
                data: { platform: 'weixin', channel: '微信群聊', target_id: null, limited: false },
              }}
              message={weixinMessage}
              fallback={<div>fallback-weixin</div>}
            />
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

    await renderCards('请帮我汇总周报');
    const { host } = getTiangongStarsRuntime();
    expect(host.inspect().mounts).toHaveLength(3);

    const feishuShadow = findShadowByMessageId(container, 'msg-feishu')!;
    expect(feishuShadow).toBeTruthy();
    expect(feishuShadow.getElementById('im-card')?.dataset.platform).toBe('feishu');
    expect(feishuShadow.getElementById('im-channel')?.textContent).toBe('飞书私聊');
    expect(feishuShadow.getElementById('im-hint')?.textContent).toBe('经 Bot 推送回复');
    expect(feishuShadow.getElementById('im-hint')?.title).toBe('target_id=t-fs-1');
    expect(feishuShadow.getElementById('im-body')?.textContent).toBe('请帮我汇总周报');
    expect(feishuShadow.querySelector<HTMLImageElement>('img')?.src).toBe('https://asset.localhost/chart.png');
    expect(feishuShadow.querySelector<HTMLAnchorElement>('a')?.href).toBe('https://asset.localhost/report.pdf');

    const qqShadow = findShadowByMessageId(container, 'msg-qq')!;
    expect(qqShadow.getElementById('im-card')?.dataset.platform).toBe('qq');
    expect(qqShadow.getElementById('im-hint')?.textContent).toBe('经 Bot 推送回复 · 回复次数有限');
    expect(qqShadow.querySelector('audio')).toBeTruthy();
    // 危险 javascript: 链接被降级为纯文本，不生成可执行 <a>。
    expect(qqShadow.querySelector('a')).toBeNull();
    expect(qqShadow.querySelector('.im-file-label')?.textContent).toBe('恶意链接.txt');

    const wxShadow = findShadowByMessageId(container, 'msg-weixin')!;
    expect(wxShadow.getElementById('im-card')?.dataset.platform).toBe('weixin');
    expect(wxShadow.getElementById('im-hint')?.textContent).toBe('直接回复');
    expect(wxShadow.getElementById('im-body')?.hidden).toBe(true);
    expect(wxShadow.querySelector('video')).toBeTruthy();

    // 就地更新飞书消息正文，同一 Shadow 视图就地刷新不重建。
    await renderCards('已补充附件说明');
    const updatedFeishuShadow = findShadowByMessageId(container, 'msg-feishu')!;
    expect(updatedFeishuShadow).toBe(feishuShadow);
    expect(updatedFeishuShadow.getElementById('im-body')?.textContent).toBe('已补充附件说明');
  });

  it('IM 消息卡片双会话切换、安全模式旁路与卸载清理无串话和残留挂载', async () => {
    const msgA: HostMessageContext = {
      id: 'im-a',
      role: 'user',
      text: '来自会话 A 的飞书消息',
      attachments: [],
    };
    const msgB: HostMessageContext = {
      id: 'im-b',
      role: 'user',
      text: '来自会话 B 的微信消息',
      attachments: [],
    };

    const renderSession = (
      sessionId: string,
      entry: { message: HostMessageContext; platform: string; channel: string } | null,
    ) =>
      act(async () => {
        useStore.setState({ activeSessionId: sessionId });
        root.render(
          <TiangongStarsRoot role="main">
            {entry && (
              <MessageRenderHost
                key={entry.message.id}
                render={{
                  plugin: 'bot',
                  view: 'im-message',
                  data: { platform: entry.platform, channel: entry.channel, target_id: `t-${sessionId}` },
                }}
                message={entry.message}
                fallback={<div>fallback</div>}
              />
            )}
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

    await renderSession('session-a', { message: msgA, platform: 'feishu', channel: '飞书私聊' });
    const { host, engine } = getTiangongStarsRuntime();
    expect(host.inspect().mounts).toHaveLength(1);
    expect(findShadowByMessageId(container, 'im-a')?.getElementById('im-body')?.textContent).toBe(
      '来自会话 A 的飞书消息',
    );

    await renderSession('session-b', { message: msgB, platform: 'weixin', channel: '微信私聊' });
    expect(host.inspect().mounts).toHaveLength(1);
    expect(findShadowByMessageId(container, 'im-a')).toBeNull();
    expect(findShadowByMessageId(container, 'im-b')?.getElementById('im-body')?.textContent).toBe(
      '来自会话 B 的微信消息',
    );

    await act(async () => {
      engine.setSafeMode(true);
      await flushMicrotasks();
    });
    expect(getAllImMessageShadows(container)).toHaveLength(0);

    await act(async () => {
      engine.setSafeMode(false);
      await flushMicrotasks();
    });
    expect(getAllImMessageShadows(container)).toHaveLength(1);
    expect(findShadowByMessageId(container, 'im-b')?.getElementById('im-body')?.textContent).toBe(
      '来自会话 B 的微信消息',
    );

    await renderSession('session-b', null);
    expect(host.inspect().mounts).toHaveLength(0);
    expect(getAllImMessageShadows(container)).toHaveLength(0);
  });
});
