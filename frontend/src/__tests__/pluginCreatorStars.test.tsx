import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HostBridge } from '../../../plugins/sdk/src/index';
import {
  readHostContext,
  shouldHandleInvocation,
  shouldRefreshOnContextChange,
} from '../../../plugins/tiangong-plugin-creator/src/host-context';
import {
  createInvocationGuard,
  isAlreadyClosedError,
  resetSharedInvocationGuardStore,
} from '../../../plugins/tiangong-plugin-creator/src/invocation-guard';
import { handleAgentTool } from '../../../plugins/tiangong-plugin-creator/src/tools';
import { BackgroundPluginHost } from '@/components/BackgroundPluginHost';
import { PluginSandbox } from '@/components/PluginSandbox';
import { parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import {
  getTiangongStarsRuntime,
  resetTiangongStarsRuntimeForTests,
} from '@/plugin-host/tiangongStars';

/**
 * plugin-creator 插件繁星化验收（extension.tab 原位 Shadow 视图）：
 * 1) 上下文归一化、会话隔离与单次受理/闭合守卫单测；
 * 2) 清单、源码入口 HTML、Vite 构建配置契约检查；
 * 3) 真实 StarsEngine + TiangongStarsRoot + PluginSandbox + BackgroundPluginHost 集成验证；
 * 4) 存在构建产物 `dist/index.html` 时直接挂载真实 Vue 3 单文件产物端到端验证构建状态、
 *    日志读取、工具调用去重、`tool.closed` 取消抑制、`plugins.changed` 与卸载退订清理。
 */

const PLUGIN_ROOT = path.resolve(
  import.meta.dirname,
  '../../../plugins/tiangong-plugin-creator',
);
const manifest = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf-8'),
);
const pkg = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, 'package.json'), 'utf-8'),
);
const sourceHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'index.html'), 'utf-8');
const viteConfig = fs.readFileSync(path.join(PLUGIN_ROOT, 'vite.config.ts'), 'utf-8');
const DIST_HTML_PATH = path.join(PLUGIN_ROOT, 'dist/index.html');
const hasBuiltBundle = fs.existsSync(DIST_HTML_PATH);
const builtDistHtml = hasBuiltBundle ? fs.readFileSync(DIST_HTML_PATH, 'utf-8') : '';

type BridgeEventListener = (event: {
  plugin_id: string;
  channel: string;
  payload: string;
}) => void;

const bridgeListeners = vi.hoisted(() => new Set<BridgeEventListener>());
const subscriptionCounts = vi.hoisted(() => new Map<string, number>());
const pendingInvocations = vi.hoisted(() => new Map<string, Record<string, unknown>>());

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

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function emitBridgeEvent(pluginId: string, channel: string, payload: unknown) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const listener of [...bridgeListeners]) {
    listener({ plugin_id: pluginId, channel, payload: raw });
  }
}

async function flushMicrotasks(rounds = 32) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function slotShadow(container: HTMLElement, index = 0): ShadowRoot | null {
  const hosts = container.querySelectorAll('[data-stars-slot-host="plugin-creator"]');
  const host = hosts[index];
  const anchor = host?.querySelector('star-anchor') as HTMLElement | null;
  const shadowHost = anchor?.shadowRoot?.querySelector(
    '[data-star-shadow-host]',
  ) as HTMLElement | null;
  return shadowHost?.shadowRoot ?? null;
}

/**
 * 与真实入口同构的轻量探针（不依赖 gitignored 的 dist/index.html）：
 * 验证原位 stars-ui 识别、data.session/data.app 注入、tool.requested / tool.closed /
 * plugins.changed 订阅与卸载退订。
 */
