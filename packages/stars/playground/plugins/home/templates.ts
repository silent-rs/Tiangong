/**
 * Home 页各嵌套插件的默认源码模板（兼作右侧实时编辑器的初始代码，刻意保持简洁直观，改完即见效）。
 */

export const HOME_BANNER_HTML = `<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: system-ui, -apple-system, sans-serif;
    color: hsl(var(--host-foreground, 222 47% 11%)); font-size: 12.5px;
  }
  .strip {
    display: flex; align-items: center; justify-content: space-between;
    gap: 10px; flex-wrap: wrap; padding: 10px 14px; border-radius: 12px;
    border: 1px solid rgba(99, 102, 241, 0.35);
    background: rgba(99, 102, 241, 0.08);
  }
  .left { display: flex; align-items: center; gap: 9px; flex: 1; min-width: 240px; line-height: 1.5; }
  .dot {
    width: 8px; height: 8px; border-radius: 999px; flex-shrink: 0;
    background: #16a34a; box-shadow: 0 0 0 4px rgba(22, 163, 74, 0.2);
  }
  .actions { display: flex; gap: 6px; flex-wrap: wrap; }
  button {
    padding: 5px 10px; border-radius: 7px; font-size: 11.5px; font-weight: 500;
    cursor: pointer; border: 1px solid hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-card, 0 0% 100%)); color: inherit; white-space: nowrap;
  }
  button.primary { border-color: rgba(99, 102, 241, 0.5); background: rgba(99, 102, 241, 0.14); }
  button.danger { color: #ef4444; border-color: rgba(239, 68, 68, 0.45); }
</style>
<div class="strip">
  <div class="left">
    <span class="dot"></span>
    <span>
      <strong>3 层嵌套繁星插件实时驱动</strong>：
      <code>home-layout</code>(L1) → <code>home-banner / hero / features / arch / scenarios</code>(L2) → <code>home-hero-badge</code>(L3)。
      直接修改右侧代码，左侧毫秒级热更新！
    </span>
  </div>
  <div class="actions">
    <button class="primary" id="btn-edit">✏️ 编辑 Hero 代码</button>
    <button class="danger" id="btn-safe">🛡️ 体验整站安全模式</button>
  </div>
</div>
<script>
  document.getElementById('btn-edit').onclick = () => {
    window.stars.execute('portal.toggleSource', { file: 'home-hero', forceOpen: true });
  };
  document.getElementById('btn-safe').onclick = () => {
    window.stars.execute('portal.togglePortalSafeMode');
  };
</script>`;

