import { defineStarPlugin, type StarPlugin, type StarsEngine } from '@stars';
import { bindCopyButtons, escapeHtml as esc, renderCodeBlock as codeBlock } from '../utils/highlight';
import { attachPortalStyles } from '../utils/portal-styles';
import type { LiveEditablePluginSpec } from './home/nested-plugins';
import type { PlaygroundScenarioId } from './nav-plugin';

export const DOCS_LIVE_SANDBOX_HTML = `<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: system-ui, -apple-system, sans-serif;
    color: hsl(var(--host-foreground, 222 47% 11%)); font-size: 12px;
  }
  .box {
    border: 1px solid rgba(99, 102, 241, 0.4); border-radius: 10px;
    padding: 10px 12px; background: rgba(99, 102, 241, 0.06);
  }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .btns { display: flex; gap: 6px; flex-wrap: wrap; }
  button {
    padding: 5px 10px; border-radius: 7px; cursor: pointer; font-size: 11.5px; font-weight: 500;
    border: 1px solid rgba(99, 102, 241, 0.45); background: rgba(99, 102, 241, 0.14); color: inherit;
  }
  button:hover { background: rgba(99, 102, 241, 0.24); }
  pre {
    margin: 8px 0 0; padding: 7px 9px; border-radius: 7px; font-size: 11px;
    background: rgba(15, 23, 42, 0.08); white-space: pre-wrap; word-break: break-all;
  }
</style>
<div class="box">
  <div class="row">
    <strong>🧪 文档内嵌实时沙箱（断网 iframe → MessagePort → portalEngine.commands）</strong>
    <div class="btns">
      <button id="b-list">枚举门户命令</button>
      <button id="b-theme">切换整站主题</button>
      <button id="b-edit">✏️ 编辑本沙箱</button>
    </div>
  </div>
  <pre id="out">点击上方按钮，从这个隔离 iframe 内直接调用门户 CommandBus…</pre>
</div>
<script>
  const out = document.getElementById('out');
  document.getElementById('b-list').onclick = async () => {
    const list = await window.stars.listCommands();
    out.textContent = '当前门户在线命令 (' + list.length + '):\\n' + list.map(c => '• ' + c.id + ' ← ' + c.ownerId).join('\\n');
    window.stars.reportSize();
  };
  document.getElementById('b-theme').onclick = async () => {
    const res = await window.stars.execute('portal.toggleTheme');
    out.textContent = '✅ 调用 portal.toggleTheme 返回: ' + JSON.stringify(res);
    window.stars.reportSize();
  };
  document.getElementById('b-edit').onclick = async () => {
    await window.stars.execute('portal.toggleSource', { file: 'docs-live-sandbox', forceOpen: true });
    out.textContent = '✅ 已在右侧打开本沙箱的实时编辑器，修改代码可立即热更新本卡片！';
    window.stars.reportSize();
  };
</script>`;

/** 构建嵌在 Docs 第 5 章的独立 L2 实时可编辑沙箱插件。 */
export function createDocsLiveSandboxBundle(portalEngine: StarsEngine): {
  plugin: StarPlugin;
  editable: LiveEditablePluginSpec;
} {
  let currentHtml = DOCS_LIVE_SANDBOX_HTML;
  const build = (html: string): StarPlugin =>
    defineStarPlugin({
      id: 'docs-live-sandbox',
      name: 'Docs 第 5 章内嵌沙箱插件',
      trust: 'sandboxed',
      mounts: [
        {
          id: 'docs-live-sandbox.main',
          anchor: 'docs.live.sandbox',
          op: 'replace',
          title: '文档内嵌 CommandBus 实时沙箱',
          render: { kind: 'iframe', autoSize: 'height', minHeight: 88, html },
        },
      ],
    });

  return {
    plugin: build(DOCS_LIVE_SANDBOX_HTML),
    editable: {
      id: 'docs-live-sandbox',
      label: 'live-sandbox',
      level: 'L2 · 文档内嵌 Iframe',
      pluginId: 'docs-live-sandbox',
      anchor: 'docs.live.sandbox',
      description: '直接嵌在 Docs 第 5 章里的实时断网 iframe 沙箱，改完代码即刻热更新文档正文中的演练卡片',
      lang: 'html',
      defaultCode: DOCS_LIVE_SANDBOX_HTML,
      applyCode(code: string) {
        currentHtml = code;
        portalEngine.use(build(code));
      },
      setEnabled(enabled: boolean) {
        if (enabled) portalEngine.use(build(currentHtml));
        else portalEngine.unuse('docs-live-sandbox');
      },
      isEnabled: () => portalEngine.listPlugins().some((p) => p.id === 'docs-live-sandbox'),
    },
  };
}

