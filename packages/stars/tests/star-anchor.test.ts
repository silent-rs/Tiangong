import { afterEach, describe, expect, it, vi } from 'vitest';
import { bootstrapStars, type StarAnchorElement } from '../src';

describe('<star-anchor> 原生 Web Component 端到端行为', () => {
  afterEach(() => {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
  });

  it('支持 insert 排序、layer 叠层、replace 无损隐藏默认槽及故障秒级回退', () => {
    const runtime = bootstrapStars();
    const { engine } = runtime;

    document.body.innerHTML = `
      <star-anchor name="chat.empty" data-star-context='{"empty":true}'>
        <div id="host-default">宿主默认空态</div>
      </star-anchor>
    `;

    const anchor = document.querySelector('star-anchor') as StarAnchorElement;
    expect(anchor.getAttribute('data-star-anchor')).toBe('chat.empty');
    expect(engine.listLiveAnchors()).toEqual([{ anchor: 'chat.empty', scopeId: undefined }]);

    // 1. insert + order 排序
    engine.mount({
      id: 'ins.b',
      ownerId: 'p1',
      anchor: 'chat.empty',
      op: 'insert',
      position: 'append',
      order: 20,
      trust: 'sandboxed',
      render: { kind: 'iframe', html: '<span>second</span>', autoSize: 'both' },
    });
    engine.mount({
      id: 'ins.a',
      ownerId: 'p1',
      anchor: 'chat.empty',
      op: 'insert',
      position: 'append',
      order: 10,
      trust: 'sandboxed',
      render: { kind: 'iframe', html: '<span>first</span>', autoSize: 'both' },
    });

    const appendIds = [...anchor.shadowRoot!.querySelectorAll('.star-slot-append [data-star-mount]')].map((el) =>
      el.getAttribute('data-star-mount'),
    );
    expect(appendIds).toEqual(['ins.a', 'ins.b']);

    // 2. layer 叠加并建立隔离层标志
    engine.mount({
      id: 'bg.1',
      ownerId: 'p1',
      anchor: 'chat.empty',
      op: 'layer',
      layer: 'backdrop',
      pointerEvents: 'none',
      trust: 'sandboxed',
      render: { kind: 'iframe', html: '<div data-stars-ready></div>', allowEmpty: true },
    });
    expect(anchor.getAttribute('data-star-has-layer')).toBe('true');

    // 3. replace 激活时隐藏默认槽，但宿主 Light DOM 完好无损
    engine.mount({
      id: 'rep.1',
      ownerId: 'llm',
      anchor: 'chat.empty',
      op: 'replace',
      trust: 'ephemeral',
      title: 'A2UI 欢迎页',
      render: { kind: 'iframe', html: '<div>custom</div>', renderTimeoutMs: 0 },
    });
    const defaultSlot = anchor.shadowRoot!.querySelector('.star-slot-default') as HTMLElement;
    const replaceSlot = anchor.shadowRoot!.querySelector('.star-slot-replace') as HTMLElement;
    expect(defaultSlot.hidden).toBe(true);
    expect(replaceSlot.hidden).toBe(false);
    expect(document.getElementById('host-default')?.textContent).toBe('宿主默认空态');

    // 4. 模拟 replace 渲染崩溃 → 自动恢复默认槽 + 显示可关闭的兜底条
    engine.reportFault('rep.1', 'runtime-error', 'Script crashed');
    expect(defaultSlot.hidden).toBe(false);
    expect(replaceSlot.hidden).toBe(true);
    const faultPill = anchor.shadowRoot!.querySelector('[data-star-fault="rep.1"]');
    expect(faultPill?.textContent).toContain('A2UI 欢迎页');
    expect(faultPill?.textContent).toContain('已自动回退默认界面');

    // 点击关闭按钮清空故障挂载项
    const buttons = faultPill!.querySelectorAll('button');
    buttons[1].click();
    expect(anchor.shadowRoot!.querySelector('[data-star-fault="rep.1"]')).toBeNull();
    expect(engine.getMount('rep.1')).toBeUndefined();

    // 5. 安全模式旁路全部插入与叠层
    engine.setSafeMode(true);
    expect(anchor.shadowRoot!.querySelectorAll('[data-star-mount]').length).toBe(0);
    expect(anchor.getAttribute('data-star-has-layer')).toBeNull();

    runtime.dispose();
  });

  it('支持递归嵌套 <star-anchor>（插件 Shadow 视图内部声明子锚点供另一插件注入）', async () => {
    const runtime = bootstrapStars();
    const { engine } = runtime;

    document.body.innerHTML = `<star-anchor name="chat.messages"></star-anchor>`;

    engine.mount({
      id: 'outer.card',
      ownerId: 'plugin-a',
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      trust: 'trusted',
      render: {
        kind: 'shadow',
        html: `<div class="box"><star-anchor name="plugin_a.toolbar" inline></star-anchor></div>`,
      },
    });

    engine.mount({
      id: 'inner.badge',
      ownerId: 'plugin-b',
      anchor: 'plugin_a.toolbar',
      op: 'insert',
      position: 'append',
      trust: 'sandboxed',
      render: { kind: 'iframe', html: '<span>badge</span>', autoSize: 'both' },
    });

    // 等待 ShadowHost 异步解析挂载完成
    await new Promise((r) => setTimeout(r, 30));

    const anchors = engine.listLiveAnchors().map((a) => a.anchor);
    expect(anchors).toContain('chat.messages');
    expect(anchors).toContain('plugin_a.toolbar');

    const outerEl = document.querySelector('star-anchor[name="chat.messages"]') as StarAnchorElement;
    const shadowHost = outerEl.shadowRoot!.querySelector('[data-star-shadow-host="plugin-a:outer.card"]');
    const nestedAnchor = shadowHost?.shadowRoot?.querySelector('star-anchor[name="plugin_a.toolbar"]') as StarAnchorElement | null;
    expect(nestedAnchor).not.toBeNull();
    expect(nestedAnchor!.shadowRoot!.querySelector('[data-star-mount="inner.badge"]')).not.toBeNull();

    // 卸载外层插件，子锚点自动从在线表注销
    engine.disposeOwner('plugin-a');
    expect(engine.listLiveAnchors().map((a) => a.anchor)).not.toContain('plugin_a.toolbar');

    runtime.dispose();
  });

  it('PopoverHost 支持通过 ui.present 弹出顶层浮层，按 Escape 或卸载归属插件自动回收', async () => {
    const runtime = bootstrapStars();
    const { engine } = runtime;

    document.body.innerHTML = `<star-anchor name="app.titlebar"></star-anchor>`;
    const anchor = document.querySelector('star-anchor') as StarAnchorElement;

    engine.mount({
      id: 'branch.pop',
      ownerId: 'coding',
      anchor: 'app.titlebar',
      op: 'popover',
      trust: 'sandboxed',
      placement: 'bottom-end',
      width: 240,
      height: 180,
      render: { kind: 'iframe', html: '<div>branches</div>' },
    });

    await engine.callBridge(
      {
        ownerId: 'coding',
        mountId: 'branch.trigger',
        anchor: 'app.titlebar',
        trust: 'sandboxed',
        anchorElement: anchor,
      },
      'ui.present',
      JSON.stringify({ view: 'branch.pop' }),
    );

    expect(document.body.querySelector('[data-star-popover-layer="true"] [role="dialog"]')).not.toBeNull();

    // 按 Escape 自动关闭
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(document.body.querySelector('[data-star-popover-layer="true"] [role="dialog"]')).toBeNull();

    // 再次弹出并用 disposeOwner 原子回收
    await engine.callBridge(
      {
        ownerId: 'coding',
        mountId: 'branch.trigger',
        anchor: 'app.titlebar',
        trust: 'sandboxed',
        anchorElement: anchor,
      },
      'ui.present',
      JSON.stringify({ view: 'branch.pop' }),
    );
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

    engine.disposeOwner('coding');
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();

    runtime.dispose();
  });

  it('支持多引擎具名隔离（<star-anchor engine="portal">）与 element 载体 updateContext 响应式同步', () => {
    // 故意先插入 DOM 再启动具名引擎，验证自动重绑无竞态
    document.body.innerHTML = `
      <star-anchor id="portal-anchor" name="portal.hero" engine="portal">
        <div id="portal-fallback">门户兜底</div>
      </star-anchor>
      <star-anchor id="pg-anchor" name="portal.hero">
        <div id="pg-fallback">实验台兜底</div>
      </star-anchor>
    `;

    const portal = bootstrapStars({ engineId: 'portal' });
    const playground = bootstrapStars();
    const seenThemes: string[] = [];

    portal.engine.mount({
      id: 'portal.hero.el',
      ownerId: 'stars-home',
      anchor: 'portal.hero',
      op: 'replace',
      trust: 'trusted',
      render: {
        kind: 'element',
        render({ anchorContext }) {
          const el = document.createElement('div');
          el.textContent = `portal:${anchorContext.theme}`;
          seenThemes.push(anchorContext.theme);
          return {
            element: el,
            updateContext(nextCtx) {
              el.textContent = `portal:${nextCtx.theme}`;
              seenThemes.push(nextCtx.theme);
            },
          };
        },
      },
    });

    playground.engine.mount({
      id: 'pg.hero.el',
      ownerId: 'pg',
      anchor: 'portal.hero',
      op: 'replace',
      trust: 'trusted',
      render: {
        kind: 'element',
        render() {
          const el = document.createElement('div');
          el.textContent = 'playground-view';
          return el;
        },
      },
    });

    const portalAnchor = document.getElementById('portal-anchor') as StarAnchorElement;
    const pgAnchor = document.getElementById('pg-anchor') as StarAnchorElement;

    expect(portalAnchor.shadowRoot!.querySelector('[data-star-mount="portal.hero.el"]')?.textContent).toBe(
      'portal:light',
    );
    expect(pgAnchor.shadowRoot!.querySelector('[data-star-mount="pg.hero.el"]')?.textContent).toBe(
      'playground-view',
    );

    // 切换 portal 主题触发 element.updateContext，不重挂载 DOM
    portal.engine.setTheme('dark');
    expect(seenThemes).toEqual(['light', 'dark']);
    expect(portalAnchor.shadowRoot!.querySelector('[data-star-mount="portal.hero.el"]')?.textContent).toBe(
      'portal:dark',
    );

    // 开启 playground 安全模式不影响 portal 引擎
    playground.engine.setSafeMode(true);
    expect(pgAnchor.shadowRoot!.querySelectorAll('[data-star-mount]').length).toBe(0);
    expect(portalAnchor.shadowRoot!.querySelector('[data-star-mount="portal.hero.el"]')).not.toBeNull();

    // 开启 portal 安全模式则门户锚点优雅回退 Light DOM 兜底
    portal.engine.setSafeMode(true);
    expect((portalAnchor.shadowRoot!.querySelector('.star-slot-default') as HTMLElement).hidden).toBe(false);
    expect(document.getElementById('portal-fallback')?.textContent).toBe('门户兜底');

    portal.dispose();
    playground.dispose();
  });

  it('focusContent() 支持按 Shadow / Iframe / Element 显式聚焦（优先 autofocus、跳过禁用与隐藏控件、保持 Tab 序无阻断）', async () => {
    const runtime = bootstrapStars();
    const { engine } = runtime;

    document.body.innerHTML = `
      <star-anchor id="shadow-a" name="focus.shadow"></star-anchor>
      <star-anchor id="shadow-b" name="focus.autofocus"></star-anchor>
      <star-anchor id="iframe-a" name="focus.iframe"></star-anchor>
      <star-anchor id="element-a" name="focus.element"></star-anchor>
      <star-anchor id="default-a" name="focus.default"><button id="default-btn">默认按钮</button></star-anchor>
    `;

    engine.mount({
      id: 'shadow.form',
      ownerId: 'p1',
      anchor: 'focus.shadow',
      op: 'replace',
      trust: 'trusted',
      render: {
        kind: 'shadow',
        html: `
          <div tabindex="-1" id="wrap">
            <button disabled id="disabled-btn">禁用</button>
            <input hidden id="hidden-input" />
            <input type="text" id="first-input" />
            <button id="submit-btn">提交</button>
          </div>
        `,
      },
    });

    engine.mount({
      id: 'shadow.autofocus',
      ownerId: 'p1',
      anchor: 'focus.autofocus',
      op: 'replace',
      trust: 'trusted',
      render: {
        kind: 'shadow',
        html: `
          <button id="btn-first">前置按钮</button>
          <input type="text" id="auto-input" autofocus />
        `,
      },
    });

    engine.mount({
      id: 'iframe.view',
      ownerId: 'p1',
      anchor: 'focus.iframe',
      op: 'replace',
      trust: 'sandboxed',
      render: {
        kind: 'iframe',
        html: '<input type="text" />',
        renderTimeoutMs: 0,
      },
    });

    engine.mount({
      id: 'element.view',
      ownerId: 'p1',
      anchor: 'focus.element',
      op: 'replace',
      trust: 'trusted',
      render: {
        kind: 'element',
        render() {
          const input = document.createElement('input');
          input.id = 'el-input';
          return input;
        },
      },
    });

    await new Promise((r) => setTimeout(r, 30));

    // 1. Shadow 表单视图：跳过 tabindex=-1 / disabled / hidden，聚焦首个可用输入框；宿主不设负 tabindex 也不开 delegatesFocus。
    const shadowA = document.getElementById('shadow-a') as StarAnchorElement;
    expect(shadowA.getAttribute('tabindex')).toBeNull();
    const shadowHostA = shadowA.shadowRoot!.querySelector('[data-star-shadow-host]') as HTMLElement;
    expect(shadowHostA.getAttribute('tabindex')).toBeNull();
    expect(shadowA.focusContent({ preventScroll: true })).toBe(true);
    expect(shadowHostA.shadowRoot!.activeElement).toBe(
      shadowHostA.shadowRoot!.getElementById('first-input'),
    );

    // 2. Shadow 视图含 autofocus 时优先聚焦 autofocus 控件。
    const shadowB = document.getElementById('shadow-b') as StarAnchorElement;
    const shadowHostB = shadowB.shadowRoot!.querySelector('[data-star-shadow-host]') as HTMLElement;
    expect(shadowB.focusContent({ preventScroll: true })).toBe(true);
    expect(shadowHostB.shadowRoot!.activeElement).toBe(
      shadowHostB.shadowRoot!.getElementById('auto-input'),
    );

    // 3. Iframe 视图：聚焦内部 iframe 元素。
    const iframeA = document.getElementById('iframe-a') as StarAnchorElement;
    const iframeEl = iframeA.shadowRoot!.querySelector('iframe[data-star-iframe]');
    expect(iframeA.focusContent({ preventScroll: true })).toBe(true);
    expect(iframeA.shadowRoot!.activeElement).toBe(iframeEl);

    // 4. Element 视图：聚焦渲染出的输入控件。
    const elementA = document.getElementById('element-a') as StarAnchorElement;
    expect(elementA.focusContent({ preventScroll: true })).toBe(true);
    expect(elementA.shadowRoot!.activeElement).toBe(
      elementA.shadowRoot!.getElementById('el-input'),
    );

    // 5. 无挂载视图时回落到可见的 Light DOM 默认槽内容。
    const defaultA = document.getElementById('default-a') as StarAnchorElement;
    expect(defaultA.focusContent({ preventScroll: true })).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('default-btn'));

    runtime.dispose();
  });

  it('ShadowHost 注入 registerTabPresentation 与 sampleTabAnchor 并在卸载时自动释放', async () => {
    const runtime = bootstrapStars();
    const { engine } = runtime;

    const el = document.createElement('star-anchor') as StarAnchorElement;
    el.setAttribute('name', 'tab.dockable');
    document.body.appendChild(el);

    const reported: string[] = [];
    const disposed = vi.fn();
    let registeredHandler: ((p: 'docked' | 'window') => Promise<void>) | null = null;
    const sampleTabAnchor = vi.fn(async () => ({
      state: 'tracked',
      window_number: 7,
      host_pid: 42,
      rect: { x: 10, y: 20, width: 300, height: 200 },
    }));

    const unmount = engine.mount({
      id: 'shadow.dockable',
      ownerId: 'p1',
      anchor: 'tab.dockable',
      op: 'replace',
      trust: 'trusted',
      render: {
        kind: 'shadow',
        html: `
          <div id="sampled"></div>
          <script>
            const report = registerTabPresentation(async (presentation) => {
              report(presentation);
            });
            void sampleTabAnchor().then((anchor) => {
              pluginRoot.getElementById('sampled').textContent = anchor.state + ':' + anchor.window_number;
            });
          </script>
        `,
        registerTabPresentation(handler) {
          registeredHandler = handler;
          return {
            report(status) {
              reported.push(status);
            },
            dispose: disposed,
          };
        },
        sampleTabAnchor,
      },
    });

    await new Promise((r) => setTimeout(r, 30));

    expect(sampleTabAnchor).toHaveBeenCalledTimes(1);
    const shadowHost = el.shadowRoot!.querySelector('[data-star-shadow-host]') as HTMLElement;
    expect(shadowHost.shadowRoot!.getElementById('sampled')?.textContent).toBe('tracked:7');
    expect(registeredHandler).not.toBeNull();

    await registeredHandler!('window');
    expect(reported).toEqual(['window']);
    expect(disposed).not.toHaveBeenCalled();

    unmount();
    expect(disposed).toHaveBeenCalledTimes(1);

    runtime.dispose();
  });
});
