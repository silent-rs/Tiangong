<p align="center">
  <img src="./assets/stars-icon-128.png" alt="繁星 Stars 图标" width="96" height="96" />
</p>

# 繁星（Stars）

零运行时依赖、框架无关的纯前端动态 UI 插件与 Generative A2UI 渲染引擎。

基于原生浏览器标准（Custom Elements `<star-anchor>`、Shadow `<slot>`、`MessageChannel`/`MessagePort`、`ResizeObserver`、离线 CSP），可在 React、Vue、Svelte 或原生 HTML 应用中无损接管任意区域，并支持 LLM 实时生成交互界面、跨沙箱双向命令调用与秒级故障回退。

[面向新建及存量 Web 系统的架构设计方案](./docs/architecture-design.md)（评审稿）：独立接入、多宿主隔离、站点配置、CLI、网关与可视化管理的规划。当前可用接口见下方示例。

## 给已有页面接入繁星（P0）

在仓库中安装 `frontend` 的开发依赖后，进入 `packages/stars` 运行 `yarn build:runtime`。在本目录运行 `python3 -m http.server 15227 --bind 127.0.0.1 --directory dist`，打开 `/examples/` 和 `/examples/standalone.html`。两页共用一份[时钟清单](examples/clock/star.json)。生产请使用 HTTPS，开发可使用 localhost，摘要校验依赖 Web Crypto。

```html
<!-- 将 dist/ 部署在 /_stars/，页面已有唯一的 #app 及其中一个 header。 -->
<script defer src="/_stars/stars.js" data-stars-root="#app"
        data-stars-profile="/_stars/examples/site.json"></script>
```

脚本按元素认领入口，状态写入 `data-stars-status`。`stars:ready` 的 `detail` 是 Host，`stars:error` 携带错误。动态增加入口后可调用 `window.Stars.start()`。单脚本还会注册 `<stars-host name="orders" profile="/orders.json">`，就绪后通过容器 `.host` 访问。不要在同一文档混用多份运行时。

```js
// 手动接入时改用 ESM，保留 dist 中的依赖分块；需要容器时显式调用 defineStarsHost()。
import { Stars } from '/_stars/stars.esm.js';
const host = await Stars.attach('#app', { profile: '/_stars/examples/site.json', rediscover: true });
console.log(host.inspect());
host.disable('clock');
host.enable('clock');
// 销毁原系统或主动退出增强时：host.dispose();
```

- `attach` 接受当前文档中的元素或唯一选择器。等待根默认 5 秒，可传 `timeoutMs` 和 `signal`。重复附着时配置须一致。根移除默认销毁，选择器入口可显式选择 `rediscover` 或 `data-stars-rediscover`。嵌套时最近 Host 优先；逻辑作用域不是安全沙箱。
- [Profile v1](schemas/profile.schema.json) 声明目标、插件和路由。`match: one` 有歧义时暂停，见 `inspect().ambiguousTargets`；默认 `all`。路由按 pathname 分段匹配，支持 `:id`，监听 `popstate` / `hashchange`；SPA 通过 `subscribeRoute(notify)` 返回清理函数，或在导航后调用 `host.refresh()`。不改写 History。
- `host.install(plugin)` 注册内置插件，或在 `builtins` 提供定义并由 Profile 按 ID 引用。站点可按 `plugins[].overrides[挂载ID]` 覆盖 `anchor` 和 `order`。Host 内挂载 ID 须唯一。`updateProfile()` 先校验和加载，失败保留原计划；切换时会重建配置管理的插件。禁用只停止激活，不保证不预取资源。
- Profile URL 限同源，`source` 相对 Profile，资源相对 [star.json](schemas/star.schema.json)。跨源清单需 `remote.allowedOrigins` 及 `integrity`，静态资源也须带摘要；托管 iframe 另需 `remoteIframePolicy`。同源生产资源建议启用 `remote.requireIntegrity`。默认网络请求不携带凭据或跟随重定向。局部样式依赖 CSS `@scope`，不支持时停用，不降级为全局样式。
- `dist/stars.js` 与 `stars.min.js` 是同一压缩脚本。ESM、Guest、React/Vue 适配器和声明文件分别见 `dist/*.esm.js`、`dist/adapters/`、`dist/types/`。P0 不包含网关、CLI、Studio 或自动采集 DOM 的 Provider。

## 核心特性

