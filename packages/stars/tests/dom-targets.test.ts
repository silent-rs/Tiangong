import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bootstrapStars,
  type StarsRuntime,
} from '../src';

describe('DomTargetManager 无埋点根部动态目标引擎', () => {
  let runtime: StarsRuntime | null = null;

  afterEach(() => {
    runtime?.dispose();
    runtime = null;
    document.body.innerHTML = '';
    document.head.querySelectorAll('style[data-star-style], style[data-star-tokens], style[data-stars-dom-targets]').forEach((el) => el.remove());
  });

  it('无需埋入 <star-anchor>，支持经 targetAliases 与 selector 执行 insert/style 挂载与原子卸载', () => {
    document.body.innerHTML = `
      <div id="app">
        <header id="topbar">天工顶栏</header>
        <main id="workspace"><section id="chat-area">聊天区</section></main>
      </div>
    `;

    runtime = bootstrapStars({
      targetAliases: {
        'app.topbar': '#topbar',
        'chat.area': '#chat-area',
      },
      protectedSelectors: ['[data-star-protected]'],
    });

    const unmountInsert = runtime.engine.mount({
      id: 'topbar-pill',
      ownerId: 'demo',
      anchor: 'app.topbar',
      op: 'insert',
      position: 'append',
      trust: 'trusted',
      render: {
        kind: 'element',
        render: () => {
          const badge = document.createElement('span');
          badge.className = 'demo-badge';
          badge.textContent = '繁星在线';
          return badge;
        },
      },
    });

    const unmountStyle = runtime.engine.mount({
      id: 'chat-glow',
      ownerId: 'demo',
      anchor: 'chat.area',
      op: 'style',
      css: '[data-star-anchor="chat.area"] { outline: 2px solid #6366f1; }',
    });

    const topbar = document.getElementById('topbar')!;
    const chatArea = document.getElementById('chat-area')!;
    expect(topbar.querySelector('.demo-badge')?.textContent).toBe('繁星在线');
    expect(chatArea.getAttribute('data-star-anchor')).toBe('chat.area');
    expect(document.head.querySelector('style[data-star-style="chat-glow"]')).toBeTruthy();

    // 卸载后彻底恢复干净
    unmountInsert();
    unmountStyle();
    expect(topbar.querySelector('.demo-badge')).toBeNull();
    expect(chatArea.hasAttribute('data-star-anchor')).toBe(false);
  });

  it('replace 采用非破坏隐藏原 React 节点 + 紧邻代理挂载，故障或安全模式秒级无损还原', () => {
    document.body.innerHTML = `<div id="host-wrap"><div id="react-panel">原始 React 状态</div></div>`;
    const originalPanel = document.getElementById('react-panel')!;
    const hostWrap = document.getElementById('host-wrap')!;

    runtime = bootstrapStars();
    runtime.engine.mount({
      id: 'replace-panel',
      ownerId: 'demo',
      anchor: 'dom.panel',
      selector: '#react-panel',
      op: 'replace',
      trust: 'trusted',
      render: {
        kind: 'element',
        render: () => {
          const el = document.createElement('div');
          el.id = 'star-replacement';
          el.textContent = '繁星动态替换视图';
          return el;
        },
      },
    });

    // 原 React 节点仍在原父节点中未被移走，仅通过 data-star-replaced 隐藏
    expect(originalPanel.parentElement).toBe(hostWrap);
    expect(originalPanel.getAttribute('data-star-replaced')).toBe('replace-panel');
    expect(hostWrap.querySelector('#star-replacement')?.textContent).toBe('繁星动态替换视图');

    // 开启安全模式立刻还原
    runtime.engine.setSafeMode(true);
    expect(originalPanel.hasAttribute('data-star-replaced')).toBe(false);
    expect(hostWrap.querySelector('#star-replacement')).toBeNull();

    // 退出安全模式自动恢复替换
    runtime.engine.setSafeMode(false);
    expect(originalPanel.getAttribute('data-star-replaced')).toBe('replace-panel');

    // 模拟运行时故障 → 自动回退恢复原节点
    runtime.engine.reportFault('replace-panel', 'runtime-error', '模拟渲染异常');
    expect(originalPanel.hasAttribute('data-star-replaced')).toBe(false);
    expect(hostWrap.querySelector('#star-replacement')).toBeNull();
  });

  it('protectedSelectors 拦截受保护区自身、内部节点及包裹受保护区的祖先 replace', () => {
    document.body.innerHTML = `
      <div id="outer-shell">
        <div id="plugin-manager" data-star-protected="true">
          <button id="disable-btn">停用插件</button>
        </div>
      </div>
    `;

    const faults: string[] = [];
    runtime = bootstrapStars({
      protectedSelectors: ['[data-star-protected]'],
      onFault: (f) => faults.push(`${f.mountId}:${f.code}`),
    });

    // 试图注入受保护区内部按钮
    runtime.engine.mount({
      id: 'attack-inside',
      ownerId: 'evil',
      anchor: 'dom.attack1',
      selector: '#disable-btn',
      op: 'insert',
      position: 'after',
      trust: 'sandboxed',
      render: { kind: 'iframe', html: '<p>hijack</p>' },
    });

    // 试图替换包裹受保护区的外层壳
    runtime.engine.mount({
      id: 'attack-ancestor',
      ownerId: 'evil',
      anchor: 'dom.attack2',
      selector: '#outer-shell',
      op: 'replace',
      trust: 'sandboxed',
      render: { kind: 'iframe', html: '<p>hide manager</p>' },
    });

    expect(document.getElementById('outer-shell')!.hasAttribute('data-star-replaced')).toBe(false);
    expect(document.querySelector('star-mount-proxy[data-star-mount-id="attack-inside"]')).toBeNull();
    expect(faults).toContain('attack-inside:trust-violation');
    expect(faults).toContain('attack-ancestor:trust-violation');
  });

  it('layer 渲染在独立 Portal 中不碰宿主 DOM，宿主移除目标时自动回收清理', async () => {
    document.body.innerHTML = `<div id="stage"><div id="card">卡片</div></div>`;
    const cleanupSpy = vi.fn();

    runtime = bootstrapStars();
    runtime.engine.mount({
      id: 'card-overlay',
      ownerId: 'demo',
      anchor: 'dom.card',
      selector: '#card',
      op: 'layer',
      layer: 'overlay',
      trust: 'trusted',
      render: {
        kind: 'element',
        render: () => {
          const el = document.createElement('div');
          el.className = 'overlay-tip';
          el.textContent = '悬浮层';
          return { element: el, cleanup: cleanupSpy };
        },
      },
    });

    const portal = document.querySelector('[data-stars-target-portal]');
    expect(portal?.querySelector('.overlay-tip')?.textContent).toBe('悬浮层');
    // 宿主 #card 内部零侵入
    expect(document.getElementById('card')!.children.length).toBe(0);

    // 模拟 React 卸载 #card
    document.getElementById('card')!.remove();
    await new Promise((r) => setTimeout(r, 30));
    runtime.domTargets.reconcile();
    expect(cleanupSpy).toHaveBeenCalledOnce();
    expect(portal?.querySelector('.overlay-tip')).toBeNull();
  });

  it('insert(prepend) 故障兜底卡严格停留在目标元素内部首位，不溢出到外层横排容器', () => {
    document.body.innerHTML = `
      <div id="row" style="display:flex">
        <aside id="sidebar">侧栏</aside>
        <main id="main"><div id="chat">对话区</div></main>
      </div>
    `;
    const row = document.getElementById('row')!;
    const main = document.getElementById('main')!;

    runtime = bootstrapStars();
    runtime.engine.mount({
      id: 'consult-prepend',
      ownerId: 'llm',
      anchor: 'workbench.main',
      selector: '#main',
      op: 'insert',
      position: 'prepend',
      trust: 'ephemeral',
      interaction: { fallbackPrompt: '请直接答复' },
      render: { kind: 'iframe', html: '<p>ui</p>', renderTimeoutMs: 0 },
    });

    runtime.engine.reportFault('consult-prepend', 'runtime-error', 'boom');

    // 外层横排容器 #row 只保持 #sidebar 和 #main 两个子项，绝不能把兜底卡插入 #row 挤扁 #main
    expect([...row.children].map((el) => el.id)).toEqual(['sidebar', 'main']);
    const fallbackProxy = main.firstElementChild!;
    expect(fallbackProxy.tagName).toBe('STAR-MOUNT-PROXY');
    expect(fallbackProxy.getAttribute('data-star-role')).toBe('fault');
    expect(fallbackProxy.nextElementSibling?.id).toBe('chat');
  });
});