export const HOME_HERO_HTML = `<style>
  * { box-sizing: border-box; }
  .hero {
    position: relative; overflow: hidden;
    border-radius: var(--radius, 18px);
    border: 1px solid hsl(var(--border, 214 32% 91%));
    padding: 34px 32px;
    background:
      radial-gradient(circle at 86% 16%, hsl(var(--brand, 239 84% 67%) / 0.18), transparent 46%),
      radial-gradient(circle at 12% 86%, hsl(var(--brand-2, 199 89% 48%) / 0.15), transparent 42%),
      hsl(var(--card, 0 0% 100%));
    color: hsl(var(--foreground, 222 47% 11%));
  }
  .top-row {
    display: flex; align-items: center; justify-content: space-between;
    gap: 10px; flex-wrap: wrap; margin-bottom: 14px;
  }
  .eyebrow {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 10px; border-radius: 999px; font-size: 12px; font-weight: 600;
    color: hsl(var(--brand, 239 84% 67%));
    background: hsl(var(--brand, 239 84% 67%) / 0.12);
    border: 1px solid hsl(var(--brand, 239 84% 67%) / 0.28);
  }
  h1 {
    margin: 0 0 12px; font-size: clamp(24px, 3vw, 34px);
    line-height: 1.24; letter-spacing: -0.02em;
  }
  p.desc {
    margin: 0 0 22px; max-width: 720px; font-size: 14.5px; line-height: 1.7;
    color: hsl(var(--muted-foreground, 215 16% 47%));
  }
  .actions { display: flex; flex-wrap: wrap; gap: 10px; margin-bottom: 24px; }
  .btn {
    appearance: none; border-radius: 10px; padding: 9px 15px;
    font-size: 13px; font-weight: 600; cursor: pointer;
    border: 1px solid hsl(var(--border, 214 32% 91%));
    background: hsl(var(--card, 0 0% 100%)); color: inherit;
    transition: transform 0.12s ease, filter 0.15s ease;
  }
  .btn:hover { transform: translateY(-1px); }
  .btn.brand {
    background: linear-gradient(135deg, hsl(var(--brand, 239 84% 67%)), hsl(var(--brand-2, 199 89% 48%)));
    color: #fff; border-color: transparent;
  }
  .stats {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
    gap: 12px; padding-top: 18px;
    border-top: 1px solid hsl(var(--border, 214 32% 91%));
  }
  .stat strong { display: block; font-size: 19px; margin-bottom: 3px; }
  .stat span { font-size: 12px; color: hsl(var(--muted-foreground, 215 16% 47%)); }
</style>
<section class="hero">
  <div class="top-row">
    <span class="eyebrow">✦ Level 2 插件 home-hero · Shadow 载体（可实时改右侧源码）</span>
    <!-- Level 3 递归子锚点：由独立插件 home-hero-badge 向这里注入断网 iframe 微件！ -->
    <star-anchor name="home.hero.badge" engine="portal" inline></star-anchor>
  </div>
  <h1>零框架绑定，让任意界面位置都能安全热插拔与由 LLM 实时生成</h1>
  <p class="desc">
    试着在右侧直接修改这句文案、调整标题颜色，或者把上面的
    <code>&lt;star-anchor name="home.hero.badge"&gt;</code> 移到按钮后面——
    整个 Hero 区块会通过繁星引擎原地热更新，且内部嵌套的 3 级 iframe 子插件会自动随新位置无缝重挂！
  </p>
  <div class="actions">
    <button type="button" class="btn brand" data-act="playground">▶ 立即体验 Playground</button>
    <button type="button" class="btn" data-act="docs">📖 阅读开发文档</button>
    <button type="button" class="btn" data-act="consult">🤖 试玩 LLM 咨询回流</button>
    <button type="button" class="btn" data-act="edit-badge">✏️ 编辑 L3 嵌套徽章</button>
  </div>
  <div class="stats">
    <div class="stat"><strong>0 依赖</strong><span>纯 TypeScript + 原生 Web 标准</span></div>
    <div class="stat"><strong>3 层嵌套</strong><span>layout → hero → badge 真实递归</span></div>
    <div class="stat"><strong>实时热更</strong><span>改右侧代码，左侧毫秒级投影</span></div>
    <div class="stat"><strong>秒级兜底</strong><span>代码写崩立即回退，绝不白屏</span></div>
  </div>
</section>
<script>
  // ShadowHost 自动注入 bridge（RuntimeBridgeClient）与 pluginRoot（ShadowRoot）
  pluginRoot.querySelector('[data-act="playground"]').onclick = () =>
    bridge.execute('portal.navigate', { tab: 'playground' });
  pluginRoot.querySelector('[data-act="docs"]').onclick = () =>
    bridge.execute('portal.navigate', { tab: 'docs' });
  pluginRoot.querySelector('[data-act="consult"]').onclick = () =>
    bridge.execute('portal.runScenario', { scenario: 'llm-consult' });
  pluginRoot.querySelector('[data-act="edit-badge"]').onclick = () =>
    bridge.execute('portal.toggleSource', { file: 'home-hero-badge', forceOpen: true });
</script>`;

export const HOME_HERO_BADGE_HTML = `<style>
  .pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 3px 5px 3px 10px; border-radius: 999px;
    border: 1px solid rgba(16, 185, 129, 0.45);
    background: rgba(16, 185, 129, 0.12);
    color: hsl(var(--host-foreground, 222 47% 11%));
    font: 600 11.5px/1 system-ui, sans-serif; white-space: nowrap;
  }
  button {
    height: 22px; padding: 0 8px; border-radius: 999px;
    border: 1px solid rgba(16, 185, 129, 0.45);
    background: rgba(16, 185, 129, 0.18); color: inherit;
    font: 600 11px/1 system-ui, sans-serif; cursor: pointer;
  }
  button:hover { background: rgba(16, 185, 129, 0.3); }
</style>
<div class="pill">
  <span>⚡ L3 断网 iframe 子插件</span>
  <button id="thm">🌓 切主题</button>
  <button id="src">&lt;/&gt; 改我</button>
</div>
<script>
  document.getElementById('thm').onclick = () => window.stars.execute('portal.toggleTheme');
  document.getElementById('src').onclick = () =>
    window.stars.execute('portal.toggleSource', { file: 'home-hero-badge', forceOpen: true });
</script>`;