const PROBE_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="stars-ui" content="1" />
    <title>插件创作</title>
  </head>
  <body>
    <div id="app" style="display:block;width:100%;height:100%;box-sizing:border-box">
      <span id="session"></span>
      <span id="instance"></span>
      <span id="visible"></span>
      <span id="events">0</span>
    </div>
    <script>
      const sessionEl = pluginRoot.getElementById('session');
      const instanceEl = pluginRoot.getElementById('instance');
      const visibleEl = pluginRoot.getElementById('visible');
      const eventsEl = pluginRoot.getElementById('events');
      let eventCount = 0;
      function apply(raw) {
        const data = (raw && typeof raw === 'object' ? raw.data : null) || raw || {};
        sessionEl.textContent = data.session?.id || '';
        instanceEl.textContent = data.app?.instance_id || '';
        visibleEl.textContent = String(data.app?.visible ?? true);
      }
      apply(hostContext);
      const stopContext = onHostContextChange(apply);
      const stopReq = bridge.on('tool.requested', async (raw) => {
        const inv = JSON.parse(raw);
        eventCount += 1;
        eventsEl.textContent = String(eventCount);
        await bridge.call('tool.resolve', JSON.stringify({
          invocation_id: inv.invocation_id,
          status: 'answered',
          result: { ok: true, summary: 'probe-ok', stdout: '', stderr: '', exit_code: 0 },
        }));
      });
      const stopClosed = bridge.on('tool.closed', () => {});
      const stopPlugins = bridge.on('plugins.changed', () => {
        eventCount += 1;
        eventsEl.textContent = String(eventCount);
      });
      registerCleanup(() => {
        stopContext();
        stopReq();
        stopClosed();
        stopPlugins();
      });
    </script>
  </body>
