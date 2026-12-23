import { StrictMode, act } from 'react';
import { createPortal } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Stars, getDefaultStarsEngine } from 'stars-ui';
import { PluginSandbox, runPluginBeforeClose } from '@/components/PluginSandbox';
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

const local = '<meta name="stars-ui"><span>local</span>';
const entry = { plugin_id: 'demo', contribution_id: 'bar', sandbox: 'shadow', title: 'Demo' };
const globalHtml = '<meta name="stars-ui" data-stars-selector=".toolbar" data-stars-position="append"><b>global</b>';
let container: HTMLDivElement;
let root: Root;
const unlisten = vi.fn();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  api.listSlotContributions.mockResolvedValue([]);
  api.pluginOpenEntry.mockResolvedValue(globalHtml);
  api.onPluginsChanged.mockResolvedValue(unlisten);
  api.onBridgeEvent.mockResolvedValue(vi.fn());
  api.bridgeSubscribe.mockResolvedValue(undefined);
  api.bridgeUnsubscribe.mockResolvedValue(undefined);
  api.bridgeCall.mockResolvedValue('{}');
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('严格模式只保留一个正式 Host 且接管整窗（含 Portal）；同一插件全局和局部共享安装，热刷新不重建未变视图', async () => {
  const portal = document.createElement('div');
  portal.className = 'toolbar';
  document.body.append(portal);
  api.listSlotContributions.mockResolvedValue([entry]);
  const render = (show: boolean) => act(async () => root.render(
    <StrictMode><TiangongStarsRoot>
      <div className="toolbar" />
      {show && <PluginSandbox pluginId="demo" contributionId="local" sandbox="shadow" html={local} />}
    </TiangongStarsRoot></StrictMode>,
  ));
  try {
    await render(true);
    const { host } = getTiangongStarsRuntime();
    expect(host.root).toBe(document.body);
    expect(host.inspect().installed).toEqual(['demo']);
    expect(host.inspect().mounts).toHaveLength(2);
    expect(getDefaultStarsEngine()).toBeNull();
    expect(portal.querySelector('star-mount-proxy')).toBeTruthy();
    expect(api.onPluginsChanged).toHaveBeenCalledTimes(1);
    const bar = container.querySelector('.toolbar star-mount-proxy');
    expect(bar).toBeTruthy();
    await act(async () => { window.dispatchEvent(new CustomEvent('tiangong:plugin-changed')); });
    expect(container.querySelector('.toolbar star-mount-proxy')).toBe(bar);
    await render(false);
    expect(host.inspect().mounts).toHaveLength(1);
    expect(host.inspect().installed).toEqual(['demo']);
    await act(async () => host.disable('demo'));
    expect(host.inspect().mounts).toHaveLength(0);
    await act(async () => host.enable('demo'));
    expect(host.inspect().mounts).toHaveLength(1);
    api.listSlotContributions.mockResolvedValue([]);
    await act(async () => { window.dispatchEvent(new CustomEvent('tiangong:plugin-changed')); });
    expect(host.inspect().installed).toEqual([]);
    await act(async () => root.render(null));
    expect(host.disposed).toBe(true);
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(getTiangongStarsRuntime).toThrow('尚未就绪');
  } finally { portal.remove(); }
});

it.each(['config', 'popout'] as const)('%s 窗口与主窗口共享完整繁星动态投射能力，支持 Portal 局部与全局挂载', async role => {
  const portal = document.createElement('div');
  document.body.append(portal);
  try {
    await act(async () => root.render(<TiangongStarsRoot role={role}>
      {createPortal(<PluginSandbox pluginId="demo" contributionId="page" sandbox="iframe" html={local} />, portal)}
    </TiangongStarsRoot>));
    const { host } = getTiangongStarsRuntime();
    expect(host.id).toBe(`tiangong-${role}`);
    expect(host.root).toBe(document.body);
    expect(host.inspect().installed).toEqual(['demo']);
    expect(portal.querySelector('star-anchor')?.shadowRoot?.querySelector('iframe')).toBeTruthy();
    expect(api.listSlotContributions).toHaveBeenCalledWith('global.command');
    await act(async () => root.render(null));
    expect(host.disposed).toBe(true);
  } finally { portal.remove(); }
});