export const HOME_FEATURES_HTML = `<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: system-ui, -apple-system, sans-serif;
    color: hsl(var(--host-foreground, 222 47% 11%));
  }
  .head {
    display: flex; align-items: flex-end; justify-content: space-between;
    gap: 10px; margin-bottom: 14px; flex-wrap: wrap;
  }
  h2 { margin: 0; font-size: 19px; }
  .sub { margin: 4px 0 0; font-size: 12.5px; color: hsl(var(--host-muted-foreground, 215 16% 47%)); }
  .edit-btn {
    padding: 5px 10px; border-radius: 8px; font-size: 11.5px; cursor: pointer;
    border: 1px solid hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-card, 0 0% 100%)); color: inherit;
  }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(250px, 1fr)); gap: 12px; }
  .card {
    border-radius: 12px; padding: 16px;
    border: 1px solid hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-card, 0 0% 100%));
  }
  .icon {
    width: 32px; height: 32px; border-radius: 8px; margin-bottom: 8px;
    display: inline-flex; align-items: center; justify-content: center; font-size: 15px;
    background: hsl(var(--host-muted, 210 40% 96%));
  }
  h3 { margin: 0 0 6px; font-size: 14.5px; }
  p { margin: 0; font-size: 12.5px; line-height: 1.62; color: hsl(var(--host-muted-foreground, 215 16% 47%)); }
</style>
<div class="head">
  <div>
    <h2>核心架构特性（L2 独立 iframe 插件：home-features）</h2>
    <p class="sub">本区块是一个完全独立的断网 iframe 插件，试着在右侧加一张卡片或改掉卡片配色。</p>
  </div>
  <button class="edit-btn" id="edit">✏️ 编辑本区块</button>
</div>
<div class="grid">
  <article class="card">
    <div class="icon">🧩</div>
    <h3>原生 &lt;star-anchor&gt; 递归嵌套</h3>
    <p>Light DOM 默认子树零侵入保留，支持多引擎具名隔离与插件内部无限递归声明子锚点。</p>
  </article>
  <article class="card">
    <div class="icon">🛡️</div>
    <h3>断网 CSP + CSS 规则守卫</h3>
    <p>封死本地端口探测，逐条校验选择器前缀、顶层兄弟组合器与 @keyframes 命名空间。</p>
  </article>
  <article class="card">
    <div class="icon">🤖</div>
    <h3>LLM 咨询回流与崩溃兜底</h3>
    <p>内置 userActivation 防脚本静默自提交 + 单次幂等锁；崩溃自动降级宿主原生答复框。</p>
  </article>
  <article class="card">
    <div class="icon">⚡</div>
    <h3>CommandBus + EventBus 双总线</h3>
    <p>1 对 1 跨 iframe 双向 RPC 与 1 对多命名空间广播分工明确，卸载/故障自动回收。</p>
  </article>
  <article class="card">
    <div class="icon">📦</div>
    <h3>defineStarPlugin + inspect()</h3>
    <p>一键装载多锚点视图、样式与命令，出错自动事务回滚，运行态诊断快照一目了然。</p>
  </article>
  <article class="card">
    <div class="icon">🧯</div>
    <h3>三层容错与一键安全逃生</h3>
    <p>任意子插件写崩只回退当前区块，绝不拖垮整个页面；安全模式随时一键旁路恢复。</p>
  </article>
</div>
<script>
  document.getElementById('edit').onclick = () =>
    window.stars.execute('portal.toggleSource', { file: 'home-features', forceOpen: true });
</script>`;

export const HOME_ARCH_HTML = `<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: system-ui, -apple-system, sans-serif;
    color: hsl(var(--host-foreground, 222 47% 11%));
  }
  .head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  h2 { margin: 0; font-size: 19px; }
  .edit-btn {
    padding: 5px 10px; border-radius: 8px; font-size: 11.5px; cursor: pointer;
    border: 1px solid hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-card, 0 0% 100%)); color: inherit;
  }
  .tree {
    border-radius: 14px; padding: 18px;
    border: 1px solid hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-card, 0 0% 100%));
    display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px;
  }
  .col {
    border-radius: 10px; padding: 12px;
    border: 1px dashed hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-muted, 210 40% 96%) / 0.4);
  }
  .col h4 { margin: 0 0 8px; font-size: 12.5px; color: #6366f1; }
  .node {
    padding: 7px 9px; margin-bottom: 6px; border-radius: 7px; font-size: 12px;
    border: 1px solid hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-card, 0 0% 100%));
  }
  .node:last-child { margin-bottom: 0; }
  .node span { display: block; font-size: 11px; color: hsl(var(--host-muted-foreground, 215 16% 47%)); margin-top: 2px; }
</style>
<div class="head">
  <h2>本页真实嵌套插件拓扑（L2 独立插件：home-arch）</h2>
  <button class="edit-btn" id="edit">✏️ 编辑拓扑图</button>
</div>
<div class="tree">
  <div class="col">
    <h4>Level 1 · 页面骨架层</h4>
    <div class="node"><strong>home-layout</strong><span>挂载 portal.page.home，仅声明 5 个嵌套子锚点与兜底槽</span></div>
    <div class="node"><strong>home-style (op: style)</strong><span>受控局部 CSS，实时校验并下发主题变量</span></div>
  </div>
  <div class="col">
    <h4>Level 2 · 独立区块插件</h4>
    <div class="node"><strong>home-hero (Shadow)</strong><span>渲染主视觉并递归声明 L3 锚点 home.hero.badge</span></div>
    <div class="node"><strong>home-banner / features / arch / scenarios</strong><span>4 个完全隔离的 sandboxed iframe 区块</span></div>
  </div>
  <div class="col">
    <h4>Level 3 · 子锚点微件</h4>
    <div class="node"><strong>home-hero-badge (Iframe)</strong><span>嵌入在 home-hero 内部，跨沙箱调用门户 CommandBus</span></div>
    <div class="node"><strong>stars-source (侧栏插件)</strong><span>本页右侧实时编辑器自身也是繁星插件</span></div>
  </div>
</div>
<script>
  document.getElementById('edit').onclick = () =>
    window.stars.execute('portal.toggleSource', { file: 'home-arch', forceOpen: true });
</script>`;

