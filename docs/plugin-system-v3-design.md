# 天工（Tiangong）插件系统增量改造设计方案：以 `<TgAnchor>` 为核心的动态界面扩展

> 状态：待实施设计基线（Consolidated Draft）
> 日期：2026-12-01
> 关联基线：[`./plugin-development.md`](./plugin-development.md)、[`./plugin-runtime-lifecycle.md`](./plugin-runtime-lifecycle.md)、[`./plugin-runtime-module-boundaries.md`](./plugin-runtime-module-boundaries.md)

天工后端的 `sidecar` 进程管理、OS 沙箱、签名验证与工具聚合桥已趋于成熟；当前插件“形态单一、拓展边界窄”的真正瓶颈在于**前端仅有固定宽高盒子的静态 Slot 追加**。

本方案以 **`<TgAnchor>` 统一锚点引擎** 为核心主轴，配合最小必要的容器、状态与输入桥增强，在 **`tiangong-core` 零改动、`tiangong-config` 零改动、中枢模式零改动、插件间零依赖** 的前提下，彻底打开天工的动态页面调整与能力扩展上限。

---

## 1. 明确保持不变的部分（本次零改动）

| 模块 / 机制 | 结论与依据 |
| :--- | :--- |
| **`tiangong-core`（瘦 Core）** | **零改动**。Core 仅负责 Loop + Compress；`mcp`、`skill`、`prompt`、`memory`、`subagent`、`interaction` 保持独立插件。（工具前置拦截钩子属执行流独立议题，不与本次 UI 扩展混做。） |
| **`tiangong-config`（`app.json`）** | **零改动**。插件配置与持久化统一使用既有的插件自有存储（`~/.tiangong/data/<plugin_id>/` 与 `storage.*`），无需在宿主 `TiangongConfig` 中增加冗余的 `extra` 扩展槽。 |
| **中枢模式（Central Mode）** | **零改动**。保持中枢集中式会话与 Workspace + Worker 分离的一等架构。 |
| **插件间零依赖** | **零改动**。严格维持 `Plugin ↔ Host` 星型隔离，不做跨插件依赖或跨插件目录互扫（随包提示词已由现有 `prompt: [{"type": "file"}]` 原生支持）。 |
| **Sidecar 协议、沙箱与 `RuntimeCorePlugin`** | **零改动**。`stdio` 帧协议、Token 握手、三平台沙箱写域、自制插件 KV Cache 固定通道及拓展区 `instance_resources` 实例归属契约全部保持原状。 |
| **SDK 主接口与 `BackgroundPluginHost`** | **保持兼容**。前端继续沿用 `@tiangong/plugin-sdk` 的 `createTiangongBridge()` 单一接口；保留 `BackgroundPluginHost.tsx` 继续承接纯 Desktop TS 工具插件。 |

---

## 2. 改造全景：`1 个核心 + 3 个配套 + 1 项存储加固`

```mermaid
flowchart LR
    State["配套 2：state.* 只读状态\n(前端 useStore 按需节流转发)"] --> Anchor["核心：<TgAnchor> 锚点引擎\n(insert / replace / layer / popover / style\n+ 根锚点 CSS 变量与多语言字典)"]
    Iframe["配套 1：PluginIframe 升级\n(MessagePort + 断网 CSP + ResizeObserver)"] --> Anchor
    Anchor --> Bridge["配套 3：双向联动微扩展\n(visibility:['app'] + session.input.attachContext)"]
```