</html>`;

describe('plugin-creator 上下文、守卫与工具分发单测', () => {
  afterEach(() => {
    resetSharedInvocationGuardStore();
  });

  it('readHostContext 同时归一化繁星 Shadow data 形态与旧容器顶层形态', () => {
    expect(
      readHostContext({
        anchor: 'slot.plugin-creator.plugin-creator.v1',
        scopeId: 'scope-fallback',
        theme: 'dark',
        data: {
          session: { id: 'session-a', workspace: '/repo/demo' },
          app: { instance_id: 'tab-1', visible: false },
        },
      }),
    ).toEqual({
      sessionId: 'session-a',
      workspace: '/repo/demo',
      instanceId: 'tab-1',
      visible: false,
      theme: 'dark',
    });

    expect(
      readHostContext({
        type: 'tiangong_host_context',
        theme: 'light',
        session: { id: 'legacy-s', workspace: '/legacy' },
        app: { instance_id: 'legacy-tab', visible: true },
      }),
    ).toEqual({
      sessionId: 'legacy-s',
      workspace: '/legacy',
      instanceId: 'legacy-tab',
      visible: true,
      theme: 'light',
    });

    expect(readHostContext({ scopeId: 'only-scope' })).toEqual({
      sessionId: 'only-scope',
      workspace: '',
      instanceId: '',
      visible: true,
      theme: 'light',
    });

    expect(readHostContext(null)).toEqual({
      sessionId: '',
      workspace: '',
      instanceId: '',
      visible: true,
      theme: 'light',
    });
  });

  it('shouldRefreshOnContextChange 仅在切回可见或可见态切换会话时刷新', () => {
    const visibleA = readHostContext({ data: { session: { id: 'a' }, app: { visible: true } } });
    const hiddenA = readHostContext({ data: { session: { id: 'a' }, app: { visible: false } } });
    const visibleB = readHostContext({ data: { session: { id: 'b' }, app: { visible: true } } });
    const darkA = readHostContext({ theme: 'dark', data: { session: { id: 'a', workspace: '/w2' }, app: { visible: true } } });

    expect(shouldRefreshOnContextChange(hiddenA, visibleA)).toBe(true);
    expect(shouldRefreshOnContextChange(visibleA, visibleB)).toBe(true);
    expect(shouldRefreshOnContextChange(visibleA, hiddenA)).toBe(false);
    expect(shouldRefreshOnContextChange(hiddenA, hiddenA)).toBe(false);
    expect(shouldRefreshOnContextChange(visibleA, darkA)).toBe(false);
  });

  it('shouldHandleInvocation 按会话隔离且兼容空会话兜底', () => {
    const ctxA = readHostContext({ data: { session: { id: 'session-a' } } });
    const ctxEmpty = readHostContext({});
    expect(shouldHandleInvocation(ctxA, 'session-a')).toBe(true);
    expect(shouldHandleInvocation(ctxA, 'session-b')).toBe(false);
    expect(shouldHandleInvocation(ctxA, '')).toBe(true);
    expect(shouldHandleInvocation(ctxEmpty, 'session-b')).toBe(true);
  });

  it('createInvocationGuard 在同窗多实例间去重，并尊重 tool.closed 与视图卸载释放', () => {
    const guard1 = createInvocationGuard();
    const guard2 = createInvocationGuard();

    expect(guard1.tryClaim('inv-1')).toBe(true);
    // 同窗另一个视图（如后台执行壳）收到重放时不得重复受理。
    expect(guard2.tryClaim('inv-1')).toBe(false);

    // 视图 1 卸载前未结算：释放其进行中占用，允许接替者处理。
    guard1.releaseOwned();
    expect(guard2.tryClaim('inv-1')).toBe(true);

    // 宿主发来 tool.closed 后进入终态，后续重放均被拒绝。
    guard2.markClosed('inv-1');
    expect(guard2.isClosed('inv-1')).toBe(true);
    expect(guard1.tryClaim('inv-1')).toBe(false);
    expect(guard2.tryClaim('inv-1')).toBe(false);

    expect(isAlreadyClosedError(new Error('TS 工具调用不存在或已闭合'))).toBe(true);
    expect(isAlreadyClosedError(new Error('TS 工具调用等待端已关闭'))).toBe(true);
    expect(isAlreadyClosedError(new Error('网络错误'))).toBe(false);
  });

  it('handleAgentTool 正确分发 build 失败日志尾部、logs 与 install 双来源', async () => {
    const calls: Array<{ method: string; payload: string }> = [];
    const fakeBridge: HostBridge = {
      async call(method, payload) {
        calls.push({ method, payload });
        if (method === 'sidecar.devkit.build') {
          return JSON.stringify({
            ok: false,
            failed_step: 'build',
            error: '步骤 [build] 失败（退出码 1）',
            log_tail: 'TS2322: type mismatch',
          });
        }
        if (method === 'sidecar.devkit.logs') {
          return JSON.stringify({ ok: true, path: '/tmp/build.log', lines: ['line 1'] });
        }
        if (method === 'plugin-dev.import') {
          return JSON.stringify({ plugin_id: 'ext', version: '1.0.0', state: 'loaded', enabled: true });
        }
        return JSON.stringify({ ok: true });
      },
      on: () => () => {},
    };

    const buildRes = await handleAgentTool(fakeBridge, 'plugin_creator', { action: 'build', id: 'demo' });
    expect(buildRes.ok).toBe(false);
    expect(buildRes.summary).toContain('步骤 [build] 失败');
    expect(buildRes.summary).toContain('TS2322: type mismatch');

    const logsRes = await handleAgentTool(fakeBridge, 'plugin_creator', {
      action: 'logs',
      args: ['dev:demo', '--lines', '50'],
    });
    expect(logsRes.ok).toBe(true);
    expect(calls[1]).toEqual({
      method: 'sidecar.devkit.logs',
      payload: JSON.stringify({ args: ['dev:demo', '--lines', '50'] }),
    });

    const importRes = await handleAgentTool(fakeBridge, 'plugin_creator', {
      action: 'install',
      id: 'ext',
      source: 'inbox',
    });
    expect(importRes.ok).toBe(true);
    expect(importRes.summary).toContain('从收件箱导入');
  });
});

describe('plugin-creator 插件繁星化（extension.tab 原位 Shadow 视图）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resetSharedInvocationGuardStore();
    bridgeListeners.clear();
    subscriptionCounts.clear();
    pendingInvocations.clear();

    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    api.onPluginsChanged.mockResolvedValue(vi.fn());
    api.listSlotContributions.mockResolvedValue([]);
    api.pluginOpenEntry.mockResolvedValue(PROBE_HTML);
    api.pluginReadEntryResource.mockRejectedValue(new Error('not found'));
    api.onBridgeEvent.mockImplementation(async (listener: BridgeEventListener) => {
      bridgeListeners.add(listener);
      return () => {
        bridgeListeners.delete(listener);
      };
    });
    api.bridgeSubscribe.mockImplementation(async (pluginId: string, channel: string) => {
      const key = `${pluginId}:${channel}`;
      subscriptionCounts.set(key, (subscriptionCounts.get(key) ?? 0) + 1);
      if (channel === 'tool.requested') {
        for (const inv of pendingInvocations.values()) {
          emitBridgeEvent(pluginId, 'tool.requested', inv);
        }
      }
    });
    api.bridgeUnsubscribe.mockImplementation(async (pluginId: string, channel: string) => {
      const key = `${pluginId}:${channel}`;
      const next = Math.max(0, (subscriptionCounts.get(key) ?? 0) - 1);
      if (next === 0) subscriptionCounts.delete(key);
      else subscriptionCounts.set(key, next);
    });
    api.bridgeCall.mockResolvedValue('true');
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetTiangongStarsRuntimeForTests();
    resetSharedInvocationGuardStore();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('清单保持 extension.tab 单实例原位繁星视图，入口与构建配置满足 Shadow 契约', () => {
    expect(manifest.id).toBe('plugin-creator');
    expect(manifest.version).toBe('0.3.0');
    expect(pkg.version).toBe(manifest.version);
    expect(manifest.ui.sandbox).toBe('shadow');
    expect(manifest.ui.contributions).toHaveLength(1);
    expect(manifest.ui.contributions[0]).toMatchObject({
      slot: 'extension.tab',
      id: 'plugin-creator',
      entry: 'dist/index.html',
      open_mode: 'singleton',
    });
    expect(manifest.ui.contributions[0].instance_resources).toBeUndefined();
    expect(manifest.permissions).toEqual([
      'tool.provide',
      'bridge.call',
      'plugin-dev.use',
      'sidecar.invoke',
      'storage.private',
      'session.write',
    ]);
    expect(manifest.capabilities.events).toEqual(['tool.*', 'plugins.*']);

    expect(sourceHtml).toContain('<meta name="stars-ui" content="1" />');
    const meta = parseStarsPluginMeta(sourceHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBeUndefined();
    expect(meta?.selector).toBeUndefined();
    expect(viteConfig).toContain('modulePreload: false');
  });

  it('原位挂载 Shadow 视图并验证订阅建立、后台执行壳重放、安全模式切换与卸载无残留', async () => {
    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <div data-central-body>
            <PluginSandbox
              pluginId="plugin-creator"
              contributionId="plugin-creator"
              sandbox="shadow"
              html={PROBE_HTML}
              sessionId="session-a"
              workspace="/repo/demo"
              instanceId="tab-creator-1"
              visible={true}
            />
          </div>
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });

    const { engine } = getTiangongStarsRuntime();
    const mounts = engine.listMounts('plugin-creator');
    expect(mounts).toHaveLength(1);
    expect(mounts[0].anchor).toContain('slot.plugin-creator.plugin-creator');
    expect(mounts[0].selector).toBeUndefined();

    const shadow = slotShadow(container)!;
    expect(shadow).toBeTruthy();
    expect(shadow.getElementById('session')?.textContent).toBe('session-a');
    expect(shadow.getElementById('instance')?.textContent).toBe('tab-creator-1');
    expect(shadow.getElementById('visible')?.textContent).toBe('true');

    expect(subscriptionCounts.get('plugin-creator:tool.requested')).toBe(1);
    expect(subscriptionCounts.get('plugin-creator:tool.closed')).toBe(1);
    expect(subscriptionCounts.get('plugin-creator:plugins.changed')).toBe(1);

    // 切换可见性不重建视图，也不增加重复订阅。
    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <div data-central-body>
            <PluginSandbox
              pluginId="plugin-creator"
              contributionId="plugin-creator"
              sandbox="shadow"
              html={PROBE_HTML}
              sessionId="session-a"
              workspace="/repo/demo"
              instanceId="tab-creator-1"
              visible={false}
            />
          </div>
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });
    expect(slotShadow(container)).toBe(shadow);
    expect(shadow.getElementById('visible')?.textContent).toBe('false');
    expect(subscriptionCounts.get('plugin-creator:tool.requested')).toBe(1);

    // 安全模式旁路后完整释放订阅，恢复后重新建立单一挂载。
    await act(async () => {
      engine.setSafeMode(true);
      await flushMicrotasks();
    });
    expect(slotShadow(container)).toBeNull();
    expect(subscriptionCounts.size).toBe(0);

    await act(async () => {
      engine.setSafeMode(false);
      await flushMicrotasks();
    });
    expect(slotShadow(container)?.getElementById('session')?.textContent).toBe('session-a');
    expect(subscriptionCounts.get('plugin-creator:tool.requested')).toBe(1);
    expect(subscriptionCounts.get('plugin-creator:tool.closed')).toBe(1);
    expect(subscriptionCounts.get('plugin-creator:plugins.changed')).toBe(1);

    // 卸载视图后全部订阅清零。
    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <div data-central-body />
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });
    expect(engine.listMounts('plugin-creator')).toHaveLength(0);
    expect(subscriptionCounts.size).toBe(0);
    expect(bridgeListeners.size).toBe(0);
  });

  it('BackgroundPluginHost 隐藏挂载繁星视图可接收重放的 tool.requested 并完成退订', async () => {
    pendingInvocations.set('inv-bg-1', {
      invocation_id: 'inv-bg-1',
      session_id: 'session-bg',
      tool_call_id: 'tc-bg-1',
      name: 'plugin_creator',
      arguments: { action: 'validate', id: 'demo' },
      created_at: new Date().toISOString(),
    });

    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <BackgroundPluginHost
            instances={[
              {
                pluginId: 'plugin-creator',
                contributionId: 'plugin-creator',
                sandbox: 'shadow',
                sessionId: 'session-bg',
              },
            ]}
          />
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });

    const resolveCalls = api.bridgeCall.mock.calls.filter((call) => call[1] === 'tool.resolve');
    expect(resolveCalls).toHaveLength(1);
    expect(JSON.parse(resolveCalls[0][2])).toMatchObject({
      invocation_id: 'inv-bg-1',
      status: 'answered',
    });

    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <BackgroundPluginHost instances={[]} />
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });
    expect(subscriptionCounts.size).toBe(0);
  });

  describe.runIf(hasBuiltBundle)('真实构建产物 dist/index.html 端到端验证', () => {
    it('产物保留 stars-ui 声明且不含 import.meta', () => {
      expect(builtDistHtml).toContain('<meta name="stars-ui" content="1" />');
      expect(builtDistHtml).not.toContain('import.meta');
      const meta = parseStarsPluginMeta(builtDistHtml);
      expect(meta).not.toBeNull();
      expect(meta?.anchor).toBeUndefined();
      expect(meta?.selector).toBeUndefined();
    });

    it('完整覆盖首屏加载、构建状态与日志查看、安装提醒及卸载清理', async () => {
      const notifications: Array<Record<string, unknown>> = [];
      const onNotify = (event: Event) => {
        notifications.push((event as CustomEvent<Record<string, unknown>>).detail);
      };
      window.addEventListener('tiangong:stars-notify', onNotify);

      const buildGate = deferred<string>();
      const projects = [
        {
          id: 'pomodoro',
          name: '番茄钟',
          template: 'ui-app',
          source_version: '0.1.0',
          release_version: null as string | null,
          installed_version: null as string | null,
          created_at: null,
        },
      ];
      let buildAttempt = 0;

      api.bridgeCall.mockImplementation(async (_pluginId: string, method: string, payload: string) => {
        if (method === 'plugin-dev.list') {
          return JSON.stringify(projects);
        }
        if (method === 'sidecar.devkit.build') {
          buildAttempt += 1;
          if (buildAttempt === 1) {
            return buildGate.promise;
          }
          return JSON.stringify({
            ok: false,
            failed_step: 'build',
            error: '步骤 [build] 失败（退出码 1）',
            log_tail: 'error TS2304: Cannot find name Foo',
          });
        }
        if (method === 'sidecar.devkit.logs') {
          expect(JSON.parse(payload)).toEqual({ args: ['dev:pomodoro'] });
          return JSON.stringify({
            ok: true,
            path: '/tmp/plugins-dev/pomodoro/logs/build.log',
            lines: ['$ yarn run build', '✓ built in 120ms'],
          });
        }
        if (method === 'plugin-dev.install') {
          projects[0].installed_version = '0.1.0';
          return JSON.stringify({
            plugin_id: 'pomodoro',
            version: '0.1.0',
            state: 'loaded',
            enabled: true,
          });
        }
        if (method === 'storage.get') return 'null';
        if (method === 'storage.set') return 'true';
        return 'true';
      });

      try {
        await act(async () => {
          root.render(
            <TiangongStarsRoot role="main">
              <div data-central-body>
                <PluginSandbox
                  pluginId="plugin-creator"
                  contributionId="plugin-creator"
                  sandbox="shadow"
                  html={builtDistHtml}
                  sessionId="session-a"
                  workspace="/repo/demo"
                  instanceId="tab-creator-e2e"
                  visible={true}
                />
              </div>
            </TiangongStarsRoot>,
          );
          await flushMicrotasks(48);
        });

        const shadow = slotShadow(container)!;
        expect(shadow).toBeTruthy();
        const appEl = shadow.getElementById('app') as HTMLElement;
        expect(appEl.style.display).toBe('block');
        expect(appEl.style.width).toBe('100%');
        expect(appEl.style.height).toBe('100%');
        expect(shadow.textContent).toContain('番茄钟');
        expect(shadow.textContent).toContain('已连接');
        // 首屏仅触发一次 plugin-dev.list，不会因为 onHostContextChange 首次回投而重复拉取。
        expect(api.bridgeCall.mock.calls.filter((call) => call[1] === 'plugin-dev.list')).toHaveLength(1);

        // 1. 点击「构建」：立刻展示构建中状态并锁定操作按钮。
        const findActionBtn = (label: string) =>
          Array.from(shadow.querySelectorAll('.actions button')).find(
            (btn) => btn.textContent?.trim() === label,
          ) as HTMLButtonElement | undefined;

        await act(async () => {
          findActionBtn('构建')!.click();
          await flushMicrotasks();
        });
        expect(findActionBtn('构建中…')?.disabled).toBe(true);
        expect(shadow.textContent).toContain('正在构建 pomodoro…');

        // 构建成功：更新版本号、显示耗时与文件数，并通过 host.notify 发送成功提醒。
        projects[0].release_version = '0.1.0';
        await act(async () => {
          buildGate.resolve(JSON.stringify({ ok: true, duration_ms: 1250, files: 4 }));
          await flushMicrotasks(48);
        });
        expect(shadow.textContent).toContain('pomodoro 构建完成');
        expect(shadow.textContent).toContain('耗时 1.3s');
        expect(shadow.textContent).toContain('构建 0.1.0');
        expect(notifications.some((item) => item.type === 'success' && item.title === 'pomodoro 构建完成')).toBe(true);

        // 2. 点击「日志」：直查 dev:pomodoro 日志尾部并在输出区展示路径与正文。
        await act(async () => {
          findActionBtn('日志')!.click();
          await flushMicrotasks(48);
        });
        expect(shadow.textContent).toContain('pomodoro 构建日志');
        expect(shadow.textContent).toContain('/tmp/plugins-dev/pomodoro/logs/build.log');
        expect(shadow.textContent).toContain('✓ built in 120ms');

        // 3. 第二次构建失败：展示 failed_step、错误原因与 log_tail，并发送错误提醒。
        await act(async () => {
          findActionBtn('构建')!.click();
          await flushMicrotasks(48);
        });
        expect(shadow.textContent).toContain('pomodoro 构建失败');
        expect(shadow.textContent).toContain('[build]');
        expect(shadow.textContent).toContain('Cannot find name Foo');
        expect(notifications.some((item) => item.type === 'error' && item.title === 'pomodoro 构建失败')).toBe(true);

        // 4. 点击「安装」：更新已安装版本并发送宿主提醒。
        await act(async () => {
          findActionBtn('安装')!.click();
          await flushMicrotasks(48);
        });
        expect(shadow.textContent).toContain('pomodoro v0.1.0 已安装');
        expect(shadow.textContent).toContain('已安装 0.1.0');
        expect(notifications.some((item) => item.type === 'success' && item.title === 'pomodoro v0.1.0 已安装')).toBe(true);

        // 5. 卸载后订阅全部清零。
        await act(async () => {
          root.render(
            <TiangongStarsRoot role="main">
              <div data-central-body />
            </TiangongStarsRoot>,
          );
          await flushMicrotasks(32);
        });
        expect(subscriptionCounts.size).toBe(0);
        expect(bridgeListeners.size).toBe(0);
      } finally {
        window.removeEventListener('tiangong:stars-notify', onNotify);
      }
    });

    it('隐藏态延后列表刷新，前后台同窗去重、跨会话隔离与 tool.closed 抑制迟到结算', async () => {
      const slowBuild = deferred<string>();
      const cancelBuild = deferred<string>();
      let listCalls = 0;
      const devkitCalls: Array<{ method: string; args: string[]; sessionId?: string }> = [];

      api.pluginOpenEntry.mockResolvedValue(builtDistHtml);
      api.bridgeCall.mockImplementation(
        async (_pluginId: string, method: string, payload: string, sessionId?: string) => {
          if (method === 'plugin-dev.list') {
            listCalls += 1;
            return JSON.stringify([
              {
                id: 'clock',
                name: '时钟',
                template: 'ui-app',
                source_version: '0.1.0',
                release_version: listCalls > 1 ? '0.1.0' : null,
                installed_version: null,
                created_at: null,
              },
            ]);
          }
          if (method === 'sidecar.devkit.build') {
            const parsed = JSON.parse(payload) as { args: string[] };
            devkitCalls.push({ method, args: parsed.args, sessionId });
            if (parsed.args[0] === 'clock') return slowBuild.promise;
            if (parsed.args[0] === 'cancel-me') return cancelBuild.promise;
            return JSON.stringify({ ok: true, duration_ms: 120 });
          }
          return 'true';
        },
      );

      // 同窗同时存在 session-a 前台标签（先隐藏）与 session-a / session-b 后台执行壳。
      await act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <BackgroundPluginHost
              instances={[
                {
                  pluginId: 'plugin-creator',
                  contributionId: 'plugin-creator',
                  sandbox: 'shadow',
                  sessionId: 'session-a',
                },
                {
                  pluginId: 'plugin-creator',
                  contributionId: 'plugin-creator',
                  sandbox: 'shadow',
                  sessionId: 'session-b',
                },
              ]}
            />
            <div data-central-body>
              <PluginSandbox
                pluginId="plugin-creator"
                contributionId="plugin-creator"
                sandbox="shadow"
                html={builtDistHtml}
                sessionId="session-a"
                workspace="/repo/a"
                instanceId="tab-a"
                visible={false}
              />
            </div>
          </TiangongStarsRoot>,
        );
        await flushMicrotasks(48);
      });

      // 所有实例均为不可见状态，不发冗余的 plugin-dev.list 请求。
      expect(listCalls).toBe(0);

      // 1. 收到 session-a 的构建调用 + 重放：前后台实例同窗去重，只执行一次构建。
      const invA = {
        invocation_id: 'inv-dedup-a',
        session_id: 'session-a',
        tool_call_id: 'tc-a',
        name: 'plugin_creator',
        arguments: { action: 'build', id: 'clock' },
        created_at: new Date().toISOString(),
      };
      await act(async () => {
        emitBridgeEvent('plugin-creator', 'tool.requested', invA);
        emitBridgeEvent('plugin-creator', 'tool.requested', invA);
        await flushMicrotasks(32);
      });
      expect(devkitCalls.filter((item) => item.args[0] === 'clock')).toHaveLength(1);

      await act(async () => {
        slowBuild.resolve(JSON.stringify({ ok: true, duration_ms: 300 }));
        await flushMicrotasks(48);
      });
      const resolvesA = api.bridgeCall.mock.calls.filter(
        (call) => call[1] === 'tool.resolve' && JSON.parse(call[2]).invocation_id === 'inv-dedup-a',
      );
      expect(resolvesA).toHaveLength(1);

      // 2. 收到 session-b 的调用：仅由 session-b 的后台执行壳处理（session-a 标签不串话）。
      await act(async () => {
        emitBridgeEvent('plugin-creator', 'tool.requested', {
          invocation_id: 'inv-session-b',
          session_id: 'session-b',
          tool_call_id: 'tc-b',
          name: 'plugin_creator',
          arguments: { action: 'build', id: 'other-plugin' },
          created_at: new Date().toISOString(),
        });
        await flushMicrotasks(48);
      });
      const bBuilds = devkitCalls.filter((item) => item.args[0] === 'other-plugin');
      expect(bBuilds).toHaveLength(1);
      expect(bBuilds[0].sessionId).toBe('session-b');

      // 3. 在途调用收到宿主 tool.closed 后，任务完成也不得发出迟到的 tool.resolve。
      await act(async () => {
        emitBridgeEvent('plugin-creator', 'tool.requested', {
          invocation_id: 'inv-cancelled',
          session_id: 'session-a',
          tool_call_id: 'tc-cancel',
          name: 'plugin_creator',
          arguments: { action: 'build', id: 'cancel-me' },
          created_at: new Date().toISOString(),
        });
        await flushMicrotasks(32);
        emitBridgeEvent('plugin-creator', 'tool.closed', {
          invocation_id: 'inv-cancelled',
          status: 'cancelled',
        });
        cancelBuild.resolve(JSON.stringify({ ok: true }));
        await flushMicrotasks(48);
      });
      const cancelledResolves = api.bridgeCall.mock.calls.filter(
        (call) => call[1] === 'tool.resolve' && JSON.parse(call[2]).invocation_id === 'inv-cancelled',
      );
      expect(cancelledResolves).toHaveLength(0);

      // 4. 隐藏态收到 plugins.changed 暂不拉取列表；切回 visible=true 时立即补拉一次。
      await act(async () => {
        emitBridgeEvent('plugin-creator', 'plugins.changed', '{}');
        await flushMicrotasks(24);
      });
      expect(listCalls).toBe(0);

      await act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <BackgroundPluginHost
              instances={[
                {
                  pluginId: 'plugin-creator',
                  contributionId: 'plugin-creator',
                  sandbox: 'shadow',
                  sessionId: 'session-a',
                },
                {
                  pluginId: 'plugin-creator',
                  contributionId: 'plugin-creator',
                  sandbox: 'shadow',
                  sessionId: 'session-b',
                },
              ]}
            />
            <div data-central-body>
              <PluginSandbox
                pluginId="plugin-creator"
                contributionId="plugin-creator"
                sandbox="shadow"
                html={builtDistHtml}
                sessionId="session-a"
                workspace="/repo/a"
                instanceId="tab-a"
                visible={true}
              />
            </div>
          </TiangongStarsRoot>,
        );
        await flushMicrotasks(48);
      });
      expect(listCalls).toBe(1);

      // 前台可见后收到 plugins.changed 立即刷新列表。
      await act(async () => {
        emitBridgeEvent('plugin-creator', 'plugins.changed', '{}');
        await flushMicrotasks(48);
      });
      expect(listCalls).toBe(2);
    });
  });
});
