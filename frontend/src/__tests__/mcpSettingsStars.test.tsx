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

const MCP_ROOT = path.resolve(import.meta.dirname, '../../../plugins/tiangong-plugin-mcp');
const mcpManifest = JSON.parse(fs.readFileSync(path.join(MCP_ROOT, 'plugin.json'), 'utf-8'));
const mcpHtml = fs.readFileSync(path.join(MCP_ROOT, 'app/mcp.html'), 'utf-8');

interface MockStarsBridge {
  call: (method: string, payload?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
  execute?: (commandId: string, args?: unknown) => Promise<unknown>;
}

const activeCleanups: Array<() => void> = [];

/** 在 jsdom 文档中挂载真实 plugins/tiangong-plugin-mcp/app/mcp.html DOM 并执行其内联脚本。 */
function mountMcpScript(stars: MockStarsBridge | undefined) {
  const doc = new DOMParser().parseFromString(mcpHtml, 'text/html');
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

async function flushMicrotasks(rounds = 14) {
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

describe('MCP 插件繁星化（settings.plugin-page 原位全铺满 iframe 视图）', () => {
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

  it('清单保持原位 settings.plugin-page 与最小权限，HTML 声明 stars-ui 且移除旧 postMessage 与旧遮罩样板', () => {
    expect(mcpManifest.version).toBe('0.4.0');
    expect(mcpManifest.permissions).toEqual([
      'app-storage.read',
      'sidecar.invoke',
      'tool.provide',
      'bridge.call',
    ]);
    expect(mcpManifest.ui.sandbox).toBe('iframe');
    expect(mcpManifest.ui.contributions).toHaveLength(1);
    expect(mcpManifest.ui.contributions[0]).toMatchObject({
      slot: 'settings.plugin-page',
      id: 'mcp-settings',
      entry: 'app/mcp.html',
    });

    const meta = parseStarsPluginMeta(mcpHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBeUndefined();
    expect(meta?.selector).toBeUndefined();
    expect(meta?.autoSize).toBeUndefined();

    expect(mcpHtml).not.toContain('tiangong_host_context');
    expect(mcpHtml).not.toContain('plugin_host_ready');
    expect(mcpHtml).not.toContain('plugin_host_mask');
    expect(mcpHtml).not.toContain('window.parent.postMessage');
    expect(mcpHtml).not.toContain('window.confirm(');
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
                          pluginId="mcp"
                          contributionId="mcp-settings"
                          sandbox="iframe"
                          html={mcpHtml}
                        />
                      </div>,
                      document.body,
                    )
                  ) : (
                    <div className="flex flex-col">
                      <PluginSandbox
                        pluginId="mcp"
                        contributionId="mcp-settings"
                        sandbox="iframe"
                        html={mcpHtml}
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

      const anchor = document.querySelector('[data-stars-slot-host="mcp"] star-anchor') as HTMLElement;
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
      expect(iframe.srcdoc).toContain('id="remove-modal"');

      await act(async () => {
        await engine.commands.execute(
          {
            ownerId: 'mcp',
            mountId: host.inspect().mounts[0].id,
            anchor: anchor.getAttribute('name') || 'slot.mcp',
            trust: 'sandboxed',
          },
          'host.notify',
          { type: 'success', title: 'MCP 状态已刷新' },
        );
      });
      expect(document.body.textContent).toContain('MCP 状态已刷新');

      act(() => engine.setSafeMode(true));
      expect(getIframes()).toHaveLength(0);
      act(() => engine.setSafeMode(false));
      expect(getIframes()).toHaveLength(1);

      await render(false);
      expect(document.querySelector('[data-stars-slot-host="mcp"]')).toBeNull();
      expect(host.inspect().mounts).toHaveLength(0);

      await render(true);
      expect(host.inspect().mounts).toHaveLength(1);
    },
  );

  it('渲染服务列表、统计与连接健康态，支持单服探测、启停回滚与全局刷新状态反馈', async () => {
    let servers = [
      {
        name: 'fs-local',
        transport: 'stdio',
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-filesystem'],
        endpoint: '',
        auth_header: '',
        headers: {},
        env: { NODE_ENV: 'production' },
        enabled: true,
        tags: ['local'],
      },
      {
        name: 'remote-docs',
        transport: 'http',
        command: '',
        args: [],
        endpoint: 'https://mcp.example.test',
        auth_header: 'Bearer tok',
        headers: { 'X-Client': 'tiangong' },
        env: {},
        enabled: true,
        tags: [],
      },
      {
        name: 'paused-srv',
        transport: 'stdio',
        command: 'echo',
        args: [],
        endpoint: '',
        auth_header: '',
        headers: {},
        env: {},
        enabled: false,
        tags: [],
      },
    ];
    let statuses = [
      { name: 'fs-local', healthy: true, tool_count: 5, server_version: '1.2.0', last_error: null },
      { name: 'remote-docs', healthy: false, tool_count: 0, server_version: null, last_error: '连接超时' },
    ];
    const probeDeferred = deferred<Record<string, never>>();
    let failNextToggle = true;
    const calls: Array<{ method: string; payload: unknown; options?: { timeoutMs?: number } }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload, options) {
        calls.push({ method, payload, options });
        if (method === 'sidecar.mcp.server.list') {
          return { servers: servers.map((s) => ({ ...s })) };
        }
        if (method === 'sidecar.mcp.server.health') {
          return { statuses: statuses.map((s) => ({ ...s })) };
        }
        if (method === 'sidecar.mcp.server.probe') {
          const target = (payload as { name: string }).name;
          if (target === 'remote-docs') {
            await probeDeferred.promise;
            statuses = statuses.map((s) =>
              s.name === 'remote-docs'
                ? { name: 'remote-docs', healthy: true, tool_count: 3, server_version: '2.0.0', last_error: null }
                : s,
            );
          }
          return {};
        }
        if (method === 'sidecar.mcp.server.set_enabled') {
          if (failNextToggle) {
            failNextToggle = false;
            throw new Error('配置文件只读');
          }
          const { name, enabled } = payload as { name: string; enabled: boolean };
          servers = servers.map((s) => (s.name === name ? { ...s, enabled } : s));
          return { message: `MCP server 状态已更新：${name} enabled=${enabled}` };
        }
        return {};
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountMcpScript(stars);
    await flushMicrotasks();

    // 1. 初始加载：65s 超时 + 统计准确 + 健康态展示准确。
    expect(calls[0]).toEqual({
      method: 'sidecar.mcp.server.list',
      payload: {},
      options: { timeoutMs: 65000 },
    });
    expect(view.byId('runtime-status').textContent).toBe('已连接');
    expect(view.byId('stat-total').textContent).toBe('3');
    expect(view.byId('stat-enabled').textContent).toBe('2');
    expect(view.byId('stat-healthy').textContent).toBe('1');
    expect(view.byId('stat-tools').textContent).toBe('5');

    const rows = view.byId('server-list').querySelectorAll('.server-row');
    expect(rows).toHaveLength(3);
    expect(rows[0].textContent).toContain('连接正常');
    expect(rows[0].textContent).toContain('5 个工具 · v1.2.0');
    expect(rows[1].textContent).toContain('连接失败');
    expect(rows[1].textContent).toContain('连接超时');
    expect(rows[2].textContent).toContain('已停用');

    // 2. 单服探测 remote-docs：期间按钮禁用防连击，恢复健康后更新统计并发送成功 Toast。
    const probeBtn = rows[1].querySelector('button[data-action="probe"]') as HTMLButtonElement;
    probeBtn.click();
    expect(
      (view.byId('server-list').querySelectorAll('.server-row')[1].querySelector('button[data-action="probe"]') as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(view.byId('server-list').textContent).toContain('探测中');

    probeDeferred.resolve({});
    await flushMicrotasks();
    expect(view.byId('stat-healthy').textContent).toBe('2');
    expect(view.byId('stat-tools').textContent).toBe('8');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: { type: 'success', title: 'remote-docs 连接正常', message: '3 个可用工具' },
    });

    // 3. 启停开关失败时回滚 checkbox 状态，重试成功后更新列表。
    const pausedToggle = view.byId('server-list').querySelectorAll('.server-row')[2].querySelector('input[data-action="toggle"]') as HTMLInputElement;
    pausedToggle.checked = true;
    pausedToggle.dispatchEvent(new Event('change', { bubbles: true }));
    await flushMicrotasks();
    expect(pausedToggle.checked).toBe(false);
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: { type: 'error', title: '切换 paused-srv 状态失败', message: '配置文件只读' },
    });

    pausedToggle.checked = true;
    pausedToggle.dispatchEvent(new Event('change', { bubbles: true }));
    await flushMicrotasks();
    expect(view.byId('stat-enabled').textContent).toBe('3');

    // 4. 全局刷新：探测全部已启用服务并提示刷新成功。
    view.byId<HTMLButtonElement>('refresh-button').click();
    await flushMicrotasks();
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: { type: 'success', title: 'MCP 状态已刷新' },
    });

    view.close();
  });

