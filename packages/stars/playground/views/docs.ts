import { bindCopyButtons, escapeHtml as esc, renderCodeBlock as codeBlock } from '../utils/highlight';
import type { PlaygroundScenarioId } from './home';

export interface DocsViewOptions {
  onRunScenario: (scenario: PlaygroundScenarioId) => void;
}

interface DocSectionMeta {
  id: string;
  title: string;
  keywords: string;
}

const DOC_SECTIONS: DocSectionMeta[] = [
  { id: 'quickstart', title: '1. 快速上手与本地命令', keywords: 'quickstart install dev test bootstrapStars' },
  { id: 'anchors-ops', title: '2. 锚点与五种界面算子', keywords: 'star-anchor insert replace layer popover style nested' },
  { id: 'authoring-plugins', title: '3. 编写插件（defineStarPlugin）', keywords: 'defineStarPlugin engine.use plugin setup hot reload' },
  { id: 'guest-api', title: '4. 沙箱侧 API（window.stars / GuestBridge）', keywords: 'window.stars createGuestBridge typescript types' },
  { id: 'interop', title: '5. 跨区协作：CommandBus / EventBus / StateHub', keywords: 'commandbus eventbus statehub rpc pubsub handle execute emit' },
  { id: 'a2ui-consult', title: '6. Generative A2UI 与咨询闭环', keywords: 'a2ui llm ephemeral respond cancel userActivation fallback' },
  { id: 'css-theme', title: '7. CSS 隔离规则与主题换肤', keywords: 'css guard keyframes sibling tokens theme dark light' },
  { id: 'resilience-api', title: '8. 容错熔断、安全模式与 inspect', keywords: 'fault circuit breaker safe mode protectedAnchors inspect' },
];

export interface DocsViewController {
  scrollToSection(sectionId: string): void;
}

