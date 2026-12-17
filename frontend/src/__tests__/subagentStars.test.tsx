import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readHostContext,
  shouldRefreshOnContextChange,
} from '../../../plugins/tiangong-plugin-subagent/src/host-context';
import type { SlotContributionEntry } from '@/api/tauri';
import { MessageRenderHost } from '@/components/MessageRenderHost';
import { PluginSandbox } from '@/components/PluginSandbox';
import { ToastProvider } from '@/components/Toast';
import type { HostMessageContext } from '@/components/pluginHostContext';
import { resetSlotContributionCache } from '@/hooks/useSlotContributions';
import { parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import {
  getTiangongStarsRuntime,
  resetTiangongStarsRuntimeForTests,
} from '@/plugin-host/tiangongStars';
import { useStore } from '@/store/useStore';

const SUBAGENT_ROOT = path.resolve(import.meta.dirname, '../../../plugins/tiangong-plugin-subagent');
const manifest = JSON.parse(fs.readFileSync(path.join(SUBAGENT_ROOT, 'plugin.json'), 'utf-8'));
const pkg = JSON.parse(fs.readFileSync(path.join(SUBAGENT_ROOT, 'package.json'), 'utf-8'));
const sourceHtml = fs.readFileSync(path.join(SUBAGENT_ROOT, 'index.html'), 'utf-8');
const viteConfig = fs.readFileSync(path.join(SUBAGENT_ROOT, 'vite.config.ts'), 'utf-8');
const appVue = fs.readFileSync(path.join(SUBAGENT_ROOT, 'src/App.vue'), 'utf-8');
const agentMessageHtml = fs.readFileSync(path.join(SUBAGENT_ROOT, 'app/agent-message.html'), 'utf-8');
const DIST_HTML_PATH = path.join(SUBAGENT_ROOT, 'dist/index.html');
const hasBuiltBundle = fs.existsSync(DIST_HTML_PATH);
const builtDistHtml = hasBuiltBundle ? fs.readFileSync(DIST_HTML_PATH, 'utf-8') : '';

const agentMessageContribution: SlotContributionEntry = {
  plugin_id: 'subagent',
  contribution_id: 'agent-message',
  slot: 'session.message-item',
  title: 'Subagent 消息',
  description: 'Subagent 任务、协作消息、回报与运行状态卡片',
  icon: 'bot',
  group: '',
  has_view: true,
  open_mode: 'singleton',
  sandbox: 'shadow',
  source: 'manifest',
  render: 'replace',
};

type BridgeEventListener = (event: {
  plugin_id: string;
  channel: string;
  payload: string;
}) => void;

const bridgeListeners = vi.hoisted(() => new Set<BridgeEventListener>());
const subscriptionCounts = vi.hoisted(() => new Map<string, number>());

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

const TAB_PROBE_HTML = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="stars-ui" content="1" />
    <title>Subagent 管理</title>
  </head>
  <body>
    <div id="app" style="display:block;width:100%;height:100%;box-sizing:border-box">
      <span id="probe-session"></span>
      <span id="probe-workspace"></span>
      <span id="probe-instance"></span>
    </div>
    <script>
      const app = pluginRoot.getElementById('app');
      const sessionEl = pluginRoot.getElementById('probe-session');
      const workspaceEl = pluginRoot.getElementById('probe-workspace');
      const instanceEl = pluginRoot.getElementById('probe-instance');
      function read(raw) {
        const data = (raw && typeof raw === 'object' ? raw.data : null) || raw || {};
        return {
          sessionId: data.session?.id || raw?.scopeId || '',
          workspace: data.session?.workspace || '',
          instanceId: data.app?.instance_id || '',
          visible: typeof data.app?.visible === 'boolean' ? data.app.visible : true,
        };
      }
      function apply(raw) {
        const next = read(raw);
        sessionEl.textContent = next.sessionId;
        workspaceEl.textContent = next.workspace;
        instanceEl.textContent = next.instanceId;
        app.dataset.visible = String(next.visible);
      }
      apply(hostContext);
      const stop = onHostContextChange(apply);
      registerCleanup(() => {
        globalThis.__SUBAGENT_PROBE_CLEANUPS__ = (globalThis.__SUBAGENT_PROBE_CLEANUPS__ || 0) + 1;
        stop();
      });
    </script>
  </body>
</html>`;

async function flushMicrotasks(rounds = 32) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function emitBridgeEvent(pluginId: string, channel: string, payload: unknown) {
  const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const listener of [...bridgeListeners]) {
    listener({ plugin_id: pluginId, channel, payload: raw });
  }
}

function getAllSubagentShadows(rootEl: ParentNode): ShadowRoot[] {
  const shadows: ShadowRoot[] = [];
  for (const host of rootEl.querySelectorAll('[data-stars-slot-host="subagent"]')) {
    const anchor = host.querySelector('star-anchor') as HTMLElement | null;
    const shadowHost = anchor?.shadowRoot?.querySelector('[data-star-shadow-host]') as HTMLElement | null;
    if (shadowHost?.shadowRoot) shadows.push(shadowHost.shadowRoot);
  }
  return shadows;
}

function findMessageShadowById(rootEl: ParentNode, messageId: string): ShadowRoot | null {
  return (
    getAllSubagentShadows(rootEl).find(
      (sr) => sr.getElementById('sa-card')?.dataset.messageId === messageId,
    ) ?? null
  );
}

describe('Subagent 插件繁星化（extension.tab 原位 Shadow + session.message-item 原位 Shadow）', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    resetSlotContributionCache();
    bridgeListeners.clear();
    subscriptionCounts.clear();
    useStore.setState({ activeSessionId: 'session-a' });
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);

    api.listSlotContributions.mockImplementation(async (slot: string) =>
      slot === 'session.message-item' ? [agentMessageContribution] : [],
    );
    api.pluginOpenEntry.mockImplementation(async (_pluginId: string, contributionId: string) =>
      contributionId === 'agent-message' ? agentMessageHtml : TAB_PROBE_HTML,
    );
    api.onPluginsChanged.mockResolvedValue(vi.fn());
    api.onBridgeEvent.mockImplementation(async (handler: BridgeEventListener) => {
      bridgeListeners.add(handler);
      return () => {
        bridgeListeners.delete(handler);
      };
    });
    api.bridgeSubscribe.mockImplementation(async (_pluginId: string, channel: string) => {
      subscriptionCounts.set(channel, (subscriptionCounts.get(channel) ?? 0) + 1);
    });
    api.bridgeUnsubscribe.mockImplementation(async (_pluginId: string, channel: string) => {
      const next = Math.max(0, (subscriptionCounts.get(channel) ?? 1) - 1);
      if (next === 0) subscriptionCounts.delete(channel);
      else subscriptionCounts.set(channel, next);
    });
    api.bridgeCall.mockResolvedValue('{}');
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetSlotContributionCache();
    resetTiangongStarsRuntimeForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('host-context 归一化繁星 data.session/data.app 与旧容器顶层字段，并正确判定刷新时机', () => {
    const starsCtx = readHostContext({
      theme: 'dark',
      scopeId: 'scope-fallback',
      data: {
        session: { id: 'sess-1', workspace: '/repo/a' },
        app: { instance_id: 'tab-1', visible: false },
      },
    });
    expect(starsCtx).toEqual({
      sessionId: 'sess-1',
      workspace: '/repo/a',
      instanceId: 'tab-1',
      visible: false,
      theme: 'dark',
    });

    const legacyCtx = readHostContext({
      type: 'tiangong_host_context',
      theme: 'light',
      session: { id: 'sess-legacy', workspace: '/repo/old' },
      app: { instance_id: 'legacy-1', visible: true },
    });
    expect(legacyCtx).toEqual({
      sessionId: 'sess-legacy',
      workspace: '/repo/old',
      instanceId: 'legacy-1',
      visible: true,
      theme: 'light',
    });

    const visibleA = { ...starsCtx, visible: true };
    expect(shouldRefreshOnContextChange(visibleA, { ...visibleA, visible: false })).toBe(false);
    expect(shouldRefreshOnContextChange(starsCtx, visibleA)).toBe(true);
    expect(shouldRefreshOnContextChange(visibleA, { ...visibleA, theme: 'light', instanceId: 'tab-2' })).toBe(false);
    expect(shouldRefreshOnContextChange(visibleA, { ...visibleA, sessionId: 'sess-2' })).toBe(true);
    expect(shouldRefreshOnContextChange(visibleA, { ...visibleA, workspace: '/repo/b' })).toBe(true);
  });

  it('清单、源码入口、Vite 构建配置与两处 HTML 满足繁星原位 Shadow 契约', () => {
    expect(manifest.version).toBe('0.3.0');
    expect(pkg.version).toBe('0.3.0');
    expect(manifest.permissions).toEqual([
      'tool.provide',
      'sidecar.invoke',
      'bridge.call',
      'bridge.events',
      'app.use',
    ]);
    expect(manifest.ui.sandbox).toBe('shadow');
    expect(manifest.ui.contributions).toHaveLength(2);
    expect(manifest.ui.contributions[0]).toMatchObject({
      slot: 'extension.tab',
      id: 'subagent',
      entry: 'dist/index.html',
      open_mode: 'multi',
    });
    expect(manifest.ui.contributions[1]).toMatchObject({
      slot: 'session.message-item',
      id: 'agent-message',
      entry: 'app/agent-message.html',
      render: 'replace',
    });

    const tabMeta = parseStarsPluginMeta(sourceHtml);
    expect(tabMeta).not.toBeNull();
    expect(tabMeta?.anchor).toBeUndefined();
    expect(tabMeta?.selector).toBeUndefined();
    expect(viteConfig).toContain('modulePreload: false');
    expect(appVue).not.toContain('window.confirm(');

    const cardMeta = parseStarsPluginMeta(agentMessageHtml);
    expect(cardMeta).not.toBeNull();
    expect(cardMeta?.anchor).toBeUndefined();
    expect(cardMeta?.selector).toBeUndefined();

    if (hasBuiltBundle) {
      expect(parseStarsPluginMeta(builtDistHtml)).not.toBeNull();
      expect(builtDistHtml).not.toContain('import.meta');
    }
  });

  it('extension.tab 在拓展区原位挂载 Shadow 视图，支持隐藏保活、会话切换、安全模式旁路与卸载清理', async () => {
    (globalThis as { __SUBAGENT_PROBE_CLEANUPS__?: number }).__SUBAGENT_PROBE_CLEANUPS__ = 0;

    const renderTab = (opts: { sessionId?: string; workspace?: string; instanceId?: string; visible?: boolean } = {}) =>
      act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <div data-central-body>
              <PluginSandbox
                pluginId="subagent"
                contributionId="subagent"
                sandbox="shadow"
                html={TAB_PROBE_HTML}
                className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col"
                sessionId={opts.sessionId ?? 'session-a'}
                workspace={opts.workspace ?? '/repo/a'}
                instanceId={opts.instanceId ?? 'tab-1'}
                visible={opts.visible ?? true}
              />
            </div>
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

    await renderTab();
    const { engine } = getTiangongStarsRuntime();
    expect(engine.listMounts('subagent')).toHaveLength(1);
    const shadow = getAllSubagentShadows(container)[0]!;
    expect(shadow.getElementById('probe-session')?.textContent).toBe('session-a');
    expect(shadow.getElementById('probe-workspace')?.textContent).toBe('/repo/a');
    expect(shadow.getElementById('probe-instance')?.textContent).toBe('tab-1');

    // 切后台隐藏保活，不卸载。
    await renderTab({ visible: false });
    expect(engine.listMounts('subagent')).toHaveLength(1);
    expect(getAllSubagentShadows(container)[0]?.getElementById('app')?.dataset.visible).toBe('false');

    // 切回可见并切换会话与工作区。
    await renderTab({ sessionId: 'session-b', workspace: '/repo/b', visible: true });
    expect(engine.listMounts('subagent')).toHaveLength(1);
    const updatedShadow = getAllSubagentShadows(container)[0]!;
    expect(updatedShadow.getElementById('probe-session')?.textContent).toBe('session-b');
    expect(updatedShadow.getElementById('probe-workspace')?.textContent).toBe('/repo/b');

    // 安全模式旁路与恢复。
    await act(async () => {
      engine.setSafeMode(true);
      await flushMicrotasks();
    });
    expect(getAllSubagentShadows(container)).toHaveLength(0);
    await act(async () => {
      engine.setSafeMode(false);
      await flushMicrotasks();
    });
    expect(getAllSubagentShadows(container)).toHaveLength(1);

    // 卸载清理无残留。
    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <div data-central-body />
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });
    expect(engine.listMounts('subagent')).toHaveLength(0);
    expect((globalThis as { __SUBAGENT_PROBE_CLEANUPS__?: number }).__SUBAGENT_PROBE_CLEANUPS__).toBeGreaterThan(0);
  });

  it.skipIf(!hasBuiltBundle)(
    '挂载真实构建产物 dist/index.html：验证智能体列表筛选、选中展开保持、页内删除确认、失败保留草稿、事件刷新与卸载退订',
    async () => {
      let agents = [
        {
          config: {
            id: 'agent-reviewer',
            name: '代码审查员',
            description: '负责 PR 审查',
            backend: 'agent_team',
            command: null,
            session_id: null,
            workspace_policy: 'read-only',
            enabled: true,
            created_at: '2026-12-16 10:00',
            updated_at: '2026-12-16 10:00',
          },
          capabilities: {
            messaging: true,
            tasks: true,
            streaming: true,
            resume: true,
            correction: true,
            interrupt: true,
            approval: false,
            workspace_write: false,
            artifacts: true,
            internal_progress: false,
          },
          activations: [
            {
              activation_id: 'act-1',
              agent_id: 'agent-reviewer',
              session_id: 'session-a',
              workspace: '/repo/a',
              workspace_policy: 'read-only',
              source_workspace: '/repo/a',
              activated_at: '2026-12-16 10:01',
              worktree_retained: false,
            },
          ],
          activated_in_session: true,
          workspace_session_id: 'ws-sess-12345678',
          runtime_status: 'working',
          active_run_id: 'run-1',
          instructions: '严格检查边界条件',
        },
        {
          config: {
            id: 'agent-tester',
            name: '测试专员',
            description: '补充回归测试',
            backend: 'agent_team',
            command: null,
            session_id: null,
            workspace_policy: 'read-write-exclusive',
            enabled: false,
            created_at: '2026-12-16 09:00',
            updated_at: '2026-12-16 09:00',
          },
          capabilities: {
            messaging: true,
            tasks: true,
            streaming: false,
            resume: false,
            correction: false,
            interrupt: false,
            approval: false,
            workspace_write: true,
            artifacts: false,
            internal_progress: false,
          },
          activations: [],
          activated_in_session: false,
          workspace_session_id: null,
          runtime_status: null,
          active_run_id: null,
          instructions: '',
        },
      ];

      let failSendMessage = true;
      const snapshotSessions: string[] = [];

      api.bridgeCall.mockImplementation(
        async (_pluginId: string, method: string, payloadStr: string) => {
          const payload = JSON.parse(payloadStr || '{}') as Record<string, unknown>;
          if (method === 'sidecar.ui_state_snapshot') {
            snapshotSessions.push(String(payload.session_id ?? ''));
            return JSON.stringify({
              agents: agents.map((a) => ({
                ...a,
                activated_in_session: a.activations.some((actItem) => actItem.session_id === payload.session_id),
              })),
              session_id: payload.session_id ?? '',
              active_tasks: [
                {
                  task_id: 'task-1',
                  agent_id: 'agent-reviewer',
                  session_id: 'session-a',
                  goal: '审查 subagent 繁星改造',
                  status: 'running',
                  runs: ['run-1'],
                  created_at: '2026-12-16 10:02',
                  updated_at: '2026-12-16 10:02',
                },
              ],
              recent_runs: [],
              recent_events: [],
            });
          }
          if (method === 'sidecar.ui_list_memory') {
            return JSON.stringify({
              files: [{ name: 'lessons.md', size_bytes: 512, updated_at: '2026-12-16 10:00' }],
            });
          }
          if (method === 'sidecar.ui_list_workspace_states') {
            return JSON.stringify({ workspaces: [] });
          }
          if (method === 'sidecar.ui_send_message') {
            if (failSendMessage) {
              failSendMessage = false;
              return JSON.stringify({ ok: false, summary: '通道繁忙' });
            }
            return JSON.stringify({ ok: true });
          }
          if (method === 'sidecar.ui_agent_delete') {
            agents = agents.filter((a) => a.config.id !== payload.agent_id);
            return JSON.stringify({ ok: true });
          }
          return JSON.stringify({ ok: true });
        },
      );

      const renderRealTab = (opts: { sessionId?: string; workspace?: string; visible?: boolean } = {}) =>
        act(async () => {
          root.render(
            <ToastProvider>
              <TiangongStarsRoot role="main">
                <div data-central-body>
                  <PluginSandbox
                    pluginId="subagent"
                    contributionId="subagent"
                    sandbox="shadow"
                    html={builtDistHtml}
                    className="flex h-full min-h-0 w-full min-w-0 flex-1 flex-col"
                    sessionId={opts.sessionId ?? 'session-a'}
                    workspace={opts.workspace ?? '/repo/a'}
                    instanceId="subagent-tab-1"
                    visible={opts.visible ?? true}
                  />
                </div>
              </TiangongStarsRoot>
            </ToastProvider>,
          );
          await flushMicrotasks();
        });

      await renderRealTab();
      const shadow = getAllSubagentShadows(container)[0]!;
      expect(shadow).toBeTruthy();

      // 1. 首屏仅拉取一次快照（无 onHostContextChange 重复双拉），并展示全部 2 个智能体。
      expect(snapshotSessions).toEqual(['session-a']);
      expect(shadow.querySelectorAll('.agent-card')).toHaveLength(2);
      expect(shadow.textContent).toContain('代码审查员');
      expect(shadow.textContent).toContain('测试专员');
      expect(subscriptionCounts.get('sidecar.event')).toBe(1);

      // 2. 筛选芯片「当前会话」只显示已激活成员，切回「全部」恢复。
      await act(async () => {
        shadow.querySelector<HTMLButtonElement>('[data-filter="session"]')?.click();
        await flushMicrotasks(8);
      });
      expect(shadow.querySelectorAll('.agent-card')).toHaveLength(1);
      await act(async () => {
        shadow.querySelector<HTMLButtonElement>('[data-filter="all"]')?.click();
        await flushMicrotasks(8);
      });
      expect(shadow.querySelectorAll('.agent-card')).toHaveLength(2);

      // 3. 点击展开选中「代码审查员」：展示进行中任务与记忆文件，标签隐藏再切回可见后仍保持该选中项。
      await act(async () => {
        shadow.querySelector<HTMLElement>('.agent-card[data-agent-id="agent-reviewer"] .card-head')?.click();
        await flushMicrotasks();
      });
      const reviewerCard = shadow.querySelector<HTMLElement>('.agent-card[data-agent-id="agent-reviewer"]')!;
      expect(reviewerCard.dataset.expanded).toBe('true');
      expect(reviewerCard.textContent).toContain('审查 subagent 繁星改造');
      expect(reviewerCard.textContent).toContain('lessons.md');

      // 隐藏态下收到 sidecar.event 不立即发 snapshot 请求，切回可见时再刷新并保持选中项。
      const snapshotsBeforeHide = snapshotSessions.length;
      await renderRealTab({ visible: false });
      emitBridgeEvent('subagent', 'sidecar.event', { channel: 'subagent.event', payload: '{"kind":"updated"}' });
      await flushMicrotasks();
      expect(snapshotSessions.length).toBe(snapshotsBeforeHide);

      await renderRealTab({ visible: true });
      expect(snapshotSessions.length).toBe(snapshotsBeforeHide + 1);
      expect(
        shadow.querySelector<HTMLElement>('.agent-card[data-agent-id="agent-reviewer"]')?.dataset.expanded,
      ).toBe('true');

      // 4. 发送消息失败时保留草稿，成功后再清空草稿并触发宿主通知。
      const input = shadow.querySelector<HTMLInputElement>(
        '.agent-card[data-agent-id="agent-reviewer"] .message-input',
      )!;
      await act(async () => {
        input.value = '请重点看并发锁';
        input.dispatchEvent(new Event('input', { bubbles: true }));
        await flushMicrotasks(8);
      });
      const sendBtn = shadow.querySelector<HTMLButtonElement>(
        '.agent-card[data-agent-id="agent-reviewer"] .message-row button',
      )!;
      await act(async () => {
        sendBtn.click();
        await flushMicrotasks();
      });
      expect(input.value).toBe('请重点看并发锁');
      expect(shadow.textContent).toContain('通道繁忙');

      await act(async () => {
        sendBtn.click();
        await flushMicrotasks();
      });
      expect(input.value).toBe('');
      expect(document.body.textContent).toContain('已向「代码审查员」发送消息');

      // 5. 删除「代码审查员」走页内确认框（不调用 window.confirm），确认后清除选中项并更新列表。
      const confirmSpy = vi.spyOn(window, 'confirm');
      const deleteButtons = [
        ...shadow.querySelectorAll<HTMLButtonElement>('.agent-card[data-agent-id="agent-reviewer"] .actions button'),
      ];
      const deleteAgentBtn = deleteButtons.find((btn) => btn.textContent?.trim() === '删除')!;
      await act(async () => {
        deleteAgentBtn.click();
        await flushMicrotasks(8);
      });
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(shadow.querySelector('.confirm-overlay')).toBeTruthy();

      await act(async () => {
        shadow.querySelector<HTMLButtonElement>('.confirm-overlay .btn-danger')?.click();
        await flushMicrotasks();
      });
      expect(shadow.querySelector('.confirm-overlay')).toBeNull();
      expect(shadow.querySelectorAll('.agent-card')).toHaveLength(1);
      expect(shadow.querySelector('.agent-card[data-agent-id="agent-reviewer"]')).toBeNull();

      // 6. 卸载视图同步退订 sidecar.event，无残留挂载。
      await act(async () => {
        root.render(
          <ToastProvider>
            <TiangongStarsRoot role="main">
              <div data-central-body />
            </TiangongStarsRoot>
          </ToastProvider>,
        );
        await flushMicrotasks();
      });
      expect(subscriptionCounts.get('sidecar.event')).toBeUndefined();
      expect(getTiangongStarsRuntime().engine.listMounts('subagent')).toHaveLength(0);
    },
  );

  it('agent-message 消息卡片并发匹配多智能体任务/回报/Hook/控制消息，支持段落折叠、安全附件与复制反馈', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const taskMsg: HostMessageContext = {
      id: 'sa-msg-task',
      role: 'user',
      text: [
        '【Subagent 任务】来自主会话：',
        '行 1',
        '行 2',
        '行 3',
        '行 4',
        '行 5',
        '行 6',
        '【任务工作区】/repo/tiangong',
        '【长期指令】保持最小权限',
        '（运行标记 r-ABCD1234）',
      ].join('\n'),
      attachments: [
        { kind: 'image', path: '/tmp/shot.png', url: 'https://asset.localhost/shot.png', name: 'shot.png' },
        { kind: 'file', path: 'javascript:alert(1)', url: 'javascript:alert(1)', name: '危险附件.txt' },
      ],
    };
    const reportMsg: HostMessageContext = {
      id: 'sa-msg-report',
      role: 'user',
      text: '【Subagent 回报】来自成员「代码审查员」：\n审查完成，无阻塞问题。\n（运行标记 r-EFGH5678）',
      attachments: [],
    };
    const hookFailedMsg: HostMessageContext = {
      id: 'sa-msg-hook',
      role: 'user',
      text: '[Subagent·测试专员] 执行失败：用例超时',
      attachments: [],
    };
    const controlMsg: HostMessageContext = {
      id: 'sa-msg-control',
      role: 'user',
      text: '【Subagent 控制】用户已请求中断运行',
      attachments: [],
    };

    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <MessageRenderHost
            render={{
              plugin: 'subagent',
              view: 'agent-message',
              data: { kind: 'task', source: '主会话', agent_id: 'agent-reviewer', run_tag: 'ABCD1234' },
            }}
            message={taskMsg}
            fallback={<div>fallback-task</div>}
          />
          <MessageRenderHost
            render={{
              plugin: 'subagent',
              view: 'agent-message',
              data: { kind: 'report', agent_id: 'agent-reviewer', agent_name: '代码审查员', run_tag: 'EFGH5678' },
            }}
            message={reportMsg}
            fallback={<div>fallback-report</div>}
          />
          <MessageRenderHost
            render={{
              plugin: 'subagent',
              view: 'agent-message',
              data: { kind: 'hook', agent_id: 'agent-tester', agent_name: '测试专员', status: 'failed' },
            }}
            message={hookFailedMsg}
            fallback={<div>fallback-hook</div>}
          />
          <MessageRenderHost
            render={{
              plugin: 'subagent',
              view: 'agent-message',
              data: { kind: 'control', agent_id: 'agent-reviewer', agent_name: '代码审查员' },
            }}
            message={controlMsg}
            fallback={<div>fallback-control</div>}
          />
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });

    expect(getTiangongStarsRuntime().host.inspect().mounts).toHaveLength(4);

    // 1. 任务指派卡片：剥除标头与运行标记、长正文折叠展开、附加段落点击展开、附件协议过滤。
    const taskShadow = findMessageShadowById(container, 'sa-msg-task')!;
    expect(taskShadow.getElementById('sa-card')?.dataset.kind).toBe('task');
    expect(taskShadow.getElementById('sa-card')?.dataset.agentId).toBe('agent-reviewer');
    expect(taskShadow.getElementById('sa-card')?.dataset.runTag).toBe('ABCD1234');
    expect(taskShadow.getElementById('sa-name')?.textContent).toBe('任务指派');
    expect(taskShadow.getElementById('sa-hint')?.textContent).toBe('来自 主会话');

    const moreBtn = taskShadow.getElementById('sa-more') as HTMLButtonElement;
    expect(moreBtn.hidden).toBe(false);
    expect(moreBtn.textContent).toBe('展开全部（共 6 行）');
    moreBtn.click();
    expect(moreBtn.textContent).toBe('收起');
    expect(taskShadow.getElementById('sa-text')?.textContent).toContain('行 6');

    const firstRow = taskShadow.querySelector<HTMLElement>('.sa-row')!;
    expect(firstRow.dataset.open).toBe('false');
    firstRow.querySelector<HTMLButtonElement>('.sa-row-head')!.click();
    expect(firstRow.dataset.open).toBe('true');
    expect(firstRow.querySelector<HTMLElement>('.sa-row-body')?.hidden).toBe(false);

    expect(taskShadow.querySelector<HTMLImageElement>('img')?.src).toBe('https://asset.localhost/shot.png');
    expect(taskShadow.querySelector('a')).toBeNull();
    expect(taskShadow.querySelector('.sa-file-label')?.textContent).toBe('危险附件.txt');

    // 2. 成员回报卡片匹配 agent-reviewer。
    const reportShadow = findMessageShadowById(container, 'sa-msg-report')!;
    expect(reportShadow.getElementById('sa-card')?.dataset.agentId).toBe('agent-reviewer');
    expect(reportShadow.getElementById('sa-name')?.textContent).toBe('代码审查员');
    expect(reportShadow.getElementById('sa-pill')?.textContent).toBe('回报');
    expect(reportShadow.getElementById('sa-text')?.textContent).toBe('审查完成，无阻塞问题。');
    const copyBtn = reportShadow.getElementById('sa-copy') as HTMLButtonElement;
    copyBtn.click();
    await flushMicrotasks();
    expect(writeText).toHaveBeenCalledWith(reportMsg.text);
    expect(copyBtn.dataset.copied).toBe('true');

    // 3. Hook 失败卡片匹配 agent-tester，danger 色调。
    const hookShadow = findMessageShadowById(container, 'sa-msg-hook')!;
    expect(hookShadow.getElementById('sa-card')?.dataset.agentId).toBe('agent-tester');
    expect(hookShadow.getElementById('sa-card')?.dataset.tone).toBe('danger');
    expect(hookShadow.getElementById('sa-pill')?.textContent).toBe('执行失败');
    expect(hookShadow.getElementById('sa-text')?.textContent).toBe('用例超时');

    // 4. 控制消息卡片。
    const controlShadow = findMessageShadowById(container, 'sa-msg-control')!;
    expect(controlShadow.getElementById('sa-card')?.dataset.tone).toBe('warning');
    expect(controlShadow.getElementById('sa-hint')?.textContent).toBe('运行控制');
    expect(controlShadow.getElementById('sa-text')?.textContent).toBe('用户已请求中断运行');
  });

  it('agent-message 双会话切换、安全模式旁路与卸载清理无串话和残留挂载', async () => {
    const msgA: HostMessageContext = {
      id: 'sa-a',
      role: 'user',
      text: '[Subagent·成员 A] 任务完成：会话 A 完成',
      attachments: [],
    };
    const msgB: HostMessageContext = {
      id: 'sa-b',
      role: 'user',
      text: '[Subagent·成员 B] 任务完成：会话 B 完成',
      attachments: [],
    };

    const renderSession = (
      sessionId: string,
      entry: { message: HostMessageContext; agentId: string; agentName: string } | null,
    ) =>
      act(async () => {
        useStore.setState({ activeSessionId: sessionId });
        root.render(
          <TiangongStarsRoot role="main">
            {entry && (
              <MessageRenderHost
                key={entry.message.id}
                render={{
                  plugin: 'subagent',
                  view: 'agent-message',
                  data: { kind: 'hook', agent_id: entry.agentId, agent_name: entry.agentName, status: 'completed' },
                }}
                message={entry.message}
                fallback={<div>fallback</div>}
              />
            )}
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

    await renderSession('session-a', { message: msgA, agentId: 'agent-a', agentName: '成员 A' });
    const { host, engine } = getTiangongStarsRuntime();
    expect(host.inspect().mounts).toHaveLength(1);
    expect(findMessageShadowById(container, 'sa-a')?.getElementById('sa-card')?.dataset.agentId).toBe('agent-a');

    await renderSession('session-b', { message: msgB, agentId: 'agent-b', agentName: '成员 B' });
    expect(host.inspect().mounts).toHaveLength(1);
    expect(findMessageShadowById(container, 'sa-a')).toBeNull();
    expect(findMessageShadowById(container, 'sa-b')?.getElementById('sa-card')?.dataset.agentId).toBe('agent-b');

    await act(async () => {
      engine.setSafeMode(true);
      await flushMicrotasks();
    });
    expect(getAllSubagentShadows(container)).toHaveLength(0);

    await act(async () => {
      engine.setSafeMode(false);
      await flushMicrotasks();
    });
    expect(getAllSubagentShadows(container)).toHaveLength(1);

    await renderSession('session-b', null);
    expect(host.inspect().mounts).toHaveLength(0);
    expect(getAllSubagentShadows(container)).toHaveLength(0);
  });
});