interface DocSectionMeta {
  id: string;
  title: string;
  keywords: string;
}

const DOC_SECTIONS: DocSectionMeta[] = [
  { id: 'self-hosting', title: '0. 本站如何用繁星自举实现', keywords: 'dogfood self-host portal engineId raw' },
  { id: 'quickstart', title: '1. 快速上手与本地命令', keywords: 'quickstart install dev test bootstrapStars' },
  { id: 'anchors-ops', title: '2. 锚点与五种界面算子', keywords: 'star-anchor insert replace layer popover style nested' },
  { id: 'authoring-plugins', title: '3. 编写插件（defineStarPlugin）', keywords: 'defineStarPlugin engine.use plugin setup hot reload' },
  { id: 'guest-api', title: '4. 沙箱侧 API（window.stars / GuestBridge）', keywords: 'window.stars createGuestBridge typescript types' },
  { id: 'interop', title: '5. 跨区协作：CommandBus / EventBus / StateHub', keywords: 'commandbus eventbus statehub rpc pubsub handle execute emit' },
  { id: 'a2ui-consult', title: '6. Generative A2UI 与咨询闭环', keywords: 'a2ui llm ephemeral respond cancel userActivation fallback' },
  { id: 'css-theme', title: '7. CSS 隔离规则与主题换肤', keywords: 'css guard keyframes sibling tokens theme dark light' },
  { id: 'resilience-api', title: '8. 容错熔断、安全模式与 inspect', keywords: 'fault circuit breaker safe mode protectedAnchors inspect' },
];

/**
 * 繁星开发文档（Docs）自举插件：
 * - 以 `op: 'replace'` 接管 `<star-anchor name="portal.page.docs" engine="portal">`；
 * - 注册命令 `stars-docs.scrollTo` 供导航/Hash 路由精准定位章节；
 * - 在文档正文内递归声明 `<star-anchor name="docs.live.sandbox" engine="portal">`，
 *   直接把一个可交互的 `sandboxed` iframe 沙箱演练卡嵌在文档中！
 */