- **原生锚点 `<star-anchor>`**：宿主默认子树保留在 Light DOM `<slot>`，触发 `replace` 仅隐藏默认槽，零框架侵入且支持插件内部递归声明子锚点。
- **五种界面算子**：`insert`（before / after / prepend / append）、`replace`（优先级回退栈）、`layer`（backdrop / overlay）、`popover`（顶层 Portal 浮层）、`style`（规则级防逃逸 CSS + 分主题 `cssTokens`）。
- **三级信任隔离**：`trusted`（Shadow / Iframe / Element）、`sandboxed`（断网 CSP + 私有 `MessagePort` Iframe）、`ephemeral`（强制断网 Iframe + 封闭端口 + 硬白名单，专供 LLM 直出 A2UI）。
- **LLM 咨询反馈闭环**：`window.stars.respond(data)` / `cancel(reason)` 内置 `navigator.userActivation` 防 `onload` 自提交与单次幂等锁；咨询组件崩溃时自动降级为宿主原生答复卡片。
- **跨区与跨插件协作**：1 对 1 请求-响应 `CommandBus`（双向跨 iframe RPC + `<ownerId>.*` 防劫持）、1 对多命名空间 `EventBus`、按需节流只读 `StateHub`。
- **声明式插件包**：`defineStarPlugin()` + `engine.use()` 一键声明多锚点视图、样式、命令与副作用，支持事务回滚与热替换卸载；`engine.inspect()` 提供实时诊断快照。

## DOM 引用、布局与事件

宿主只需 `await Stars.attach(root)`。插件在 **trusted Shadow** 入口里声明要复用的结构和自己的行为。`<slot ref>` 总是生成独立副本，不移动宿主节点，不需要注册组件或提供框架实例。没有 `ref` 的原生插槽不变。

