import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapStars,
  buildBundledIframeSpec,
  createFrameworkAdapter,
  createReactAdapter,
  createReactGuestHooks,
  createVueAdapter,
  createVueGuestComposables,
  defineStarPlugin,
  type StarsGuestApi,
} from '../src';

describe('多框架插件开发适配器（React / Vue / 通用驱动）', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
    delete window.stars;
  });

  it('createReactAdapter 支持组件挂载、上下文变更重渲染、卸载清理与 anchorProps 辅助', () => {
    const runtime = bootstrapStars();
    const { engine } = runtime;
    document.body.innerHTML = `<star-anchor name="chat.messages"></star-anchor>`;

    const renderedProps: Array<Record<string, unknown>> = [];
    const unmount = vi.fn();
    const renderRoot = vi.fn((node: { props: Record<string, unknown> }) => {
      renderedProps.push(node.props);
    });

    const react = createReactAdapter({
      createElement: (type, props) => ({ type, props }),
      createRoot: () => ({ render: renderRoot, unmount }),
    });

    const DemoCard = () => null;
    const uninstall = engine.use(
      defineStarPlugin({
        id: 'react-demo',
        trust: 'trusted',
        mounts: [
          {
            id: 'react.card',
            anchor: 'chat.messages',
            op: 'insert',
            position: 'append',
            render: react.component(DemoCard, { title: '你好 React' }),
          },
        ],
      }),
    );

    expect(renderRoot).toHaveBeenCalledTimes(1);
    expect(renderedProps[0].title).toBe('你好 React');
    expect((renderedProps[0].anchorContext as { theme: string }).theme).toBe('light');

    // 切换宿主主题触发 updateContext -> 重新 render 最新 props
    engine.setTheme('dark');
    expect(renderRoot).toHaveBeenCalledTimes(2);
    expect((renderedProps[1].anchorContext as { theme: string }).theme).toBe('dark');

    // 卸载插件自动触发 root.unmount
    uninstall();
    expect(unmount).toHaveBeenCalledTimes(1);

    // anchorProps 正确序列化上下文与 inline
    expect(
      react.anchorProps({
        name: 'chat.messages',
        engine: 'portal',
        inline: true,
        context: { empty: true },
      }),
    ).toEqual({
      name: 'chat.messages',
      engine: 'portal',
      inline: '',
      'data-star-context': '{"empty":true}',
    });

    runtime.dispose();
  });

  it('createVueAdapter 支持 reactive 细粒度上下文响应更新与 app.unmount 清理', () => {
    const runtime = bootstrapStars();
    const { engine } = runtime;
    document.body.innerHTML = `<star-anchor name="chat.messages"></star-anchor>`;

    let capturedState: Record<string, unknown> | null = null;
    const unmount = vi.fn();
    const mountFn = vi.fn();

    const vue = createVueAdapter({
      reactive: <T extends Record<string, unknown>>(obj: T) => obj,
      h: (_comp, props) => {
        capturedState = props ?? null;
        return { props };
      },
      createApp: (rootComp: { render: () => unknown }) => ({
        mount: (el) => {
          mountFn(el);
          rootComp.render();
        },
        unmount,
      }),
    });

    const VueCard = { name: 'VueCard' };
    const uninstall = engine.use(
      defineStarPlugin({
        id: 'vue-demo',
        trust: 'trusted',
        mounts: [
          {
            id: 'vue.card',
            anchor: 'chat.messages',
            op: 'insert',
            position: 'append',
            render: vue.component(VueCard, { badge: 'Vue 3' }),
          },
        ],
      }),
    );

    expect(mountFn).toHaveBeenCalledTimes(1);
    expect(capturedState?.badge).toBe('Vue 3');
    expect((capturedState?.anchorContext as { theme: string }).theme).toBe('light');

    // 切换主题原地更新 reactive 状态，无需重复 createApp
    engine.setTheme('dark');
    expect(mountFn).toHaveBeenCalledTimes(1);
    expect((capturedState?.anchorContext as { theme: string }).theme).toBe('dark');

    uninstall();
    expect(unmount).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it('createReactGuestHooks 与 createVueGuestComposables 自动桥接 window.stars 并清理订阅与命令', async () => {
    const stopState = vi.fn();
    const stopCmd = vi.fn();
    const stopCtx = vi.fn();
    let stateCb: ((raw: string) => void) | null = null;
    let cmdHandler: ((args: unknown, caller: null) => unknown) | null = null;

    window.stars = {
      callRaw: vi.fn(async () => ''),
      call: vi.fn(async () => null),
      on: vi.fn((_ch, cb) => {
        stateCb = cb;
        return stopState;
      }),
      handle: vi.fn((_id, fn) => {
        cmdHandler = fn as (args: unknown, caller: null) => unknown;
        return stopCmd;
      }),
      execute: vi.fn(async () => null),
      listCommands: vi.fn(async () => []),
      emit: vi.fn(async () => ({ ok: true })),
      respond: vi.fn(async () => ({ ok: true })),
      cancel: vi.fn(async () => ({ ok: true })),
      getContext: vi.fn(() => ({ theme: 'dark', tokens: {} })),
      onContextChange: vi.fn(() => stopCtx),
      dismiss: vi.fn(async () => ''),
      present: vi.fn(async () => ''),
      attachContext: vi.fn(async () => ''),
      insertText: vi.fn(async () => ''),
      reportSize: vi.fn(),
    } as StarsGuestApi;

    // 1. 测试 React Guest Hooks
    const reactCleanups: Array<() => void> = [];
    const reactStates: unknown[] = [];
    const reactHooks = createReactGuestHooks({
      useState: <S,>(init: S | (() => S)) => {
        const idx = reactStates.length;
        reactStates.push(typeof init === 'function' ? (init as () => S)() : init);
        return [
          reactStates[idx] as S,
          (next) => {
            reactStates[idx] =
              typeof next === 'function' ? (next as (p: S) => S)(reactStates[idx] as S) : next;
          },
        ];
      },
      useEffect: (fn) => {
        const cleanup = fn();
        if (typeof cleanup === 'function') reactCleanups.push(cleanup);
      },
      useRef: <T,>(initial: T) => ({ current: initial }),
    });

    reactHooks.useStars();
    reactHooks.useStarState<{ tps: number }>('state.session.metrics');
    reactHooks.useStarCommand('board.ping', () => 'pong-react');

    await new Promise((r) => setTimeout(r, 10));
    stateCb?.('{"tps":55.2}');
    expect(reactStates).toContainEqual({ tps: 55.2 });
    expect(cmdHandler?.({}, null)).toBe('pong-react');

    for (const c of reactCleanups) c();
    expect(stopState).toHaveBeenCalledTimes(1);
    expect(stopCmd).toHaveBeenCalledTimes(1);
    expect(stopCtx).toHaveBeenCalledTimes(1);

    // 2. 测试 Vue Guest Composables
    const mountedCbs: Array<() => void> = [];
    const unmountedCbs: Array<() => void> = [];
    const vueComp = createVueGuestComposables({
      ref: <T,>(initial: T) => ({ value: initial }),
      onMounted: (fn) => mountedCbs.push(fn),
      onUnmounted: (fn) => unmountedCbs.push(fn),
    });

    const starsRef = vueComp.useStars();
    const metricsRef = vueComp.useStarState<{ tps: number }>('state.session.metrics');
    vueComp.useStarCommand('vue.ping', () => 'pong-vue');

    for (const fn of mountedCbs) fn();
    await new Promise((r) => setTimeout(r, 10));

    expect(starsRef.ready.value).toBe(true);
    expect(starsRef.theme.value).toBe('dark');
    stateCb?.('{"tps":68.5}');
    expect(metricsRef.value).toEqual({ tps: 68.5 });
    expect(cmdHandler?.({}, null)).toBe('pong-vue');

    for (const fn of unmountedCbs) fn();
    expect(stopState).toHaveBeenCalledTimes(2);
    expect(stopCmd).toHaveBeenCalledTimes(2);
    expect(stopCtx).toHaveBeenCalledTimes(2);
  });

  it('createFrameworkAdapter 与 buildBundledIframeSpec 安全处理闭合标签与生命周期', () => {
    const unmount = vi.fn();
    const custom = createFrameworkAdapter({
      mount(container, Comp: (p: Record<string, unknown>) => string, props) {
        container.textContent = Comp(props);
        return {
          update(next) {
            container.textContent = Comp(next);
          },
          unmount,
        };
      },
    });
    const spec = custom.component((p) => `theme=${(p.anchorContext as { theme: string }).theme}`);
    expect(spec.kind).toBe('element');

    const iframeSpec = buildBundledIframeSpec({
      js: 'console.log("</script>");',
      css: '.a::after{content:"</style>"}',
      autoSize: 'height',
    });
    expect(iframeSpec.kind).toBe('iframe');
    expect(iframeSpec.html).toContain('<\\/script>');
    expect(iframeSpec.html).toContain('<\\/style>');
    expect(iframeSpec.html).toContain('<div id="app"></div>');
  });
});
