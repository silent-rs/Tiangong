import { describe, expect, it } from 'vitest';
import {
  readHostContext,
  workspaceChanged,
  workspaceLabel,
} from './host-context';

/**
 * 上下文归一化：繁星 Shadow 把业务数据放在 `data` 内，旧容器放在顶层。
 * 两条路径必须产出同一份只读视图，否则切会话后文件树会指向错误目录。
 */
describe('工作区文件 · 宿主上下文归一化', () => {
  it('读取繁星 Shadow 的 AnchorContext（业务数据在 data 内）', () => {
    const context = readHostContext({
      anchor: 'slot.workspace-files.workspace-files.v1',
      scopeId: 'session-a',
      theme: 'dark',
      tokens: {},
      data: {
        session: { id: 'session-a', workspace: '/repo/app' },
        app: { instance_id: 'inst-1', visible: true },
      },
    });
    expect(context).toEqual({
      workspace: '/repo/app',
      sessionId: 'session-a',
      instanceId: 'inst-1',
      theme: 'dark',
    });
  });

  it('读取旧容器的 tiangong_host_context（会话字段在顶层）', () => {
    const context = readHostContext({
      type: 'tiangong_host_context',
      channel: 'shadow:workspace-files:workspace-files',
      theme: 'light',
      tokens: {},
      session: { id: 'session-b', workspace: '/repo/other' },
      app: { instance_id: 'inst-2', visible: false },
    });
    expect(context).toEqual({
      workspace: '/repo/other',
      sessionId: 'session-b',
      instanceId: 'inst-2',
      theme: 'light',
    });
  });

  it('缺失、空串与非法形态统一降级为空上下文，不抛错', () => {
    expect(readHostContext(undefined)).toEqual({
      workspace: '',
      sessionId: '',
      instanceId: '',
      theme: 'light',
    });
    expect(readHostContext(null).workspace).toBe('');
    expect(readHostContext('oops').workspace).toBe('');
    expect(readHostContext([1, 2]).workspace).toBe('');
    expect(
      readHostContext({ data: { session: { id: 42, workspace: '   ' } } }),
    ).toEqual({ workspace: '', sessionId: '', instanceId: '', theme: 'light' });
  });

  it('只有工作区根变化才算切换：会话 ID、实例编号与主题变化不重建文件树', () => {
    const base = readHostContext({ data: { session: { id: 's1', workspace: '/a' } } });
    const sameRoot = readHostContext({
      data: {
        session: { id: 's2', workspace: '/a' },
        app: { instance_id: 'inst-9' },
      },
      theme: 'dark',
    });
    const movedRoot = readHostContext({ data: { session: { id: 's1', workspace: '/b' } } });
    expect(workspaceChanged(base, sameRoot)).toBe(false);
    expect(workspaceChanged(base, movedRoot)).toBe(true);
  });

  it('标题展示目录名，根目录与空路径分别回退', () => {
    expect(workspaceLabel('/Users/me/project')).toBe('project');
    expect(workspaceLabel('/')).toBe('工作区');
    expect(workspaceLabel('')).toBe('无工作区');
  });
});