it('带点 ID、同贡献多标签：资源、IPC、订阅和关闭均绑定真实业务实例，内容更新不重建', async () => {
  const code = `const out = pluginRoot.querySelector('span');
    onHostContextChange(ctx => out.textContent = JSON.stringify(ctx.data));
    registerBeforeClose(() => bridge.call('storage.save', '{}'));
    bridge.on('sidecar.output', () => {});
    bridge.call('sidecar.start', '{}');`;
  api.pluginReadEntryResource.mockResolvedValue({ data: [...new TextEncoder().encode(code)] });
  const render = (ids: string[], text: string) => act(async () => root.render(
    <TiangongStarsRoot role="popout">{ids.map(id => (
      <PluginSandbox key={id} pluginId="com.example.board" contributionId="board" sandbox="shadow"
        html={`${local}<script src="./main.js"></script>`} sessionId={`s-${id}`} workspace={`/work/${id}`}
        message={{ id, role: 'assistant', text, attachments: [] }} instanceId={id} visible={id === ids[0]} />
    ))}</TiangongStarsRoot>,
  ));
  await render(['one', 'two'], 'initial');
  const { host } = getTiangongStarsRuntime();
  expect(host.inspect().installed).toHaveLength(1);
  for (const id of ['one', 'two']) {
    expect(api.pluginReadEntryResource).toHaveBeenCalledWith('com.example.board', 'board', './main.js', id);
    expect(api.bridgeCall).toHaveBeenCalledWith('com.example.board', 'sidecar.start', '{}', `s-${id}`, id);
    expect(api.bridgeSubscribe).toHaveBeenCalledWith('com.example.board', 'sidecar.output', id);
  }
  const read = () => [...container.querySelectorAll('[data-stars-slot-host] star-anchor')].map(el =>
    JSON.parse(el.shadowRoot!.querySelector('[data-star-shadow-host]')!.shadowRoot!.querySelector('span')!.textContent!));
  expect(read()[1]).toMatchObject({ app: { instance_id: 'two', visible: false }, message: { id: 'two' } });
  await runPluginBeforeClose('one');
  expect(api.bridgeCall).toHaveBeenLastCalledWith('com.example.board', 'storage.save', '{}', 's-one', 'one');
  await render(['two'], 'updated');
  expect(read()[0]).toMatchObject({ app: { instance_id: 'two', visible: true }, session: { workspace: '/work/two' }, message: { text: 'updated' } });
  expect(api.pluginReadEntryResource).toHaveBeenCalledTimes(2);
  expect(api.bridgeUnsubscribe).toHaveBeenCalledWith('com.example.board', 'sidecar.output', 'one');
  api.bridgeCall.mockClear();
  await runPluginBeforeClose('one');
  expect(api.bridgeCall).not.toHaveBeenCalled();
  await runPluginBeforeClose('two');
  expect(api.bridgeCall).toHaveBeenCalledTimes(1);
  expect(api.bridgeCall).toHaveBeenLastCalledWith('com.example.board', 'storage.save', '{}', 's-two', 'two');
});