运行 `yarn --cwd packages/stars dev --host 127.0.0.1`，打开[副本实验](http://127.0.0.1:15188/template.html)。原表单上已有一个插件，A、B 分别引用同一表单并绑定自己的点击、回车和草稿。卸载 A 不会重挂 B 或已有插件。[原件实验](http://127.0.0.1:15188/#playground/ui) 演示显式旁听、原位改造和视觉投射。发送均为本地模拟。

### 默认副本

```html
<slot name="reply" ref="#compose">等待原表单</slot>
<star-bind target="reply:#draft" field="draft"></star-bind>
<star-bind target="reply:#send" field="button" property="text"></star-bind>
<star-event target="reply:#send" type="click" op="replace" handler="send"></star-event>
<star-event target="reply:#draft" type="keydown" key="Enter" op="replace" handler="send"></star-event>
<output></output>
<script>
  starsUI.update('reply', { button: '发送', draft: '' });
  starsUI.handlers({ send() {
    starsUI.query('self:output').textContent = starsUI.read('reply').draft;
  }});
</script>
```

- 每份副本都有独立 Shadow 树。同名 ID、`label[for]` 及局部 ARIA 引用只作用于副本，不改动原件。可继续用 `template[target][op]` 和 `star-event` 改造副本。外层繁星事件路由不消费副本事件；这不是防止受信任脚本访问页面的安全沙箱。
- `field` 在同一副本内唯一，目标须唯一。`property` 支持 `value`（默认）、`checked`、`disabled`、`placeholder`、`label`（aria-label）和无子元素的 `text`。使用字符串或布尔值做增量更新，`read` 读取插件状态及当前绑定输入值。宿主替换节点或更新子树结构时保留声明绑定的草稿；卸载、进入安全模式后释放。宿主文本或表单值变化不会同步给插件。
- 仅重建普通 HTML 布局、标签、按钮、textarea、文本/搜索输入与复选框。保留 ID、类名和有限的计算样式快照；不复制原文、表单值、业务属性、脚本、监听器或提交地址。表单降为容器，按钮不会提交原表单。文案和行为由插件显式提供；不保证还原伪元素、媒体查询和实时主题。
- 受保护区域、密码、一次性验证码和嵌套 Host 不投射。对不支持的控件（如普通 contenteditable、Select、文件、Canvas、自定义元素）或越过 400 个元素 / 深度 32 的模板，显示原因并设置 `slot.dataset.templateError`，不会显示不完整的副本。`[role=textbox][contenteditable]` 特例降级为空白 `textarea`，不复制富文本子树、提及或补全。

### 作用域与操作

`ref` 指向本宿主内的 CSS 选择器或 `@别名`，可写 `host:` 前缀。操作和查询必须写作用域：`reply:` 只查名为 reply 的副本，`self:` 只查本视图，`host:` 才能操作原件。`starsUI.query(address)` 返回唯一命中的元素或 `null`，不会退回全局搜索。入口脚本先注册处理器、设置初值，副本在脚本返回后挂载，建议在处理器里查询。手动改 DOM 不会自动回滚；要随卸载恢复，请使用声明式操作。

```html
<template target="reply:#send" op="before"><button type="button" id="clear">清空</button></template>
<star-event target="reply:#clear" type="click" op="replace" handler="clear"></star-event>
<script>starsUI.handlers({ clear: () => starsUI.update('reply', { draft: '' }) });</script>
```

如果要改动原件，请明确写出 `host:`。下面只改变原表单的位置，不会创建副本：

```html
<div id="dock"></div>
<template target="host:#compose" op="project" to="self:#dock"></template>
```

- `template` 支持 `before/after/prepend/append/hide/replace`。`project` 只接受 `host:` → `self:`，通过占位和固定定位同步尺寸、滚动，不改变 DOM 或焦点顺序；有裁剪或变换的祖先可能影响布局。同一原件只允许一次投射。目标缺失或多匹配时暂停，常见标识和子树变化后重新定位。避免因自身插入反复变化的选择器，如 `:last-child`。
- `star-event` 使用注册的 `handler` 或已有的 `command`，命令仍经过 Bridge 授权；只传事件类型、按键、适用的表单值，不传 DOM 节点。`op` 默认 `listen` 旁听；`before` 可同步调用 `event.cancel()`；`replace/redirect/prevent` 只执行优先级 `priority` 最大的一条（同级按注册顺序），失败不重放原操作。`after` 是延后的事件观察，**不表示后端成功**。`once` 限当前视图一次。键盘映射需指定 `key`，跳过组合输入、修饰键和长按重复。不能撤销更早的捕获事件或接管直接调用的业务函数。
- 限受信任视图，不向 iframe 提供宿主 DOM；拒绝跨 Host、受保护选择器、弹窗及敏感输入区。Shadow 是样式隔离，**不是不受信任代码的安全边界**。停用、故障或安全模式会释放映射和视图，退出安全模式后按原计划重新挂载。

**迁移旧实验声明**：不再接受 Slot 或事件的 `mode`。原模板去掉模式，原位操作直接写 `host:`，原件投射改用 `op="project"`，事件改用 `op`。原独立框架实例改为副本绑定与插件自己的行为；引擎不再提供组件注册表或 `starsUI.bind`。

## 本地开发与验证台（Home / Docs / Playground）

在 `packages/stars` 目录直接运行：

```bash
npm run dev        # 启动 Home / Docs / Playground 三页签一体化站点（默认 http://localhost:15188）
npm test           # 运行全部单元测试
npm run typecheck  # TypeScript 严格类型检查
npm run build      # 生产构建站点包
```

> 在当前 monorepo 内无需额外安装依赖，`scripts/run-tool.mjs` 会自动复用 `../../frontend/node_modules`，未来拆分独立仓库后自动优先使用本包 `node_modules`。

## 10 行快速上手

```ts
import { bootstrapStars, defineStarPlugin } from 'stars-ui';

// 1. 启动引擎并注册原生 <star-anchor>
const { engine } = bootstrapStars({
  protectedAnchors: ['security.guard'],
  onInteraction: (ev) => console.log('收到用户咨询回流:', ev),
});

// 2. 声明并挂载一个多视图便民插件
const demoPlugin = defineStarPlugin({
  id: 'quick-note',
  mounts: [
    {
      anchor: 'app.titlebar.right',
      op: 'insert',
      position: 'append',
      render: {
        kind: 'iframe',
        autoSize: 'both',
        html: `<button onclick="window.stars.execute('quick-note.ping')">✦ 点我</button>`,
      },
    },
  ],
  commands: {
    ping: () => ({ ok: true, time: Date.now() }),
  },
});

const uninstall = engine.use(demoPlugin);
```

在页面任意位置放置锚点：

```html
<star-anchor name="app.titlebar.right" inline></star-anchor>
<star-anchor name="chat.empty">
  <div>宿主默认欢迎页（插件崩溃或开启安全模式时瞬时恢复）</div>
</star-anchor>
```