export function createDocsPlugin(): StarPlugin {
  let scrollToSectionFn: ((sectionId: string) => void) | null = null;

  return defineStarPlugin({
    id: 'stars-docs',
    name: '繁星开发文档自举插件',
    version: '1.0.0',
    trust: 'trusted',
    commands: {
      scrollTo: {
        title: '定位到指定文档章节',
        handler(args) {
          const section =
            args && typeof args === 'object' && 'section' in args
              ? String((args as { section?: unknown }).section ?? '')
              : String(args ?? '');
          if (section && scrollToSectionFn) {
            scrollToSectionFn(section);
          }
          return { ok: true, section };
        },
      },
    },
    mounts: [
      {
        id: 'stars-docs.page',
        anchor: 'portal.page.docs',
        op: 'replace',
        priority: 20,
        title: '繁星开发文档',
        render: {
          kind: 'element',
          render({ anchorElement, bridge }) {
            attachPortalStyles(anchorElement);
            const wrapper = document.createElement('div');
            wrapper.className = 'docs-layout';

            const tocHtml = DOC_SECTIONS.map(
              (s, idx) =>
                `<button type="button" class="docs-toc-btn" data-toc-id="${s.id}" data-keywords="${esc(s.keywords)}" data-active="${idx === 0}">${esc(s.title)}</button>`,
            ).join('');

            wrapper.innerHTML = `
              <aside class="docs-sidebar">
                <input type="search" class="docs-search" id="docs-search-input" placeholder="筛选文档章节（如 CommandBus / CSS）…" />
                <nav class="docs-toc" id="docs-toc">${tocHtml}</nav>
              </aside>

              <article class="docs-content" id="docs-scroll-root">
                <div class="docs-inner">

                  <!-- 0. 本站自举原理 -->
                  <section class="doc-section" id="doc-self-hosting">
                    <h2>
                      <span>0. 本站如何用繁星自举实现（Dogfooding）</span>
                      <button type="button" class="btn" data-doc-source="docs-plugin.ts">&lt;/&gt; 查看本页真实源码</button>
                    </h2>
                    <div class="doc-callout">
                      你当前正在阅读的这份文档页面由 <code>stars-docs</code> 插件挂载在 <code>portal.page.docs</code>；
                      而 <strong>Home 首页</strong>更是由 <strong>3 层共 8 个独立繁星插件递归嵌套</strong>构成（<code>home-layout</code> L1 骨架 → <code>home-banner / hero / features / arch / scenarios / style</code> L2 区块 → <code>home-hero-badge</code> L3 内嵌沙箱），
                      并可在右侧实时代码台直接修改源码实时改变左侧画面！
                    </div>
                    <p>
                      借助具名多引擎能力（<code>engineId: 'portal'</code>），外层说明站点的 <code>portalEngine</code>
                      与 Playground 内部实验用的默认引擎完全物理隔离——你可以随时在源码面板点击「门户安全模式」，
                      亲眼验证整站插件被一键旁路并瞬间回退至 <code>index.html</code> 的 Light DOM 兜底内容。
                    </p>
                    ${codeBlock(
                      'index.html — 极简原生 <star-anchor> 壳与 Light DOM 兜底',
                      `<star-anchor name="portal.nav.tabs" engine="portal" inline>
  <!-- 安全模式或脚本故障时的零 JS 原生兜底导航 -->
  <a href="#home">Home</a> · <a href="#docs">Docs</a> · <a href="#playground">Playground</a>
</star-anchor>

<star-anchor name="portal.page.docs" engine="portal">
  <div>文档插件未加载或安全模式已开启，正在展示宿主兜底视图。</div>
</star-anchor>`,
                      'html',
                    )}
                  </section>

                  <!-- 1. 快速上手 -->
                  <section class="doc-section" id="doc-quickstart">
                    <h2>
                      <span>1. 快速上手与本地命令</span>
                      <button type="button" class="btn" data-doc-scenario="insert-popover">▶ 在 Playground 试一试</button>
                    </h2>
                    <p>
                      繁星（Stars）是一个零运行时依赖、框架无关的纯前端引擎。在 <code>packages/stars</code> 目录即可直接运行开发服务器、单测与类型检查：
                    </p>
                    ${codeBlock(
                      '本地开发命令（在 packages/stars 目录执行）',
                      `npm run dev        # 启动繁星自举门户（Home / Docs / Playground，默认 15188 端口）
npm test           # 运行全部 Vitest 单元测试
npm run typecheck  # 执行严格 TypeScript 检查
npm run build      # 生产构建静态产物`,
                      'bash',
                    )}
                    <h3>宿主三步接入</h3>
                    ${codeBlock(
                      'host.ts — 启动引擎并放置原生 <star-anchor>',
                      `import { bootstrapStars } from 'stars-ui';

// 1. 一站式初始化引擎、顶层 PopoverHost 并注册原生 <star-anchor>
const runtime = bootstrapStars({
  protectedAnchors: ['security.guard', 'settings.plugins'],
  circuitBreakerThreshold: 3,
  onInteraction: (ev) => {
    console.log('收到用户咨询回流:', ev.source, ev.status, ev.data);
  },
  onFault: (fault) => console.warn('组件降级:', fault),
});

// 2. 在 React / Vue / 原生 HTML 任意位置声明锚点
// <star-anchor name="chat.empty">
//   <div>宿主默认欢迎页（插件崩溃或开启安全模式瞬间恢复）</div>
// </star-anchor>

// 3. 动态挂载内容（任意插件或 LLM 生成界面）
runtime.engine.mount({
  id: 'hello.banner',
  ownerId: 'demo',
  anchor: 'chat.empty',
  op: 'insert',
  position: 'before',
  render: { kind: 'iframe', autoSize: 'height', html: '<div>✦ Hello Stars</div>' },
});`,
                      'ts',
                    )}
                  </section>

                  <!-- 2. 锚点与五种算子 -->
                  <section class="doc-section" id="doc-anchors-ops">
                    <h2>
                      <span>2. 锚点 &lt;star-anchor&gt; 与五种界面算子</span>
                      <button type="button" class="btn" data-doc-scenario="insert-popover">▶ 体验五算子与浮层</button>
                    </h2>
                    <p>
                      锚点命名采用开放的点分层级格式（正则 <code>^[a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)+$</code>），
                      支持 <code>scope="msg-123"</code> 实例作用域、<code>engine="portal"</code> 具名多引擎隔离，以及在插件内部递归声明子 <code>&lt;star-anchor&gt;</code>。
                    </p>
                    <table class="doc-table">
                      <thead>
                        <tr>
                          <th>算子 <code>op</code></th>
                          <th>行为说明</th>
                          <th>典型用途</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr>
                          <td><code>insert</code></td>
                          <td>按 <code>position</code>（<code>before</code> / <code>after</code> / <code>prepend</code> / <code>append</code>）与 <code>order</code> 排序插入，iframe 支持 <code>ResizeObserver</code> 自适应尺寸。</td>
                          <td>顶栏微件、输入栏快捷按钮、消息卡片操作项</td>
                        </tr>
                        <tr>
                          <td><code>replace</code></td>
                          <td>维护按 <code>priority</code> 降序的回退栈；仅隐藏默认 <code>&lt;slot&gt;</code>，宿主 DOM 毫发无损，栈顶崩溃/卸载瞬时恢复下一层。</td>
                          <td>整页插件自举、自定义欢迎页、动态右侧画布</td>
                        </tr>
                        <tr>
                          <td><code>layer</code></td>
                          <td>以 <code>position: absolute; inset: 0</code> 贴合锚点背景层（<code>backdrop</code>）或顶层（<code>overlay</code>），可控 <code>pointerEvents</code>。</td>
                          <td>动态氛围背景、流光边框、全窗口悬浮球/引导蒙层</td>
                        </tr>
                        <tr>
                          <td><code>popover</code></td>
                          <td>由微件通过 <code>window.stars.present({ view })</code> 在顶层 Portal 弹出，自动视口防溢出、点外部/Esc 关闭。</td>
                          <td>结构化日报编辑器、行内下拉切换器防裁剪</td>
                        </tr>
                        <tr>
                          <td><code>style</code></td>
                          <td>规则级防逃逸局部 CSS（强制锚点前缀）；根锚点 <code>app.root</code> 支持白名单分主题 <code>cssTokens</code>。</td>
                          <td>输入框毛玻璃/高亮、全局深浅色一键换肤</td>
                        </tr>
                      </tbody>
                    </table>
                  </section>

                  <!-- 3. 声明式插件包 -->
                  <section class="doc-section" id="doc-authoring-plugins">
                    <h2>
                      <span>3. 编写插件：defineStarPlugin 与 engine.use()</span>
                      <button type="button" class="btn" data-doc-scenario="define-plugin">▶ 在 Playground 体验日报插件包</button>
                    </h2>
                    <p>
                      编写多视图插件时，推荐使用 <code>defineStarPlugin()</code> + <code>engine.use()</code>：
                      自动注入 <code>ownerId</code>、支持省略挂载 <code>id</code>、命令短名自动补全为 <code>&lt;pluginId&gt;.*</code>、
                      安装失败自动事务回滚、同 ID 重复 <code>use()</code> 自动热替换。
                    </p>
                    ${codeBlock(
                      'plugins/quick-note.ts',
                      `import { defineStarPlugin } from 'stars-ui';

export const quickNotePlugin = defineStarPlugin({
  id: 'quick-note',
  name: '快捷便签插件',
  version: '1.0.0',
  trust: 'sandboxed',
  mounts: [
    {
      anchor: 'app.titlebar.right',
      op: 'insert',
      position: 'append',
      render: {
        kind: 'iframe',
        autoSize: 'both',
        html: \`<button onclick="window.stars.execute('quick-note.insertTemplate')">📋 日报助手</button>\`,
      },
    },
    {
      anchor: 'composer.box',
      op: 'style',
      css: \`[data-star-anchor="composer.box"] .composer-card { border-style: dashed; }\`,
    },
  ],
  commands: {
    // 短名自动补全为 quick-note.insertTemplate
    insertTemplate: {
      title: '向输入框填入结构化日报',
      handler: async (_args, caller) => ({ ok: true, caller: caller.ownerId }),
    },
  },
  setup(ctx) {
    const stop = ctx.on('board.taskAdded', (raw) => console.log('新任务:', raw));
    return () => stop();
  },
});

const uninstall = engine.use(quickNotePlugin);`,
                      'ts',
                    )}
                  </section>

                  <!-- 4. 沙箱侧 API -->
                  <section class="doc-section" id="doc-guest-api">
                    <h2><span>4. 沙箱侧 API：window.stars 与 createGuestBridge()</span></h2>
                    <p>
                      所有 <code>IframeHost</code> 页面都会由前置探针挂载零依赖全局对象 <code>window.stars</code>（已内置完整 <code>StarsGuestApi</code> 类型）；
                      打包型 TS 插件可通过 <code>createGuestBridge()</code> 在 Shadow / Iframe 间复用完全一致的 API。
                    </p>
                    <table class="doc-table">
                      <thead>
                        <tr>
                          <th>方法</th>
                          <th>说明</th>
                          <th><code>ephemeral</code> 可用？</th>
                        </tr>
                      </thead>
                      <tbody>
                        <tr><td><code>respond(data)</code> / <code>cancel(reason?)</code></td><td>提交或取消 LLM 交互式咨询结果（自动采集原生 <code>userActivation</code>）</td><td>✅ 允许（带手势与幂等校验）</td></tr>
                        <tr><td><code>attachContext(ctx)</code> / <code>insertText(text)</code></td><td>向宿主输入框挂载可移除上下文胶囊或插入草稿文本</td><td>✅ 允许</td></tr>
                        <tr><td><code>present(opts)</code> / <code>dismiss()</code></td><td>弹出顶层 Portal 浮层或关闭当前挂载项</td><td>✅ 允许</td></tr>
                        <tr><td><code>handle(cmdId, fn, meta?)</code></td><td>向 CommandBus 注册本模块命令（强制 <code>&lt;ownerId&gt;.*</code> 前缀）</td><td>❌ 硬拦截</td></tr>
                        <tr><td><code>execute(cmdId, args?)</code> / <code>listCommands()</code></td><td>调用宿主或其他插件命令、发现当前可用命令列表</td><td>❌ 硬拦截</td></tr>
                        <tr><td><code>emit(channel, payload?)</code></td><td>经 EventBus 发布 1 对多命名空间广播（强制 <code>&lt;ownerId&gt;.*</code>）</td><td>❌ 硬拦截</td></tr>
                        <tr><td><code>on(channel, handler)</code></td><td>订阅 <code>state.*</code> 只读快照或 <code>EventBus</code> 事件（支持 <code>ns.*</code> 通配）</td><td>仅白名单（默认 <code>state.workbench</code>）</td></tr>
                        <tr><td><code>getContext()</code> / <code>onContextChange(cb)</code></td><td>读取与监听宿主主题、设计 Token 与锚点上下文变化</td><td>✅ 允许</td></tr>
                      </tbody>
                    </table>
                  </section>

                  <!-- 5. 跨区协作（内嵌真实可点击沙箱演练卡！） -->
                  <section class="doc-section" id="doc-interop">
                    <h2>
                      <span>5. 跨区协作：CommandBus、EventBus 与 StateHub</span>
                      <button type="button" class="btn" data-doc-scenario="cross-plugin">▶ 在 Playground 体验双插件协作</button>
                    </h2>
                    <p>
                      繁星明确区分 <strong>1 对 1 请求-响应（<code>CommandBus</code>）</strong>、<strong>1 对多广播（<code>EventBus</code>）</strong>
                      与 <strong>按需节流状态源（<code>StateHub</code>）</strong>。下方就是直接嵌在本文档里的真实断网 iframe 沙箱卡片，点击按钮即可直接调用门户 <code>CommandBus</code>：
                    </p>
                    <!-- 文档内嵌递归锚点：由独立插件 docs-live-sandbox 向其注入 sandboxed iframe -->
                    <star-anchor name="docs.live.sandbox" engine="portal">
                      <div class="slot-fallback">🧪 <code>docs-live-sandbox</code> 内嵌沙箱插件已停用或异常，当前显示文档兜底槽。</div>
                    </star-anchor>
                    ${codeBlock(
                      '跨 iframe 命令注册与调用示意',
                      `// 插件 A（ownerId: "board"）在消息区 iframe 内暴露能力并广播事件：
window.stars.handle('board.addTask', (args, caller) => {
  addRow(args.title);
  window.stars.emit('board.taskAdded', { count: rows.length });
  return { ok: true, count: rows.length };
});

// 插件 B（ownerId: "macro"）在顶栏 iframe 内操控宿主与插件 A：
await window.stars.execute('workbench.toggleTheme');
const res = await window.stars.execute('board.addTask', { title: '发布前检查' });
window.stars.on('board.*', (raw) => console.log('看板广播:', raw));`,
                      'ts',
                    )}
                  </section>

                  <!-- 6. Generative A2UI 与咨询闭环 -->
                  <section class="doc-section" id="doc-a2ui-consult">
                    <h2>
                      <span>6. Generative A2UI 与 LLM 咨询反馈闭环</span>
                      <button type="button" class="btn" data-doc-scenario="llm-consult">▶ 体验咨询表单</button>
                    </h2>
                    <div class="doc-callout warn">
                      <strong>安全红线：</strong>凡是 LLM 运行时生成的界面必须声明 <code>trust: 'ephemeral'</code>。
                      引擎会强制锁定断网 CSP（<code>connect-src 'none'</code>）、不向全局暴露 <code>window.__STARS_PORT__</code>、
                      拦截所有 <code>commands.*</code> / <code>events.emit</code> / <code>sidecar.*</code> 调用。
                    </div>
                    <ul>
                      <li><strong>防恶意自提交</strong>：探针预先捕获原生 <code>UserActivation.prototype.isActive</code> getter，并在 <code>callRaw</code> 层强制覆写 <code>userActivated</code>，拦截脚本 <code>onload</code> 静默自提交。</li>
                      <li><strong>单次幂等锁</strong>：同一咨询挂载项仅允许成功提交或取消一次，默认自动卸载。</li>
                      <li><strong>崩溃不断链兜底</strong>：组件脚本报错、白屏或超时时，<code>&lt;star-anchor&gt;</code> 自动降级为宿主原生答复卡片展示 <code>fallbackPrompt</code>，提交结果以 <code>source: 'fallback'</code> 回流。</li>
                    </ul>
                    ${codeBlock(
                      '挂载 LLM 咨询式交互组件',
                      `engine.mount({
  id: 'llm.consult.deploy',
  ownerId: 'llm-session-1',
  anchor: 'chat.messages',
  op: 'insert',
  position: 'append',
  trust: 'ephemeral',
  interaction: {
    fallbackPrompt: '请选择部署环境（dev / staging / prod）以及是否启用灰度？',
    requireUserActivation: true,
    autoDismiss: true,
  },
  render: { kind: 'iframe', autoSize: 'height', renderTimeoutMs: 4000, html: llmHtml },
});`,
                      'ts',
                    )}
                  </section>

                  <!-- 7. CSS 隔离与换肤 -->
                  <section class="doc-section" id="doc-css-theme">
                    <h2><span>7. CSS 隔离规则与主题变量</span></h2>
                    <ul>
                      <li>选择器列表中<strong>每一段</strong>都必须以 <code>[data-star-anchor="&lt;target&gt;"]</code> 开头。</li>
                      <li><strong>禁止顶层兄弟组合器</strong>（<code>+</code> / <code>~</code>），防止样式泄露至同级兄弟模块；锚点后代内部的兄弟组合器安全放行。</li>
                      <li><strong><code>@keyframes</code> 强制命名空间</strong>：必须以 <code>star-&lt;sanitizedOwner&gt;-</code> 为前缀；禁止 <code>@import</code>、<code>@layer</code>、<code>@font-face</code>、外链 <code>url()</code> 与 <code>expression()</code>。</li>
                      <li><strong>分主题换肤</strong>：仅允许在根锚点声明白名单内的 <code>cssTokens: { common, light, dark }</code>，变更时自动同步所有在线 iframe。</li>
                    </ul>
                  </section>

                  <!-- 8. 容错与诊断 API -->
                  <section class="doc-section" id="doc-resilience-api">
                    <h2>
                      <span>8. 容错熔断、安全模式与 engine.inspect()</span>
                      <button type="button" class="btn" data-doc-source="inspect">▶ 查看本站 inspect() 实时快照</button>
                    </h2>
                    ${codeBlock(
                      '调试与应急控制常用 API',
                      `// 1. 获取结构化运行态快照
const snapshot = engine.inspect();

// 2. 一键安全模式（旁路全部插件视图、样式、事件与插件命令）
engine.setSafeMode(true);

// 3. 重试单个已降级/熔断的挂载项
engine.retryMount('llm.surface.canvas');

// 4. 按归属者原子回收全部视图、样式、浮层、命令与 setup 副作用
engine.disposeOwner('demo-plugin');`,
                      'ts',
                    )}
                  </section>

                </div>
              </article>
            `;

            bindCopyButtons(wrapper);

            const scrollRoot = wrapper.querySelector('#docs-scroll-root') as HTMLElement;
            const searchInput = wrapper.querySelector('#docs-search-input') as HTMLInputElement;
            const tocButtons = [...wrapper.querySelectorAll<HTMLButtonElement>('.docs-toc-btn')];

            const setActiveToc = (sectionId: string) => {
              tocButtons.forEach((btn) => {
                btn.setAttribute('data-active', String(btn.dataset.tocId === sectionId));
              });
            };

            const scrollToSection = (sectionId: string) => {
              const target = wrapper.querySelector(`#doc-${sectionId}`);
              if (target) {
                target.scrollIntoView({ behavior: 'smooth', block: 'start' });
                setActiveToc(sectionId);
              }
            };
            scrollToSectionFn = scrollToSection;

            tocButtons.forEach((btn) => {
              btn.addEventListener('click', () => {
                const id = btn.dataset.tocId;
                if (id) scrollToSection(id);
              });
            });

            searchInput.addEventListener('input', () => {
              const q = searchInput.value.trim().toLowerCase();
              tocButtons.forEach((btn) => {
                const hay = `${btn.textContent ?? ''} ${btn.dataset.keywords ?? ''}`.toLowerCase();
                btn.hidden = Boolean(q) && !hay.includes(q);
              });
            });

            scrollRoot.addEventListener('scroll', () => {
              const top = scrollRoot.scrollTop + 40;
              let current = DOC_SECTIONS[0].id;
              for (const sec of DOC_SECTIONS) {
                const el = wrapper.querySelector(`#doc-${sec.id}`) as HTMLElement | null;
                if (el && el.offsetTop <= top) current = sec.id;
              }
              setActiveToc(current);
            });

            wrapper.querySelectorAll<HTMLElement>('[data-doc-scenario]').forEach((el) => {
              el.addEventListener('click', () => {
                const scenario = el.getAttribute('data-doc-scenario') as PlaygroundScenarioId;
                void bridge.execute('portal.runScenario', { scenario });
              });
            });

            wrapper.querySelectorAll<HTMLElement>('[data-doc-source]').forEach((el) => {
              el.addEventListener('click', () => {
                const file = el.getAttribute('data-doc-source') || 'docs-plugin.ts';
                void bridge.execute('portal.toggleSource', { file, forceOpen: true });
              });
            });

            return {
              element: wrapper,
              cleanup() {
                scrollToSectionFn = null;
              },
            };
          },
        },
      },
    ],
  });
}
