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

const SKILL_ROOT = path.resolve(import.meta.dirname, '../../../plugins/tiangong-plugin-skill');
const skillManifest = JSON.parse(fs.readFileSync(path.join(SKILL_ROOT, 'plugin.json'), 'utf-8'));
const skillHtml = fs.readFileSync(path.join(SKILL_ROOT, 'app/skill.html'), 'utf-8');

interface MockStarsBridge {
  call: (method: string, payload?: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
  execute?: (commandId: string, args?: unknown) => Promise<unknown>;
}

const activeCleanups: Array<() => void> = [];

/** 在 jsdom 文档中挂载真实 plugins/tiangong-plugin-skill/app/skill.html DOM 并执行其内联脚本。 */
function mountSkillScript(stars: MockStarsBridge | undefined) {
  const doc = new DOMParser().parseFromString(skillHtml, 'text/html');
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

describe('Skill 插件繁星化（settings.plugin-page 原位全铺满 iframe 视图）', () => {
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

  it('清单保持原位 settings.plugin-page 与最小权限，HTML 声明 stars-ui 且已移除手写 postMessage 与旧遮罩样板', () => {
    expect(skillManifest.version).toBe('0.3.0');
    expect(skillManifest.permissions).toEqual([
      'app-storage.read',
      'sidecar.invoke',
      'tool.provide',
      'bridge.call',
    ]);
    expect(skillManifest.ui.sandbox).toBe('iframe');
    expect(skillManifest.ui.contributions).toHaveLength(1);
    expect(skillManifest.ui.contributions[0]).toMatchObject({
      slot: 'settings.plugin-page',
      id: 'skill-settings',
      entry: 'app/skill.html',
    });

    const meta = parseStarsPluginMeta(skillHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBeUndefined();
    expect(meta?.selector).toBeUndefined();
    expect(meta?.autoSize).toBeUndefined();

    expect(skillHtml).not.toContain('tiangong_host_context');
    expect(skillHtml).not.toContain('plugin_host_ready');
    expect(skillHtml).not.toContain('plugin_host_mask');
    expect(skillHtml).not.toContain('window.parent.postMessage');
    expect(skillHtml).not.toContain('window.confirm(');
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
                          pluginId="skill"
                          contributionId="skill-settings"
                          sandbox="iframe"
                          html={skillHtml}
                        />
                      </div>,
                      document.body,
                    )
                  ) : (
                    <div className="flex flex-col">
                      <PluginSandbox
                        pluginId="skill"
                        contributionId="skill-settings"
                        sandbox="iframe"
                        html={skillHtml}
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

      const anchor = document.querySelector('[data-stars-slot-host="skill"] star-anchor') as HTMLElement;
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

      // 通过繁星命令总线触发天工原生 Toast。
      await act(async () => {
        await engine.commands.execute(
          {
            ownerId: 'skill',
            mountId: host.inspect().mounts[0].id,
            anchor: anchor.getAttribute('name') || 'slot.skill',
            trust: 'sandboxed',
          },
          'host.notify',
          { type: 'success', title: 'Skill 已启用', message: '代码审查（code-review）' },
        );
      });
      expect(document.body.textContent).toContain('Skill 已启用');
      expect(document.body.textContent).toContain('代码审查（code-review）');

      // 安全模式旁路还原，退出后恢复单个视图。
      act(() => engine.setSafeMode(true));
      expect(getIframes()).toHaveLength(0);
      act(() => engine.setSafeMode(false));
      expect(getIframes()).toHaveLength(1);

      // 切换标签 / 停用插件：清理无残留。
      await render(false);
      expect(document.querySelector('[data-stars-slot-host="skill"]')).toBeNull();
      expect(host.inspect().mounts).toHaveLength(0);

      // 重新打开：仅挂载单个视图。
      await render(true);
      expect(host.inspect().mounts).toHaveLength(1);
    },
  );

  it('加载技能列表、启停状态切换与刷新（带 65s 超时及防连击保护）', async () => {
    let skills = [
      {
        id: 'code-review',
        name: '代码审查',
        version: '1.2.0',
        description: '审查当前改动并输出风险清单',
        enabled: true,
      },
      {
        id: 'daily-brief',
        name: '日报生成',
        version: '0.5.0',
        description: '自动汇总工作日报',
        enabled: false,
      },
    ];
    const toggleDeferred = deferred<{ message: string }>();
    const calls: Array<{ method: string; payload: unknown; options?: { timeoutMs?: number } }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload, options) {
        calls.push({ method, payload, options });
        if (method === 'sidecar.list_skills') {
          return { skills: skills.map((s) => ({ ...s })) };
        }
        if (method === 'sidecar.set_skill_enabled') {
          const { id, enabled } = payload as { id: string; enabled: boolean };
          await toggleDeferred.promise;
          skills = skills.map((s) => (s.id === id ? { ...s, enabled } : s));
          return { message: `skill 状态已更新：${id} enabled=${enabled}` };
        }
        if (method === 'sidecar.refresh_skills') {
          return { message: 'skills 已刷新：total=2 enabled=0 disabled=2' };
        }
        throw new Error(`unexpected method: ${method}`);
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountSkillScript(stars);
    await flushMicrotasks();

    expect(calls[0]).toEqual({
      method: 'sidecar.list_skills',
      payload: {},
      options: { timeoutMs: 65000 },
    });
    expect(view.byId('loading-state').hidden).toBe(true);
    expect(view.byId('skill-content').hidden).toBe(false);
    expect(view.byId('skill-count-num').textContent).toBe('2');

    const rows = view.byId('list').querySelectorAll('.skill-row');
    expect(rows).toHaveLength(2);
    expect(rows[0].textContent).toContain('代码审查');
    expect(rows[0].textContent).toContain('已启用');
    expect(rows[0].textContent).toContain('v1.2.0');
    expect(rows[1].textContent).toContain('日报生成');
    expect(rows[1].textContent).toContain('已禁用');

    // 点击开关禁用 code-review：期间锁定防止重复点击，返回后刷新状态并弹出 Toast。
    const firstSwitch = rows[0].querySelector('.switch') as HTMLButtonElement;
    expect(firstSwitch.getAttribute('aria-checked')).toBe('true');
    firstSwitch.click();
    firstSwitch.click();
    expect(firstSwitch.disabled).toBe(true);
    expect(calls.filter((c) => c.method === 'sidecar.set_skill_enabled')).toHaveLength(1);

    toggleDeferred.resolve({ message: 'ok' });
    await flushMicrotasks();

    expect(calls).toContainEqual({
      method: 'sidecar.set_skill_enabled',
      payload: { id: 'code-review', enabled: false },
      options: { timeoutMs: 65000 },
    });
    const updatedFirstRow = view.byId('list').querySelectorAll('.skill-row')[0];
    expect(updatedFirstRow.textContent).toContain('已禁用');
    expect(updatedFirstRow.querySelector('.switch')?.getAttribute('aria-checked')).toBe('false');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: 'Skill 已禁用',
        message: '代码审查（code-review）',
      },
    });

    // 点击刷新按钮：调用 refresh_skills 并重拉列表。
    view.byId<HTMLButtonElement>('refresh-btn').click();
    await flushMicrotasks();
    expect(calls).toContainEqual({
      method: 'sidecar.refresh_skills',
      payload: {},
      options: { timeoutMs: 65000 },
    });
    expect(view.byId('status').textContent).toContain('skills 已刷新：total=2 enabled=0 disabled=2');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: 'Skills 已刷新',
        message: 'skills 已刷新：total=2 enabled=0 disabled=2',
      },
    });

    view.close();
  });

  it('支持详情查看、SKILL.md 编辑保存与取消回滚、打开目录及环境变量校验与读取失败保护', async () => {
    let readme = '# 初始说明\n\n步骤一';
    let envData: Record<string, string> = { API_KEY: 'secret-1' };
    let failGetEnv = true;
    const calls: Array<{ method: string; payload: unknown }> = [];
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload) {
        calls.push({ method, payload });
        if (method === 'sidecar.list_skills') {
          return {
            skills: [
              {
                id: 'demo-skill',
                name: '示例技能',
                version: '1.0.0',
                description: '用于验证详情和环境变量',
                enabled: true,
              },
            ],
          };
        }
        if (method === 'sidecar.skill_detail') {
          return {
            detail: {
              id: 'demo-skill',
              name: '示例技能',
              version: '1.0.0',
              description: '用于验证详情和环境变量',
              entry: 'SKILL.md',
              enabled: true,
              readme,
            },
          };
        }
        if (method === 'sidecar.update_skill_md') {
          readme = (payload as { content: string }).content;
          return {};
        }
        if (method === 'sidecar.reveal_skill_dir') {
          return {};
        }
        if (method === 'sidecar.get_skill_env') {
          if (failGetEnv) {
            failGetEnv = false;
            throw new Error('读取 .env.local 权限不足');
          }
          return { env: { ...envData } };
        }
        if (method === 'sidecar.set_skill_env') {
          envData = (payload as { env: Record<string, string> }).env;
          return {};
        }
        return {};
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountSkillScript(stars);
    await flushMicrotasks();

    const row = view.byId('list').querySelector('.skill-row') as HTMLElement;
    const [detailBtn, envBtn, revealBtn] = row.querySelectorAll<HTMLButtonElement>('.icon-btn');

    // 1. 打开详情，编辑取消后重新进入应恢复原始正文，保存后更新正文并提醒。
    detailBtn.click();
    await flushMicrotasks();
    expect(view.byId('detail-modal').hidden).toBe(false);
    expect(view.byId('detail-readme').textContent).toBe('# 初始说明\n\n步骤一');

    view.byId<HTMLButtonElement>('detail-edit-btn').click();
    view.byId<HTMLTextAreaElement>('detail-textarea').value = '临时草稿';
    view.byId<HTMLButtonElement>('detail-cancel-btn').click();
    expect(view.byId('detail-editor').hidden).toBe(true);
    expect(view.byId<HTMLTextAreaElement>('detail-textarea').value).toBe('# 初始说明\n\n步骤一');

    view.byId<HTMLButtonElement>('detail-edit-btn').click();
    view.byId<HTMLTextAreaElement>('detail-textarea').value = '# 更新后的说明';
    view.byId<HTMLButtonElement>('detail-save-btn').click();
    await flushMicrotasks();

    expect(calls).toContainEqual({
      method: 'sidecar.update_skill_md',
      payload: { id: 'demo-skill', content: '# 更新后的说明' },
    });
    expect(view.byId('detail-readme').textContent).toBe('# 更新后的说明');
    expect(view.byId('detail-editor').hidden).toBe(true);
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: 'Skill 说明已保存',
        message: '示例技能（demo-skill）',
      },
    });
    view.byId<HTMLButtonElement>('detail-close-btn').click();
    expect(view.byId('detail-modal').hidden).toBe(true);

    // 2. 打开目录调用 reveal_skill_dir。
    revealBtn.click();
    await flushMicrotasks();
    expect(calls).toContainEqual({
      method: 'sidecar.reveal_skill_dir',
      payload: { id: 'demo-skill' },
    });

    // 3. 环境变量读取失败时不打开空表单（避免误保存覆盖 .env.local），而是报错提醒。
    envBtn.click();
    await flushMicrotasks();
    expect(view.byId('env-modal').hidden).toBe(true);
    expect(view.byId('status').textContent).toContain('读取 .env.local 权限不足');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'error',
        title: '读取环境变量失败',
        message: '读取 .env.local 权限不足',
      },
    });

    // 4. 再次读取成功：校验非法变量名拦截，合法保存成功。
    envBtn.click();
    await flushMicrotasks();
    expect(view.byId('env-modal').hidden).toBe(false);
    expect(view.byId('env-rows').querySelectorAll('.env-row')).toHaveLength(1);

    view.byId<HTMLButtonElement>('env-add-btn').click();
    const envRows = view.byId('env-rows').querySelectorAll('.env-row');
    (envRows[1].querySelector('.env-key') as HTMLInputElement).value = '123_BAD';
    (envRows[1].querySelector('.env-value') as HTMLInputElement).value = 'val';
    view.byId<HTMLButtonElement>('env-save-btn').click();
    await flushMicrotasks();
    expect(view.byId('env-status').hidden).toBe(false);
    expect(view.byId('env-status').textContent).toContain('无效环境变量名');
    expect(calls.some((c) => c.method === 'sidecar.set_skill_env')).toBe(false);

    (envRows[1].querySelector('.env-key') as HTMLInputElement).value = 'ENDPOINT_URL';
    (envRows[1].querySelector('.env-value') as HTMLInputElement).value = 'https://example.test';
    view.byId<HTMLButtonElement>('env-save-btn').click();
    await flushMicrotasks();

    expect(view.byId('env-modal').hidden).toBe(true);
    expect(calls).toContainEqual({
      method: 'sidecar.set_skill_env',
      payload: {
        id: 'demo-skill',
        env: { API_KEY: 'secret-1', ENDPOINT_URL: 'https://example.test' },
      },
    });
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: '环境变量已保存',
        message: '示例技能（demo-skill）',
      },
    });

    view.close();
  });

  it('删除必须经页内二次确认，执行中锁定模态框，失败保留错误提示，成功后刷新并展示空态', async () => {
    let skills = [
      {
        id: 'obsolete-skill',
        name: '旧技能',
        version: '0.1.0',
        description: '待移除',
        enabled: false,
      },
    ];
    let pendingRemove = deferred<{ message: string }>();
    const executes: Array<{ commandId: string; args: unknown }> = [];

    const stars: MockStarsBridge = {
      async call(method, payload) {
        if (method === 'sidecar.list_skills') {
          return { skills: skills.map((s) => ({ ...s })) };
        }
        if (method === 'sidecar.remove_skill') {
          const result = await pendingRemove.promise;
          const targetId = (payload as { id: string }).id;
          skills = skills.filter((s) => s.id !== targetId);
          return result;
        }
        return {};
      },
      async execute(commandId, args) {
        executes.push({ commandId, args });
        return { shown: true };
      },
    };

    const view = mountSkillScript(stars);
    await flushMicrotasks();

    const removeBtn = view.byId('list').querySelector('.icon-btn.danger') as HTMLButtonElement;
    removeBtn.click();

    // 弹出确认框，默认聚焦取消按钮。
    const removeModal = view.byId('remove-modal');
    expect(removeModal.hidden).toBe(false);
    expect(document.activeElement).toBe(view.byId('remove-cancel-btn'));
    expect(view.byId('remove-message').textContent).toContain('旧技能（obsolete-skill）');

    // Escape / 取消关闭不删除。
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(removeModal.hidden).toBe(true);

    // 重新打开并确认删除：执行中锁定，Escape 不可强行关闭。
    removeBtn.click();
    view.byId<HTMLButtonElement>('remove-confirm-btn').click();
    expect(view.byId<HTMLButtonElement>('remove-confirm-btn').disabled).toBe(true);
    expect(view.byId<HTMLButtonElement>('remove-cancel-btn').disabled).toBe(true);
    expect(view.byId<HTMLButtonElement>('remove-confirm-btn').textContent).toBe('删除中...');
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    expect(removeModal.hidden).toBe(false);

    // 模拟删除失败：保留确认框并展示错误与 error Toast。
    pendingRemove.reject(new Error('目录正被占用'));
    await flushMicrotasks();
    expect(removeModal.hidden).toBe(false);
    expect(view.byId('remove-status').hidden).toBe(false);
    expect(view.byId('remove-status').textContent).toContain('目录正被占用');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'error',
        title: '删除 Skill 失败',
        message: '目录正被占用',
      },
    });

    // 重试删除成功：关闭模态框、展示空态并触发 success Toast。
    pendingRemove = deferred<{ message: string }>();
    view.byId<HTMLButtonElement>('remove-confirm-btn').click();
    pendingRemove.resolve({ message: 'skill 已删除：obsolete-skill' });
    await flushMicrotasks();

    expect(removeModal.hidden).toBe(true);
    expect(view.byId('empty-state').hidden).toBe(false);
    expect(view.byId('skill-count-num').textContent).toBe('0');
    expect(executes).toContainEqual({
      commandId: 'host.notify',
      args: {
        type: 'success',
        title: 'Skill 已删除',
        message: '旧技能（obsolete-skill）',
      },
    });

    view.close();
  });

  it('缺少 window.stars 时展示错误，pagehide 后解绑监听、清理定时器并忽略迟到响应', async () => {
    vi.useFakeTimers();

    const missingView = mountSkillScript(undefined);
    await flushMicrotasks();
    expect(missingView.byId('status').textContent).toContain('未检测到繁星（Stars）桥接环境');
    expect(missingView.byId('status').classList.contains('error')).toBe(true);
    missingView.close();

    const firstList = deferred<{ skills: Array<{ id: string; name: string; enabled: boolean }> }>();
    const call = vi.fn().mockReturnValue(firstList.promise);
    const view = mountSkillScript({ call });
    expect(call).toHaveBeenCalledTimes(1);

    // 卸载后收到迟到响应与按钮点击，均不再更新 DOM 或触发新请求。
    view.close();
    firstList.resolve({
      skills: [{ id: 'late-skill', name: '迟到技能', enabled: true }],
    });
    await flushMicrotasks();
    expect(view.byId('list').querySelectorAll('.skill-row')).toHaveLength(0);

    view.byId<HTMLButtonElement>('refresh-btn').click();
    await vi.advanceTimersByTimeAsync(5000);
    expect(call).toHaveBeenCalledTimes(1);
  });
});
