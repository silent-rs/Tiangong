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

const MEMORY_ROOT = path.resolve(import.meta.dirname, '../../../plugins/tiangong-plugin-memory');
const memoryManifest = JSON.parse(fs.readFileSync(path.join(MEMORY_ROOT, 'plugin.json'), 'utf-8'));
const memoryHtml = fs.readFileSync(path.join(MEMORY_ROOT, 'app/memory.html'), 'utf-8');

interface MockStarsBridge {
  callRaw: (method: string, payload?: unknown, options?: { timeoutMs?: number }) => Promise<string>;
  execute?: (commandId: string, args?: unknown) => Promise<unknown>;
}

const activeCleanups: Array<() => void> = [];

/** 在 jsdom 文档中挂载真实 plugins/tiangong-plugin-memory/app/memory.html DOM 并执行其内联脚本。 */
function mountMemoryScript(stars: MockStarsBridge | undefined) {
  const doc = new DOMParser().parseFromString(memoryHtml, 'text/html');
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

async function flushMicrotasks(rounds = 24) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

describe('Memory 插件繁星化（settings.plugin-page 原位全铺满 iframe 视图）', () => {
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

  it('清单保持原位 settings.plugin-page 与最小权限，HTML 声明 stars-ui 且移除旧桥接与 window.confirm', () => {
    expect(memoryManifest.version).toBe('0.3.1');
    expect(memoryManifest.permissions).toEqual([
      'model-config.read',
      'sidecar.invoke',
      'tool.provide',
    ]);
    expect(memoryManifest.ui.contributions).toHaveLength(1);
    expect(memoryManifest.ui.contributions[0]).toMatchObject({
      slot: 'settings.plugin-page',
      id: 'memory',
      entry: 'app/memory.html',
      sandbox: 'iframe',
    });

    const meta = parseStarsPluginMeta(memoryHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBeUndefined();
    expect(meta?.selector).toBeUndefined();
    expect(meta?.autoSize).toBeUndefined();

    expect(memoryHtml).not.toContain('tiangong_host_context');
    expect(memoryHtml).not.toContain('plugin_host_ready');
    expect(memoryHtml).not.toContain('window.parent.postMessage');
    expect(memoryHtml).not.toContain('window.confirm(');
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
                          pluginId="memory"
                          contributionId="memory"
                          sandbox="iframe"
                          html={memoryHtml}
                        />
                      </div>,
                      document.body,
                    )
                  ) : (
                    <div className="flex flex-col">
                      <PluginSandbox
                        pluginId="memory"
                        contributionId="memory"
                        sandbox="iframe"
                        html={memoryHtml}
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

      const anchor = document.querySelector('[data-stars-slot-host="memory"] star-anchor') as HTMLElement;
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
      expect(iframe.srcdoc).toContain('id="confirm-modal"');

      // 插件通过繁星命令总线调用 host.notify 触发天工原生 Toast。
      await act(async () => {
        await engine.commands.execute(
          {
            ownerId: 'memory',
            mountId: host.inspect().mounts[0].id,
            anchor: anchor.getAttribute('name') || 'slot.memory',
            trust: 'sandboxed',
          },
          'host.notify',
          { type: 'success', title: '记忆已保存' },
        );
      });
      expect(document.body.textContent).toContain('记忆已保存');

      // 安全模式旁路还原，退出后恢复单个视图。
      act(() => engine.setSafeMode(true));
      expect(getIframes()).toHaveLength(0);
      act(() => engine.setSafeMode(false));
      expect(getIframes()).toHaveLength(1);

      // 切换标签 / 停用插件：彻底清理无残留。
      await render(false);
      expect(document.querySelector('[data-stars-slot-host="memory"]')).toBeNull();
      expect(host.inspect().mounts).toHaveLength(0);

      // 重新打开：仅挂载单个视图。
      await render(true);
      expect(host.inspect().mounts).toHaveLength(1);
    },
  );

  it('加载记忆列表与统计、编辑保存、归档并通过 host.notify 发送提醒（带 65s 超时选项）', async () => {
    let nodes = [
      {
        id: 'mem-1',
        memory_type: 'factual',
        title: '初始记忆',
        summary: '验证记忆列表加载和更新',
        keywords: ['stars', 'memory'],
        importance: 0.7,
        status: 'active',
        created_at: '2026-04-19 10:00:00',
        updated_at: '2026-04-19 10:00:00',
      },
    ];
    const calls: Array<{ method: string; payload: unknown; options?: { timeoutMs?: number } }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async callRaw(method, payload, options) {
        const parsed = typeof payload === 'string' && payload ? JSON.parse(payload) : payload;
        calls.push({ method, payload: parsed, options });
        if (method === 'sidecar.ui.memory.config.get') {
          return JSON.stringify({
            config: {
              local_tier: 'mid',
              llm: { source: 'models_ref', key: null },
              embedding: { source: 'disabled', remote: null },
              rerank: { source: 'disabled', remote: null },
              vector_mode: 'auto',
            },
            models: [],
            default_llm: 'default',
            local_models: [],
          });
        }
        if (method === 'sidecar.list_nodes') {
          const wantedStatus = parsed?.query?.status ?? 'active';
          return JSON.stringify({ items: nodes.filter((n) => n.status === wantedStatus) });
        }
        if (method === 'sidecar.count_nodes') {
          const wantedStatus = parsed?.query?.status ?? 'active';
          return JSON.stringify({ count: nodes.filter((n) => n.status === wantedStatus).length });
        }
        if (method === 'sidecar.count_relations') {
          return JSON.stringify({ count: 0 });
        }
        if (method === 'sidecar.list_relations_batch' || method === 'sidecar.list_relations') {
          return JSON.stringify({ items: [] });
        }
        if (method === 'sidecar.upsert_manual_memory') {
          const saved = {
            id: parsed.draft.id || 'mem-2',
            memory_type: parsed.draft.memory_type,
            title: parsed.draft.title,
            summary: parsed.draft.summary,
            keywords: parsed.draft.keywords,
            importance: parsed.draft.importance,
            status: 'active',
            created_at: '2026-04-19 11:00:00',
            updated_at: '2026-04-19 11:00:00',
          };
          nodes = [saved, ...nodes.filter((n) => n.id !== saved.id)];
          return JSON.stringify({ item: saved });
        }
        if (method === 'sidecar.set_node_status') {
          nodes = nodes.map((n) => (n.id === parsed.node_id ? { ...n, status: parsed.status } : n));
          return JSON.stringify({});
        }
        return JSON.stringify({});
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountMemoryScript(stars);
    await flushMicrotasks();

    // 1. 初始加载成功，超时选项为 65000ms。
    expect(view.byId('runtime-status').textContent).toBe('已连接');
    expect(view.byId('stat-total').textContent).toBe('1');
    expect(view.byId('stat-active').textContent).toBe('1');
    expect(calls.some((c) => c.method === 'sidecar.ui.memory.config.get' && c.options?.timeoutMs === 65000)).toBe(
      true,
    );

    // 2. 切换列表模式查看渲染项。
    (view.mount.querySelector('[data-mode="list"]') as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(view.byId('memory-list').textContent).toContain('初始记忆');

    // 3. 新建记忆并保存：刷新列表且经 host.notify 弹窗提醒。
    view.byId<HTMLInputElement>('memory-title').value = '繁星迁移规则';
    view.byId<HTMLTextAreaElement>('memory-summary').value = '所有设置页统一走繁星沙箱';
    view.byId<HTMLFormElement>('memory-form').dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushMicrotasks();

    expect(view.byId('stat-total').textContent).toBe('2');
    expect(view.byId('memory-list').textContent).toContain('繁星迁移规则');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: { type: 'success', title: '记忆已保存' },
    });

    // 4. 归档单条记忆：列表更新并弹出提醒。
    (view.byId('memory-list').querySelector('[data-action="status"]') as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(view.byId('stat-total').textContent).toBe('1');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: { type: 'success', title: '记忆已归档' },
    });

    view.close();
  });

  it('正式深度整理改用页内确认框防误触，完成后提醒；pagehide 正确刷盘 sidecar.ui.memory.config.set 并停掉轮询', async () => {
    vi.useFakeTimers();
    let consolidationPollCount = 0;
    const calls: Array<{ method: string; payload: unknown; options?: { timeoutMs?: number } }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async callRaw(method, payload, options) {
        const parsed = typeof payload === 'string' && payload ? JSON.parse(payload) : payload;
        calls.push({ method, payload: parsed, options });
        if (method === 'sidecar.ui.memory.config.get') {
          return JSON.stringify({
            config: {
              local_tier: 'mid',
              llm: { source: 'models_ref', key: null },
              embedding: { source: 'builtin', remote: null },
              rerank: { source: 'disabled', remote: null },
              vector_mode: 'auto',
            },
            models: [],
            default_llm: 'default',
            // 模拟内置模型尚在下载中，触发 3s 轮询以验证 pagehide 清理。
            local_models: [{ tier: 'mid', kind: 'embedding', state: 'downloading' }],
          });
        }
        if (method === 'sidecar.list_nodes') return JSON.stringify({ items: [] });
        if (method === 'sidecar.count_nodes' || method === 'sidecar.count_relations') {
          return JSON.stringify({ count: 0 });
        }
        if (method === 'sidecar.ui.memory.consolidation.status') {
          consolidationPollCount += 1;
          if (consolidationPollCount === 1) {
            return JSON.stringify({ state: 'idle' });
          }
          return JSON.stringify({
            state: 'completed',
            dry_run: false,
            stages: ['dedup'],
            stage_progress: [{ stage: 'dedup', done: 2, total: 2, removed: 1, created: 0 }],
            llm_calls: 1,
            logs: ['done'],
          });
        }
        if (method === 'sidecar.ui.memory.consolidation.start') {
          return JSON.stringify({
            state: 'running',
            dry_run: false,
            stages: parsed.stages,
            stage_progress: [],
            progress: { stage: 'dedup', message: '去重中' },
          });
        }
        if (method === 'sidecar.ui.memory.config.set') {
          return JSON.stringify({ ok: true });
        }
        return JSON.stringify({});
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountMemoryScript(stars);
    await flushMicrotasks();

    // 1. 切到深度整理页签，取消勾选“试运行”并提交：弹出页内确认框，不直接启动。
    (view.mount.querySelector('[data-tab="consolidate"]') as HTMLButtonElement).click();
    await flushMicrotasks();

    view.byId<HTMLInputElement>('consolidate-dry-run').checked = false;
    view.byId<HTMLFormElement>('consolidate-form').dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushMicrotasks();

    const confirmModal = view.byId('confirm-modal');
    expect(confirmModal.classList.contains('hidden')).toBe(false);
    expect(document.activeElement).toBe(view.byId('confirm-cancel'));
    expect(calls.some((c) => c.method === 'sidecar.ui.memory.consolidation.start')).toBe(false);

    // 点击取消不启动。
    view.byId('confirm-cancel').click();
    await flushMicrotasks();
    expect(confirmModal.classList.contains('hidden')).toBe(true);
    expect(calls.some((c) => c.method === 'sidecar.ui.memory.consolidation.start')).toBe(false);

    // 再次提交并点击确认：启动正式整理，轮询完成后发送成功 Toast。
    view.byId<HTMLFormElement>('consolidate-form').dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushMicrotasks();
    view.byId('confirm-ok').click();
    await flushMicrotasks();

    expect(confirmModal.classList.contains('hidden')).toBe(true);
    expect(calls).toContainEqual(
      expect.objectContaining({
        method: 'sidecar.ui.memory.consolidation.start',
        payload: expect.objectContaining({ dry_run: false }),
        options: { timeoutMs: 65000 },
      }),
    );

    await vi.advanceTimersByTimeAsync(1000);
    await flushMicrotasks();
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: { type: 'success', title: '深度整理已完成' },
    });

    // 2. 切到模型配置页签修改向量模式，在防抖期内直接触发 pagehide：应立即走 sidecar.ui.memory.config.set 刷盘，且之后不再触发任何轮询。
    (view.mount.querySelector('[data-tab="config"]') as HTMLButtonElement).click();
    const vectorSelect = view.byId<HTMLSelectElement>('config-vector-mode');
    vectorSelect.value = 'disabled';
    vectorSelect.dispatchEvent(new Event('change', { bubbles: true }));

    view.close();
    await flushMicrotasks();

    const configSaveCalls = calls.filter((c) => c.method === 'sidecar.ui.memory.config.set');
    expect(configSaveCalls).toHaveLength(1);
    expect(configSaveCalls[0].payload).toMatchObject({ vector_mode: 'disabled' });

    const countAfterClose = calls.length;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.length).toBe(countAfterClose);
  });

  it('缺少 window.stars 时展示清晰错误状态', async () => {
    const view = mountMemoryScript(undefined);
    await flushMicrotasks();
    expect(view.byId('runtime-status').classList.contains('error')).toBe(true);
    view.close();
  });
});
