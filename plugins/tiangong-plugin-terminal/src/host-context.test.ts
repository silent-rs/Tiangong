import { describe, expect, it } from 'vitest';
import {
  GENERIC_BACKGROUND_INSTANCE_ID,
  GLOBAL_SCOPE,
  isGenericBackgroundShell,
  readHostContext,
} from './host-context';

describe('terminal host-context 归一化', () => {
  it('解析繁星 Shadow AnchorContext 的 data.session 与 data.app', () => {
    const ctx = readHostContext({
      anchor: 'slot.terminal.terminal.v1',
      scopeId: 'scope-fallback',
      theme: 'dark',
      data: {
        session: { id: 'session-a', workspace: '/repo/tiangong' },
        app: { instance_id: 'tty-1', visible: true },
      },
    });
    expect(ctx).toEqual({
      scopeId: 'session-a',
      workspace: '/repo/tiangong',
      instanceId: 'tty-1',
      visible: true,
      theme: 'dark',
    });
  });

  it('繁星上下文缺少 data.session 时回退到顶层 scopeId，均缺失时回退全局作用域', () => {
    expect(
      readHostContext({
        scopeId: '  session-only-scope  ',
        data: {
          app: { instance_id: 'tty-2', visible: false },
        },
      }),
    ).toEqual({
      scopeId: 'session-only-scope',
      workspace: undefined,
      instanceId: 'tty-2',
      visible: false,
      theme: 'light',
    });

    expect(readHostContext(null)).toEqual({
      scopeId: GLOBAL_SCOPE,
      workspace: undefined,
      instanceId: '',
      visible: undefined,
      theme: 'light',
    });
  });

  it('兼容旧容器 tiangong_host_context 顶层 session 与 app 字段', () => {
    const ctx = readHostContext({
      type: 'tiangong_host_context',
      theme: 'light',
      session: { id: 'session-legacy', workspace: '/tmp/work' },
      app: { instance_id: 'tty-legacy', visible: false },
    });
    expect(ctx).toEqual({
      scopeId: 'session-legacy',
      workspace: '/tmp/work',
      instanceId: 'tty-legacy',
      visible: false,
      theme: 'light',
    });
  });

  it('准确区分通用后台占位壳与 Agent 静默建立的精确隐藏标签', () => {
    expect(
      isGenericBackgroundShell(
        readHostContext({
          data: {
            session: { id: 's-bg' },
            app: { instance_id: GENERIC_BACKGROUND_INSTANCE_ID, visible: false },
          },
        }),
      ),
    ).toBe(true);

    expect(
      isGenericBackgroundShell(
        readHostContext({
          data: {
            session: { id: 's-bg' },
            app: { visible: false },
          },
        }),
      ),
    ).toBe(true);

    expect(
      isGenericBackgroundShell(
        readHostContext({
          data: {
            session: { id: 's-agent' },
            app: { instance_id: 'tty-agent-1', visible: false },
          },
        }),
      ),
    ).toBe(false);

    expect(
      isGenericBackgroundShell(
        readHostContext({
          data: {
            session: { id: 's-visible' },
            app: { instance_id: '', visible: true },
          },
        }),
      ),
    ).toBe(false);
  });
});
