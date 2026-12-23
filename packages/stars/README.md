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

## 插件声明 UI 引用与事件映射

运行 `yarn --cwd packages/stars dev --host 127.0.0.1`（仓库根目录），进入 [Playground → UI 引用与事件实验](http://127.0.0.1:15188/#playground/ui)。切换旁听、原位改造、投射原件和独立实例，观察两列草稿、发送计数及执行记录。所有发送均为本页模拟，不连接模型。

下面的声明放在 **trusted Shadow** 视图的入口 HTML 中。宿主只需 `Stars.attach(root)`，已有页面不必预留 Slot。`ref` 是繁星协议，不是浏览器原生跨树引用；仅使用当前宿主范围内的唯一匹配。DOM 事件通过当前根节点捕获，不改写框架监听器。

```html
<slot name="input" ref="#composer" mode="target"></slot>
<template target="input:.actions" op="prepend"><button type="button" class="phrase">短语</button></template>
<star-event target="input:.phrase" type="click" mode="replace" handler="phrase"></star-event>
<star-event target="input:.send" type="click" mode="redirect" command="demo.send"></star-event>
<star-event target="input:textarea" type="keydown" key="Enter" mode="redirect" command="demo.send"></star-event>
<script>
  starsUI.handlers({ phrase: () => bridge.execute('demo.phrase') });
</script>
```

- `ref` 支持 ID、CSS 选择器或 `@别名`。`target` 模式只建立原位引用；`project` 保留真实 DOM 和原业务状态，用占位、固定定位、滚动和尺寸同步进行**视觉投射**，卸载恢复。只适用于有尺寸、无特殊裁剪/变换祖先的可见区域，不克隆组件，不改变 DOM 顺序和焦点顺序。一个节点同时只接受一次投射。
- `target="host:选择器"` 指向当前宿主，`self:` 指向自己的 Shadow，`input:` 在命名引用下定位。模板支持 `before/after/prepend/append/hide/replace`；可同时使用原有的引擎样式和图层算子。目标缺失或多匹配时暂停；子树、常见标识变化后重新定位。避免选择依赖插入位置变化的 `:last-child` 等表达式。插件声明在初次挂载时解析，变更声明请重新挂载。
- `star-event` 使用注册的 `handler` 或已有的 `command`，命令仍经过 Bridge 授权；只传事件类型、按键、适用的表单值，不传 DOM 节点。`listen` 旁听；`before` 可同步调用 `event.cancel()`；`replace/redirect/prevent` 只执行优先级 `priority` 最大的一条（同级按注册顺序），失败不重放原操作。`after` 是延后的事件观察，**不表示后端成功**。`once` 限当前视图一次。键盘映射需指定 `key`，跳过组合输入、修饰键和长按重复。不能撤销更早的捕获事件或接管直接调用的业务函数。
- `mode="instance"` 不是 DOM 克隆。宿主在根部一次注册：`Stars.attach(root, { components: { 'chat.composer': mountComposer } })`。工厂接收 `(node, provider)`，返回 `{ update(state), dispose() }`。只有当前 Host 注册的名称才可实例化，视图卸载时自动释放。例如 `<slot name="input" ref="@chat.composer" mode="instance" on:send="demo.send"></slot>`：入口脚本同步调用 `starsUI.bind('input', provider, initialState)`，后续通过 `starsUI.update('input', state)` 刷新完整状态。`on:send` 将动作参数转给已注册命令。绑定名默认为 Slot 名，不可在同一视图重复使用。
- 限受信任视图，不向 iframe 提供宿主 DOM；拒绝跨 Host、受保护选择器、弹窗及敏感输入区。Shadow 是样式隔离，**不是不受信任代码的安全边界**。停用、故障或安全模式会释放映射和视图，退出安全模式后按原计划重新挂载。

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
