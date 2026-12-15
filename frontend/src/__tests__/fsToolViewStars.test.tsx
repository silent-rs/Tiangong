import fs from 'node:fs';
import path from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SlotContributionEntry } from '@/api/tauri';
import { ToolViewHost, type ToolViewData } from '@/components/message/toolViews/ToolViewHost';
import { resetSlotContributionCache } from '@/hooks/useSlotContributions';
import { parseStarsPluginMeta } from '@/plugin-host/StarsSlotView';
import { TiangongStarsRoot } from '@/plugin-host/TiangongStarsRoot';
import { getTiangongStarsRuntime } from '@/plugin-host/tiangongStars';
import { useStore } from '@/store/useStore';

const FS_ROOT = path.resolve(import.meta.dirname, '../../../plugins/tiangong-plugin-fs');
const fsManifest = JSON.parse(fs.readFileSync(path.join(FS_ROOT, 'plugin.json'), 'utf-8'));
const toolViewHtml = fs.readFileSync(path.join(FS_ROOT, 'app/tool-view.html'), 'utf-8');

const fsContribution: SlotContributionEntry = {
  plugin_id: 'fs',
  contribution_id: 'tool-view',
  slot: 'session.message-item',
  title: '文件工具调用',
  description: '文件读写工具的调用与结果展示',
  icon: '',
  group: '',
  has_view: true,
  open_mode: 'singleton',
  sandbox: 'shadow',
  source: 'manifest',
  render: 'replace',
  tools: ['fs__file_read', 'fs__file_write', 'fs__current_time'],
  titles: {
    fs__file_read: '读取文件',
    'fs__file_read:action=list': '列出目录',
    'fs__file_read:action=tree': '目录树',
    'fs__file_read:action=image': '读取图片',
    fs__file_write: '写入文件',
    'fs__file_write:action=replace': '替换文本',
    'fs__file_write:action=patch': '应用补丁',
    fs__current_time: '当前时间',
  },
};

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

async function flushMicrotasks(rounds = 16) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
  }
}

function getAllToolViewShadows(rootEl: ParentNode): ShadowRoot[] {
  const shadows: ShadowRoot[] = [];
  for (const host of rootEl.querySelectorAll('[data-stars-slot-host="fs"]')) {
    const anchor = host.querySelector('star-anchor') as HTMLElement | null;
    const shadowHost = anchor?.shadowRoot?.querySelector('[data-star-shadow-host]') as HTMLElement | null;
    if (shadowHost?.shadowRoot) shadows.push(shadowHost.shadowRoot);
  }
  return shadows;
}

function findShadowByToolCallId(rootEl: ParentNode, toolCallId: string): ShadowRoot | null {
  return (
    getAllToolViewShadows(rootEl).find(
      (sr) => sr.getElementById('fv-card')?.dataset.toolCallId === toolCallId,
    ) ?? null
  );
}

