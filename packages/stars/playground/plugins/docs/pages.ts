import { renderCodeBlock as codeBlock } from '../../utils/highlight';

export interface DocPageDef {
  id: string;
  group: string;
  num: string;
  title: string;
  summary: string;
  keywords: string;
  action?: {
    label: string;
    kind: 'scenario' | 'source';
    target: string;
  };
  renderBody: () => string;
}

export const DOC_PAGES: readonly DocPageDef[] = [
  {
    id: 'self-hosting',
    group: '入门与架构',
    num: '01',
    title: '本站如何用繁星自举实现',
    summary: '整个繁星门户的导航、三层嵌套 Home、独立分章 Docs 与实时代码台均由繁星自身插件构建。',
    keywords: 'dogfood self-host portal engineId raw nested 嵌套 自举',
    action: { label: '</> 查看门户装配 main.ts', kind: 'source', target: 'main.ts' },
    renderBody: () => `
      <div class="doc-callout">
        你当前正在阅读的这份文档站点本身，就是 <code>stars-docs</code> 插件通过 <code>portalEngine.use()</code>
        挂载在 <code>&lt;star-anchor name="portal.page.docs" engine="portal"&gt;</code> 上的结果；
        而 <strong>Home 页</strong>则由 <strong>3 层共 8 个独立繁星插件递归嵌套</strong>构成，右侧代码台支持直接修改实时热更新左侧画面。
      </div>
      <h3>多引擎物理隔离</h3>
      <p>
        繁星支持通过 <code>engineId</code> 具名注册多个互不干扰的引擎实例：外层门户使用 <code>engine="portal"</code>，
        内嵌的 Playground 使用默认引擎。你可以随时在右侧代码台点击「门户安全模式」，
        验证整站插件被一键旁路并瞬间回退至 <code>index.html</code> 里的 Light DOM 原生兜底内容，绝不白屏。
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
    `,
  },
  {
    id: 'quickstart',
    group: '入门与架构',
    num: '02',
    title: '快速上手与本地命令',
    summary: '零运行时依赖、框架无关；在 packages/stars 目录即可直接启动、测试与构建。',
    keywords: 'quickstart install dev test bootstrapStars 上手 安装 命令',
    action: { label: '▶ 在 Playground 试一试', kind: 'scenario', target: 'insert-popover' },
    renderBody: () => `
      <h3>本地开发命令</h3>
      <p>在 <code>packages/stars</code> 目录可直接执行全套脚本（当前 monorepo 内自动复用前端工具链，未来独立拆仓后自动优先使用本包依赖）：</p>
      ${codeBlock(
        'Terminal — packages/stars',
        `npm run dev        # 启动繁星自举门户（Home / Docs / Playground，默认 15188 端口）
npm test           # 运行全部 Vitest 单元测试
npm run typecheck  # 执行严格 TypeScript 检查
npm run build      # 生产构建静态产物`,
        'bash',
      )}
      <h3>宿主三步接入</h3>
      ${codeBlock(
        'host.ts — 启动引擎、放置锚点、动态挂载',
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

// 3. 动态挂载内容（插件或 LLM 生成界面）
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
    `,
  },
  {
    id: 'anchors-ops',
    group: '入门与架构',
    num: '03',
    title: '锚点与五种界面算子',
    summary: '用原生 <star-anchor> 实现无损接管、优先级回退栈、递归子锚点与五大声明式算子。',
    keywords: 'star-anchor insert replace layer popover style nested 锚点 算子',
    action: { label: '▶ 体验五算子与浮层', kind: 'scenario', target: 'insert-popover' },
    renderBody: () => `
      <p>
        锚点采用开放的点分层级命名（正则 <code>^[a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)+$</code>），
        支持 <code>scope="msg-123"</code> 实例作用域、<code>engine="portal"</code> 具名多引擎隔离，
        以及在插件内部无限递归声明子 <code>&lt;star-anchor&gt;</code>。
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
            <td>整页自举、自定义欢迎页、动态右侧画布</td>
          </tr>
          <tr>
            <td><code>layer</code></td>
            <td>以 <code>position: absolute; inset: 0</code> 贴合锚点背景层（<code>backdrop</code>）或顶层（<code>overlay</code>），可控 <code>pointerEvents</code>。</td>
            <td>氛围流光背景、全窗口悬浮球/引导蒙层</td>
          </tr>
          <tr>
            <td><code>popover</code></td>
            <td>由微件经 <code>window.stars.present({ view })</code> 在顶层 Portal 弹出，自动视口防溢出、点外部/Esc 关闭。</td>
            <td>结构化日报编辑器、行内微件防父容器裁剪</td>
          </tr>
          <tr>
            <td><code>style</code></td>
            <td>规则级防逃逸局部 CSS（强制锚点前缀）；根锚点 <code>app.root</code> 支持白名单分主题 <code>cssTokens</code>。</td>
            <td>输入框毛玻璃、局部主题变量覆写、全站一键换肤</td>
          </tr>
        </tbody>
      </table>
    `,
  },
  {
    id: 'authoring-plugins',
    group: '插件与多框架开发',
    num: '04',
    title: '声明式插件包（defineStarPlugin）',
    summary: '用 defineStarPlugin + engine.use() 一次声明多锚点视图、样式、短名命令与副作用清理。',
    keywords: 'defineStarPlugin engine.use plugin setup hot reload 插件包',
    action: { label: '▶ 体验结构化日报插件包', kind: 'scenario', target: 'define-plugin' },
    renderBody: () => `
      <p>
        零散调用 <code>engine.mount()</code> 适合 LLM 逐条动态投放；开发正式多视图插件时，推荐使用
        <code>defineStarPlugin()</code> + <code>engine.use()</code>：自动注入 <code>ownerId</code>、支持省略挂载 <code>id</code>、
        命令短名自动补全为 <code>&lt;pluginId&gt;.*</code>、安装失败自动事务回滚、同 ID 重复 <code>use()</code> 自动热替换。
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
    `,
  },
  {
    id: 'frameworks',
    group: '插件与多框架开发',
    num: '05',
    title: '使用 React / Vue / 任意框架开发插件',
    summary: '零运行时依赖的多框架适配层：同时支持宿主内嵌 trusted 组件与强隔离 iframe 插件的 Hooks / Composables。',
    keywords: 'react vue svelte solid preact adapter hooks composables 框架 开发插件',
    action: { label: '</> 查看 react.ts 适配器源码', kind: 'source', target: 'adapters/react.ts' },
    renderBody: () => `
      <div class="doc-callout">
        繁星内核本身 <strong>0 框架依赖</strong>，通过结构化依赖注入提供 <code>stars-ui/adapters/react</code>、
        <code>stars-ui/adapters/vue</code> 与通用 <code>createFrameworkAdapter</code>——你的 React 应用不会引入 Vue，Vue 应用也不会引入 React。
      </div>

      <!-- 文档内嵌多框架实时演练卡片 -->
      <star-anchor name="docs.framework.demo" engine="portal">
        <div class="slot-fallback">⚡ 多框架适配演练微件未加载</div>
      </star-anchor>

      <h3>模式 A：用 React 18 / 19 开发插件（宿主内嵌 trusted 组件）</h3>
      <p>
        通过 <code>createReactAdapter({ createElement, createRoot })</code> 将任意 React 组件一行包装成繁星渲染载体：
        自动注入 <code>anchorContext</code> / <code>bridge</code> / <code>mount</code> / <code>onFault</code>，主题或上下文变更自动重渲染，卸载自动调用 <code>root.unmount()</code>。
      </p>
      ${codeBlock(
        'React 宿主内嵌插件 — stars-ui/adapters/react',
        `import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { defineStarPlugin } from 'stars-ui';
import { createReactAdapter, type StarReactProps } from 'stars-ui/adapters/react';

// 1. 一次创建适配器（复用宿主自身的 React，零额外打包体积）
const react = createReactAdapter({ createElement, createRoot });

// 2. 像普通 React 组件一样编写插件视图
function QuickSummaryCard({ anchorContext, bridge, title }: StarReactProps<{ title: string }>) {
  return (
    <div data-theme={anchorContext.theme}>
      <strong>{title}</strong>
      <button onClick={() => bridge.execute('workbench.toggleTheme')}>切换主题</button>
    </div>
  );
}

// 3. 声明为繁星插件并装载
export const summaryPlugin = defineStarPlugin({
  id: 'react-summary',
  trust: 'trusted',
  mounts: [
    {
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      render: react.component(QuickSummaryCard, { title: 'React 繁星卡片' }),
    },
  ],
});

// 宿主 React JSX 中放置锚点（兼容 React 18/19 原生 Custom Element 属性）
// <star-anchor {...react.anchorProps({ name: 'chat.messages', context: { sessionId } })} />`,
        'ts',
      )}

      <h3>模式 B：用 React Hooks 开发强隔离 sandboxed iframe 插件</h3>
      <p>
        第三方或需要断网隔离的 React 插件可打包为单文件 HTML（如 Vite + <code>vite-plugin-singlefile</code> 或 <code>buildBundledIframeSpec</code>），
        在组件内使用 <code>createReactGuestHooks(React)</code> 提供的 <code>useStars</code> / <code>useStarState</code> / <code>useStarCommand</code>：
      </p>
      ${codeBlock(
        'React iframe 沙箱插件 — useStars / useStarState / useStarCommand',
        `import * as React from 'react';
import { createReactGuestHooks } from 'stars-ui/adapters/react';

const { useStars, useStarState, useStarCommand } = createReactGuestHooks(React);

export function BoardPluginApp() {
  const { stars, theme } = useStars();
  const metrics = useStarState<{ tps: number }>('state.session.metrics');
  const [tasks, setTasks] = React.useState<string[]>(['初始化看板']);

  // 自动注册 CommandBus 命令并在卸载时自动注销，始终读取最新闭包
  useStarCommand('board.addTask', (args) => {
    const title = String((args as { title?: string })?.title ?? '新任务');
    setTasks((prev) => [...prev, title]);
    stars?.emit('board.taskAdded', { title });
    return { ok: true };
  });

  return (
    <div data-theme={theme}>
      <div>实时速率：{metrics?.tps ?? '--'} tok/s · 任务数：{tasks.length}</div>
      <button onClick={() => stars?.execute('workbench.toggleTheme')}>切主题</button>
    </div>
  );
}`,
        'ts',
      )}

      <h3>模式 C：用 Vue 3（SFC / Composition API）开发插件</h3>
      <p>
        <code>createVueAdapter</code> 通过 Vue 的 <code>reactive</code> 实现细粒度上下文响应更新；
        沙箱 iframe 内则可使用 <code>createVueGuestComposables</code> 提供的 <code>useStars</code> / <code>useStarState</code> / <code>useStarCommand</code>：
      </p>
      ${codeBlock(
        'Vue 3 宿主内嵌 & 沙箱 Composables — stars-ui/adapters/vue',
        `import { createApp, h, reactive, ref, onMounted, onUnmounted } from 'vue';
import { defineStarPlugin } from 'stars-ui';
import { createVueAdapter, createVueGuestComposables } from 'stars-ui/adapters/vue';
import QuickCard from './QuickCard.vue';

// 1. 宿主内嵌 trusted Vue 插件（上下文变化经 reactive 自动触发组件更新，卸载自动 app.unmount）
const vue = createVueAdapter({ createApp, h, reactive });

export const vueCardPlugin = defineStarPlugin({
  id: 'vue-card',
  trust: 'trusted',
  mounts: [
    {
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      render: vue.component(QuickCard, { badge: 'Vue 3' }),
    },
  ],
});

// 2. 沙箱 iframe 内 Vue 3 <script setup> 使用 Composables
const { useStars, useStarState, useStarCommand } = createVueGuestComposables({
  ref,
  onMounted,
  onUnmounted,
});
// const { stars, theme } = useStars();
// const metrics = useStarState<{ tps: number }>('state.session.metrics');
// useStarCommand('vue-board.ping', () => ({ pong: true }));`,
        'ts',
      )}

      <h3>模式 D：Svelte / Solid / Preact 与打包产物组装</h3>
      <p>
        其他框架只需用 <code>createFrameworkAdapter</code> 写 5 行驱动即可复用同一套声明式体验；
        若需将打包好的框架 JS/CSS 直接装进断网 iframe，调用 <code>buildBundledIframeSpec({ js, css })</code> 即可（自动转义闭合标签）。
      </p>
      ${codeBlock(
        '通用框架驱动 & 单文件 iframe 组装',
        `import { createFrameworkAdapter, buildBundledIframeSpec } from 'stars-ui/adapters';

// 例：Svelte 5 驱动（仅 5 行）
const svelte = createFrameworkAdapter({
  rootAttr: 'data-star-svelte-root',
  mount(container, Component: any, props) {
    const inst = mountSvelte(Component, { target: container, props });
    return { unmount: () => unmountSvelte(inst) };
  },
});

// 例：将 Vite 打包产物快速组装为 sandboxed iframe 渲染规格
const iframeSpec = buildBundledIframeSpec({
  js: bundledPluginJsString,
  css: bundledPluginCssString,
  autoSize: 'height',
});`,
        'ts',
      )}
    `,
  },
  {
    id: 'guest-api',
    group: '插件与多框架开发',
    num: '06',
    title: '沙箱侧 API（window.stars / GuestBridge）',
    summary: '零构建单文件 HTML 与打包型 TypeScript 插件共享完全一致的沙箱交互契约。',
    keywords: 'window.stars createGuestBridge typescript types 沙箱 API',
    action: { label: '</> 查看 docs-plugin.ts', kind: 'source', target: 'docs-plugin.ts' },
    renderBody: () => `
      <p>
        所有经 <code>IframeHost</code> 渲染的页面都会在脚本执行前自动挂载零依赖全局对象 <code>window.stars</code>
        （已在 <code>stars-ui</code> 中声明全局 <code>Window.stars: StarsGuestApi</code> 类型）；
        使用 TypeScript 打包并在 Shadow / Iframe 间复用代码时，调用 <code>createGuestBridge()</code> 即可获得完全一致的 API。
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
      ${codeBlock(
        'TypeScript 打包型插件使用 createGuestBridge',
        `import { createGuestBridge } from 'stars-ui/guest';

const stars = await createGuestBridge();
const stopCmd = stars.handle('board.addTask', (args) => ({ added: true, args }));
await stars.execute('workbench.toggleTheme');
stars.emit('board.taskAdded', { count: 1 });`,
        'ts',
      )}
    `,
  },
  {
    id: 'interop',
    group: '协作、A2UI 与安全容错',
    num: '07',
    title: '跨区协作：CommandBus / EventBus / StateHub',
    summary: '1 对 1 请求-响应双向 RPC、1 对多命名空间广播与按需节流只读状态源分工互补。',
    keywords: 'commandbus eventbus statehub rpc pubsub handle execute emit 跨插件 协作',
    action: { label: '▶ 在 Playground 体验双插件协作', kind: 'scenario', target: 'cross-plugin' },
    renderBody: () => `
      <p>
        繁星明确区分三种通信语义，避免“全塞进事件总线”带来的命令劫持、无返回值与订阅风暴问题：
      </p>
      <ul>
        <li><strong>1 对 1 请求-响应（<code>CommandBus</code>）</strong>：用于“操控另一个地方的功能”。唯一处理者、Promise 返回值与明确错误；插件只能注册 <code>&lt;ownerId&gt;.*</code>，跨 iframe 由私有 <code>MessagePort</code> 透明双向 RPC 路由。</li>
        <li><strong>1 对多广播（<code>EventBus</code>）</strong>：用于“广播事实变化”。发布者强制 <code>&lt;ownerId&gt;.*</code> 防伪造，订阅端支持精确匹配与 <code>&lt;ns&gt;.*</code> 通配。</li>
        <li><strong>按需节流状态源（<code>StateHub</code>）</strong>：面向 <code>state.*</code> 只读指标，无订阅零开销、高频自动节流、不可见自动休眠。</li>
      </ul>
      <!-- 本页独立内嵌的可实时编辑沙箱（在右侧选择 live-sandbox 可直接编辑本卡片！） -->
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
    `,
  },
  {
    id: 'a2ui-consult',
    group: '协作、A2UI 与安全容错',
    num: '08',
    title: 'Generative A2UI 与 LLM 咨询闭环',
    summary: '让大模型直出交互表单并安全回流对话，内置防 onload 自提交与崩溃自动降级原生答复框。',
    keywords: 'a2ui llm ephemeral respond cancel userActivation fallback 咨询 兜底',
    action: { label: '▶ 在 Playground 体验咨询表单', kind: 'scenario', target: 'llm-consult' },
    renderBody: () => `
      <div class="doc-callout warn">
        <strong>安全红线：</strong>凡是 LLM 运行时生成的界面必须声明 <code>trust: 'ephemeral'</code>。
        引擎会强制锁定断网 CSP（<code>connect-src 'none'</code>）、不向全局暴露 <code>window.__STARS_PORT__</code>、
        并物理拦截 <code>commands.*</code> / <code>events.emit</code> / <code>sidecar.*</code> 等高危调用。
      </div>
      <ul>
        <li><strong>防恶意自提交</strong>：探针在用户脚本执行前固化原生 <code>UserActivation.prototype.isActive</code> getter，并在 <code>callRaw</code> 层强制覆写 <code>userActivated</code>，拦截脚本 <code>onload</code> 静默自提交。</li>
        <li><strong>单次幂等锁</strong>：同一咨询挂载项仅允许成功提交或取消一次，提交后默认自动卸载。</li>
        <li><strong>崩溃不断链兜底</strong>：即使 LLM 生成的代码报错、白屏或超时，<code>&lt;star-anchor&gt;</code> 会自动切换为宿主原生答复卡片展示 <code>fallbackPrompt</code>，用户输入回复后照常经 <code>onInteraction</code>（<code>source: 'fallback'</code>）回流对话。</li>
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
  title: '发布配置确认',
  interaction: {
    fallbackPrompt: '请选择部署环境（dev / staging / prod）以及是否启用灰度？',
    submitLabel: '确认并回流对话',
    cancelLabel: '取消',
    requireUserActivation: true,
    autoDismiss: true,
  },
  render: { kind: 'iframe', autoSize: 'height', renderTimeoutMs: 4000, html: llmHtml },
});`,
        'ts',
      )}
    `,
  },
  {
    id: 'css-theme',
    group: '协作、A2UI 与安全容错',
    num: '09',
    title: 'CSS 隔离规则与主题换肤',
    summary: '规则级防逃逸守卫（阻断兄弟组合器泄露与全局动画冲突）及根锚点分主题 cssTokens。',
    keywords: 'css guard keyframes sibling tokens theme dark light 样式 隔离 换肤',
    action: { label: '</> 打开 Home style.css 试改', kind: 'source', target: 'index.html' },
    renderBody: () => `
      <p>
        iframe 与 Shadow DOM 载体本身天然具备浏览器级样式隔离；对于需要轻量微调宿主外观的 <code>op: 'style'</code> 算子，
        <code>css-guard</code> 在注入前执行词法/规则级安全校验：
      </p>
      <ul>
        <li>选择器列表中<strong>每一段</strong>都必须以 <code>[data-star-anchor="&lt;target&gt;"]</code> 开头。</li>
        <li><strong>禁止顶层兄弟组合器</strong>（如 <code>[data-star-anchor="composer.box"] + div</code> 或 <code>~ *</code>），防止样式泄露至同级兄弟模块；锚点后代内部的兄弟组合器（如 <code>[data-star-anchor="composer.box"] .a + .b</code>）安全放行。</li>
        <li><strong><code>@keyframes</code> 强制命名空间</strong>：必须以 <code>star-&lt;sanitizedOwner&gt;-</code> 为前缀，避免全局动画覆盖。</li>
        <li><strong>禁止外部与全局规则</strong>：拦截 <code>@import</code>、<code>@layer</code>、<code>@font-face</code>、外链 <code>url(http/https)</code> 与 <code>expression()</code>。</li>
        <li><strong>分主题换肤</strong>：仅允许在根锚点 <code>app.root</code> 声明白名单内的 <code>cssTokens: { common, light, dark }</code>，变更时自动同步所有在线 iframe 的 <code>--host-*</code> 变量，卸载即原子回滚。</li>
      </ul>
      ${codeBlock(
        '合法局部样式与分主题换肤示例',
        `[data-star-anchor="composer.box"] .composer-card {
  border-color: rgba(99, 102, 241, 0.55);
  animation: star-demo-plugin-glow 2s ease-in-out infinite alternate;
}

@keyframes star-demo-plugin-glow {
  from { box-shadow: 0 0 0 2px rgba(99, 102, 241, 0.12); }
  to { box-shadow: 0 0 0 4px rgba(99, 102, 241, 0.28); }
}`,
        'css',
      )}
    `,
  },
  {
    id: 'resilience-api',
    group: '协作、A2UI 与安全容错',
    num: '10',
    title: '容错熔断、安全模式与 inspect()',
    summary: '三层安全网保证任何插件异常都可秒级回退、熔断止损或一键进入安全模式逃生。',
    keywords: 'fault circuit breaker safe mode protectedAnchors inspect 容错 熔断 安全模式',
    action: { label: '</> 查看 portal.inspect() 实时快照', kind: 'source', target: 'inspect' },
    renderBody: () => `
      <p>
        繁星内置故障熔断器、受保护锚点安全区（<code>protectedAnchors</code>）、全局安全模式（<code>setSafeMode</code>）
        以及结构化诊断接口 <code>engine.inspect()</code>，让你在开发调试与生产应急时随时掌握全盘运行态。
      </p>
      ${codeBlock(
        '调试与应急控制常用 API',
        `// 1. 获取结构化运行态快照（在线锚点、插件包、挂载、命令、StateHub、故障历史）
const snapshot = engine.inspect();

// 2. 一键安全模式（旁路全部插件视图、样式、事件与插件命令；宿主命令不受影响）
engine.setSafeMode(true);

// 3. 重试单个已降级/熔断的挂载项
engine.retryMount('llm.surface.canvas');

// 4. 按归属者原子回收全部视图、样式、浮层、命令与 setup 副作用
engine.disposeOwner('demo-plugin');`,
        'ts',
      )}
    `,
  },
  {
    id: 'remote-plugins',
    group: '协作、A2UI 与安全容错',
    num: '11',
    title: '加载在线插件（方案 1 + 方案 2）',
    summary: '安全支持两种在线分发模式：离线 srcDoc 拉取校验缓存（主力推荐）与显式放行的托管 iframe src 直连。',
    keywords: 'remote online plugin star.json sri sha256 cache iframe src url 在线插件 远程',
    action: { label: '▶ 在 Playground 演练在线加载', kind: 'scenario', target: 'remote-plugin' },
    renderBody: () => `
      <div class="doc-callout">
        繁星刻意<strong>排除了主线程 <code>import(url)</code></strong>（风险过高），只提供两条安全边界清晰的在线加载路径：
        <strong>方案 1（推荐）</strong>先拉取校验缓存再离线 <code>srcDoc</code> 运行；<strong>方案 2</strong>按宿主白名单显式放行托管 <code>iframe src</code> 握手通信。
      </div>

      <h3>方案 1（主力推荐）：远程 star.json → SHA-256 校验 → 缓存 → 离线断网运行</h3>
      <p>
        联网仅发生在安装/拉取阶段；所有 HTML / 框架打包 JS+CSS / 局部样式均在拉取后校验 <code>sha256-...</code> 完整性并锁定为
        <code>trust: 'sandboxed'</code>，运行期依然锁死断网 CSP（<code>connect-src 'none'</code>）。
      </p>
      ${codeBlock(
        '使用 loadRemotePlugin 加载在线清单（stars-ui/remote）',
        `import { loadRemotePlugin, LocalStorageRemoteCache } from 'stars-ui/remote';

const loaded = await loadRemotePlugin('https://cdn.example.com/pomodoro/star.json', {
  allowedOrigins: ['https://cdn.example.com'],
  requireIntegrity: true,                   // 强制每个资源带 sha256-... SRI 校验防篡改
  cache: new LocalStorageRemoteCache(),     // 命中缓存支持离线秒开
  // fetcher: rustProxyFetcher,             // 桌面端可注入 Rust/Tauri 代理彻底绕过 CORS
  onBeforeInstall: async (manifest) => {
    return window.confirm(\`确认安装在线插件「\${manifest.name}@\${manifest.version}」？\`);
  },
});

engine.use(loaded.plugin);`,
        'ts',
      )}

      <h3>方案 2（按需补充）：直连托管站点（iframe src + 严格 Origin 握手）</h3>
      <p>
        面向必须持续联网的在线 SaaS / 云端面板，宿主必须在 <code>bootstrapStars</code> 中显式开启 <code>remoteIframePolicy</code>
        并配置 <code>allowedOrigins</code>；<code>ephemeral</code>（LLM A2UI）绝对禁止使用该模式。
        跨域时宿主严格核验 <code>ev.origin === expectedOrigin</code> 后才下发私有 <code>MessagePort</code>；同源时强制剥离 <code>allow-same-origin</code> 防止穿透宿主 DOM。
      </p>
      ${codeBlock(
        '宿主显式开启方案 2 白名单并挂载托管站点',
        `const { engine } = bootstrapStars({
  remoteIframePolicy: {
    enabled: true,
    allowedOrigins: ['https://board.example.com'],
    defaultRenderTimeoutMs: 8000, // 远端超时未完成 plugin_host_ready 握手自动回退
  },
});

engine.mount({
  id: 'saas.whiteboard',
  ownerId: 'saas-board',
  anchor: 'workbench.dock.right',
  op: 'replace',
  trust: 'sandboxed',
  render: {
    kind: 'iframe',
    url: 'https://board.example.com/embed',
    autoSize: 'none',
  },
});`,
        'ts',
      )}
    `,
  },
];