  it('添加与编辑服务器：保留环境变量与 Header 中的逗号及冒号，提交期间锁定模态框', async () => {
    let servers: Array<Record<string, unknown>> = [];
    const registerDeferred = deferred<{ message: string }>();
    const calls: Array<{ method: string; payload: unknown }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload) {
        calls.push({ method, payload });
        if (method === 'sidecar.mcp.server.list') return { servers };
        if (method === 'sidecar.mcp.server.health') return { statuses: [] };
        if (method === 'sidecar.mcp.server.register') {
          const res = await registerDeferred.promise;
          const req = payload as {
            name: string;
            command: string;
            args: string[];
            enabled: boolean;
            tags: string[];
            options: {
              transport: string;
              endpoint: string | null;
              auth_header: string | null;
              headers: Array<[string, string]>;
              env: Array<[string, string]>;
            };
          };
          servers = [
            ...servers,
            {
              name: req.name,
              transport: req.options.transport,
              command: req.command,
              args: req.args,
              endpoint: req.options.endpoint || '',
              auth_header: req.options.auth_header || '',
              headers: Object.fromEntries(req.options.headers),
              env: Object.fromEntries(req.options.env),
              enabled: req.enabled,
              tags: req.tags,
            },
          ];
          return res;
        }
        if (method === 'sidecar.mcp.server.update') {
          return { message: 'MCP server 已更新：comma-srv' };
        }
        return {};
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountMcpScript(stars);
    await flushMicrotasks();
    expect(view.byId('empty-state').classList.contains('hidden')).toBe(false);

    // 1. 添加 stdio 服务器，环境变量值包含逗号与等号。
    view.byId<HTMLButtonElement>('add-button').click();
    expect(view.byId('server-modal').classList.contains('hidden')).toBe(false);

    view.byId<HTMLInputElement>('server-name').value = 'comma-srv';
    view.byId<HTMLInputElement>('server-command').value = 'node';
    view.byId<HTMLInputElement>('server-args').value = 'server.js --port 8080';
    view.byId<HTMLTextAreaElement>('server-env').value =
      'NO_PROXY=localhost,127.0.0.1\nNODE_OPTIONS=--max-old-space-size=4096';

    view.byId<HTMLFormElement>('server-form').dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );

    // 提交进行中：锁定关闭按钮与 Escape。
    expect(view.byId<HTMLButtonElement>('save-button').disabled).toBe(true);
    expect(view.byId<HTMLButtonElement>('save-button').textContent).toBe('保存中...');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(view.byId('server-modal').classList.contains('hidden')).toBe(false);

    registerDeferred.resolve({ message: 'MCP server 已注册：comma-srv' });
    await flushMicrotasks();

    expect(view.byId('server-modal').classList.contains('hidden')).toBe(true);
    expect(calls).toContainEqual({
      method: 'sidecar.mcp.server.register',
      payload: {
        name: 'comma-srv',
        command: 'node',
        args: ['server.js', '--port', '8080'],
        tags: [],
        enabled: true,
        options: {
          transport: 'stdio',
          endpoint: null,
          auth_header: null,
          headers: [],
          env: [
            ['NO_PROXY', 'localhost,127.0.0.1'],
            ['NODE_OPTIONS', '--max-old-space-size=4096'],
          ],
        },
      },
    });

    // 2. 编辑为 HTTP 服务器，Header 同时支持 `KEY: VALUE`（值含逗号/Base64 `==`）和 `KEY=VALUE`。
    const editBtn = view.byId('server-list').querySelector('button[data-action="edit"]') as HTMLButtonElement;
    editBtn.click();
    expect(view.byId<HTMLInputElement>('server-name').disabled).toBe(true);

    const transportSelect = view.byId<HTMLSelectElement>('server-transport');
    transportSelect.value = 'http';
    transportSelect.dispatchEvent(new Event('change'));
    view.byId<HTMLInputElement>('server-endpoint').value = 'https://api.example.test/mcp';
    view.byId<HTMLInputElement>('server-auth-header').value = 'Bearer token-1';
    view.byId<HTMLTextAreaElement>('server-headers').value =
      'Accept: application/json, text/event-stream\nAuthorization: Basic dXNlcjpwYXNz==\nX-Origin=https://a.test:8443';

    view.byId<HTMLFormElement>('server-form').dispatchEvent(
      new Event('submit', { bubbles: true, cancelable: true }),
    );
    await flushMicrotasks();

    expect(calls).toContainEqual({
      method: 'sidecar.mcp.server.update',
      payload: {
        name: 'comma-srv',
        command: '',
        args: [],
        tags: [],
        enabled: true,
        options: {
          transport: 'http',
          endpoint: 'https://api.example.test/mcp',
          auth_header: 'Bearer token-1',
          headers: [
            ['Accept', 'application/json, text/event-stream'],
            ['Authorization', 'Basic dXNlcjpwYXNz=='],
            ['X-Origin', 'https://a.test:8443'],
          ],
          env: [],
        },
      },
    });
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: { type: 'success', title: 'MCP server 已更新：comma-srv' },
    });

    view.close();
  });

  it('删除必须经页内二次确认，执行中锁定模态框，失败展示错误，成功后移除并展示空态', async () => {
    let servers = [
      {
        name: 'temp-srv',
        transport: 'stdio',
        command: 'echo',
        args: [],
        endpoint: '',
        auth_header: '',
        headers: {},
        env: {},
        enabled: true,
        tags: [],
      },
    ];
    let removeDeferred = deferred<{ message: string }>();
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload) {
        if (method === 'sidecar.mcp.server.list') return { servers };
        if (method === 'sidecar.mcp.server.health') return { statuses: [] };
        if (method === 'sidecar.mcp.server.remove') {
          const res = await removeDeferred.promise;
          const target = (payload as { name: string }).name;
          servers = servers.filter((s) => s.name !== target);
          return res;
        }
        return {};
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountMcpScript(stars);
    await flushMicrotasks();

    const removeBtn = view.byId('server-list').querySelector('button[data-action="remove"]') as HTMLButtonElement;
    removeBtn.click();

    const removeModal = view.byId('remove-modal');
    expect(removeModal.classList.contains('hidden')).toBe(false);
    expect(document.activeElement).toBe(view.byId('remove-cancel'));

    // Escape 关闭不删除。
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(removeModal.classList.contains('hidden')).toBe(true);

    // 确认删除：执行中锁定，Escape 不可关闭。
    removeBtn.click();
    view.byId<HTMLButtonElement>('remove-confirm').click();
    expect(view.byId<HTMLButtonElement>('remove-confirm').disabled).toBe(true);
    expect(view.byId<HTMLButtonElement>('remove-confirm').textContent).toBe('删除中...');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(removeModal.classList.contains('hidden')).toBe(false);

    // 删除失败：框内展示错误并触发 error Toast。
    removeDeferred.reject(new Error('拒绝写回'));
    await flushMicrotasks();
    expect(removeModal.classList.contains('hidden')).toBe(false);
    expect(view.byId('remove-error').classList.contains('hidden')).toBe(false);
    expect(view.byId('remove-error').textContent).toContain('拒绝写回');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: { type: 'error', title: '删除 temp-srv 失败', message: '拒绝写回' },
    });

    // 重试删除成功：关闭弹窗、展示空态并提醒。
    removeDeferred = deferred<{ message: string }>();
    view.byId<HTMLButtonElement>('remove-confirm').click();
    removeDeferred.resolve({ message: 'MCP server 已删除：temp-srv' });
    await flushMicrotasks();

    expect(removeModal.classList.contains('hidden')).toBe(true);
    expect(view.byId('empty-state').classList.contains('hidden')).toBe(false);
    expect(view.byId('stat-total').textContent).toBe('0');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: { type: 'success', title: 'MCP server 已删除：temp-srv' },
    });

    view.close();
  });

  it('缺少 window.stars 时展示错误状态，pagehide 后解绑监听、清理定时并忽略迟到响应', async () => {
    vi.useFakeTimers();

    const missingView = mountMcpScript(undefined);
    await flushMicrotasks();
    expect(missingView.byId('runtime-status').classList.contains('error')).toBe(true);
    expect(missingView.byId('runtime-status').textContent).toBe('连接失败');
    missingView.close();

    const listDeferred = deferred<{ servers: Array<{ name: string; command: string; enabled: boolean }> }>();
    const healthDeferred = deferred<{ statuses: unknown[] }>();
    const call = vi.fn((method: string) =>
      method === 'sidecar.mcp.server.list' ? listDeferred.promise : healthDeferred.promise,
    );
    const view = mountMcpScript({ call });
    expect(call).toHaveBeenCalledTimes(2);

    view.close();
    listDeferred.resolve({
      servers: [{ name: 'late-srv', command: 'echo', enabled: true }],
    });
    healthDeferred.resolve({ statuses: [] });
    await flushMicrotasks();
    expect(view.byId('server-list').querySelectorAll('.server-row')).toHaveLength(0);

    view.byId<HTMLButtonElement>('refresh-button').disabled = false;
    view.byId<HTMLButtonElement>('refresh-button').click();
    await vi.advanceTimersByTimeAsync(5000);
    expect(call).toHaveBeenCalledTimes(2);
  });
});
