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

const INDEX_ROOT = path.resolve(import.meta.dirname, '../../../plugins/tiangong-plugin-index');
const indexManifest = JSON.parse(fs.readFileSync(path.join(INDEX_ROOT, 'plugin.json'), 'utf-8'));
const indexHtml = fs.readFileSync(path.join(INDEX_ROOT, 'app/index.html'), 'utf-8');

interface MockStarsBridge {
  call: (method: string, payload?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
  execute?: (commandId: string, args?: unknown) => Promise<unknown>;
}

/** 在 jsdom 文档中挂载真实 plugins/tiangong-plugin-index/app/index.html DOM 并执行其内联脚本。 */
function mountIndexScript(stars: MockStarsBridge | undefined) {
  const doc = new DOMParser().parseFromString(indexHtml, 'text/html');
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
    mount,
    listEl: mount.querySelector('#list') as HTMLDivElement,
    statusEl: mount.querySelector('#status') as HTMLParagraphElement,
    loadingState: mount.querySelector('#loading-state') as HTMLDivElement,
    emptyState: mount.querySelector('#empty-state') as HTMLDivElement,
    refreshBtn: mount.querySelector('#refresh-btn') as HTMLButtonElement,
    refreshIcon: mount.querySelector('#refresh-icon') as SVGElement,
    deleteModal: mount.querySelector('#delete-modal') as HTMLDivElement,
    deleteModalDesc: mount.querySelector('#delete-modal-desc') as HTMLParagraphElement,
    deleteModalTarget: mount.querySelector('#delete-modal-target') as HTMLDivElement,
    deleteModalError: mount.querySelector('#delete-modal-error') as HTMLParagraphElement,
    deleteModalClose: mount.querySelector('#delete-modal-close') as HTMLButtonElement,
    deleteCancelBtn: mount.querySelector('#delete-cancel-btn') as HTMLButtonElement,
    deleteConfirmBtn: mount.querySelector('#delete-confirm-btn') as HTMLButtonElement,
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
  await Promise.resolve();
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

describe('Index 插件繁星化（settings.plugin-page 原位全铺满 iframe 视图）', () => {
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

  it('清单保持原位 settings.plugin-page 与最小权限，HTML 声明 stars-ui 且已移除手写 postMessage 样板', () => {
    expect(indexManifest.version).toBe('0.4.0');
    expect(indexManifest.permissions).toEqual([
      'app-storage.read',
      'bridge.call',
      'sidecar.invoke',
      'tool.provide',
    ]);
    expect(indexManifest.ui.contributions).toHaveLength(1);
    expect(indexManifest.ui.contributions[0]).toMatchObject({
      slot: 'settings.plugin-page',
      id: 'index-settings',
      entry: 'app/index.html',
      sandbox: 'iframe',
    });

    const meta = parseStarsPluginMeta(indexHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBeUndefined();
    expect(meta?.selector).toBeUndefined();
    expect(meta?.autoSize).toBeUndefined();

    expect(indexHtml).not.toContain('tiangong_host_context');
    expect(indexHtml).not.toContain('plugin_host_ready');
    expect(indexHtml).not.toContain('window.parent.postMessage');
  });

  it.each(['main', 'config'] as const)(
    '在 %s 窗口（含 role="dialog" 设置弹窗）中原位全铺满挂载，支持宿主 Toast 提醒且卸载无残留',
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
                          pluginId="index"
                          contributionId="index-settings"
                          sandbox="iframe"
                          html={indexHtml}
                        />
                      </div>,
                      document.body,
                    )
                  ) : (
                    <div className="flex flex-col">
                      <PluginSandbox
                        pluginId="index"
                        contributionId="index-settings"
                        sandbox="iframe"
                        html={indexHtml}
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

      const anchor = document.querySelector('[data-stars-slot-host="index"] star-anchor') as HTMLElement;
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

      // 插件通过繁星命令总线调用 host.notify，在主窗与配置页均触发天工原生 Toast。
      await act(async () => {
        await engine.commands.execute(
          {
            ownerId: 'index',
            mountId: host.inspect().mounts[0].id,
            anchor: anchor.getAttribute('name') || 'slot.index',
            trust: 'sandboxed',
          },
          'host.notify',
          { type: 'success', title: '索引已删除', message: '/Users/dev/project-a' },
        );
      });
      expect(document.body.textContent).toContain('索引已删除');
      expect(document.body.textContent).toContain('/Users/dev/project-a');

      // 安全模式旁路还原，退出后恢复单个视图。
      act(() => engine.setSafeMode(true));
      expect(getIframes()).toHaveLength(0);
      act(() => engine.setSafeMode(false));
      expect(getIframes()).toHaveLength(1);

      // 切换标签 / 关闭设置页 / 停用插件：清理挂载与 DOM，无残留。
      await render(false);
      expect(document.querySelector('[data-stars-slot-host="index"]')).toBeNull();
      expect(host.inspect().mounts).toHaveLength(0);

      // 重新打开：仅挂载单个全新视图。
      await render(true);
      expect(host.inspect().mounts).toHaveLength(1);
      const reopenedAnchor = document.querySelector(
        '[data-stars-slot-host="index"] star-anchor',
      ) as HTMLElement;
      expect(
        reopenedAnchor.shadowRoot?.querySelectorAll('iframe[data-star-iframe]'),
      ).toHaveLength(1);
    },
  );

  it('删除必须经二次确认后执行，并在重建与删除后发送宿主 Toast 消息提醒', async () => {
    let items = [
      {
        id: 'ws-a',
        root: '/Users/dev/project-a',
        entry_count: 42,
        updated_at: '2026-04-19T12:34:56Z',
      },
      {
        id: 'orphan-1234567890abcdef',
        root: '',
        entry_count: 0,
        updated_at: '',
      },
    ];
    const calls: Array<{ method: string; payload: unknown; options?: { timeoutMs?: number } }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload, options) {
        calls.push({ method, payload, options });
        if (method === 'sidecar.index.list_workspace_indexes') {
          return items.map((item) => ({ ...item }));
        }
        if (method === 'sidecar.index.rebuild_workspace_index') {
          items = items.map((item) =>
            item.root === (payload as { root?: string })?.root
              ? { ...item, entry_count: 128, updated_at: '2026-04-19T13:00:00Z' }
              : item,
          );
          return { count: 128 };
        }
        if (method === 'sidecar.index.delete_workspace_index') {
          const targetId = (payload as { workspace_id?: string })?.workspace_id;
          items = items.filter((item) => item.id !== targetId);
          return {};
        }
        throw new Error(`unexpected method: ${method}`);
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountIndexScript(stars);
    await flushMicrotasks();

    expect(calls[0]).toEqual({
      method: 'sidecar.index.list_workspace_indexes',
      payload: {},
      options: { timeoutMs: 90000 },
    });
    expect(view.deleteModal.hidden).toBe(true);

    const rows = view.listEl.querySelectorAll('.index-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].querySelector('.row-title')?.textContent).toBe('/Users/dev/project-a');
    expect(rows[0].querySelector('.row-count')?.textContent).toBe('42 个文件');
    expect(rows[0].querySelector('.row-updated')?.textContent).toBe('更新于 2026-04-19 12:34:56');
    expect((rows[0].querySelector('.rebuild-btn') as HTMLButtonElement).hidden).toBe(false);

    expect(rows[1].querySelector('.row-title')?.textContent).toBe('未知来源 (orphan-12345…)');
    expect(rows[1].querySelector('.row-updated')?.textContent).toBe('未记录时间');
    expect(rows[1].querySelector('.row-updated')?.classList.contains('warning')).toBe(true);
    expect((rows[1].querySelector('.rebuild-btn') as HTMLButtonElement).hidden).toBe(true);

    // 1. 重建索引：传入 90s 超时，正确解析 { count: 128 } 并触发宿主 Toast 提醒。
    (rows[0].querySelector('.rebuild-btn') as HTMLButtonElement).click();
    await flushMicrotasks();

    expect(calls).toContainEqual({
      method: 'sidecar.index.rebuild_workspace_index',
      payload: { root: '/Users/dev/project-a' },
      options: { timeoutMs: 90000 },
    });
    expect(view.statusEl.textContent).toBe('索引重建完成，共 128 个文件');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: '索引重建完成',
        message: '/Users/dev/project-a（共 128 个文件）',
      },
    });
    expect(view.listEl.querySelectorAll('.index-row')[0].querySelector('.row-count')?.textContent).toBe(
      '128 个文件',
    );

    // 2. 点击删除按钮仅弹出确认框，不直接发删除请求。
    (view.listEl.querySelectorAll('.index-row')[1].querySelector('.delete-btn') as HTMLButtonElement).click();
    expect(view.deleteModal.hidden).toBe(false);
    expect(view.deleteModalTarget.textContent).toBe('未知来源 (orphan-12345…)');
    expect(view.deleteModalDesc.textContent).toContain('共 0 个文件');
    expect(document.activeElement).toBe(view.deleteCancelBtn);
    expect(calls.some((c) => c.method === 'sidecar.index.delete_workspace_index')).toBe(false);

    // 取消 / Escape / 点击遮罩均不触发删除。
    view.deleteCancelBtn.click();
    expect(view.deleteModal.hidden).toBe(true);
    expect(calls.some((c) => c.method === 'sidecar.index.delete_workspace_index')).toBe(false);

    (view.listEl.querySelectorAll('.index-row')[1].querySelector('.delete-btn') as HTMLButtonElement).click();
    expect(view.deleteModal.hidden).toBe(false);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(view.deleteModal.hidden).toBe(true);
    expect(calls.some((c) => c.method === 'sidecar.index.delete_workspace_index')).toBe(false);

    (view.listEl.querySelectorAll('.index-row')[1].querySelector('.delete-btn') as HTMLButtonElement).click();
    view.deleteModal.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(view.deleteModal.hidden).toBe(true);
    expect(calls.some((c) => c.method === 'sidecar.index.delete_workspace_index')).toBe(false);

    // 3. 确认删除无路径索引：root 兜底为空字符串，关闭弹窗、触发成功 Toast 并刷新列表。
    (view.listEl.querySelectorAll('.index-row')[1].querySelector('.delete-btn') as HTMLButtonElement).click();
    view.deleteConfirmBtn.click();
    await flushMicrotasks();

    expect(view.deleteModal.hidden).toBe(true);
    expect(calls).toContainEqual({
      method: 'sidecar.index.delete_workspace_index',
      payload: { root: '', workspace_id: 'orphan-1234567890abcdef' },
      options: { timeoutMs: 90000 },
    });
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: '索引已删除',
        message: '未知来源 (orphan-12345…)',
      },
    });
    expect(view.statusEl.textContent).toBe('已删除索引：未知来源 (orphan-12345…)');
    expect(view.listEl.querySelectorAll('.index-row')).toHaveLength(1);

    // 4. 再确认删除最后一条索引，展示空态并提醒。
    (view.listEl.querySelectorAll('.index-row')[0].querySelector('.delete-btn') as HTMLButtonElement).click();
    expect(view.deleteModalTarget.textContent).toBe('/Users/dev/project-a');
    expect(view.deleteModalDesc.textContent).toContain('共 128 个文件');
    view.deleteConfirmBtn.click();
    await flushMicrotasks();

    expect(view.listEl.querySelectorAll('.index-row')).toHaveLength(0);
    expect(view.emptyState.hidden).toBe(false);
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: '索引已删除',
        message: '/Users/dev/project-a',
      },
    });

    view.close();
  });

  it('删除执行中锁定确认框禁止关闭，失败时在框内展示错误并触发错误 Toast 提醒', async () => {
    const deleteReq = deferred<Record<string, never>>();
    const executes: Array<{ commandId: string; args: unknown }> = [];
    const stars: MockStarsBridge = {
      async call(method) {
        if (method === 'sidecar.index.list_workspace_indexes') {
          return [{ id: 'ws-a', root: '/Users/dev/project-a', entry_count: 10, updated_at: '' }];
        }
        if (method === 'sidecar.index.delete_workspace_index') {
          return deleteReq.promise;
        }
        return {};
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountIndexScript(stars);
    await flushMicrotasks();

    (view.listEl.querySelector('.delete-btn') as HTMLButtonElement).click();
    view.deleteConfirmBtn.click();

    // 删除进行中：按钮禁用、文案切换，Escape 无法强行关闭。
    expect(view.deleteConfirmBtn.disabled).toBe(true);
    expect(view.deleteCancelBtn.disabled).toBe(true);
    expect(view.deleteConfirmBtn.textContent).toBe('删除中...');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(view.deleteModal.hidden).toBe(false);

    // 模拟删除失败：保留确认框并展示错误，允许重试或取消，同时发送 error Toast。
    deleteReq.reject(new Error('磁盘索引正被占用'));
    await flushMicrotasks();

    expect(view.deleteModal.hidden).toBe(false);
    expect(view.deleteConfirmBtn.disabled).toBe(false);
    expect(view.deleteCancelBtn.disabled).toBe(false);
    expect(view.deleteConfirmBtn.textContent).toBe('确认删除');
    expect(view.deleteModalError.hidden).toBe(false);
    expect(view.deleteModalError.textContent).toContain('磁盘索引正被占用');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'error',
        title: '删除索引失败',
        message: '磁盘索引正被占用',
      },
    });

    view.deleteCancelBtn.click();
    expect(view.deleteModal.hidden).toBe(true);
    view.close();
  });

  it('并发刷新时旧响应不会覆盖新结果，且 rebuild 缺少 count 或刷新失败时状态文案准确', async () => {
    const firstList = deferred<Array<{ id: string; root: string; entry_count: number; updated_at: string }>>();
    const secondList = deferred<Array<{ id: string; root: string; entry_count: number; updated_at: string }>>();
    let listCalls = 0;
    let rebuildResponse: unknown = {};
    let failNextList = false;

    const stars: MockStarsBridge = {
      async call(method) {
        if (method === 'sidecar.index.list_workspace_indexes') {
          listCalls += 1;
          if (listCalls === 1) return firstList.promise;
          if (listCalls === 2) return secondList.promise;
          if (failNextList) {
            failNextList = false;
            throw new Error('列表刷新失败');
          }
          return [{ id: 'ws-new', root: '/new', entry_count: 9, updated_at: '2026-04-19T14:00:00Z' }];
        }
        if (method === 'sidecar.index.rebuild_workspace_index') {
          return rebuildResponse;
        }
        return {};
      },
      execute: vi.fn().mockResolvedValue({ shown: true }),
    };

    const view = mountIndexScript(stars);
    // 第一次请求尚未完成时，解锁按钮模拟后发刷新抢跑。
    view.refreshBtn.disabled = false;
    view.refreshBtn.click();

    // 后发请求先返回。
    secondList.resolve([
      { id: 'ws-new', root: '/new', entry_count: 9, updated_at: '2026-04-19T14:00:00Z' },
    ]);
    await flushMicrotasks();
    expect(view.listEl.querySelector('.row-title')?.textContent).toBe('/new');

    // 先发请求迟到返回，不应覆盖最新列表。
    firstList.resolve([
      { id: 'ws-stale', root: '/stale', entry_count: 1, updated_at: '2026-04-19T10:00:00Z' },
    ]);
    await flushMicrotasks();
    expect(view.listEl.querySelector('.row-title')?.textContent).toBe('/new');
    expect(view.refreshBtn.disabled).toBe(false);

    // rebuild 返回空对象（无 count 字段）时不误报 “共 0 个文件”。
    rebuildResponse = {};
    (view.listEl.querySelector('.rebuild-btn') as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(view.statusEl.textContent).toBe('索引重建完成');

    // rebuild 成功但后续列表刷新失败时，保留刷新错误提示而不被“重建完成”覆盖。
    failNextList = true;
    rebuildResponse = { count: 10 };
    (view.listEl.querySelector('.rebuild-btn') as HTMLButtonElement).click();
    await flushMicrotasks();
    expect(view.statusEl.textContent).toContain('加载索引列表失败：列表刷新失败');
    expect(view.statusEl.classList.contains('error')).toBe(true);

    view.close();
  });

  it('缺少 window.stars 时展示错误提示，pagehide 后解绑监听且忽略迟到响应', async () => {
    const missingView = mountIndexScript(undefined);
    await flushMicrotasks();
    expect(missingView.statusEl.textContent).toContain('加载索引列表失败：未检测到繁星（Stars）桥接环境');
    expect(missingView.statusEl.classList.contains('error')).toBe(true);
    missingView.close();

    const pending = deferred<Array<{ id: string; root: string; entry_count: number; updated_at: string }>>();
    const call = vi.fn().mockReturnValue(pending.promise);
    const view = mountIndexScript({ call });
    expect(call).toHaveBeenCalledTimes(1);

    // 卸载视图后再收到迟到响应与点击事件，均不再更新或触发新调用。
    view.close();
    pending.resolve([
      { id: 'ws-late', root: '/late', entry_count: 3, updated_at: '2026-04-19T15:00:00Z' },
    ]);
    await flushMicrotasks();
    expect(view.listEl.querySelectorAll('.index-row')).toHaveLength(0);

    view.refreshBtn.disabled = false;
    view.refreshBtn.click();
    expect(call).toHaveBeenCalledTimes(1);
  });
});
