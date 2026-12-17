import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlotContributionEntry } from '@/api/tauri';
import { GlobalStatusPluginHost } from '@/components/GlobalStatusPluginHost';
import { InputOverlayPluginHost } from '@/components/InputOverlayPluginHost';
import { MessagePluginHost } from '@/components/MessagePluginHost';
import { MessageRenderHost } from '@/components/MessageRenderHost';
import { PluginSandbox } from '@/components/PluginSandbox';
import { ToastProvider } from '@/components/Toast';
import type { HostMessageContext } from '@/components/pluginHostContext';
import { resetSlotContributionCache } from '@/hooks/useSlotContributions';
import { parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import { getTiangongStarsRuntime } from '@/plugin-host/tiangongStars';
import { useStore } from '@/store/useStore';

type BridgeEventListener = (event: {
  plugin_id: string;
  channel: string;
  payload: string;
}) => void;

type OverlayEventListener = (event: {
  plugin_id: string;
  visible: boolean;
  session_id?: string | null;
  hint?: string | null;
}) => void;

const bridgeListeners = vi.hoisted(() => new Set<BridgeEventListener>());
const overlayListeners = vi.hoisted(() => new Set<OverlayEventListener>());

const api = vi.hoisted(() => ({
  onPluginsChanged: vi.fn(),
  listSlotContributions: vi.fn(),
  pluginOpenEntry: vi.fn(),
  pluginReadEntryResource: vi.fn(),
  bridgeSubscribe: vi.fn(),
  bridgeUnsubscribe: vi.fn(),
  onBridgeEvent: vi.fn(),
  bridgeCall: vi.fn(),
  onSessionInputOverlay: vi.fn(),
}));
vi.mock('@/api/tauri', () => ({ api }));
vi.mock('@/hooks/useTheme', () => ({ useResolvedTheme: () => 'light' }));

const VOLC_ROOT = path.resolve(
  import.meta.dirname,
  '../../../plugins/tiangong-plugin-volcengine',
);
const volcManifest = JSON.parse(fs.readFileSync(path.join(VOLC_ROOT, 'plugin.json'), 'utf-8'));
const settingsHtml = fs.readFileSync(path.join(VOLC_ROOT, 'app/settings.html'), 'utf-8');
const voiceInputHtml = fs.readFileSync(path.join(VOLC_ROOT, 'app/voice-input.html'), 'utf-8');
const voiceOverlayHtml = fs.readFileSync(path.join(VOLC_ROOT, 'app/voice-overlay.html'), 'utf-8');
const voiceBubbleHtml = fs.readFileSync(path.join(VOLC_ROOT, 'app/voice-bubble.html'), 'utf-8');
const messageReadHtml = fs.readFileSync(path.join(VOLC_ROOT, 'app/message-read.html'), 'utf-8');
const autoReadHtml = fs.readFileSync(path.join(VOLC_ROOT, 'app/auto-read.html'), 'utf-8');

const HTML_BY_CONTRIBUTION: Record<string, string> = {
  'volcengine-settings': settingsHtml,
  'voice-input': voiceInputHtml,
  'voice-overlay': voiceOverlayHtml,
  'voice-bubble': voiceBubbleHtml,
  'message-read': messageReadHtml,
  'auto-read': autoReadHtml,
};

function makeContribution(
  slot: string,
  contributionId: string,
  extra: Partial<SlotContributionEntry> = {},
): SlotContributionEntry {
  return {
    plugin_id: 'volcengine',
    contribution_id: contributionId,
    slot,
    title: contributionId,
    description: '',
    icon: '',
    group: '',
    has_view: true,
    open_mode: 'singleton',
    sandbox: slot === 'settings.plugin-page' ? 'iframe' : 'shadow',
    source: 'manifest',
    ...extra,
  };
}

const VOLC_CONTRIBUTIONS: SlotContributionEntry[] = [
  makeContribution('settings.plugin-page', 'volcengine-settings'),
  makeContribution('session.input-action', 'voice-input'),
  makeContribution('session.input-overlay', 'voice-overlay'),
  makeContribution('session.message-action', 'message-read'),
  makeContribution('session.message-item', 'voice-bubble', { render: 'replace' }),
  makeContribution('global.status-item', 'auto-read'),
];

interface MockStarsBridge {
  call: (method: string, payload?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
  execute?: (commandId: string, args?: unknown) => Promise<unknown>;
}

const activeCleanups: Array<() => void> = [];

function mountVolcSettingsScript(stars: MockStarsBridge | undefined) {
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

function emitBridgeEvent(pluginId: string, channel: string, payload: string) {
  for (const listener of [...bridgeListeners]) {
    listener({ plugin_id: pluginId, channel, payload });
  }
}

function emitOverlayEvent(event: {
  plugin_id: string;
  visible: boolean;
  session_id?: string | null;
  hint?: string | null;
}) {
  for (const listener of [...overlayListeners]) {
    listener(event);
  }
}

async function flushMicrotasks(rounds = 20) {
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

function getAllVolcShadows(rootEl: ParentNode = document): ShadowRoot[] {
  const shadows: ShadowRoot[] = [];
  for (const host of rootEl.querySelectorAll('[data-stars-slot-host="volcengine"]')) {
    const anchor = host.querySelector('star-anchor') as HTMLElement | null;
    const shadowHost = anchor?.shadowRoot?.querySelector('[data-star-shadow-host]') as HTMLElement | null;
    if (shadowHost?.shadowRoot) shadows.push(shadowHost.shadowRoot);
  }
  return shadows;
}

function findShadowWithId(id: string, rootEl: ParentNode = document): ShadowRoot | null {
  return getAllVolcShadows(rootEl).find((sr) => Boolean(sr.getElementById(id))) ?? null;
}

describe('Volcengine 插件繁星化（6 入口全量原位视图与语音联动）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    localStorage.clear();
    delete (window as unknown as Record<symbol, unknown>)[
      Symbol.for('tiangong.volcengine.playback-owner')
    ];
    resetSlotContributionCache();
    bridgeListeners.clear();
    overlayListeners.clear();
    useStore.setState({ activeSessionId: 'session-a', newConversationId: null });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    api.listSlotContributions.mockImplementation(async (slot: string) =>
      VOLC_CONTRIBUTIONS.filter((item) => item.slot === slot),
    );
    api.pluginOpenEntry.mockImplementation(
      async (_pluginId: string, contributionId: string) => HTML_BY_CONTRIBUTION[contributionId] ?? '',
    );
    api.onPluginsChanged.mockResolvedValue(vi.fn());
    api.onBridgeEvent.mockImplementation(async (listener: BridgeEventListener) => {
      bridgeListeners.add(listener);
      return () => {
        bridgeListeners.delete(listener);
      };
    });
    api.onSessionInputOverlay.mockImplementation(async (listener: OverlayEventListener) => {
      overlayListeners.add(listener);
      return () => {
        overlayListeners.delete(listener);
      };
    });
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
    bridgeListeners.clear();
    overlayListeners.clear();
    localStorage.clear();
    delete (window as unknown as Record<symbol, unknown>)[
      Symbol.for('tiangong.volcengine.playback-owner')
    ];
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('清单保持 6 入口与最小权限、版本 0.3.0，6 份 HTML 均声明原位 stars-ui 且移除旧桥接与 window.alert', () => {
    expect(volcManifest.version).toBe('0.3.0');
    expect(volcManifest.permissions).toEqual([
      'bridge.call',
      'session.write',
      'sidecar.invoke',
      'tool.provide',
    ]);
    expect(volcManifest.capabilities.events).toEqual(['session.*', 'sidecar.*']);
    expect(volcManifest.ui.sandbox).toBe('shadow');
    expect(volcManifest.ui.contributions).toHaveLength(6);

    const byId = new Map<string, Record<string, unknown>>(
      volcManifest.ui.contributions.map((c: Record<string, unknown>) => [String(c.id), c]),
    );
    expect(byId.get('volcengine-settings')).toMatchObject({
      slot: 'settings.plugin-page',
      sandbox: 'iframe',
      entry: 'app/settings.html',
    });
    expect(byId.get('voice-input')).toMatchObject({
      slot: 'session.input-action',
      entry: 'app/voice-input.html',
    });
    expect(byId.get('voice-overlay')).toMatchObject({
      slot: 'session.input-overlay',
      entry: 'app/voice-overlay.html',
    });
    expect(byId.get('voice-bubble')).toMatchObject({
      slot: 'session.message-item',
      render: 'replace',
      entry: 'app/voice-bubble.html',
    });
    expect(byId.get('message-read')).toMatchObject({
      slot: 'session.message-action',
      entry: 'app/message-read.html',
    });
    expect(byId.get('auto-read')).toMatchObject({
      slot: 'global.status-item',
      entry: 'app/auto-read.html',
    });

    for (const [id, html] of Object.entries(HTML_BY_CONTRIBUTION)) {
      const meta = parseStarsPluginMeta(html);
      expect(meta, `${id} 必须声明 stars-ui`).not.toBeNull();
      expect(meta?.anchor, `${id} 不应声明外部锚点`).toBeUndefined();
      expect(meta?.selector, `${id} 不应声明外部选择器`).toBeUndefined();
      expect(html, `${id} 不应再使用阻塞式 window.alert`).not.toContain('window.alert(');
    }

    expect(parseStarsPluginMeta(settingsHtml)?.autoSize).toBeUndefined();
    expect(parseStarsPluginMeta(voiceOverlayHtml)?.autoSize).toBe('none');
    expect(parseStarsPluginMeta(voiceInputHtml)?.inline).toBe(true);
    expect(parseStarsPluginMeta(messageReadHtml)?.inline).toBe(true);
    expect(parseStarsPluginMeta(autoReadHtml)?.inline).toBe(true);

    expect(settingsHtml).not.toContain('tiangong_host_context');
    expect(settingsHtml).not.toContain('plugin_host_ready');
    expect(settingsHtml).not.toContain('window.parent.postMessage');
  });

  it.each(['main', 'config'] as const)(
    'settings.plugin-page 在 %s 窗口中原位全铺满 iframe 挂载，支持宿主 Toast 且启停无残留',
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
                          pluginId="volcengine"
                          contributionId="volcengine-settings"
                          sandbox="iframe"
                          html={settingsHtml}
                        />
                      </div>,
                      document.body,
                    )
                  ) : (
                    <div className="flex flex-col">
                      <PluginSandbox
                        pluginId="volcengine"
                        contributionId="volcengine-settings"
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

      const anchor = document.querySelector(
        '[data-stars-slot-host="volcengine"] star-anchor',
      ) as HTMLElement;
      expect(anchor).toBeTruthy();
      expect(anchor.style.width).toBe('100%');
      expect(anchor.style.height).toBe('100%');

      const iframe = anchor.shadowRoot?.querySelector<HTMLIFrameElement>('iframe[data-star-iframe]');
      expect(iframe).toBeTruthy();
      expect(iframe?.srcdoc).toContain('data-stars-probe');
      expect(iframe?.srcdoc).toContain('id="api-key"');

      await act(async () => {
        await engine.commands.execute(
          {
            ownerId: 'volcengine',
            mountId: host.inspect().mounts[0].id,
            anchor: anchor.getAttribute('name') || 'slot.volcengine',
          },
          'host.notify',
          { type: 'success', title: '火山引擎配置已保存', message: '语音合成 doubao-seed-tts-2.0' },
        );
      });
      expect(document.body.textContent).toContain('火山引擎配置已保存');

      await render(false);
      expect(host.inspect().mounts).toHaveLength(0);
    },
  );

  it('settings.html 脱敏回显、留空保留原密钥、显隐仅作用于临时输入、超时校验与刷新代际保护', async () => {
    const calls: Array<{ method: string; payload: unknown; timeoutMs?: number }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];
    let getConfigResponse: Record<string, unknown> = {
      has_api_key: true,
      image_model: 'doubao-seedream-5.0-pro',
      video_model: '',
      watermark: true,
      video_poll_timeout_secs: 180,
      tts_model: 'doubao-seed-tts-2.0',
      tts_speaker: 'zh_female_vv_uranus_bigtts',
      asr_model: 'doubao-seed-asr-2.0',
    };
    let nextGetDeferred: ReturnType<typeof deferred<unknown>> | null = null;

    const page = mountVolcSettingsScript({
      call: async (method, payload, options) => {
        calls.push({ method, payload, timeoutMs: options?.timeoutMs });
        if (method === 'sidecar.get_config') {
          if (nextGetDeferred) {
            const d = nextGetDeferred;
            nextGetDeferred = null;
            return d.promise;
          }
          return getConfigResponse;
        }
        if (method === 'sidecar.list_voices') {
          return {
            voices: [
              { id: 'zh_female_vv_uranus_bigtts', name: 'Vivi 女声' },
              { id: 'zh_male_m191_uranus_bigtts', name: '云舟 男声' },
            ],
          };
        }
        if (method === 'sidecar.set_config') {
          return {};
        }
        return {};
      },
      execute: async (commandId, args) => {
        executes.push({ commandId, args });
        return { shown: true };
      },
    });

    await flushMicrotasks();

    // 1. 首次加载使用 65s 超时，绝不回填明文密钥，显示「已保存」徽标并填充音色候选。
    expect(calls[0]).toMatchObject({ method: 'sidecar.list_voices', timeoutMs: 65000 });
    expect(calls[1]).toMatchObject({ method: 'sidecar.get_config', timeoutMs: 65000 });
    const apiKeyInput = page.byId<HTMLInputElement>('api-key');
    const apiKeyBadge = page.byId<HTMLSpanElement>('api-key-badge');
    const toggleBtn = page.byId<HTMLButtonElement>('toggle-api-key-btn');
    const saveBtn = page.byId<HTMLButtonElement>('save-btn');
    expect(apiKeyInput.value).toBe('');
    expect(apiKeyBadge.hidden).toBe(false);
    expect(saveBtn.disabled).toBe(false);
    expect(page.byId<HTMLInputElement>('video-timeout').value).toBe('180');
    expect(page.byId<HTMLInputElement>('watermark').checked).toBe(true);
    expect(page.byId<HTMLDataListElement>('tts-speaker-list').children).toHaveLength(2);

    // 2. 留空密钥修改音色保存：api_key 传空串交由 sidecar 保留原密钥，并触发 host.notify。
    page.byId<HTMLInputElement>('tts-speaker').value = 'zh_male_m191_uranus_bigtts';
    saveBtn.click();
    await flushMicrotasks();
    const saveCall1 = calls.find((c) => c.method === 'sidecar.set_config');
    expect(saveCall1?.payload).toEqual({
      api_key: '',
      image_model: 'doubao-seedream-5.0-pro',
      video_model: '',
      tts_model: 'doubao-seed-tts-2.0',
      asr_model: 'doubao-seed-asr-2.0',
      watermark: true,
      video_poll_timeout_secs: 180,
      tts_speaker: 'zh_male_m191_uranus_bigtts',
    });
    expect(executes.some((e) => e.commandId === 'host.notify')).toBe(true);

    // 3. 输入新密钥并点击显示 -> 保存成功后自动清空输入框并恢复 password 掩码态。
    apiKeyInput.value = 'ark-new-secret-999';
    toggleBtn.click();
    expect(apiKeyInput.type).toBe('text');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('true');
    saveBtn.click();
    await flushMicrotasks();
    expect(apiKeyInput.value).toBe('');
    expect(apiKeyInput.type).toBe('password');
    expect(toggleBtn.getAttribute('aria-pressed')).toBe('false');

    // 4. 非法视频等待上限（<30s）拦截保存，不发起 set_config。
    const prevSetCount = calls.filter((c) => c.method === 'sidecar.set_config').length;
    page.byId<HTMLInputElement>('video-timeout').value = '10';
    saveBtn.click();
    await flushMicrotasks();
    expect(calls.filter((c) => c.method === 'sidecar.set_config')).toHaveLength(prevSetCount);
    expect(page.byId('status').textContent).toContain('至少为 30 秒');

    // 5. 外链点击经 host.openExternal 打开。
    page.byId<HTMLAnchorElement>('plan-overview-link').click();
    expect(executes.some((e) => e.commandId === 'host.openExternal')).toBe(true);

    // 6. 刷新期间锁定刷新与保存按钮防并发连击，完成后恢复并同步新值。
    const pendingReload = deferred<unknown>();
    nextGetDeferred = pendingReload;
    const getCountBeforeReload = calls.filter((c) => c.method === 'sidecar.get_config').length;
    page.byId<HTMLButtonElement>('reload-btn').click();
    expect(page.byId<HTMLButtonElement>('reload-btn').disabled).toBe(true);
    expect(saveBtn.disabled).toBe(true);
    // 禁用态再次点击不触发重复请求。
    page.byId<HTMLButtonElement>('reload-btn').click();
    expect(calls.filter((c) => c.method === 'sidecar.get_config')).toHaveLength(
      getCountBeforeReload + 1,
    );

    pendingReload.resolve({ ...getConfigResponse, tts_speaker: 'fresh_voice' });
    await flushMicrotasks();
    expect(page.byId<HTMLInputElement>('tts-speaker').value).toBe('fresh_voice');
    expect(page.byId<HTMLButtonElement>('reload-btn').disabled).toBe(false);
    expect(saveBtn.disabled).toBe(false);

    // 7. 未保存密钥时留空保存必须拦截。
    getConfigResponse = { ...getConfigResponse, has_api_key: false };
    page.byId<HTMLButtonElement>('reload-btn').click();
    await flushMicrotasks();
    expect(apiKeyBadge.hidden).toBe(true);
    saveBtn.click();
    await flushMicrotasks();
    expect(page.byId('status').textContent).toContain('请填写 Agent Plan API Key');

    // 8. pagehide 卸载期间迟到的刷新响应不触发通知或 DOM 改写。
    const afterCloseLoad = deferred<unknown>();
    nextGetDeferred = afterCloseLoad;
    page.byId<HTMLButtonElement>('reload-btn').click();
    const notifyCountBeforeClose = executes.filter((e) => e.commandId === 'host.notify').length;
    page.close();
    afterCloseLoad.reject(new Error('关闭后迟到错误'));
    await flushMicrotasks();
    expect(executes.filter((e) => e.commandId === 'host.notify')).toHaveLength(
      notifyCountBeforeClose,
    );
  });

  it('session.input-action (voice-input) 读取繁星 data.session.id、防连击并在失败时走 host.notify', async () => {
    const showPending = deferred<string>();
    const calls: Array<{ method: string; payload: unknown; sessionId?: string }> = [];
    api.bridgeCall.mockImplementation(
      async (_pluginId: string, method: string, payload: string, sessionId?: string) => {
        calls.push({ method, payload: JSON.parse(payload || '{}'), sessionId });
        if (method === 'session.input.showOverlay' && calls.length === 1) {
          return showPending.promise;
        }
        throw new Error('覆盖层未就绪');
      },
    );

    await act(async () => {
      root.render(
        <ToastProvider>
          <TiangongStarsRoot role="main">
            <PluginSandbox
              pluginId="volcengine"
              contributionId="voice-input"
              sandbox="shadow"
              html={voiceInputHtml}
              sessionId="session-a"
              className="h-8 w-8 shrink-0 overflow-hidden"
            />
          </TiangongStarsRoot>
        </ToastProvider>,
      );
      await flushMicrotasks();
    });

    const shadow = findShadowWithId('vi-btn')!;
    expect(shadow).toBeTruthy();
    const btn = shadow.getElementById('vi-btn') as HTMLButtonElement;

    // 连击仅发出一次 showOverlay，且携带当前会话 ID 与底栏提示。
    await act(async () => {
      btn.click();
      btn.click();
      await flushMicrotasks();
    });
    expect(btn.disabled).toBe(true);
    expect(calls).toEqual([
      {
        method: 'session.input.showOverlay',
        payload: { session_id: 'session-a', hint: '空格键 录音 · Esc 取消录音' },
        sessionId: 'session-a',
      },
    ]);

    await act(async () => {
      showPending.resolve('{}');
      await flushMicrotasks();
    });
    expect(btn.disabled).toBe(false);

    // 失败时通过 host.notify 弹出错误 Toast（无阻塞 alert）。
    await act(async () => {
      btn.click();
      await flushMicrotasks();
    });
    expect(document.body.textContent).toContain('打开语音模式失败');
    expect(document.body.textContent).toContain('覆盖层未就绪');
  });

  it('session.input-overlay (voice-overlay) 随宿主显隐聚焦、录音实时识别发送、竞态与切会话/停用清理', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:00Z'));

    const calls: Array<{ method: string; payload: Record<string, unknown>; sessionId?: string }> = [];
    let startDeferred: ReturnType<typeof deferred<string>> | null = null;
    let stopDeferred: ReturnType<typeof deferred<string>> | null = null;

    api.bridgeCall.mockImplementation(
      async (_pluginId: string, method: string, payload: string, sessionId?: string) => {
        const parsed = JSON.parse(payload || '{}') as Record<string, unknown>;
        calls.push({ method, payload: parsed, sessionId });
        if (method === 'sidecar.record_start') {
          if (startDeferred) {
            const d = startDeferred;
            startDeferred = null;
            return d.promise;
          }
          return JSON.stringify({ session_id: parsed.session_id });
        }
        if (method === 'sidecar.record_stop') {
          if (stopDeferred) {
            const d = stopDeferred;
            stopDeferred = null;
            return d.promise;
          }
          return JSON.stringify({
            file_path: '/tmp/media/stt_rec_1.wav',
            mime_type: 'audio/wav',
            duration: 2.0,
            text: '你好天工',
          });
        }
        return '{}';
      },
    );

    const visibilityUpdates: Array<{ visible: boolean; hint: string | null }> = [];
    const renderHost = (suppressed = false, mounted = true) =>
      act(async () => {
        root.render(
          <ToastProvider>
            <TiangongStarsRoot role="main">
              {mounted && (
                <InputOverlayPluginHost
                  suppressed={suppressed}
                  onVisibilityChange={(visible, hint) => visibilityUpdates.push({ visible, hint })}
                />
              )}
            </TiangongStarsRoot>
          </ToastProvider>,
        );
        await flushMicrotasks();
      });

    await renderHost(false, true);

    // 1. 收到宿主 showOverlay 事件后显示覆盖层，且 star-anchor 全铺满并把焦点交入繁星嵌套 Shadow。
    await act(async () => {
      emitOverlayEvent({
        plugin_id: 'volcengine',
        visible: true,
        session_id: 'session-a',
        hint: '空格键 录音 · Esc 取消录音',
      });
      await flushMicrotasks();
    });
    await act(async () => {
      vi.advanceTimersByTime(32);
      await flushMicrotasks();
    });

    const overlayAnchor = document.querySelector(
      '[data-stars-slot-host="volcengine"] star-anchor',
    ) as HTMLElement;
    expect(overlayAnchor.style.height).toBe('100%');
    expect(overlayAnchor.style.width).toBe('100%');
    expect(visibilityUpdates.at(-1)).toEqual({
      visible: true,
      hint: '空格键 录音 · Esc 取消录音',
    });

    const shadow = findShadowWithId('vo-root')!;
    expect(shadow).toBeTruthy();
    const voRoot = shadow.getElementById('vo-root') as HTMLElement;
    expect(shadow.activeElement).toBe(voRoot);

    // 2. 按住空格开始录音 -> 接收实时识别增量 -> 满 1.5s 松开 -> 停止并经 sendText 附带 voice-bubble 发送。
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    const recordStartCall = calls.find((c) => c.method === 'sidecar.record_start')!;
    expect(recordStartCall).toBeTruthy();
    const recId1 = String(recordStartCall.payload.session_id);

    act(() => {
      emitBridgeEvent(
        'volcengine',
        'sidecar.event',
        JSON.stringify({
          channel: 'volcengine.asr_partial',
          payload: JSON.stringify({ session_id: recId1, text: '你好' }),
        }),
      );
    });
    expect(shadow.getElementById('vo-label')?.textContent).toContain('你好');

    await act(async () => {
      vi.advanceTimersByTime(1500);
      document.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });

    const sendCall = calls.find((c) => c.method === 'session.input.sendText');
    expect(sendCall).toBeTruthy();
    expect(sendCall?.payload).toMatchObject({
      text: '你好天工',
      attachments: [{ source: '/tmp/media/stt_rec_1.wav', mime_type: 'audio/wav', original_name: '语音消息.wav' }],
      render: { view: 'voice-bubble', data: { duration_s: 2 } },
    });

    // 3. starting 阶段取消再重按的竞态保护：旧 record_start 晚归必须取消旧 recId，不得劫持新录音。
    const firstStart = deferred<string>();
    const secondStart = deferred<string>();
    startDeferred = firstStart;
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    const staleRecId = String(calls.filter((c) => c.method === 'sidecar.record_start').at(-1)!.payload.session_id);

    // 立即 Esc 取消第一轮 starting，并立刻发起第二轮录音。
    // 注：tiangongBridgeAdapter 按 pluginId FIFO 串行排队，第二轮 record_start 会在第一轮结算后发出。
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    startDeferred = secondStart;
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });

    // 第一轮 record_start 晚归：不得把状态劫持为 recording，应取消 staleRecId 并放行第二轮 record_start。
    await act(async () => {
      firstStart.resolve(JSON.stringify({ session_id: staleRecId }));
      await flushMicrotasks();
    });
    expect(shadow.getElementById('vo-talk')?.dataset.phase).toBe('starting');
    const newRecId = String(calls.filter((c) => c.method === 'sidecar.record_start').at(-1)!.payload.session_id);
    expect(newRecId).not.toBe(staleRecId);
    expect(
      calls.some((c) => c.method === 'sidecar.record_cancel' && c.payload.session_id === staleRecId),
    ).toBe(true);
    expect(
      calls.some((c) => c.method === 'sidecar.record_cancel' && c.payload.session_id === newRecId),
    ).toBe(false);

    // 第二轮启动完成后，覆盖层被 suppressed 隐藏 -> 立即取消第二轮录音。
    await act(async () => {
      secondStart.resolve(JSON.stringify({ session_id: newRecId }));
      await flushMicrotasks();
    });
    expect(shadow.getElementById('vo-talk')?.dataset.phase).toBe('recording');
    await renderHost(true, true);
    expect(
      calls.some((c) => c.method === 'sidecar.record_cancel' && c.payload.session_id === newRecId),
    ).toBe(true);

    // 恢复可见，测试 transcribing 期间切会话：晚归识别结果绝不串投到新会话。
    await renderHost(false, true);
    const pendingStop = deferred<string>();
    stopDeferred = pendingStop;
    const sendCountBeforeSwitch = calls.filter((c) => c.method === 'session.input.sendText').length;
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
      await flushMicrotasks();
      vi.advanceTimersByTime(1200);
      document.dispatchEvent(new KeyboardEvent('keyup', { code: 'Space', bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });

    await act(async () => {
      useStore.setState({ activeSessionId: 'session-b' });
      await flushMicrotasks();
    });
    await act(async () => {
      pendingStop.resolve(
        JSON.stringify({
          file_path: '/tmp/media/stt_rec_late.wav',
          mime_type: 'audio/wav',
          duration: 1.2,
          text: '不应串投到会话 B',
        }),
      );
      await flushMicrotasks();
    });
    expect(calls.filter((c) => c.method === 'session.input.sendText')).toHaveLength(
      sendCountBeforeSwitch,
    );

    // 4. 在 session-b 显隐后录音中停用/卸载插件：自动发 record_cancel 且无残留订阅。
    const startsBeforeB = calls.filter((c) => c.method === 'sidecar.record_start').length;
    await act(async () => {
      emitOverlayEvent({ plugin_id: 'volcengine', visible: true, session_id: 'session-b' });
      await flushMicrotasks();
    });
    await act(async () => {
      vi.advanceTimersByTime(32);
      await flushMicrotasks();
      document.dispatchEvent(new KeyboardEvent('keydown', { code: 'Space', bubbles: true, cancelable: true }));
      await flushMicrotasks();
    });
    expect(calls.filter((c) => c.method === 'sidecar.record_start')).toHaveLength(startsBeforeB + 1);
    const recBeforeUnmount = String(
      calls.filter((c) => c.method === 'sidecar.record_start').at(-1)!.payload.session_id,
    );

    await renderHost(false, false);
    expect(
      calls.some(
        (c) => c.method === 'sidecar.record_cancel' && c.payload.session_id === recBeforeUnmount,
      ),
    ).toBe(true);
    expect(bridgeListeners.size).toBe(0);
  });

  it('session.message-item (voice-bubble) 读取繁星 data.message、播放/停止/错误 Toast 与卸载停播', async () => {
    vi.useFakeTimers();
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    let isPlaying = false;
    api.bridgeCall.mockImplementation(async (_pluginId: string, method: string, payload: string) => {
      const parsed = JSON.parse(payload || '{}') as Record<string, unknown>;
      calls.push({ method, payload: parsed });
      if (method === 'sidecar.play') {
        if (parsed.file_path === '/tmp/media/broken.wav') throw new Error('音频文件损坏');
        isPlaying = true;
        return JSON.stringify({ started: true });
      }
      if (method === 'sidecar.stop') {
        isPlaying = false;
        return '{}';
      }
      if (method === 'sidecar.play_status') {
        return JSON.stringify({ playing: isPlaying });
      }
      return '{}';
    });

    const msg: HostMessageContext = {
      id: 'msg-voice-1',
      role: 'user',
      text: '帮我查一下明天北京天气',
      attachments: [
        { kind: 'audio', path: '/tmp/media/rec-1.wav', original_name: '语音消息.wav' },
        { kind: 'audio', path: '/tmp/media/broken.wav', original_name: '损坏.wav' },
      ],
    };

    const renderBubble = (mounted = true) =>
      act(async () => {
        root.render(
          <ToastProvider>
            <TiangongStarsRoot role="main">
              {mounted && (
                <MessageRenderHost
                  render={{ plugin: 'volcengine', view: 'voice-bubble', data: { duration_s: 4 } }}
                  message={msg}
                  fallback={<div data-testid="fallback" />}
                />
              )}
            </TiangongStarsRoot>
          </ToastProvider>,
        );
        await flushMicrotasks();
      });

    await renderBubble(true);

    const shadow = findShadowWithId('vb-card')!;
    expect(shadow).toBeTruthy();
    expect(shadow.getElementById('vb-card')?.dataset.messageId).toBe('msg-voice-1');
    expect(shadow.getElementById('vb-text')?.textContent).toBe('帮我查一下明天北京天气');

    const bubbles = shadow.querySelectorAll<HTMLButtonElement>('.vb-bubble');
    expect(bubbles).toHaveLength(2);
    expect(bubbles[0].textContent).toContain('4″');

    // 点击播放 -> 进入播放态；再次点击 -> 停止播放。
    await act(async () => {
      bubbles[0].click();
      await flushMicrotasks();
    });
    expect(calls.some((c) => c.method === 'sidecar.play' && c.payload.file_path === '/tmp/media/rec-1.wav')).toBe(true);
    expect(shadow.querySelectorAll<HTMLButtonElement>('.vb-bubble')[0].dataset.playing).toBe('true');

    await act(async () => {
      shadow.querySelectorAll<HTMLButtonElement>('.vb-bubble')[0].click();
      await flushMicrotasks();
    });
    expect(calls.some((c) => c.method === 'sidecar.stop')).toBe(true);
    expect(shadow.querySelectorAll<HTMLButtonElement>('.vb-bubble')[0].dataset.playing).toBe('false');

    // 播放失败走宿主 Toast。
    await act(async () => {
      shadow.querySelectorAll<HTMLButtonElement>('.vb-bubble')[1].click();
      await flushMicrotasks();
    });
    expect(document.body.textContent).toContain('播放语音失败');
    expect(document.body.textContent).toContain('音频文件损坏');

    // 播放中卸载 -> 自动调用 sidecar.stop 清理。
    await act(async () => {
      shadow.querySelectorAll<HTMLButtonElement>('.vb-bubble')[0].click();
      await flushMicrotasks();
    });
    const stopsBeforeUnmount = calls.filter((c) => c.method === 'sidecar.stop').length;
    await renderBubble(false);
    expect(calls.filter((c) => c.method === 'sidecar.stop').length).toBeGreaterThan(stopsBeforeUnmount);
  });

  it('session.message-action (message-read) 逐条朗读、多消息互斥抢占与切会话/卸载停播', async () => {
    vi.useFakeTimers();
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    let isPlaying = false;
    api.bridgeCall.mockImplementation(async (_pluginId: string, method: string, payload: string) => {
      const parsed = JSON.parse(payload || '{}') as Record<string, unknown>;
      calls.push({ method, payload: parsed });
      if (method === 'sidecar.speak') {
        isPlaying = true;
        return JSON.stringify({ streamed: true });
      }
      if (method === 'sidecar.stop') {
        isPlaying = false;
        return '{}';
      }
      if (method === 'sidecar.play_status') {
        return JSON.stringify({ playing: isPlaying });
      }
      return '{}';
    });

    const renderActions = (mounted = true) =>
      act(async () => {
        root.render(
          <ToastProvider>
            <TiangongStarsRoot role="main">
              {mounted && (
                <>
                  <MessagePluginHost
                    slot="session.message-action"
                    message={{ id: 'assistant-1', role: 'assistant', text: '第一条助手回复', attachments: [] }}
                  />
                  <MessagePluginHost
                    slot="session.message-action"
                    message={{ id: 'assistant-2', role: 'assistant', text: '第二条助手回复', attachments: [] }}
                  />
                </>
              )}
            </TiangongStarsRoot>
          </ToastProvider>,
        );
        await flushMicrotasks();
      });

    await renderActions(true);
    const readButtons = getAllVolcShadows()
      .map((sr) => sr.getElementById('rd-btn') as HTMLButtonElement | null)
      .filter((el): el is HTMLButtonElement => Boolean(el));
    expect(readButtons).toHaveLength(2);
    expect(readButtons[0].dataset.messageId).toBe('assistant-1');
    expect(readButtons[1].dataset.messageId).toBe('assistant-2');

    // 1. 点击消息 1 朗读 -> playing。
    await act(async () => {
      readButtons[0].click();
      await flushMicrotasks();
    });
    expect(readButtons[0].dataset.phase).toBe('playing');
    expect(readButtons[1].dataset.phase).toBe('idle');

    // 2. 直接点击消息 2 朗读 -> 消息 1 自动回落 idle，不发多余 stop，消息 2 进入 playing。
    const stopCountBeforeSwitch = calls.filter((c) => c.method === 'sidecar.stop').length;
    await act(async () => {
      readButtons[1].click();
      await flushMicrotasks();
    });
    expect(readButtons[0].dataset.phase).toBe('idle');
    expect(readButtons[1].dataset.phase).toBe('playing');
    expect(calls.filter((c) => c.method === 'sidecar.stop')).toHaveLength(stopCountBeforeSwitch);

    // 3. 切会话（activeSessionId 变化）时正在朗读的消息 2 卸载并触发 sidecar.stop。
    await act(async () => {
      useStore.setState({ activeSessionId: 'session-b' });
      await flushMicrotasks();
    });
    expect(calls.filter((c) => c.method === 'sidecar.stop').length).toBeGreaterThan(stopCountBeforeSwitch);

    // 4. 卸载无残留挂载。
    await renderActions(false);
    expect(getTiangongStarsRuntime().host.inspect().mounts).toHaveLength(0);
  });

  it('global.status-item (auto-read) 开关与播放态一致、跨会话隔离、被手动朗读抢占同步及关闭/停用清理', async () => {
    vi.useFakeTimers();
    const calls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    let isPlaying = false;
    api.bridgeCall.mockImplementation(async (_pluginId: string, method: string, payload: string) => {
      const parsed = JSON.parse(payload || '{}') as Record<string, unknown>;
      calls.push({ method, payload: parsed });
      if (method === 'sidecar.speak') {
        isPlaying = true;
        return JSON.stringify({ streamed: true });
      }
      if (method === 'sidecar.stop') {
        isPlaying = false;
        return '{}';
      }
      if (method === 'sidecar.play_status') {
        return JSON.stringify({ playing: isPlaying });
      }
      return '{}';
    });

    const renderStatusAndRead = (mounted = true) =>
      act(async () => {
        root.render(
          <ToastProvider>
            <TiangongStarsRoot role="main">
              {mounted && (
                <>
                  <GlobalStatusPluginHost />
                  <MessagePluginHost
                    slot="session.message-action"
                    message={{ id: 'msg-manual', role: 'assistant', text: '手动朗读内容', attachments: [] }}
                  />
                </>
              )}
            </TiangongStarsRoot>
          </ToastProvider>,
        );
        await flushMicrotasks();
      });

    await renderStatusAndRead(true);
    const arShadow = findShadowWithId('ar-btn')!;
    const arBtn = arShadow.getElementById('ar-btn') as HTMLButtonElement;
    const rdBtn = findShadowWithId('rd-btn')!.getElementById('rd-btn') as HTMLButtonElement;

    // 1. 初始关闭：未订阅 sidecar.event，开关与播放态均为 false。
    expect(arBtn.dataset.enabled).toBe('false');
    expect(arBtn.dataset.playing).toBe('false');
    expect(bridgeListeners.size).toBe(0);

    // 2. 开启自动朗读：持久化并订阅 sidecar.event，不误发 sidecar.stop。
    await act(async () => {
      arBtn.click();
      await flushMicrotasks();
    });
    expect(arBtn.dataset.enabled).toBe('true');
    expect(arBtn.classList.contains('is-on')).toBe(true);
    expect(localStorage.getItem('tiangong-volcengine-auto-read')).toBe('1');
    expect(bridgeListeners.size).toBe(1);
    expect(calls.filter((c) => c.method === 'sidecar.stop')).toHaveLength(0);

    // 3. 收到其他会话的 reply_final：忽略，不触发朗读。
    await act(async () => {
      emitBridgeEvent(
        'volcengine',
        'sidecar.event',
        JSON.stringify({
          channel: 'volcengine.reply_final',
          payload: JSON.stringify({ session_id: 'session-other', message_id: 'm0', text: '其他会话' }),
        }),
      );
      await flushMicrotasks();
    });
    expect(calls.filter((c) => c.method === 'sidecar.speak')).toHaveLength(0);

    // 4. 收到当前会话多段答复：进入 is-playing，先朗读第一段。
    const longPartA = '第一段内容。'.repeat(20);
    const longPartB = '第二段内容。'.repeat(20);
    await act(async () => {
      emitBridgeEvent(
        'volcengine',
        'sidecar.event',
        JSON.stringify({
          channel: 'volcengine.reply_final',
          payload: JSON.stringify({
            session_id: 'session-a',
            message_id: 'm1',
            text: `**${longPartA}**\n${longPartB}`,
          }),
        }),
      );
      await flushMicrotasks();
    });
    expect(arBtn.dataset.playing).toBe('true');
    expect(arBtn.classList.contains('is-playing')).toBe(true);
    expect(calls.filter((c) => c.method === 'sidecar.speak')).toHaveLength(1);

    // 5. 自动朗读播放中点击单条手动朗读 -> 自动朗读状态同步清除 is-playing 但保持 is-on，且不打断新朗读。
    const stopsBeforePreempt = calls.filter((c) => c.method === 'sidecar.stop').length;
    await act(async () => {
      rdBtn.click();
      await flushMicrotasks();
    });
    expect(arBtn.dataset.enabled).toBe('true');
    expect(arBtn.dataset.playing).toBe('false');
    expect(rdBtn.dataset.phase).toBe('playing');
    expect(calls.filter((c) => c.method === 'sidecar.stop')).toHaveLength(stopsBeforePreempt);

    // 6. 新一轮自动答复到来 -> 抢占回自动朗读 -> 用户关闭自动朗读开关 -> 立即停播并退订。
    await act(async () => {
      emitBridgeEvent(
        'volcengine',
        'sidecar.event',
        JSON.stringify({
          channel: 'volcengine.reply_final',
          payload: JSON.stringify({
            session_id: 'session-a',
            message_id: 'm2',
            text: `${longPartA}${longPartB}`,
          }),
        }),
      );
      await flushMicrotasks();
    });
    expect(arBtn.dataset.playing).toBe('true');
    expect(rdBtn.dataset.phase).toBe('idle');

    const speakCountBeforeOff = calls.filter((c) => c.method === 'sidecar.speak').length;
    await act(async () => {
      arBtn.click();
      await flushMicrotasks();
      vi.advanceTimersByTime(500);
      await flushMicrotasks();
    });
    expect(arBtn.dataset.enabled).toBe('false');
    expect(arBtn.dataset.playing).toBe('false');
    expect(localStorage.getItem('tiangong-volcengine-auto-read')).toBe('0');
    expect(bridgeListeners.size).toBe(0);
    expect(calls.filter((c) => c.method === 'sidecar.stop').length).toBeGreaterThan(stopsBeforePreempt);
    expect(calls.filter((c) => c.method === 'sidecar.speak')).toHaveLength(speakCountBeforeOff);

    // 7. 再次开启并在播放中停用/卸载插件：自动退订并停止底层播放。
    await act(async () => {
      arBtn.click();
      await flushMicrotasks();
      emitBridgeEvent(
        'volcengine',
        'sidecar.event',
        JSON.stringify({
          channel: 'volcengine.reply_final',
          payload: JSON.stringify({ session_id: 'session-a', message_id: 'm3', text: '停用前朗读。' }),
        }),
      );
      await flushMicrotasks();
    });
    expect(arBtn.dataset.playing).toBe('true');
    const stopsBeforeDisable = calls.filter((c) => c.method === 'sidecar.stop').length;
    await renderStatusAndRead(false);
    expect(bridgeListeners.size).toBe(0);
    expect(calls.filter((c) => c.method === 'sidecar.stop').length).toBeGreaterThan(stopsBeforeDisable);
  });
});