export const HOME_SCENARIOS_HTML = `<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: system-ui, -apple-system, sans-serif;
    color: hsl(var(--host-foreground, 222 47% 11%));
  }
  .head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  h2 { margin: 0; font-size: 19px; }
  .edit-btn {
    padding: 5px 10px; border-radius: 8px; font-size: 11.5px; cursor: pointer;
    border: 1px solid hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-card, 0 0% 100%)); color: inherit;
  }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px; }
  .card {
    text-align: left; border-radius: 12px; padding: 14px; cursor: pointer;
    border: 1px solid hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-card, 0 0% 100%)); color: inherit;
    display: flex; flex-direction: column; gap: 5px;
    transition: border-color 0.15s ease, transform 0.12s ease;
  }
  .card:hover { border-color: #6366f1; transform: translateY(-1px); }
  .card strong { font-size: 13.5px; }
  .card span { font-size: 12px; line-height: 1.5; color: hsl(var(--host-muted-foreground, 215 16% 47%)); }
  .cta { font-size: 11.5px; font-weight: 600; color: #6366f1; margin-top: 4px; }
</style>
<div class="head">
  <h2>一键直达 Playground 互动场景（L2 独立插件：home-scenarios）</h2>
  <button class="edit-btn" id="edit">✏️ 编辑入口卡</button>
</div>
<div class="grid">
  <button class="card" data-sc="insert-popover">
    <strong>🌿 五算子 + 顶层浮层</strong>
    <span>在顶栏挂载自适应微件，订阅高频节流指标并弹出防裁剪 Portal 浮层。</span>
    <span class="cta">在 Playground 运行 →</span>
  </button>
  <button class="card" data-sc="define-plugin">
    <strong>📋 结构化日报插件包</strong>
    <span>体验顶栏入口 + 日报 Popover 编辑器 + 富样式日报卡片 + 自动撑高输入框。</span>
    <span class="cta">在 Playground 运行 →</span>
  </button>
  <button class="card" data-sc="llm-consult-crash">
    <strong>🧯 咨询崩溃 → 原生兜底框</strong>
    <span>模拟 LLM 咨询组件报错，观察引擎瞬间降级为宿主原生答复表单。</span>
    <span class="cta">在 Playground 运行 →</span>
  </button>
  <button class="card" data-sc="cross-plugin">
    <strong>⚡ 跨 iframe 插件协作</strong>
    <span>顶栏宏插件跨沙箱操控宿主主题与消息区任务看板，并用 EventBus 同步计数。</span>
    <span class="cta">在 Playground 运行 →</span>
  </button>
</div>
<script>
  document.querySelectorAll('[data-sc]').forEach((btn) => {
    btn.onclick = () => window.stars.execute('portal.runScenario', { scenario: btn.dataset.sc });
  });
  document.getElementById('edit').onclick = () =>
    window.stars.execute('portal.toggleSource', { file: 'home-scenarios', forceOpen: true });
</script>`;

export const HOME_STYLE_CSS = `/* 受控局部样式插件（op: 'style' @ portal.page.home）
 * 试试修改下方 --brand / --brand-2 / --radius，左侧 Hero 主题色会实时变化！
 * 也可以试试写一条逃逸规则（如 ", body { display: none }"）体验 css-guard 实时拦截。
 */
[data-star-anchor="portal.page.home"] {
  --brand: 239 84% 67%;
  --brand-2: 199 89% 48%;
  --radius: 16px;
}
`;