export function renderDocsView(container: HTMLElement, options: DocsViewOptions): DocsViewController {
  const tocHtml = DOC_SECTIONS.map(
    (s, idx) =>
      `<button type="button" class="docs-toc-btn" data-toc-id="${s.id}" data-keywords="${esc(s.keywords)}" data-active="${idx === 0}">${esc(s.title)}</button>`,
  ).join('');

  container.innerHTML = `
    <div class="docs-layout">
      <aside class="docs-sidebar">
        <input type="search" class="docs-search" id="docs-search-input" placeholder="筛选文档章节（如 CommandBus / CSS）…" />
        <nav class="docs-toc" id="docs-toc">${tocHtml}</nav>
      </aside>

      <article class="docs-content" id="docs-scroll-root">
        <div class="docs-inner">

          <!-- 1. 快速上手 -->
          <section class="doc-section" id="doc-quickstart">
            <h2>
              <span>1. 快速上手与本地命令</span>
              <button type="button" class="btn" data-doc-scenario="insert-popover">▶ 在 Playground 试一试</button>
            </h2>
            <p>
              繁星（Stars）是一个零运行时依赖、框架无关的纯前端引擎。在 <code>packages/stars</code> 目录即可直接运行开发服务器、单测与类型检查，无需手动切目录：
            </p>
            ${codeBlock(
              '本地开发命令（在 packages/stars 目录执行）',
              `npm run dev        # 启动 Home / Docs / Playground 三页签站点（默认 15188 端口）
npm test           # 运行全部 Vitest 单元测试
npm run typecheck  # 执行严格 TypeScript 检查
npm run build      # 生产构建站点静态产物`,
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
    // 将 LLM 咨询卡片或崩溃兜底框的用户答复回流对话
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
            )}
          </section>

          <!-- 2. 锚点与五种算子 -->
          <section class="doc-section" id="doc-anchors-ops">
            <h2>
              <span>2. 锚点 &lt;star-anchor&gt; 与五种界面算子</span>
              <button type="button" class="btn" data-doc-scenario="insert-popover">▶ 体验五算子与浮层</button>
            </h2>
            <p>
              锚点命名采用开放的点分层级格式（正则 <code>^[a-z][a-z0-9_-]*(\\.[a-z][a-z0-9_-]*)+$</code>，例如
              <code>app.titlebar.right</code>、<code>chat.empty</code>、<code>workbench.dock.right</code>），
              支持通过 <code>scope="msg-123"</code> 区分多实例作用域，以及在 <code>trusted</code> Shadow 插件内部递归声明子 <code>&lt;star-anchor&gt;</code>。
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
                  <td>自定义欢迎页、动态右侧画布、完整替换工作区</td>
                </tr>
                <tr>
                  <td><code>layer</code></td>
                  <td>以 <code>position: absolute; inset: 0</code> 贴合锚点背景层（<code>backdrop</code>）或顶层（<code>overlay</code>），可控 <code>pointerEvents</code>。</td>
                  <td>动态氛围背景、流光边框、全窗口悬浮球/引导蒙层</td>
                </tr>
                <tr>
                  <td><code>popover</code></td>
                  <td>由微件通过 <code>window.stars.present({ view })</code> 在顶层 Portal 弹出，自动视口防溢出、点外部/Esc 关闭。</td>
                  <td>解决行内小组件被父容器 <code>overflow: hidden</code> 裁剪的问题</td>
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
              <button type="button" class="btn" data-doc-scenario="define-plugin">▶ 在 Playground 装载插件包</button>
            </h2>
            <p>
              零散调用 <code>engine.mount()</code> 适合 LLM 逐条投放临时界面；编写完整的多视图插件时，推荐使用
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
      // 省略 id 时自动生成 quick-note.mount-1，自动绑定 ownerId = 'quick-note'
      anchor: 'app.titlebar.right',
      op: 'insert',
      position: 'append',
      render: {
        kind: 'iframe',
        autoSize: 'both',
        html: \`
          <button onclick="window.stars.execute('quick-note.insertTemplate')">📝 插入日报模板</button>
        \`,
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
      title: '向输入框填入日报模板',
      handler: async (_args, caller) => {
        return { ok: true, caller: caller.ownerId };
      },
    },
  },
  setup(ctx) {
    const stop = ctx.on('board.taskAdded', (raw) => {
      console.log('便签感知到看板新任务:', raw);
    });
    // 返回清理函数，在 engine.unuse('quick-note') 或 disposeOwner 时自动执行
    return () => stop();
  },
});

// 一键装载 & 原子卸载
const uninstall = engine.use(quickNotePlugin);
// uninstall(); // 或 engine.unuse('quick-note');`,
            )}
          </section>

          <!-- 4. 沙箱侧 API -->
          <section class="doc-section" id="doc-guest-api">
            <h2><span>4. 沙箱侧 API：window.stars 与 createGuestBridge()</span></h2>
            <p>
              所有经 <code>IframeHost</code> 渲染的页面都会在脚本执行前自动挂载零依赖全局对象 <code>window.stars</code>
              （已在 <code>stars-ui</code> 中声明全局 <code>Window.stars: StarsGuestApi</code> 类型）。
              若使用 Vite/TS 构建独立插件并希望兼容 Shadow 与 Iframe 两种容器，直接调用 <code>createGuestBridge()</code> 即可获得完全一致的 API。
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
const stopCmd = stars.handle('board.addTask', (args) => {
  return { added: true, args };
});
await stars.execute('workbench.toggleTheme');
stars.emit('board.taskAdded', { count: 1 });`,
            )}
          </section>

          <!-- 5. 跨区协作 -->
          <section class="doc-section" id="doc-interop">
            <h2>
              <span>5. 跨区协作：CommandBus、EventBus 与 StateHub</span>
              <button type="button" class="btn" data-doc-scenario="cross-plugin">▶ 体验跨 iframe 协作</button>
            </h2>
            <p>
              繁星明确区分三种通信语义，避免“全塞进事件总线”带来的命令劫持、无返回值、订阅风暴等问题：
            </p>
            <ul>
              <li><strong>1 对 1 请求-响应（<code>CommandBus</code>）</strong>：用于“操作另一个地方的功能”。唯一处理者、Promise 返回值与明确错误；插件只能注册 <code>&lt;ownerId&gt;.*</code> 命令，宿主可通过 <code>authorizeCommand</code> 统一鉴权；跨 iframe 由 <code>MessagePort</code> 透明双向 RPC 路由。</li>
              <li><strong>1 对多广播（<code>EventBus</code>）</strong>：用于“通知状态变化”。发布者同样强制 <code>&lt;ownerId&gt;.*</code>，支持精确通道与 <code>&lt;ns&gt;.*</code> 前缀通配订阅。</li>
              <li><strong>按需节流状态源（<code>StateHub</code>）</strong>：面向 <code>state.*</code> 只读数据（如会话指标 TPS）。无订阅零开销、订阅即推快照、高频自动节流、标签不可见自动休眠。</li>
            </ul>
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
            <p>
              当 LLM 生成向用户咨询的表单/选择器时，在挂载项中提供 <code>interaction.fallbackPrompt</code>：
            </p>
            <ul>
              <li><strong>防恶意自提交</strong>：探针在文档最顶部先捕获原生 <code>UserActivation.prototype.isActive</code> getter；如果生成脚本在 <code>onload</code> 期间擅自调用 <code>respond()</code> 或伪造 <code>call('ui.respond', { userActivated: true })</code>，都会被物理拦截。</li>
              <li><strong>单次幂等锁</strong>：同一咨询挂载项仅允许成功提交或取消一次，提交后默认自动卸载（可通过 <code>autoDismiss: false</code> 保留查看态）。</li>
              <li><strong>崩溃不断链兜底</strong>：即使 LLM 生成的 HTML 出现语法崩溃、未捕获异常、空白输出或加载超时，<code>&lt;star-anchor&gt;</code> 会立即切换为宿主原生答复卡片展示 <code>fallbackPrompt</code>，用户输入回复后照常触发 <code>onInteraction</code>（<code>source: 'fallback'</code>）。</li>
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
  render: {
    kind: 'iframe',
    autoSize: 'height',
    renderTimeoutMs: 4000,
    html: llmGeneratedHtml,
  },
});`,
            )}
          </section>

          <!-- 7. CSS 隔离与换肤 -->
          <section class="doc-section" id="doc-css-theme">
            <h2><span>7. CSS 隔离规则与主题变量</span></h2>
            <p>
              iframe 与 Shadow DOM 载体本身天然具备浏览器级样式隔离；对于需要轻量微调宿主外观的 <code>op: 'style'</code> 算子，
              <code>css-guard</code> 在注入前执行词法/规则级校验：
            </p>
            <ul>
              <li>选择器列表中<strong>每一段</strong>都必须以 <code>[data-star-anchor="&lt;target&gt;"]</code> 开头。</li>
              <li><strong>禁止顶层兄弟组合器</strong>（如 <code>[data-star-anchor="composer.box"] + div</code> 或 <code>~ *</code>），防止泄露至同级兄弟模块；锚点内部的后代组合器（如 <code>[data-star-anchor="composer.box"] .a + .b</code>）安全放行。</li>
              <li><strong><code>@keyframes</code> 强制命名空间</strong>：必须以 <code>star-&lt;sanitizedOwner&gt;-</code> 为前缀，避免不同插件同名动画覆盖。</li>
              <li><strong>禁止外部与全局规则</strong>：拦截 <code>@import</code>、<code>@layer</code>、<code>@font-face</code>、外链 <code>url(http/https/...)</code> 与 <code>expression()</code>。</li>
              <li><strong>分主题换肤</strong>：仅允许在根锚点 <code>app.root</code> 声明白名单内的 <code>cssTokens: { common, light, dark }</code>，变更时自动同步所有在线 iframe 的 <code>--host-*</code> 变量，卸载即原子回滚。</li>
            </ul>
          </section>

          <!-- 8. 容错与诊断 API -->
          <section class="doc-section" id="doc-resilience-api">
            <h2>
              <span>8. 容错熔断、安全模式与 engine.inspect()</span>
              <button type="button" class="btn" data-doc-scenario="a2ui-dashboard">▶ 打开 A2UI 画布</button>
            </h2>
            <p>
              宿主或开发者可随时调用 <code>engine.inspect()</code> 获取引擎全量实时诊断快照（在线锚点、已安装插件、活跃/降级挂载项、已注册命令、StateHub 订阅数与故障历史），并在 Playground 左侧的「引擎检视器」面板直接实时观测。
            </p>
            ${codeBlock(
              '调试与应急控制常用 API',
              `// 1. 获取结构化运行态快照
const snapshot = engine.inspect();

// 2. 一键安全模式（旁路全部插件视图、样式、事件与插件命令；宿主命令不受影响）
engine.setSafeMode(true);

// 3. 重试单个已降级/熔断的挂载项
engine.retryMount('llm.surface.canvas');

// 4. 按归属者原子回收全部视图、样式、浮层、命令与插件 setup 副作用
engine.disposeOwner('demo-plugin');`,
            )}
          </section>

        </div>
      </article>
    </div>
  `;

  bindCopyButtons(container);

  const scrollRoot = container.querySelector('#docs-scroll-root') as HTMLElement;
  const searchInput = container.querySelector('#docs-search-input') as HTMLInputElement;
  const tocButtons = [...container.querySelectorAll<HTMLButtonElement>('.docs-toc-btn')];

  const setActiveToc = (sectionId: string) => {
    tocButtons.forEach((btn) => {
      btn.setAttribute('data-active', String(btn.dataset.tocId === sectionId));
    });
  };

  const scrollToSection = (sectionId: string) => {
    const target = container.querySelector(`#doc-${sectionId}`);
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      setActiveToc(sectionId);
    }
  };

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
      const el = container.querySelector(`#doc-${sec.id}`) as HTMLElement | null;
      if (el && el.offsetTop <= top) current = sec.id;
    }
    setActiveToc(current);
  });

  container.querySelectorAll<HTMLElement>('[data-doc-scenario]').forEach((el) => {
    el.addEventListener('click', () => {
      const scenario = el.getAttribute('data-doc-scenario') as PlaygroundScenarioId;
      options.onRunScenario(scenario);
    });
  });

  return { scrollToSection };
}