it('挂载失败不阻断 React 业务页面或强行启动全局引擎', async () => {
  vi.spyOn(Stars, 'attach').mockRejectedValueOnce(new Error('attach failed'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  await act(async () => root.render(<TiangongStarsRoot><input defaultValue="draft" /></TiangongStarsRoot>));
  expect(container.querySelector('input')?.value).toBe('draft');
  expect(warn).toHaveBeenCalled();
  expect(api.listSlotContributions).not.toHaveBeenCalled();
  expect(getTiangongStarsRuntime).toThrow('尚未就绪');
});

it('卸载时取消全局发现，迟到的入口不会复活', async () => {
  let finish!: (html: string) => void;
  api.listSlotContributions.mockResolvedValue([entry]);
  api.pluginOpenEntry.mockReturnValueOnce(new Promise<string>(done => { finish = done; }));
  await act(async () => root.render(<TiangongStarsRoot><div className="toolbar" /></TiangongStarsRoot>));
  const { host } = getTiangongStarsRuntime();
  await act(async () => root.render(null));
  await act(async () => { finish(globalHtml); });
  expect(host.disposed).toBe(true);
  expect(host.inspect().installed).toEqual([]);
  expect(getTiangongStarsRuntime).toThrow('尚未就绪');
});

it('弹窗受控域只做鉴权：每次成功都归还标签订阅计数，包括卸载后的迟到授权', async () => {
  let finish!: () => void;
  api.bridgeSubscribe.mockReturnValueOnce(new Promise<void>(done => { finish = done; }));
  await act(async () => root.render(
    <TiangongStarsRoot role="popout">
      <PluginSandbox pluginId="com.example.panel" contributionId="view" sandbox="shadow"
        html={`${local}<script>bridge.on('state.workspace', () => {});</script>`} instanceId="tab-x" />
    </TiangongStarsRoot>,
  ));
  expect(api.bridgeSubscribe).toHaveBeenCalledWith('com.example.panel', 'state.workspace', 'tab-x');
  await act(async () => root.render(null));
  await act(async () => { finish(); });
  expect(api.bridgeUnsubscribe).toHaveBeenCalledTimes(1);
  expect(api.bridgeUnsubscribe).toHaveBeenCalledWith('com.example.panel', 'state.workspace', 'tab-x');
});

it('对话框只允许宿主指定的本地视图，外部选择器和同名挂载不能进入，安全模式仍优先', async () => {
  const render = (target?: string) => act(async () => root.render(
    <TiangongStarsRoot>
      <div role="dialog">
        <div className="toolbar" />
        <PluginSandbox pluginId="demo" contributionId="card" sandbox="iframe" html={local} />
      </div>
      <PluginSandbox pluginId="other" contributionId="selector" sandbox="shadow" html={globalHtml} />
      {target && <PluginSandbox pluginId="other" contributionId="named" sandbox="shadow"
        html={`<meta name="stars-ui" data-stars-anchor="${target}">`} />}
    </TiangongStarsRoot>,
  ));
  await render();
  const slot = container.querySelector('[role="dialog"] star-anchor')!;
  const frame = slot.shadowRoot!.querySelector('iframe');
  expect(frame).toBeTruthy();
  await render(slot.getAttribute('name')!);
  expect(slot.shadowRoot!.querySelector('iframe')).toBe(frame);
  expect(slot.shadowRoot!.querySelectorAll('[data-star-mount]')).toHaveLength(1);
  expect(container.querySelector('[role="dialog"] star-mount-proxy')).toBeNull();
  const { engine } = getTiangongStarsRuntime();
  act(() => engine.setSafeMode(true));
  expect(slot.shadowRoot!.querySelector('[data-star-mount]')).toBeNull();
  act(() => engine.setSafeMode(false));
  expect(slot.shadowRoot!.querySelector('iframe')).toBeTruthy();
  expect(slot.shadowRoot!.querySelectorAll('[data-star-mount]')).toHaveLength(1);
});

it('强保护区即使嵌套普通对话框，也不委派局部挂载', async () => {
  await act(async () => root.render(<TiangongStarsRoot>
    <div role="alertdialog"><div role="dialog">
      <PluginSandbox pluginId="demo" contributionId="prompt" sandbox="iframe" html={local} />
    </div></div>
    <div data-star-protected><div role="dialog">
      <PluginSandbox pluginId="demo" contributionId="protected" sandbox="iframe" html={local} />
    </div></div>
  </TiangongStarsRoot>));
  const slots = container.querySelectorAll('[role="dialog"] star-anchor');
  expect(slots).toHaveLength(2);
  for (const slot of slots) expect(slot.shadowRoot!.querySelector('[data-star-mount]')).toBeNull();
});

it('外部显式锚点按贡献隔离并更新上下文，不把消息写进公共锚点', async () => {
  const html = `<meta name="stars-ui" data-stars-anchor="app.tools">
    <span></span><script>onHostContextChange(ctx => {
      pluginRoot.querySelector('span').textContent = ctx.data?.message?.text ?? 'empty';
    });</script>`;
  const render = (text: string) => act(async () => root.render(<TiangongStarsRoot>
    <star-anchor name="app.tools" />
    <PluginSandbox pluginId="demo" contributionId="card" sandbox="shadow" html={html}
      message={{ id: 'm1', role: 'assistant', text, attachments: [] }} />
    <PluginSandbox pluginId="other" contributionId="tools" sandbox="shadow" html={html} />
  </TiangongStarsRoot>));
  await render('first');
  const target = container.querySelector('star-anchor[name="app.tools"]')!;
  const read = () => [...target.shadowRoot!.querySelectorAll('[data-star-shadow-host]')].map(el =>
    el.shadowRoot!.querySelector('span')!.textContent);
  const first = target.shadowRoot!.querySelector('[data-star-shadow-host]');
  expect(read()).toEqual(['first', 'empty']);
  await render('next');
  expect(read()).toEqual(['next', 'empty']);
  expect(target.shadowRoot!.querySelector('[data-star-shadow-host]')).toBe(first);
  expect(target.hasAttribute('data-star-context')).toBe(false);
});

it('插件诊断命令保留锚点名，但不暴露其他标签的真实会话 ID', async () => {
  await act(async () => root.render(<TiangongStarsRoot>
    <PluginSandbox pluginId="demo" contributionId="view" sandbox="iframe" html={local} sessionId="private-session" />
  </TiangongStarsRoot>));
  const { host, engine } = getTiangongStarsRuntime();
  const anchors = host.inspect().liveAnchors;
  expect(anchors.some(item => item.scopeId === 'private-session')).toBe(true);
  const result = await engine.commands.execute({
    ownerId: 'other', mountId: 'other:view', anchor: 'app.root', trust: 'sandboxed',
  }, 'host.stars.inspect');
  expect(result).toMatchObject({ liveAnchors: anchors.map(({ anchor }) => ({ anchor })) });
  expect(JSON.stringify(result)).not.toContain('private-session');
});

it('主窗口组装会话贡献：切换会话更新上下文，不重读入口；停用后卸载', async () => {
  const { useSessionContributions } = await import('@/components/SessionInputPluginHost');
  const { resetSlotContributionCache } = await import('@/hooks/useSlotContributions');
  const { useStore } = await import('@/store/useStore');
  const initial = useStore.getState();
  resetSlotContributionCache();
  useStore.setState({ activeSessionId: 'first', sessionCwd: '/first' });
  api.listSlotContributions.mockImplementation(async slot => slot === 'session.input-action' ? [{ ...entry, slot }] : []);
  api.pluginOpenEntry.mockResolvedValue(`${local}<script>
    onHostContextChange(ctx => pluginRoot.querySelector('span').textContent = JSON.stringify(ctx.data.session));
  </script>`);
  function MainWindow() {
    const { actions } = useSessionContributions();
    return <main>{actions}</main>;
  }
  const read = () => container.querySelector('main star-anchor')?.shadowRoot
    ?.querySelector('[data-star-shadow-host]')?.shadowRoot?.querySelector('span')?.textContent;
  try {
    await act(async () => root.render(<TiangongStarsRoot><MainWindow /></TiangongStarsRoot>));
    expect(JSON.parse(read()!)).toEqual({ id: 'first', workspace: '/first' });
    await act(async () => { useStore.setState({ activeSessionId: 'second', sessionCwd: '/second' }); });
    expect(JSON.parse(read()!)).toEqual({ id: 'second', workspace: '/second' });
    expect(api.pluginOpenEntry).toHaveBeenCalledOnce();
    api.listSlotContributions.mockResolvedValue([]);
    await act(async () => { window.dispatchEvent(new Event('tiangong:plugin-changed')); });
    expect(container.querySelector('main star-anchor')).toBeNull();
  } finally {
    await act(async () => root.render(null));
    useStore.setState(initial, true);
    resetSlotContributionCache();
  }
});
