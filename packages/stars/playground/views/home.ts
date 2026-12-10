import { bindCopyButtons, renderCodeBlock } from '../utils/highlight';

export type PortalTab = 'home' | 'docs' | 'playground';

export type PlaygroundScenarioId =
  | 'insert-popover'
  | 'define-plugin'
  | 'llm-consult'
  | 'llm-consult-crash'
  | 'cross-plugin'
  | 'a2ui-dashboard';

export interface HomeViewOptions {
  onNavigate: (tab: PortalTab, docSection?: string) => void;
  onRunScenario: (scenario: PlaygroundScenarioId) => void;
}

export function renderHomeView(container: HTMLElement, options: HomeViewOptions): void {
  const hostCode = `import { bootstrapStars } from 'stars-ui';

// 1. 宿主一行启动并注册原生 <star-anchor>
const { engine } = bootstrapStars({
  protectedAnchors: ['security.guard'],
  onInteraction: (ev) => console.log('咨询回流:', ev),
});

// 2. 暴露宿主级 1 对 1 命令给插件
engine.commands.registerHost('workbench.toggleTheme', () => {
  const next = engine.getTheme() === 'dark' ? 'light' : 'dark';
  engine.setTheme(next);
  return { theme: next };
});`;

  const pluginCode = `import { defineStarPlugin } from 'stars-ui';

// 一个声明式插件包 = 视图 + 样式 + 命令 + 副作用自动回收
const quickPlugin = defineStarPlugin({
  id: 'quick-note',
  mounts: [
    {
      anchor: 'app.titlebar.right',
      op: 'insert',
      position: 'append',
      render: {
        kind: 'iframe',
        autoSize: 'both',
        html: \`<button onclick="window.stars.execute('quick-note.ping')">✦ 便签</button>\`,
      },
    },
  ],
  commands: {
    // 自动补全命名空间 → quick-note.ping
    ping: () => ({ ok: true }),
  },
});

const uninstall = engine.use(quickPlugin);`;

  container.innerHTML = `
    <div class="home-container">
      <!-- Hero -->
      <section class="hero-card">
        <div class="hero-eyebrow">✦ 繁星（Stars）· 纯前端动态 UI 插件与 Generative A2UI 引擎</div>
        <h1 class="hero-title">零框架绑定，让任意界面位置都能安全热插拔与由 LLM 实时生成</h1>
        <p class="hero-desc">
          基于浏览器原生 Custom Elements（<code>&lt;star-anchor&gt;</code>）、Shadow <code>&lt;slot&gt;</code>、
          私有 <code>MessagePort</code> 与默认断网 CSP 构建。无论宿主是 React、Vue、Svelte 还是原生 HTML，
          均可同时承载<strong>用户自研便民插件</strong>与<strong>LLM 直出交互式咨询组件</strong>；出错、白屏或超时秒级回退宿主默认视图，永不崩盘。
        </p>
        <div class="hero-actions">
          <button type="button" class="btn lg brand" data-home-nav="playground">▶ 立即体验 Playground</button>
          <button type="button" class="btn lg" data-home-nav="docs">📖 阅读开发文档</button>
          <button type="button" class="btn lg" data-home-scenario="llm-consult">🤖 试玩 LLM 咨询回流</button>
          <button type="button" class="btn lg" data-home-scenario="cross-plugin">⚡ 试玩跨插件协作</button>
        </div>
        <div class="hero-stats">
          <div class="stat-item">
            <span class="stat-value">0 依赖</span>
            <span class="stat-label">纯 TypeScript + 原生 Web 标准，随时可独立拆仓</span>
          </div>
          <div class="stat-item">
            <span class="stat-value">5 大算子</span>
            <span class="stat-label">insert · replace · layer · popover · style</span>
          </div>
          <div class="stat-item">
            <span class="stat-value">3 级信任</span>
            <span class="stat-label">trusted · sandboxed · ephemeral（LLM 强隔离）</span>
          </div>
          <div class="stat-item">
            <span class="stat-value">双总线通信</span>
            <span class="stat-label">1 对 1 CommandBus RPC + 1 对多 EventBus</span>
          </div>
        </div>
      </section>

      <!-- 核心能力 -->
      <section>
        <div class="home-section-head">
          <div>
            <h2>核心架构特性</h2>
            <p>把“灵活到可以随意改界面”和“稳定到崩溃也绝不白屏”统一在一套极简内核中。</p>
          </div>
          <button type="button" class="btn" data-home-nav="docs">查看完整 API →</button>
        </div>
        <div class="feature-grid">
          <article class="feature-card">
            <div class="feature-icon">🧩</div>
            <h3>原生 &lt;star-anchor&gt; 无损接管</h3>
            <p>宿主默认 DOM 保留在 Light DOM <code>&lt;slot&gt;</code> 中，<code>replace</code> 仅隐藏默认槽，绝不破坏 React/Vue 节点树；且插件内可递归声明子锚点。</p>
          </article>
          <article class="feature-card">
            <div class="feature-icon">🛡️</div>
            <h3>断网 CSP + 防逃逸 CSS 守卫</h3>
            <p><code>sandboxed</code>/<code>ephemeral</code> 强制断网 CSP 封死内网扫描；局部 CSS 逐条校验锚点前缀、拦截顶层 <code>+</code>/<code>~</code> 兄弟泄露与全局 <code>@keyframes</code> 冲突。</p>
          </article>
          <article class="feature-card">
            <div class="feature-icon">🤖</div>
            <h3>LLM 咨询回流 &amp; 崩溃原生兜底</h3>
            <p>LLM 直出表单经 <code>window.stars.respond()</code> 回流对话，内置 <code>userActivation</code> 拦截脚本 <code>onload</code> 自提交；组件崩溃自动切换宿主原生答复框。</p>
          </article>
          <article class="feature-card">
            <div class="feature-icon">⚡</div>
            <h3>跨区协作：CommandBus + EventBus</h3>
            <p>1 对 1 <code>CommandBus</code> 支持跨 iframe 双向 RPC 与权限审批；1 对多 <code>EventBus</code> 强制 <code>&lt;ownerId&gt;.*</code> 防伪造，搭配按需节流只读 <code>StateHub</code>。</p>
          </article>
          <article class="feature-card">
            <div class="feature-icon">📦</div>
            <h3>开发友好：defineStarPlugin + inspect</h3>
            <p>用 <code>defineStarPlugin</code> + <code>engine.use()</code> 一次声明多视图、样式、命令与清理函数；提供完整 <code>window.stars</code> TS 类型与 <code>engine.inspect()</code> 实时诊断。</p>
          </article>
          <article class="feature-card">
            <div class="feature-icon">🧯</div>
            <h3>三层容错与一键安全逃生</h3>
            <p>首帧探针捕获脚本异常/白屏/超时 → 自动回退与熔断；随时可一键开启安全模式（<code>Cmd/Ctrl+Shift+Alt+R</code>）旁路全部插件，受保护安全区永不可篡改。</p>
          </article>
        </div>
      </section>

      <!-- 架构分层图 -->
      <section>
        <div class="home-section-head">
          <div>
            <h2>运行架构总览</h2>
            <p>清晰的三层边界：宿主声明语义锚点，引擎统一调度与风控，渲染载体按信任级物理隔离。</p>
          </div>
        </div>
        <div class="arch-diagram">
          <div class="arch-col">
            <h4>① 宿主应用层（任意框架）</h4>
            <div class="arch-chip">
              <strong>&lt;star-anchor name="..."&gt;</strong>
              <span>宏 / 中 / 微任意层级锚点，Light DOM 默认视图零侵入</span>
            </div>
            <div class="arch-chip">
              <strong>Host Commands &amp; StateHub</strong>
              <span>按需暴露工作台命令（1 对 1）与节流只读状态域</span>
            </div>
            <div class="arch-chip">
              <strong>受保护区 &amp; 安全模式</strong>
              <span>protectedAnchors + 全局快捷键一键旁路恢复</span>
            </div>
          </div>
          <div class="arch-col">
            <h4>② 繁星内核（StarsEngine）</h4>
            <div class="arch-chip">
              <strong>五算子调度 &amp; 回退栈</strong>
              <span>insert / replace / layer / popover / style + 优先级弹栈</span>
            </div>
            <div class="arch-chip">
              <strong>安全与隔离中枢</strong>
              <span>三级信任策略 · CSS 规则守卫 · 故障熔断 · Owner 原子回收</span>
            </div>
            <div class="arch-chip">
              <strong>通信与诊断总线</strong>
              <span>CommandBus · EventBus · 咨询幂等锁 · engine.inspect()</span>
            </div>
          </div>
          <div class="arch-col">
            <h4>③ 沙箱载体与插件生态</h4>
            <div class="arch-chip">
              <strong>IframeHost（sandboxed / ephemeral）</strong>
              <span>断网 CSP · 私有 MessagePort · 零依赖 window.stars · 自适应尺寸</span>
            </div>
            <div class="arch-chip">
              <strong>ShadowHost / Element（trusted）</strong>
              <span>官方受信任插件支持递归嵌套 &lt;star-anchor&gt;</span>
            </div>
            <div class="arch-chip">
              <strong>PopoverHost &amp; 原生兜底卡</strong>
              <span>顶层防裁剪浮层 + 咨询崩溃自动切换宿主原生答复框</span>
            </div>
          </div>
        </div>
      </section>

      <!-- 10 行代码对照 -->
      <section>
        <div class="home-section-head">
          <div>
            <h2>开发体验：宿主与插件双视角</h2>
            <p>零打包器也能写单文件 HTML 插件；使用 TypeScript 时可借助 <code>defineStarPlugin</code> 与 <code>createGuestBridge</code> 获得全链路类型提示。</p>
          </div>
          <button type="button" class="btn" data-home-doc="authoring-plugins">查看插件开发指南 →</button>
        </div>
        <div class="code-pair">
          ${renderCodeBlock('宿主接入（TypeScript / 原生 JS）', hostCode, 'ts')}
          ${renderCodeBlock('声明式插件包（defineStarPlugin + engine.use）', pluginCode, 'ts')}
        </div>
      </section>

      <!-- 一键直达场景 -->
      <section>
        <div class="home-section-head">
          <div>
            <h2>一键直达互动演练场景</h2>
            <p>点击下方任意卡片将直接切换至 Playground 并自动挂载对应实验。</p>
          </div>
        </div>
        <div class="scenario-grid">
          <button type="button" class="scenario-card" data-home-scenario="insert-popover">
            <strong>🌿 五算子 + 顶层浮层</strong>
            <span>在顶栏挂载自适应微件，订阅高频节流指标并弹出防裁剪 Portal 浮层。</span>
            <span class="scenario-cta">在 Playground 运行 →</span>
          </button>
          <button type="button" class="scenario-card" data-home-scenario="define-plugin">
            <strong>📦 defineStarPlugin 完整插件包</strong>
            <span>演示一次 <code>engine.use()</code> 同时装载微件、受控样式与命令，卸载自动全回收。</span>
            <span class="scenario-cta">在 Playground 运行 →</span>
          </button>
          <button type="button" class="scenario-card" data-home-scenario="llm-consult-crash">
            <strong>🧯 咨询崩溃 → 原生兜底框</strong>
            <span>模拟 LLM 生成的咨询卡片代码报错，观察引擎瞬间降级为宿主原生答复表单。</span>
            <span class="scenario-cta">在 Playground 运行 →</span>
          </button>
          <button type="button" class="scenario-card" data-home-scenario="cross-plugin">
            <strong>⚡ 跨 iframe 插件协作</strong>
            <span>顶栏宏插件跨沙箱操控宿主主题与消息区任务看板，并用 EventBus 同步计数。</span>
            <span class="scenario-cta">在 Playground 运行 →</span>
          </button>
        </div>
      </section>
    </div>
  `;

  bindCopyButtons(container);

  container.querySelectorAll<HTMLElement>('[data-home-nav]').forEach((el) => {
    el.addEventListener('click', () => {
      const target = el.getAttribute('data-home-nav') as PortalTab;
      options.onNavigate(target);
    });
  });

  container.querySelectorAll<HTMLElement>('[data-home-doc]').forEach((el) => {
    el.addEventListener('click', () => {
      const section = el.getAttribute('data-home-doc') || undefined;
      options.onNavigate('docs', section);
    });
  });

  container.querySelectorAll<HTMLElement>('[data-home-scenario]').forEach((el) => {
    el.addEventListener('click', () => {
      const scenario = el.getAttribute('data-home-scenario') as PlaygroundScenarioId;
      options.onRunScenario(scenario);
    });
  });
}
