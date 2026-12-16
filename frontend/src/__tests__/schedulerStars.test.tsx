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

const SCHEDULER_ROOT = path.resolve(import.meta.dirname, '../../../plugins/tiangong-plugin-scheduler');
const schedulerManifest = JSON.parse(fs.readFileSync(path.join(SCHEDULER_ROOT, 'plugin.json'), 'utf-8'));
const schedulerHtml = fs.readFileSync(path.join(SCHEDULER_ROOT, 'app/scheduler.html'), 'utf-8');
const scheduledTaskHtml = fs.readFileSync(path.join(SCHEDULER_ROOT, 'app/scheduled-task.html'), 'utf-8');

const scheduledTaskContribution: SlotContributionEntry = {
  plugin_id: 'scheduler',
  contribution_id: 'scheduled-task',
  slot: 'session.message-item',
  title: '定时任务消息',
  description: '定时任务触发消息卡片',
  icon: 'clock',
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

function mountSchedulerScript(stars: MockStarsBridge | undefined) {
  const doc = new DOMParser().parseFromString(schedulerHtml, 'text/html');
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

function getAllScheduledTaskShadows(rootEl: ParentNode): ShadowRoot[] {
  const shadows: ShadowRoot[] = [];
  for (const host of rootEl.querySelectorAll('[data-stars-slot-host="scheduler"]')) {
    const anchor = host.querySelector('star-anchor') as HTMLElement | null;
    const shadowHost = anchor?.shadowRoot?.querySelector('[data-star-shadow-host]') as HTMLElement | null;
    if (shadowHost?.shadowRoot) shadows.push(shadowHost.shadowRoot);
  }
  return shadows;
}

function findShadowByMessageId(rootEl: ParentNode, messageId: string): ShadowRoot | null {
  return (
    getAllScheduledTaskShadows(rootEl).find(
      (sr) => sr.getElementById('st-card')?.dataset.messageId === messageId,
    ) ?? null
  );
}

describe('Scheduler 插件繁星化（settings.plugin-page 原位 iframe + session.message-item 原位 Shadow）', () => {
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
      slot === 'session.message-item' ? [scheduledTaskContribution] : [],
    );
    api.pluginOpenEntry.mockImplementation(async (_pluginId: string, contributionId: string) =>
      contributionId === 'scheduled-task' ? scheduledTaskHtml : schedulerHtml,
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

  it('清单保持原位入口与最小权限，两处 HTML 均声明原位 stars-ui 且移除旧 postMessage 与旧遮罩样板', () => {
    expect(schedulerManifest.version).toBe('0.3.0');
    expect(schedulerManifest.permissions).toEqual([
      'app-storage.read',
      'bridge.call',
      'sidecar.invoke',
      'tool.provide',
    ]);
    expect(schedulerManifest.ui.sandbox).toBe('shadow');
    expect(schedulerManifest.ui.contributions).toHaveLength(2);
    expect(schedulerManifest.ui.contributions[0]).toMatchObject({
      slot: 'settings.plugin-page',
      id: 'scheduler-settings',
      entry: 'app/scheduler.html',
      sandbox: 'iframe',
    });
    expect(schedulerManifest.ui.contributions[1]).toMatchObject({
      slot: 'session.message-item',
      id: 'scheduled-task',
      entry: 'app/scheduled-task.html',
      render: 'replace',
      context: ['session', 'message'],
    });

    const settingsMeta = parseStarsPluginMeta(schedulerHtml);
    expect(settingsMeta).not.toBeNull();
    expect(settingsMeta?.anchor).toBeUndefined();
    expect(settingsMeta?.selector).toBeUndefined();
    expect(settingsMeta?.autoSize).toBeUndefined();
    expect(schedulerHtml).not.toContain('tiangong_host_context');
    expect(schedulerHtml).not.toContain('plugin_host_ready');
    expect(schedulerHtml).not.toContain('plugin_host_mask');
    expect(schedulerHtml).not.toContain('window.parent.postMessage');
    expect(schedulerHtml).not.toContain('window.confirm(');

    const cardMeta = parseStarsPluginMeta(scheduledTaskHtml);
    expect(cardMeta).not.toBeNull();
    expect(cardMeta?.anchor).toBeUndefined();
    expect(cardMeta?.selector).toBeUndefined();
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
                          pluginId="scheduler"
                          contributionId="scheduler-settings"
                          sandbox="iframe"
                          html={schedulerHtml}
                        />
                      </div>,
                      document.body,
                    )
                  ) : (
                    <div className="flex flex-col">
                      <PluginSandbox
                        pluginId="scheduler"
                        contributionId="scheduler-settings"
                        sandbox="iframe"
                        html={schedulerHtml}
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

      const anchor = document.querySelector('[data-stars-slot-host="scheduler"] star-anchor') as HTMLElement;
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
      expect(iframe.srcdoc).toContain('id="delete-modal"');

      await act(async () => {
        await engine.commands.execute(
          {
            ownerId: 'scheduler',
            mountId: host.inspect().mounts[0].id,
            anchor: anchor.getAttribute('name') || 'slot.scheduler',
            trust: 'sandboxed',
          },
          'host.notify',
          { type: 'success', title: '已创建任务「每日巡检」' },
        );
      });
      expect(document.body.textContent).toContain('已创建任务「每日巡检」');

      act(() => engine.setSafeMode(true));
      expect(getIframes()).toHaveLength(0);
      act(() => engine.setSafeMode(false));
      expect(getIframes()).toHaveLength(1);

      await render(false);
      expect(document.querySelector('[data-stars-slot-host="scheduler"]')).toBeNull();
      expect(host.inspect().mounts).toHaveLength(0);

      await render(true);
      expect(host.inspect().mounts).toHaveLength(1);
    },
  );

  it('设置页支持任务创建/编辑、Cron 严格校验、提交锁定、启停回滚、删除确认与刷新失败保留原列表', async () => {
    let jobs = [
      {
        id: 'job-1',
        name: '早会提醒',
        description: '工作日 9:30 提醒',
        schedule: '0 30 9 * * 1-5',
        session_id: 'sess-existing',
        payload: '整理昨日进展',
        enabled: true,
      },
      {
        id: 'job-2',
        name: '每刻钟巡检',
        description: '检查接口健康',
        schedule: '0 */15 * * * *',
        session_id: null,
        payload: '检查健康端点',
        enabled: false,
      },
    ];

    const createDeferred = deferred<Record<string, unknown>>();
    let failNextToggle = true;
    let failNextList = false;
    const calls: Array<{ method: string; payload: unknown; options?: { timeoutMs?: number } }> = [];
    const notifies: Array<Record<string, unknown>> = [];

    const ui = mountSchedulerScript({
      async call(method, payload, options) {
        calls.push({ method, payload, options });
        if (method === 'sidecar.list_jobs') {
          if (failNextList) {
            failNextList = false;
            throw new Error('网络暂不可用');
          }
          return { jobs: jobs.map((item) => ({ ...item })) };
        }
        if (method === 'sidecar.create_job') {
          await createDeferred.promise;
          const args = payload as {
            name: string;
            description: string;
            schedule: string;
            session_id: string | null;
            payload: string;
            enabled: boolean;
          };
          jobs = [
            {
              id: 'job-3',
              name: args.name,
              description: args.description,
              schedule: args.schedule,
              session_id: args.session_id,
              payload: args.payload,
              enabled: args.enabled,
            },
            ...jobs,
          ];
          return { job: jobs[0] };
        }
        if (method === 'sidecar.update_job') {
          const args = payload as {
            id: string;
            enabled?: boolean;
            name?: string;
            description?: string;
            schedule?: string;
            payload?: string;
          };
          if (args.enabled !== undefined && failNextToggle) {
            failNextToggle = false;
            throw new Error('磁盘繁忙');
          }
          jobs = jobs.map((item) => (item.id === args.id ? { ...item, ...args } : item));
          return { job: jobs.find((item) => item.id === args.id) };
        }
        if (method === 'sidecar.delete_job') {
          const args = payload as { id: string };
          jobs = jobs.filter((item) => item.id !== args.id);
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

    // 1. 首次拉取显式携带 65s 超时，渲染 2 个任务。
    expect(calls[0]).toEqual({
      method: 'sidecar.list_jobs',
      payload: {},
      options: { timeoutMs: 65000 },
    });
    expect(ui.byId('job-count-num').textContent).toBe('2');

    // 2. 手动刷新失败时保留已加载列表，并提示错误。
    failNextList = true;
    ui.byId<HTMLButtonElement>('refresh-btn').click();
    await flushMicrotasks();
    expect(ui.mount.querySelectorAll('.job-row')).toHaveLength(2);
    expect(ui.byId('status').textContent).toContain('网络暂不可用');

    // 3. 创建任务：验证 Cron 步长 0 与越界值会被立即拦截，有效表达式解锁提交且保存期锁定弹窗。
    ui.byId<HTMLButtonElement>('create-btn').click();
    expect(ui.byId('form-modal').hidden).toBe(false);
    ui.byId<HTMLInputElement>('field-name').value = '夜间备份';
    ui.byId<HTMLInputElement>('field-name').dispatchEvent(new Event('input'));
    ui.byId<HTMLInputElement>('field-description').value = '每日定时归档';
    ui.byId<HTMLInputElement>('field-description').dispatchEvent(new Event('input'));
    ui.byId<HTMLTextAreaElement>('field-payload').value = '执行归档脚本';
    ui.byId<HTMLTextAreaElement>('field-payload').dispatchEvent(new Event('input'));

    ui.mount.querySelector<HTMLButtonElement>('.tab-cron')!.click();
    const cronInput = ui.byId<HTMLInputElement>('field-cron');
    cronInput.value = '0 */0 * * * *';
    cronInput.dispatchEvent(new Event('input'));
    expect(ui.byId('schedule-preview').textContent).toContain('步长必须大于 0');
    expect(ui.byId<HTMLButtonElement>('form-submit').disabled).toBe(true);

    cronInput.value = '0 99 9 * * *';
    cronInput.dispatchEvent(new Event('input'));
    expect(ui.byId('schedule-preview').textContent).toContain('超出范围');
    expect(ui.byId<HTMLButtonElement>('form-submit').disabled).toBe(true);

    cronInput.value = '0 0 2 * * *';
    cronInput.dispatchEvent(new Event('input'));
    expect(ui.byId('schedule-preview').textContent).toContain('有效');
    expect(ui.byId<HTMLButtonElement>('form-submit').disabled).toBe(false);

    ui.byId<HTMLButtonElement>('form-submit').click();
    await flushMicrotasks(4);
    expect(ui.byId<HTMLButtonElement>('form-submit').disabled).toBe(true);
    expect(ui.byId<HTMLButtonElement>('form-cancel').disabled).toBe(true);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(ui.byId('form-modal').hidden).toBe(false);

    createDeferred.resolve({});
    await flushMicrotasks();
    expect(ui.byId('form-modal').hidden).toBe(true);
    expect(ui.byId('job-count-num').textContent).toBe('3');
    expect(notifies).toContainEqual({ type: 'success', title: '已创建任务「夜间备份」' });

    // 4. 编辑 job-1 自动回填简单模式（30 分、9 时、工作日 1-5），修改名称后更新成功。
    ui.mount.querySelector<HTMLButtonElement>('.job-row[data-job-id="job-1"] button[data-action="edit"]')!.click();
    expect(ui.byId('panel-simple').hidden).toBe(false);
    expect(ui.byId<HTMLInputElement>('simple-minute').value).toBe('30');
    expect(ui.byId<HTMLInputElement>('simple-hour').value).toBe('9');
    expect(ui.byId<HTMLSelectElement>('simple-weekday').value).toBe('1-5');
    ui.byId<HTMLInputElement>('field-name').value = '早会提醒（更新）';
    ui.byId<HTMLInputElement>('field-name').dispatchEvent(new Event('input'));
    ui.byId<HTMLButtonElement>('form-submit').click();
    await flushMicrotasks();
    expect(ui.byId('form-modal').hidden).toBe(true);
    expect(ui.mount.querySelector('.job-row[data-job-id="job-1"] .job-row-name')?.textContent).toBe(
      '早会提醒（更新）',
    );

    // 5. 启停切换：首次失败回滚并告警，第二次成功更新。
    const toggle1 = ui.mount.querySelector<HTMLInputElement>('.job-row[data-job-id="job-1"] .toggle-checkbox')!;
    toggle1.checked = false;
    toggle1.dispatchEvent(new Event('change', { bubbles: true }));
    await flushMicrotasks();
    expect(
      ui.mount.querySelector<HTMLInputElement>('.job-row[data-job-id="job-1"] .toggle-checkbox')!.checked,
    ).toBe(true);
    expect(notifies).toContainEqual({
      type: 'error',
      title: '停用「早会提醒（更新）」失败',
      message: '磁盘繁忙',
    });

    const toggle1Retry = ui.mount.querySelector<HTMLInputElement>(
      '.job-row[data-job-id="job-1"] .toggle-checkbox',
    )!;
    toggle1Retry.checked = false;
    toggle1Retry.dispatchEvent(new Event('change', { bubbles: true }));
    await flushMicrotasks();
    expect(
      ui.mount.querySelector<HTMLInputElement>('.job-row[data-job-id="job-1"] .toggle-checkbox')!.checked,
    ).toBe(false);

    // 6. 删除需经页内确认模态框：点取消不删除，点确认后删除并刷新列表。
    ui.mount.querySelector<HTMLButtonElement>('.job-row[data-job-id="job-2"] button[data-action="delete"]')!.click();
    expect(ui.byId('delete-modal').hidden).toBe(false);
    expect(ui.byId('delete-target-name').textContent).toBe('每刻钟巡检');
    ui.byId<HTMLButtonElement>('delete-cancel').click();
    expect(ui.byId('delete-modal').hidden).toBe(true);
    expect(calls.filter((c) => c.method === 'sidecar.delete_job')).toHaveLength(0);

    ui.mount.querySelector<HTMLButtonElement>('.job-row[data-job-id="job-2"] button[data-action="delete"]')!.click();
    ui.byId<HTMLButtonElement>('delete-confirm').click();
    await flushMicrotasks();
    expect(ui.byId('delete-modal').hidden).toBe(true);
    expect(ui.byId('job-count-num').textContent).toBe('2');
    expect(notifies).toContainEqual({ type: 'success', title: '已删除任务「每刻钟巡检」' });
  });

  it('设置页支持执行历史代际防乱序、手动触发并发锁与 pagehide 取消延迟刷新定时器', async () => {
    vi.useFakeTimers();

    const jobs = [
      { id: 'job-a', name: '任务 A', description: 'A 描述', schedule: '0 0 8 * * *', payload: 'A', enabled: true },
      { id: 'job-b', name: '任务 B', description: 'B 描述', schedule: '0 0 9 * * *', payload: 'B', enabled: true },
    ];
    const runsADeferred = deferred<{ runs: Array<Record<string, unknown>> }>();
    const runsBDeferred = deferred<{ runs: Array<Record<string, unknown>> }>();
    let listCalls = 0;

    const ui = mountSchedulerScript({
      async call(method, payload) {
        if (method === 'sidecar.list_jobs') {
          listCalls += 1;
          return { jobs };
        }
        if (method === 'sidecar.get_job_runs') {
          const id = (payload as { id: string }).id;
          return id === 'job-a' ? runsADeferred.promise : runsBDeferred.promise;
        }
        if (method === 'sidecar.trigger_job') {
          return { triggered: true };
        }
        return {};
      },
      async execute() {
        return { shown: true };
      },
    });

    await flushMicrotasks();
    expect(listCalls).toBe(1);

    // 打开任务 A 历史后立即切到任务 B：任务 B 先返回，迟到的任务 A 历史不应覆盖任务 B。
    ui.mount.querySelector<HTMLButtonElement>('.job-row[data-job-id="job-a"] button[data-action="runs"]')!.click();
    ui.byId<HTMLButtonElement>('runs-close').click();
    ui.mount.querySelector<HTMLButtonElement>('.job-row[data-job-id="job-b"] button[data-action="runs"]')!.click();
    expect(ui.byId('runs-title').textContent).toContain('任务 B');

    runsBDeferred.resolve({
      runs: [{ status: 'succeeded', started_at: '2026-12-16 09:00', finished_at: '2026-12-16 09:01', result_summary: 'B 完成' }],
    });
    await flushMicrotasks();
    expect(ui.byId('runs-tbody').textContent).toContain('B 完成');

    runsADeferred.resolve({
      runs: [{ status: 'failed', started_at: '2026-12-16 08:00', finished_at: '2026-12-16 08:01', result_summary: 'A 失败' }],
    });
    await flushMicrotasks();
    expect(ui.byId('runs-tbody').textContent).toContain('B 完成');
    expect(ui.byId('runs-tbody').textContent).not.toContain('A 失败');

    // 手动触发后注册 2s 延迟刷新；在定时器触发前 pagehide 卸载，不会再发 list_jobs。
    ui.byId<HTMLButtonElement>('runs-close').click();
    ui.mount.querySelector<HTMLButtonElement>('.job-row[data-job-id="job-a"] button[data-action="trigger"]')!.click();
    await flushMicrotasks();
    const listCountBeforeClose = listCalls;
    ui.close();
    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();
    expect(listCalls).toBe(listCountBeforeClose);
  });

  it('定时任务消息卡片并发渲染对应任务信息，兼容 CRLF、长内容折叠展开与复制反馈', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const longLines = Array.from({ length: 15 }, (_, idx) => `第 ${idx + 1} 行巡检指令`).join('\n');
    const unixMsg: HostMessageContext = {
      id: 'sched-msg-1',
      role: 'user',
      text: `[定时任务触发]\n任务名称：夜间巡检\n任务描述：检查核心服务\n\n${longLines}`,
      attachments: [],
    };
    const crlfMsg: HostMessageContext = {
      id: 'sched-msg-2',
      role: 'user',
      text: '[定时任务触发]\r\n任务名称：Windows 清理\r\n任务描述：\r\n\r\n',
      attachments: [],
    };

    await act(async () => {
      root.render(
        <TiangongStarsRoot role="main">
          <MessageRenderHost
            render={{
              plugin: 'scheduler',
              view: 'scheduled-task',
              data: { job_id: 'job-night', run_id: 'run-101', schedule: '0 0 22 * * *' },
            }}
            message={unixMsg}
            fallback={<div>fallback-1</div>}
          />
          <MessageRenderHost
            render={{
              plugin: 'scheduler',
              view: 'scheduled-task',
              data: { job_id: 'job-win', run_id: 'run-202', schedule: '0 30 6 * * 1-5' },
            }}
            message={crlfMsg}
            fallback={<div>fallback-2</div>}
          />
        </TiangongStarsRoot>,
      );
      await flushMicrotasks();
    });

    const { host } = getTiangongStarsRuntime();
    expect(host.inspect().mounts).toHaveLength(2);

    const shadow1 = findShadowByMessageId(container, 'sched-msg-1')!;
    expect(shadow1).toBeTruthy();
    expect(shadow1.getElementById('st-card')?.dataset.jobId).toBe('job-night');
    expect(shadow1.getElementById('st-card')?.dataset.runId).toBe('run-101');
    expect(shadow1.getElementById('st-schedule')?.textContent).toBe('0 0 22 * * *');
    expect(shadow1.getElementById('st-name')?.textContent).toBe('夜间巡检');
    expect(shadow1.getElementById('st-desc')?.textContent).toBe('检查核心服务');
    expect(shadow1.getElementById('st-desc')?.hidden).toBe(false);

    // 超过 12 行默认折叠，点击后展开与收起。
    const moreBtn = shadow1.getElementById('st-more') as HTMLButtonElement;
    expect(moreBtn.hidden).toBe(false);
    expect(moreBtn.textContent).toBe('展开全部（共 15 行）');
    expect(shadow1.getElementById('st-payload')?.textContent).not.toContain('第 15 行');
    moreBtn.click();
    expect(moreBtn.textContent).toBe('收起');
    expect(shadow1.getElementById('st-payload')?.textContent).toContain('第 15 行巡检指令');

    // 复制原文按钮写入剪贴板并切换已复制态。
    const copyBtn = shadow1.getElementById('st-copy') as HTMLButtonElement;
    copyBtn.click();
    await flushMicrotasks();
    expect(writeText).toHaveBeenCalledWith(unixMsg.text);
    expect(copyBtn.dataset.copied).toBe('true');

    // CRLF 与空执行内容处理。
    const shadow2 = findShadowByMessageId(container, 'sched-msg-2')!;
    expect(shadow2.getElementById('st-card')?.dataset.jobId).toBe('job-win');
    expect(shadow2.getElementById('st-card')?.dataset.runId).toBe('run-202');
    expect(shadow2.getElementById('st-name')?.textContent).toBe('Windows 清理');
    expect(shadow2.getElementById('st-desc')?.hidden).toBe(true);
    expect(shadow2.getElementById('st-payload')?.hidden).toBe(true);
    expect(shadow2.getElementById('st-empty')?.hidden).toBe(false);
  });

  it('定时任务消息卡片双会话切换、安全模式旁路与卸载清理无串话和残留挂载', async () => {
    const msgA: HostMessageContext = {
      id: 'st-a',
      role: 'user',
      text: '[定时任务触发]\n任务名称：会话 A 任务\n任务描述：A 说明\n\n执行 A',
      attachments: [],
    };
    const msgB: HostMessageContext = {
      id: 'st-b',
      role: 'user',
      text: '[定时任务触发]\n任务名称：会话 B 任务\n任务描述：B 说明\n\n执行 B',
      attachments: [],
    };

    const renderSession = (
      sessionId: string,
      entry: { message: HostMessageContext; jobId: string; schedule: string } | null,
    ) =>
      act(async () => {
        useStore.setState({ activeSessionId: sessionId });
        root.render(
          <TiangongStarsRoot role="main">
            {entry && (
              <MessageRenderHost
                key={entry.message.id}
                render={{
                  plugin: 'scheduler',
                  view: 'scheduled-task',
                  data: { job_id: entry.jobId, run_id: `run-${sessionId}`, schedule: entry.schedule },
                }}
                message={entry.message}
                fallback={<div>fallback</div>}
              />
            )}
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

    await renderSession('session-a', { message: msgA, jobId: 'job-a', schedule: '0 0 8 * * *' });
    const { host, engine } = getTiangongStarsRuntime();
    expect(host.inspect().mounts).toHaveLength(1);
    expect(findShadowByMessageId(container, 'st-a')?.getElementById('st-card')?.dataset.jobId).toBe('job-a');

    await renderSession('session-b', { message: msgB, jobId: 'job-b', schedule: '0 0 9 * * *' });
    expect(host.inspect().mounts).toHaveLength(1);
    expect(findShadowByMessageId(container, 'st-a')).toBeNull();
    expect(findShadowByMessageId(container, 'st-b')?.getElementById('st-card')?.dataset.jobId).toBe('job-b');
    expect(findShadowByMessageId(container, 'st-b')?.getElementById('st-name')?.textContent).toBe('会话 B 任务');

    await act(async () => {
      engine.setSafeMode(true);
      await flushMicrotasks();
    });
    expect(getAllScheduledTaskShadows(container)).toHaveLength(0);

    await act(async () => {
      engine.setSafeMode(false);
      await flushMicrotasks();
    });
    expect(getAllScheduledTaskShadows(container)).toHaveLength(1);
    expect(findShadowByMessageId(container, 'st-b')?.getElementById('st-card')?.dataset.jobId).toBe('job-b');

    await renderSession('session-b', null);
    expect(host.inspect().mounts).toHaveLength(0);
    expect(getAllScheduledTaskShadows(container)).toHaveLength(0);
  });
});