| 层级 | 改造项 | 现状局限 | 具体改动 | 涉及路径 |
| :--- | :--- | :--- | :--- | :--- |
| **核心主轴** | **1. `<TgAnchor>` 统一锚点渲染与五算子引擎** | 散落多个专用 `*PluginHost.tsx`（如 [`SessionInputPluginHost.tsx`](../frontend/src/components/SessionInputPluginHost.tsx)），写死固定宽高框，仅能往盒子里追加静态块 | 用通用 `<TgAnchor id="..." scopeId?>`（DOM 标记 `[data-tg-anchor="<id>"]`）在 React Fiber 外侧维护隔离挂载槽，支持 **`insert` / `replace` / `layer` / `popover` / `style`** 五种算子及根锚点 `app.root` 的 CSS 变量/多语言字典可逆叠加 | `frontend/src/components/`、`crates/plugin/tiangong-plugin-runtime/src/contract/` |
| **配套 1** | **2. `PluginIframe` 安全通信与自适应尺寸** | [`PluginIframe.tsx`](../frontend/src/components/PluginIframe.tsx) 走全局 `window.message` 广播、缺默认断网 CSP、不支持随内容伸缩宽高 | 升级为 `MessageChannel` 点对点私有 `MessagePort` + 默认注入 `connect-src 'none'` CSP + `ResizeObserver` 宽高自适应同步 | `frontend/src/components/PluginIframe.tsx`、`plugins/sdk/src/index.ts` |
| **配套 2** | **3. 宿主只读状态按需转发（`state.*`）** | 插件拿不到会话运行阶段、上下文水位与实时 TPS 指标 | Rust 零新增广播（仅做 `bridge_subscribe` 权限校验）；前端从现有 [`useStore.ts`](../frontend/src/store/useStore.ts) 按需节流转发 `workbench`、`session.meta`、`session.metrics`，不可见时自动暂停 | `bridge/mod.rs`、`frontend/src/components/PluginSandbox.tsx`、`frontend/src/store/` |
| **配套 3** | **4. 私有 UI 工具隔离与输入框上下文胶囊** | 清单 `tools` 一律进 LLM；面板交互结果无法作为胶囊挂回输入框 | `ToolDecl` 增加可选 `visibility: ["model" \| "app"]`（仅 `"app"` 时对 LLM 隐藏）；`session.input.*` 新增 `attachContext` 挂载输入框待发送胶囊 | `contract/manifest.rs`、`bridge/core_bridge.rs`、`src-tauri/src/session_input.rs` |
| **底座加固** | **5. `bridge` 存储并发锁与死分支清理** | [`bridge/mod.rs`](../crates/plugin/tiangong-plugin-runtime/src/bridge/mod.rs) 中 `storage.set` 无锁原地截断写易丢键；残留未实现的死分支 | `bridge-storage.json` 增加 per-plugin `Mutex` 与「临时文件 + `sync_all` + 原子 `rename`」；收拢单插件卸载回滚，清理空 `native` 分支与 `TERMINAL_HANDLER`/`BROWSER_HANDLER` 死槽位 | `crates/plugin/tiangong-plugin-runtime/`、`PluginSandbox.tsx` |

---

## 3. 核心与配套接口契约

### 3.1 核心：`<TgAnchor>` 锚点协议与五种改造算子

#### 为什么用 `<TgAnchor id="...">` 而不是裸 `getElementById`？

直接对 React 管理的节点调用 `appendChild` / `replaceWith` 会破坏 React Fiber 子节点链表，重渲染会被冲掉，卸载时更会抛出 `Failed to execute 'removeChild'` 白屏异常；同时消息卡片、思考块等多实例元素无法用唯一 HTML `id` 寻址。

`<TgAnchor id="composer.box" scopeId={...}>` 在主界面关键节点（`app.root`、`app.titlebar`、`sidebar.nav`、`chat.viewport`、`composer.box`、`composer.toolbar`、`message.card`、`message.thought`、`extension.panel`）输出 `[data-tg-anchor="<id>"]`，并在 React 虚拟 DOM 子树**平级外侧**开辟独立 Portal 槽，使插件渲染与 React 调和物理隔离，且一个通用组件即可收拢替代现有的专用 `*PluginHost.tsx`。

#### 五种锚点改造算子（在现有 `ui.contributions[]` 上增量支持）

| 算子 `op` | 对目标锚点 `[data-tg-anchor="<id>"]` 的效果 | 支撑的典型形态 |
| :--- | :--- | :--- |
| **`insert`** (`before \| after \| prepend \| append`) | 在锚点前/后/首/尾插入宽高自适应（`ResizeObserver`）的自由视图，去掉固定宽高框限制 | 顶栏速率胶囊、输入栏水位指示器、消息扩展动作按钮 |
| **`replace`** | 接管替换该锚点的默认子树（插件停用或异常时自动回退宿主默认组件） | 自定义空会话引导页、重绘思考过程块、消息/工具自定义视图 |
| **`layer`** (`backdrop \| overlay`) | 以 `position: absolute; inset: 0` 贴合在目标锚点的背景底层或前景顶层（可控 `pointer-events`） | 对话视口动态氛围背景层、输入框呼吸流光层、覆盖式语音面板 |
| **`popover`** | 运行时调 `bridge.call("ui.present", ...)` 以锚点坐标为基准在顶层 Portal 弹出浮层 | 彻底解决 `20px` 行内微件（如 `coding` 分支切换器）被容器裁剪、无法弹出下拉面板的问题 |
| **`style`** | 仅允许以 `[data-tg-anchor="<id>"]` 为选择器前缀注入受控 CSS 规则；针对 `app.root` 支持叠加白名单 CSS 变量（`css_tokens`）与多语言翻译字典（`i18n_messages`） | 零 JS 改造输入框毛玻璃/弹簧动效、全局换肤、界面多语言包（停用插件即自动剥离回滚） |

