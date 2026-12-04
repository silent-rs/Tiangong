# @tiangong/plugin-sdk

天工插件 SDK：插件 UI 沙箱内访问宿主能力的统一客户端与类型定义。

## 安装

```sh
# 本地开发（仓库内引用）
yarn add @tiangong/plugin-sdk@file:../plugins/sdk
# 或直接把 src/index.ts 复制进工程
```

## 快速开始

插件 UI 入口（建议用 esbuild 等打包为单文件，`entry` 指向构建产物）：

```ts
import { createTiangongBridge, pluginStorage } from '@tiangong/plugin-sdk';

const bridge = await createTiangongBridge();

// 私有数据持久化（宿主落盘在插件 data 目录，无需逻辑层）
await pluginStorage.set(bridge, 'title', '我的看板');
const title = await pluginStorage.get(bridge, 'title');

// 带逻辑层的插件可调用自身 sidecar（sidecar.*，需声明 sidecar.invoke 权限）
const status = await bridge.call('sidecar.probe', '{}');

// 事件订阅（Shadow 容器；需在 manifest capabilities.events 声明命名空间）
const off = bridge.on('session.updated', (payload) => console.log(payload));
```

## 容器适配

Vue/React 的虚拟 DOM 是插件内部渲染方式，Shadow/iframe 是宿主容器，两者互不替代。
例如 Vue 插件通常仍声明 `sandbox: "shadow"`。

| 容器 | manifest 声明 | 通道 |
| --- | --- | --- |
| shadow（默认） | `"sandbox": "shadow"` 或缺省 | 宿主动态注入桥接、插件根节点、上下文与清理登记 |
| iframe | `"sandbox": "iframe"` | `postMessage` 协议 |
| native | 仅官方签名插件 | 官方 React 组件 |

`createTiangongBridge()` 自动探测容器并返回统一的 `HostBridge`：

```ts
interface HostBridge {
  call(method: string, payload: string): Promise<string>;
  on(channel: string, handler: (payload: string) => void): () => void;
}
```

Shadow 插件可用 `getShadowHostRuntime()` 挂载前端框架，并在宿主动态更新或卸载插件时释放实例：

```ts
import { createTiangongBridge, getShadowHostRuntime } from '@tiangong/plugin-sdk';

const runtime = getShadowHostRuntime();
const root = runtime?.root ?? document;
const target = root.querySelector('#app');

const stopContext = runtime?.onContextChange((context) => {
  console.log(context.session?.id);
});
runtime?.registerCleanup(() => {
  stopContext?.();
  // 在这里卸载 Vue/React 等框架实例
});

const bridge = await createTiangongBridge();
```

已有只使用 `bridge` 的 Shadow 脚本无需修改。Shadow 只隔离样式，与宿主共享
JavaScript 环境；不可信插件应声明 `iframe`。

独立窗口型 `extension.tab` 插件可通过 `runtime.registerTabPresentation?.(async (target) => { ... })` 注册当前实例的弹出／收回回调。宿主只在对应 Tab 上显示操作，回调收到 `window` 或 `docked`；插件切换同一实例的呈现方式，成功后用注册返回的函数报告状态。原生窗口关闭但实例仍保留时可报告 `window-hidden`，宿主提供恢复窗口的入口。拒绝收回时抛出错误，不报告成功。旧宿主不提供此接口，标签卸载时注册自动释放。

原生窗口型插件可调用 `await runtime.sampleTabAnchor?.()` 获取当前 Tab 内容区的锚点。`tracked` 包含宿主窗口标识和内容区屏幕矩形；新版 macOS 宿主还在同一次采样里提供可选的 `host_frame`（与 `rect` 同一 AppKit 屏幕坐标系、单位为点），用于跟随主窗位移；`hidden` 表示内容区不可见或被宿主浮层遮住；`unavailable` 表示当前平台或窗口状态不能可靠停靠。宿主只提供几何信息和 Tab 操作，插件自己负责内容、窗口布局和回退。

## 桥接方法命名空间

| 命名空间 | 能力 | 所需权限 |
| --- | --- | --- |
| `plugin.*` | 转发到本插件 WASM 逻辑层 | `bridge.call` |
| `storage.get/set/delete/list` | 插件私有数据读写 | `storage.private` |
| `session.*` | 按宿主版本渐进开放 | 见设计文档 6.3 |
| `tool.resolve` | Desktop TS 插件闭合自己声明的工具调用 | `tool.provide` |
| `app.open` | 打开本插件声明的拓展区 App | `app.use` + `extension.tab` 贡献 |

负载均为字符串（JSON 序列化），宿主不做业务解析。

声明了 `extension.tab` 的 App 插件应通过 SDK 决定是否自动展开拓展区：

```ts
import { openExtensionApp } from '@tiangong/plugin-sdk';

await openExtensionApp(bridge, {
  sessionId: invocation.session_id,
  instanceId: pageId,
  showPanel: invocation.arguments.open === true,
});
```

`showPanel` 缺省为 `true`；设为 `false` 时仍会建立正常、可见、可关闭的拓展区
顶部标签并计入在用标记，只是不自动展开拓展区面板（工具静默拉起）。插件工具
应尽量携带 `instanceId`：带编号的调用幂等聚焦同一标签；宿主内部在无插件 UI
接应时发起的兜底拉起（不带编号）与非当前会话的调用才会使用隐藏执行壳，不建
立可见标签。未声明 `extension.tab` 或缺少 `app.use` 权限时宿主会拒绝调用。