describe('FS 插件繁星化（session.message-item 原位 Shadow 工具视图）', () => {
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
      slot === 'session.message-item' ? [fsContribution] : [],
    );
    api.pluginOpenEntry.mockResolvedValue(toolViewHtml);
    api.onPluginsChanged.mockResolvedValue(vi.fn());
    api.onBridgeEvent.mockResolvedValue(vi.fn());
    api.bridgeSubscribe.mockResolvedValue(undefined);
    api.bridgeUnsubscribe.mockResolvedValue(undefined);
    api.bridgeCall.mockResolvedValue('{}');
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    resetSlotContributionCache();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('清单保持原位 session.message-item 与最小权限，HTML 声明 stars-ui 且适配 data.message', () => {
    expect(fsManifest.version).toBe('0.3.0');
    expect(fsManifest.permissions).toEqual(['tool.provide', 'sidecar.invoke']);
    expect(fsManifest.ui.sandbox).toBe('shadow');
    expect(fsManifest.ui.contributions).toHaveLength(1);
    expect(fsManifest.ui.contributions[0]).toMatchObject({
      slot: 'session.message-item',
      id: 'tool-view',
      entry: 'app/tool-view.html',
      render: 'replace',
      tools: ['file_read', 'file_write', 'current_time'],
      context: ['session', 'message'],
    });

    const meta = parseStarsPluginMeta(toolViewHtml);
    expect(meta).not.toBeNull();
    expect(meta?.anchor).toBeUndefined();
    expect(meta?.selector).toBeUndefined();
  });

  it('多个工具调用并发渲染各归其主，支持运行中到完成态增量更新、错误态与图片 JSON 容错', async () => {
    const readRunning: ToolViewData = {
      tool_call_id: 'call-read',
      tool_name: 'fs__file_read',
      arguments: { action: 'read', path: 'src/app.ts' },
      status: 'running',
      output: null,
      duration_ms: null,
    };
    const replaceDone: ToolViewData = {
      tool_call_id: 'call-replace',
      tool_name: 'fs__file_write',
      arguments: { action: 'replace', path: 'README.md', old: 'old-line', new: 'new-line' },
      status: 'ok',
      output: 'replacements=1',
      duration_ms: 12,
    };
    const patchVerify: ToolViewData = {
      tool_call_id: 'call-patch',
      tool_name: 'fs__file_write',
      arguments: {
        action: 'patch',
        workdir: '/repo',
        verify: true,
        patch: '@@ -1 +1 @@\n-before\n+after',
      },
      status: 'ok',
      output: '',
      duration_ms: 5,
    };
    const imageDone: ToolViewData = {
      tool_call_id: 'call-image',
      tool_name: 'fs__file_read',
      arguments: { action: 'image', path: 'logo.png' },
      status: 'ok',
      output: JSON.stringify({
        path: '/repo/logo.png',
        width: 800,
        height: 600,
        original_width: 1600,
        original_height: 1200,
        scale: 2,
        source_format: 'png',
        mime_type: 'image/png',
        size_bytes: 20480,
        asset_path: '/cache/logo.png',
      }),
      duration_ms: 18,
    };
    const imagePrimitiveJson: ToolViewData = {
      tool_call_id: 'call-image-primitive',
      tool_name: 'fs__file_read',
      arguments: { action: 'image', path: 'weird.png' },
      status: 'ok',
      output: 'null',
      duration_ms: 4,
    };
    const timeDone: ToolViewData = {
      tool_call_id: 'call-time',
      tool_name: 'fs__current_time',
      arguments: {},
      status: 'ok',
      output: '2026-12-15T16:30:00+08:00',
      duration_ms: 1,
    };
    const readError: ToolViewData = {
      tool_call_id: 'call-err',
      tool_name: 'fs__file_read',
      arguments: { action: 'read', path: 'missing.txt' },
      status: 'error',
      output: '文件不存在',
      duration_ms: 2,
    };

    const renderAll = (readData: ToolViewData) =>
      act(async () => {
        root.render(
          <TiangongStarsRoot role="main">
            <ToolViewHost data={readData} fallback={<div>fallback-read</div>} />
            <ToolViewHost data={replaceDone} fallback={<div>fallback-replace</div>} />
            <ToolViewHost data={patchVerify} fallback={<div>fallback-patch</div>} />
            <ToolViewHost data={imageDone} fallback={<div>fallback-image</div>} />
            <ToolViewHost data={imagePrimitiveJson} fallback={<div>fallback-image-2</div>} />
            <ToolViewHost data={timeDone} fallback={<div>fallback-time</div>} />
            <ToolViewHost data={readError} fallback={<div>fallback-err</div>} />
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

    await renderAll(readRunning);

    const { host } = getTiangongStarsRuntime();
    expect(host.inspect().mounts).toHaveLength(7);

    // 1. file_read:read 初始处于运行态。
    const readShadow = findShadowByToolCallId(container, 'call-read')!;
    expect(readShadow).toBeTruthy();
    expect(readShadow.getElementById('fv-path')?.textContent).toBe('src/app.ts');
    expect(readShadow.getElementById('fv-head')?.hidden).toBe(false);
    expect(readShadow.getElementById('fv-body')?.textContent).toContain('执行中…');

    // 2. 增量更新 call-read 到完成态：同一 Shadow 视图就地刷新为带行号的内容。
    await renderAll({
      ...readRunning,
      status: 'ok',
      output: '1\tconst x = 1;\n2\tconst y = 2;',
      duration_ms: 9,
    });
    const updatedReadShadow = findShadowByToolCallId(container, 'call-read')!;
    expect(updatedReadShadow).toBe(readShadow);
    expect(updatedReadShadow.querySelectorAll('.fv-ln')).toHaveLength(2);
    expect(updatedReadShadow.getElementById('fv-body')?.textContent).toContain('const x = 1;');

    // 3. file_write:replace 展示删除行、新增行与结果区。
    const replaceShadow = findShadowByToolCallId(container, 'call-replace')!;
    expect(replaceShadow.getElementById('fv-path')?.textContent).toBe('README.md');
    expect(replaceShadow.querySelector('.fv-del')?.textContent).toBe('-old-line');
    expect(replaceShadow.querySelector('.fv-add')?.textContent).toBe('+new-line');
    expect(replaceShadow.getElementById('fv-body')?.textContent).toContain('replacements=1');

    // 4. file_write:patch 展示 hunk 与校验标题。
    const patchShadow = findShadowByToolCallId(container, 'call-patch')!;
    expect(patchShadow.getElementById('fv-path')?.textContent).toBe('/repo');
    expect(patchShadow.querySelector('.fv-label')?.textContent).toBe('补丁（仅校验）');
    expect(patchShadow.querySelector('.fv-hunk')?.textContent).toBe('@@ -1 +1 @@');

    // 5. file_read:image 展示结构化元信息；非对象 JSON（"null"）回退纯文本不抛错。
    const imageShadow = findShadowByToolCallId(container, 'call-image')!;
    expect(imageShadow.querySelector('.fv-kv')?.textContent).toContain('800×600（原图 1600×1200，缩放 2）');
    expect(imageShadow.querySelector('.fv-kv')?.textContent).toContain('20.0 KB');
    const weirdImageShadow = findShadowByToolCallId(container, 'call-image-primitive')!;
    expect(weirdImageShadow.getElementById('fv-body')?.textContent).toBe('null');

    // 6. current_time 无路径时隐藏头部栏。
    const timeShadow = findShadowByToolCallId(container, 'call-time')!;
    expect(timeShadow.getElementById('fv-head')?.hidden).toBe(true);
    expect(timeShadow.getElementById('fv-body')?.textContent).toBe('2026-12-15T16:30:00+08:00');

    // 7. 错误态以 .fv-error 渲染。
    const errShadow = findShadowByToolCallId(container, 'call-err')!;
    expect(errShadow.querySelector('.fv-error')?.textContent).toBe('文件不存在');
  });

  it('双会话切换、安全模式旁路与卸载清理无串话和残留挂载', async () => {
    const callA: ToolViewData = {
      tool_call_id: 'call-session-a',
      tool_name: 'fs__file_read',
      arguments: { action: 'read', path: 'a.txt' },
      status: 'ok',
      output: '1\tfrom-session-a',
      duration_ms: 3,
    };
    const callB: ToolViewData = {
      tool_call_id: 'call-session-b',
      tool_name: 'fs__file_read',
      arguments: { action: 'read', path: 'b.txt' },
      status: 'ok',
      output: '1\tfrom-session-b',
      duration_ms: 4,
    };

    const renderSessionView = (sessionId: string, toolData: ToolViewData | null) =>
      act(async () => {
        useStore.setState({ activeSessionId: sessionId });
        root.render(
          <TiangongStarsRoot role="main">
            {toolData && (
              <ToolViewHost
                key={toolData.tool_call_id}
                data={toolData}
                fallback={<div>fallback</div>}
              />
            )}
          </TiangongStarsRoot>,
        );
        await flushMicrotasks();
      });

    await renderSessionView('session-a', callA);
    const { host, engine } = getTiangongStarsRuntime();
    expect(host.inspect().mounts).toHaveLength(1);
    expect(findShadowByToolCallId(container, 'call-session-a')?.getElementById('fv-body')?.textContent).toContain(
      'from-session-a',
    );

    // 切到 session-b：只保留 session-b 的工具视图，不残留 session-a 挂载。
    await renderSessionView('session-b', callB);
    expect(host.inspect().mounts).toHaveLength(1);
    expect(findShadowByToolCallId(container, 'call-session-a')).toBeNull();
    expect(findShadowByToolCallId(container, 'call-session-b')?.getElementById('fv-body')?.textContent).toContain(
      'from-session-b',
    );

    // 安全模式旁路还原，退出后恢复单个视图。
    await act(async () => {
      engine.setSafeMode(true);
      await flushMicrotasks();
    });
    expect(getAllToolViewShadows(container)).toHaveLength(0);

    await act(async () => {
      engine.setSafeMode(false);
      await flushMicrotasks();
    });
    expect(getAllToolViewShadows(container)).toHaveLength(1);
    expect(findShadowByToolCallId(container, 'call-session-b')?.getElementById('fv-body')?.textContent).toContain(
      'from-session-b',
    );

    // 卸载：零残留。
    await renderSessionView('session-b', null);
    expect(host.inspect().mounts).toHaveLength(0);
    expect(getAllToolViewShadows(container)).toHaveLength(0);
  });
});