向后兼容：存量插件声明的旧 `slot`（如 `session.input-action`、`session.input-status`、`global.status-item`）自动映射为对应锚点的 `op: "append"`，存量 22 个插件零改动。

---

### 3.2 配套 1：`PluginIframe` 安全代驾与自适应升级

坚持「**`iframe` 永不直连 `sidecar` 本地端口，全走宿主代驾**」：

1. **默认注入断网 CSP**：`srcDoc` 默认注入 `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'`，在浏览器内核层封死扫描或直连本地端口；
2. **`MessageChannel` 私有 `MessagePort`**：宿主挂载 `iframe` 时创建 `MessageChannel` 并将 `port2` Transfer 进该 `iframe`，替代全局 `window.addEventListener('message')`；宿主在调用 `api.bridgeCall(pluginId, ...)` 时硬绑定权威 `plugin_id` 与 `session_id`，只允许路由到本插件自身的 `stdio` Sidecar；
3. **`ResizeObserver` 自适应尺寸**：SDK 对行内挂载视图自动监听内容尺寸并经 `MessagePort` 同步宿主外框宽高（透明底、无多余滚动条），使行内小微件也能安全运行在 `iframe` 中。

---

### 3.3 配套 2：宿主只读状态按需转发（`state.*`）

不新增任何 Rust 后端广播链路，直接复用前端 [`useStore`](../frontend/src/store/useStore.ts) 已持有的实时状态：

- **订阅与权限**：插件调 `bridge.on("state.<domain>", cb)` 时，Rust 仅经现有 `bridge_subscribe` 校验一次权限（`workbench` 免额外权限；`session.meta` 需 `session.meta` 权限；`session.metrics` 需 `metrics.read` 权限，且不含任何聊天正文与密钥）；
- **按需节流与休眠**：无插件订阅时零监听零开销；订阅建立即发一次当前快照，离散状态（主题、会话切换、`phase` 阶段）变化即推，流式高频指标（`tps`、`output_tokens`）按 250ms～500ms 节流推送；视图 `visible === false` 时自动暂停推送，恢复可见时补发最新快照；
- **Sidecar 侧不推流**：宿主不向 `sidecar` 的 `stdio` 管道主动广播高频状态，避免阻塞管道或唤醒按需进程。

---

### 3.4 配套 3：私有 UI 工具隔离与输入上下文胶囊

1. **`ToolDecl.visibility`（增量可选字段）**：支持 `["model" | "app"]`（缺省两者皆可）。仅声明 `["app"]` 的工具在 `RuntimeCorePlugin::aggregate_tool_specs` 中过滤，**不暴露给 LLM、不占 Context Token、不扰动 KV Cache**，专供本插件 UI 经 `sidecar.<name>` 读写自有数据（数据落盘在插件既有的 `~/.tiangong/data/<plugin_id>/`）。
2. **`session.input.attachContext`（需 `session.write` 权限）**：插件视图可将用户在面板内勾选/生成的上下文 `{ id, label, text, attachments? }` 挂载为输入框上方的可移除胶囊，随下一条用户消息一并提交。

---

### 3.5 底座加固：`bridge` 存储原子化与死分支清理

1. **`bridge-storage.json` 并发安全**：在 `bridge/mod.rs` 中为每个插件的键值存储增加进程内 `Mutex`，并将 `std::fs::write` 原地截断写改为「同目录临时文件 → `sync_all` → 原子 `rename`」，消除同一插件多视图并发 `storage.set` 丢键与半截脏读隐患（插件 Sidecar 自有数据存于 `data/<plugin_id>/sidecar/`，与宿主代管的 `bridge-storage.json` 互不抢写）。
2. **清理无用死代码与收口卸载**：插件停用/升级/卸载时统一回收其注册的锚点视图、样式/字典 Patch 与事件订阅（Windows 换代/卸载前先终止 Sidecar 释放文件句柄）；删除 `PluginSandbox.tsx` 空置的 `native` 分支、`bridge/mod.rs` 未使用的 `TERMINAL_HANDLER`/`BROWSER_HANDLER` 槽位，并将 `manifest.rs` 中的 `command`/`terminal` ID 特判归入 `host_policy`。

---

## 4. 实施顺序（两步闭环）

1. **第一步（底座与容器准备）**：完成 `bridge-storage` `Mutex` + 原子写、死槽位清理，以及 `PluginIframe` 的 `MessagePort` + 默认 CSP + `ResizeObserver` 自适应升级。
2. **第二步（`<TgAnchor>` 核心与数据联动）**：落地 `<TgAnchor>` 五算子（含 `app.root` 样式/多语言字典叠加）、前端 `useStore` 按需节流的 `state.*` 转发，以及 `ToolDecl.visibility` 与 `session.input.attachContext`。