## Desktop TypeScript 工具提供器

纯 TypeScript 插件在 manifest 声明 `entrypoints: ["desktop"]`、`tools`、
`capabilities.tools=true`、`tool.provide` 权限和 `tool.*` 事件后，可以接收并闭合
自己声明的工具调用：

```ts
import { createTiangongBridge, createToolProvider } from '@tiangong/plugin-sdk';

const tools = createToolProvider(await createTiangongBridge());
tools.onRequested(async (invocation) => {
  await tools.resolve({
    invocation_id: invocation.invocation_id,
    status: 'answered',
    result: {
      ok: true,
      summary: JSON.stringify({ status: 'answered', result: true }),
      exit_code: 0,
    },
  });
});
tools.onClosed((closed) => console.log(closed.invocation_id, closed.status));
```

`status` 可为 `answered`、`expired` 或 `cancelled`。宿主保证调用只能闭合一次，
拒绝错插件、迟到和重复提交，并在插件未响应时按 manifest 的 `timeout_ms` 兜底。
默认交互处理器见 `plugins/tiangong-plugin-interaction`，它只是在这套通用协议上实现的一个
Desktop TS 工具插件。

## 接管消息显示（`session.message-item` + `render: "replace"`）

插件可为自己投递的消息声明渲染方式，由插件视图替换宿主默认的消息显示：

1. manifest 声明替换贡献（`render` 仅对 `session.message-item` 合法）：

   ```json
   { "slot": "session.message-item", "id": "im-message", "entry": "app/im-message.html",
     "sandbox": "shadow", "context": ["session", "message"], "render": "replace" }
   ```

2. 投递消息时携带渲染声明（`POST /api/v1/messages`）：

   ```json
   { "connector": "server-api", "channel_id": "<session_id>", "message": "用户原话",
     "instruction": "只给模型看的说明（界面不显示）",
     "render": { "plugin": "<插件 id>", "view": "im-message", "data": { "channel": "微信私聊" } } }
   ```

   界面内由插件发起的输入（`session.input.sendText`，需 `session.write` 权限）同样可带
   渲染声明，只填 `view` 与 `data`——`plugin` 由宿主固定为调用方；`view` 应是调用方
   自己声明的 replace 贡献，找不到时消息按默认样式显示：

   ```ts
   await bridge.call('session.input.sendText', JSON.stringify({
     text: '识别文本',
     render: { view: 'voice-bubble', data: { duration_s: 3 } },
   }));
   ```

3. 视图从 `context.message` 读取正文与 `render.data`：

   ```ts
   runtime?.onContextChange((context) => {
     const data = context.message?.render?.data;
     // 按 data 渲染卡片；正文用 context.message?.text
   });
   ```

约定：`render.data` 序列化后不超过 16KB；插件缺失、停用或未声明该视图时宿主按
默认方式显示正文，因此正文应保持可读。插件接管整条消息的显示：附件（含随
sendText 发送的录音等）由插件从 `context.message.attachments` 读取并自行渲染
（`url` 为宿主解析好的可显示地址），宿主不再在插件视图下方附加媒体；回退默认
显示时附件按普通文件显示。
带渲染声明的用户消息不可编辑。

## 工具视图（`session.message-item` + `render: "replace"` + `tools`）

工具行统一显示「工具名 + 参数摘要」，展开区默认以文本显示参数与结果。插件可为
自己的工具声明视图，接管展开区的渲染（运行中与完成后都由该视图渲染）：

```json
{ "slot": "session.message-item", "id": "diff-view", "entry": "app/diff-view.html",
  "sandbox": "shadow", "context": ["session", "message"], "render": "replace",
  "tools": ["file_write:action=replace", "file_write:action=patch"] }
```

- `tools` 项为本插件工具原名，或 `工具名:参数=取值` 特指某类调用；特指优先于通用。
- 可选 `titles`：工具行标题，键与 `tools` 同格式（如 `{"file_read": "读取文件", "file_read:action=list": "列出目录"}`），
  键的工具名须在 `tools` 中，标题 1-32 字；未声明时工具行显示通用标题「工具调用」（悬停可见工具名）。摘要仍由宿主按参数通用生成。
- 视图从 `context.message.render.data` 读取调用原始数据（见 SDK `ToolViewData`：
  `tool_call_id`、`tool_name`、`arguments`、`status`、`output`、`duration_ms`），
  状态变化时经 `onContextChange` 收到更新。
- 未声明视图、插件缺失或停用时宿主以文本默认显示，插件无需为此兜底。

## 主题

iframe 容器在挂载及主题、会话切换时通过 `tiangong_host_context` postMessage
接收上下文。Shadow 容器中的 CSS 变量会从 App 根节点自然继承，插件 UI 直接使用
`var(--background)` 等变量即可跟随主题，不需要订阅或复制颜色；
`onContextChange` 只用于会话等非样式上下文。Shadow 脚本确实需要在 JavaScript
中判断当前主题时，可直接读取 App 根节点的 class 或计算后的 CSS 变量。
