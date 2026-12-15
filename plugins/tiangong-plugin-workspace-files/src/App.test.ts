import { createApp, h, nextTick } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import App from './App.vue';

/**
 * 文件树与工作区绑定：切换工作区后必须换目录，不能沿用上一个目录的条目。
 * 这里直接挂载真实 App.vue，sidecar 以假桥接代替（只回放 list_dir 结果）。
 */
interface Listing {
  path: string;
  entries: Array<{ name: string; path: string; kind: 'dir' | 'file' | 'symlink'; size: number; modified_ms: number }>;
  truncated: boolean;
}

const calls: Array<{ operation: string; workspace: string; path: string }> = [];
/** 工作区根 → 根目录条目；未列出的工作区视为空目录。 */
let trees: Record<string, string[]> = {};

vi.mock('@tiangong/plugin-sdk', () => ({
  createTiangongBridge: async () => ({
    call: async (method: string, payload: string) => {
      const request = JSON.parse(payload) as { workspace: string; path: string };
      const operation = method.replace(/^sidecar\./, '');
      calls.push({ operation, workspace: request.workspace, path: request.path });
      if (operation !== 'list_dir') return JSON.stringify({ ok: true });
      const names = request.path === '' ? (trees[request.workspace] ?? []) : [];
      const listing: Listing = {
        path: request.path,
        entries: names.map((name) => ({
          name,
          path: name,
          kind: 'file',
          size: 1,
          modified_ms: 0,
        })),
        truncated: false,
      };
      return JSON.stringify({ ok: true, ...listing });
    },
    on: () => () => {},
  }),
}));

async function flush(times = 8) {
  for (let index = 0; index < times; index += 1) {
    await Promise.resolve();
    await nextTick();
  }
}

describe('工作区文件 · App 文件树跟随工作区', () => {
  let container: HTMLDivElement;
  let unmount: () => void;
  let pushContext: ((context: unknown) => void) | null;

  beforeEach(() => {
    calls.length = 0;
    pushContext = null;
    trees = {
      '/repo/alpha': ['alpha.txt', 'alpha-dir'],
      '/repo/beta': ['beta.txt'],
    };
    document.body.innerHTML = '';
    container = document.createElement('div');
    document.body.append(container);
    const app = createApp(App, {
      initialHostContext: { session: { id: 's1', workspace: '/repo/alpha' } },
      subscribeHostContext: (handler: (context: unknown) => void) => {
        pushContext = handler;
        return () => {
          pushContext = null;
        };
      },
    });
    app.mount(container);
    unmount = () => app.unmount();
  });

  it('首屏按初始工作区加载根目录，标题显示目录名', async () => {
    await flush();
    expect(calls[0]).toMatchObject({ operation: 'list_dir', workspace: '/repo/alpha', path: '' });
    expect(container.textContent).toContain('alpha.txt');
    expect(container.querySelector('.workspace')?.textContent).toBe('alpha');
  });

  it('切换工作区后文件树换成新目录，不残留旧条目', async () => {
    await flush();
    expect(container.textContent).toContain('alpha.txt');

    // 繁星 Shadow 形态的上下文（业务数据在 data 内）。
    pushContext?.({
      anchor: 'slot.workspace-files.workspace-files.v1',
      theme: 'light',
      tokens: {},
      data: { session: { id: 's2', workspace: '/repo/beta' }, app: { instance_id: 'inst-1' } },
    });
    await flush();

    expect(calls.some((call) => call.workspace === '/repo/beta' && call.path === '')).toBe(true);
    expect(container.textContent).toContain('beta.txt');
    expect(container.textContent).not.toContain('alpha.txt');
    expect(container.querySelector('.workspace')?.textContent).toBe('beta');
  });

  it('同一工作区下的会话与实例变化不重复拉取目录', async () => {
    await flush();
    const listCalls = () => calls.filter((call) => call.operation === 'list_dir').length;
    const before = listCalls();

    pushContext?.({
      data: {
        session: { id: 's3', workspace: '/repo/alpha' },
        app: { instance_id: 'inst-2', visible: false },
      },
      theme: 'dark',
    });
    await flush();

    expect(listCalls()).toBe(before);
    expect(container.textContent).toContain('alpha.txt');
  });

  it('卸载后停止接收上下文，不再发起请求', async () => {
    await flush();
    unmount();
    const after = calls.length;
    pushContext?.({ data: { session: { id: 's4', workspace: '/repo/beta' } } });
    await flush();
    expect(calls.length).toBe(after);
  });
});
