# 天工（Tiangong）插件系统升级设计方案：以「繁星（Stars）」纯前端引擎为核心的动态界面与 A2UI 扩展

> 状态：已定稿实施基线（Finalized v3 — Stars Architecture）
> 日期：2026-12-10
> 关联基线：[`./plugin-development.md`](./plugin-development.md)、[`./plugin-runtime-lifecycle.md`](./plugin-runtime-lifecycle.md)、[`./plugin-runtime-module-boundaries.md`](./plugin-runtime-module-boundaries.md)

天工后端的 `sidecar` 进程管理、OS 沙箱、签名验证与工具聚合桥已趋于成熟；当前插件“形态单一、拓展边界窄”的真正瓶颈在于**前端仅有写死在 React 壳里的静态 Slot 追加**。

本方案坚持 **「后端稳态收敛、前端自由演进、失败自动回退」** 原则：
- 在 **`tiangong-core` 零改动、`tiangong-config` 零改动、中枢模式零改动、插件间零依赖、存量插件零破坏** 的前提下；
- 孵化一套**完全独立、零运行时依赖、框架无关（不依托 React）**的纯前端动态 UI 插件引擎——**繁星（Stars）**（位于 `packages/stars/`，未来成熟后可直接拆出为独立开源仓库）；
- 由「繁星」统一承接 **静态插件 UI 贡献、运行时动态 Surface、以及 LLM 直出前端代码（Generative A2UI）**，在强隔离与三层回退兜底保障下打开动态工作台上限。

---

## 1. 明确保持不变的部分（本次零改动）

| 模块 / 机制 | 结论与依据 |
| :--- | :--- |
| **`tiangong-core`（瘦 Core）** | **零改动**。Core 仅负责 Loop + Compress；`mcp`、`skill`、`prompt`、`memory`、`subagent`、`interaction` 保持独立插件。（工具前置拦截钩子属执行流独立议题，不与本次 UI 扩展混做。） |
| **`tiangong-config`（`app.json`）** | **零改动**。插件配置与持久化继续使用插件自有存储（Sidecar 数据位于 `~/.tiangong/data/<plugin_id>/`，桥接 KV 位于 `~/.tiangong/plugins/<plugin_id>/data/bridge-storage.json`），不在 `TiangongConfig` 中新增冗余 `extra` 槽。 |
| **中枢模式（Central Mode）** | **零改动**。保持中枢集中式会话与 Workspace + Worker 分离的一等架构；`InputOverlayPluginHost` 与 `InteractionPluginHost` 维持现有编排器不变。 |
| **插件间零依赖** | **零改动**。严格维持 `Plugin ↔ Host` 星型隔离，不做跨插件依赖或跨插件目录互扫（随包提示词已由 `prompt: [{"type": "file"}]` 原生支持）。 |
| **Sidecar 协议、沙箱与 `RuntimeCorePlugin`** | **零改动**。`stdio` 帧协议、Token 握手、三平台沙箱写域、自制插件 KV Cache 固定通道及拓展区 `instance_resources` 实例归属契约全部保持原状。 |
| **存量插件与 SDK 兼容** | **100% 兼容**。存量 19 个旧 `slot` 自动映射至对应锚点；存量 9 个手写裸 `window.parent.postMessage` 的官方 iframe 页面经双轨协议无缝兼容；`@tiangong/plugin-sdk` 保持 `createTiangongBridge()` 主接口不变；保留 `BackgroundPluginHost.tsx` 承接纯 Desktop TS 工具插件。 |

---

## 2. 总体架构：独立纯前端引擎「繁星（Stars）」+ 天工薄适配 + 稳态底座

```mermaid
flowchart TB
    subgraph Rust["Rust 稳定后端（最小增量）"]
        Storage["bridge-storage 并发锁 + 原子写\n死分支与 host_policy 清理"]
        Contract["放开通用锚点语法 + 旧 Slot 映射\nToolDecl.visibility + state.* 鉴权\nsession.input.attachContext / detachContext"]
    end

    subgraph Stars["packages/stars（独立纯前端引擎 · 零依赖 · 零 React · 零 Tauri）"]
        Engine["StarsEngine\n在线锚点表 · Mount/Surface 表 · when 条件\n优先级回退栈 · 熔断器 · 安全模式 · Owner 原子回收"]
        Element["原生 Web Component <star-anchor>\n浏览器原生生命周期 · 任何框架/纯 HTML 递归嵌套\n五算子: insert / replace / layer / popover / style"]
        Sandbox["分级信任沙箱载体\nIframeHost (MessagePort + 断网 CSP + 错误/白屏探针 + ResizeObserver)\nShadowHost (仅 trusted 放行)"]
        Support["StyleManager (规则级 CSS 防逃逸 + light/dark tokens)\nPopoverHost · StateHub (按需节流 + 不可见休眠) · GuestBridge"]
    end

    subgraph Host["天工前端薄适配（frontend/src/plugin-host/）"]
        Adapter["对接 Tauri Bridge / plugins_changed / useStore + liveTpsTracker\n现有 React UI 以最低优先级注册为默认兜底层"]
        A2UI["Generative A2UI（LLM 直出 HTML/CSS/JS/SVG/Canvas）\n强制 trust='ephemeral' 断网 iframe + 探针秒级回退 + attachContext 回流"]
    end

    Rust <--> Adapter
    Adapter <--> Stars
    A2UI --> Engine
```

### 目录边界（从第一天按「可独立拆仓」组织）

```text
packages/stars/                  # 独立纯前端引擎（零 runtime 依赖，零 React，零 Tauri）
  package.json                   # 独立单测与 Playground 脚本（暂不发布 npm）
  src/
    types.ts                     # 核心契约类型
    core/                        # StarsEngine、when 条件求值、回退栈、熔断器、安全模式
    element/                     # 原生 Web Component <star-anchor>
    sandbox/                     # CSP/探针注入器、IframeHost、ShadowHost
    style/                       # 规则级 CSS 防逃逸校验器、StyleManager（局部 CSS + 分主题 tokens）
    popover/                     # 顶层 Portal 锚点浮层管理
    state/                       # 通用只读状态转发器 StateHub
    guest/                       # Guest 端统一通信客户端（MessagePort / Shadow / 旧 postMessage 双轨）
  tests/                         # 独立 Vitest + jsdom 完整单测
  playground/                    # 脱离天工的独立交互验证台（原生 HTML/TS，验证全部核心机制）

frontend/src/plugin-host/        # 天工薄适配层（接入阶段创建）
```

---

## 3. 核心设计契约

### 3.1 「繁星（Stars）」纯前端引擎核心

#### 为什么用原生 Web Component `<star-anchor>` + 根部无埋点 `DomTargetManager` 双轨模式？
1. **框架无关与可孵化**：基于浏览器原生 Custom Elements v1 + Shadow `<slot>`，零 React 依赖，可无缝放入 React、Vue、Svelte、纯 HTML，甚至在插件视图内部递归声明子 `<star-anchor>`。
2. **根部单一接入，业务组件零侵入**：在存量大型 React 宿主（如天工）中，无需在十几个业务组件里手写静态 `<star-anchor>` 埋点；仅需在应用根部初始化一次繁星，`DomTargetManager` 即可通过根部集中映射表（`targetAliases`）或 `selector` 非破坏式挂载五算子：
   - 绝不移动、包裹或删除任何 React 原有 DOM 节点；`replace` 通过 `data-star-replaced` 隐藏原节点并紧邻插入 `<star-mount-proxy>`，故障或安全模式秒级无损恢复原 React 状态；
   - `layer` / `popover` 渲染在 `#root` 之外的独立 Portal 层；`MutationObserver` 仅在存在活跃动态选择器挂载时启用且只监听 `childList`（忽略 AI 流式文本 `characterData`），空闲零开销；
   - 受保护安全区选择器黑名单（`protectedSelectors`）拦截受保护区自身、内部节点及包裹受保护区的祖先 `replace`。
3. **显式 `<star-anchor>` 保留给根挂载与递归自举**：显式 `<star-anchor>` 仍用于根锚点 `app.root`、纯繁星自举页面以及插件内部递归声明的子锚点，两轨无缝互补。

#### 五种界面算子与优先级回退栈

| 算子 `op` | 行为与效果 | 典型场景 |
| :--- | :--- | :--- |
| **`insert`** (`before \| after \| prepend \| append`) | 按 `order` 权重在目标锚点指定位置插入宽高自适应（`ResizeObserver`）视图 | 顶栏微件、输入栏状态项、会话列表徽章、消息操作按钮 |
| **`replace`** | 维护**优先级回退栈** `[宿主默认, 插件, 运行时/A2UI]`；栈顶异常/超时/卸载即刻弹栈恢复下一层 | 空会话引导页、自定义思考块、工具/消息视图、甚至替换 `workbench.body` / `app.shell` |
| **`layer`** (`backdrop \| overlay`) | 以 `position: absolute; inset: 0` 贴合锚点背景层或前景顶层（可控 `pointer_events`） | 视口氛围背景、输入框流光层、全窗口 `app.root` 悬浮球/命令面板/抽屉 |
| **`popover`** | 运行时经 `ui.present` 以锚点坐标为基准在顶层 Portal 弹出浮层，支持点击外部 / Esc 关闭 | 解决行内小微件（如 `coding` 分支切换器）被容器裁剪无法展开下拉面板的问题 |
| **`style`** | 规则级校验的受控 CSS（选择器列表中**每一段**必须以 `[data-star-anchor="<id>"]` 为前缀且禁止顶层 `+`/`~` 兄弟组合器越界、`@keyframes` 强制带 `star-<owner>-` 命名空间前缀，禁止 `@import`/`@layer` 与外链 `url(http/https)`）；根锚点 `app.root` 支持白名单分主题 `css_tokens`（`light` / `dark`） | 输入框毛玻璃/动效、全局换肤（同步更新 iframe 与独立弹窗，停用即原子剥离回滚） |

#### 分级信任沙箱载体（统一正式插件与 Generative A2UI）

| 信任级别 `trust` | 允许载体 | 通信与能力边界 | 适用来源 |
| :--- | :--- | :--- | :--- |
| **`trusted`** | `shadow` / `iframe` | 完整走宿主 `BridgeAdapter` 权限校验 | 官方签名 / 显式信任的已安装插件 |
| **`sandboxed`** | 仅 `iframe` | `sandbox="allow-scripts"` + 默认断网 CSP + 私有 `MessagePort`（兼容旧 `postMessage`）+ 按清单权限路由 | 第三方 / 普通隔离插件 |
| **`ephemeral`** | **强制仅 `iframe`** | 强制断网 CSP + 封闭私有 `MessagePort`（不向沙箱全局暴露端口）+ **引擎层硬白名单**（默认仅放行 `ui.dismiss`、`ui.present`、`ui.updateSelf`、`ui.respond`、`ui.cancel`、`session.input.attachContext`、`session.input.detachContext`、`session.input.insertText`），物理拦截 `commands.*` / `events.emit` / `sidecar.*` / `storage.*` / `webview.*` / `dialog.*` / `app.*` | **LLM 实时直出的 Generative A2UI 与交互式咨询组件** |

#### 跨区通信与 LLM 咨询反馈闭环
1. **LLM 交互式咨询闭环（`ui.respond` / `ui.cancel`）**：LLM 直出向用户咨询的交互组件（表单/选择器/确认卡）挂载时声明 `interaction: { fallbackPrompt }`；用户点击提交经 `window.stars.respond(data)` 回流至宿主 `onInteraction`（附带单次幂等锁 + 探针固化原生 `navigator.userActivation` 手势校验，拦截恶意脚本 `onload` 静默自提交）；若咨询界面本身崩溃/白屏/超时，`<star-anchor>` 自动降级为宿主原生答复卡片（展示 `fallbackPrompt` + 文本框 + 提交/取消/重试），确保对话流程永不断链。
2. **1 对 1 请求-响应 `CommandBus`（命令调用与双向 RPC）**：宿主可经 `engine.commands.registerHost` 暴露工作台功能（如主题切换、新建会话、写入草稿）；正式插件（`sandboxed`/`trusted`，跨 `iframe`/`shadow`/`element`）可经 `window.stars.handle('<ownerId>.*', fn)` 暴露自身功能，其他便民插件在宿主授权钩子 `authorizeCommand` 放行下经 `window.stars.execute(id, args)` 异步调用并拿到返回值。强制 `<ownerId>.*` 防劫持前缀、卸载/故障自动注销、`ephemeral` 硬拦截与安全模式暂停。
3. **1 对多命名空间 `EventBus`（Pub/Sub 广播）**：宿主可经 `engine.eventBus.emitHost` 广播状态事实，正式插件仅允许经 `window.stars.emit('<ownerId>.*', payload)` 发布自身命名空间事件，订阅端支持精确匹配与 `<ns>.*` 前缀通配；与 1 对 1 `CommandBus` 分工互补，彻底避免“命令劫持”和“多订阅者结果歧义”。

#### 三层容错与逃生安全网（引擎原生内置）
1. **Iframe 内置轻量探针**：宿主组装 `srcDoc` 时自动在 `<head>` 顶部先注入断网 CSP `<meta>`，再注入极简探针脚本——自动施加宿主 `--host-*` 主题变量与 `color-scheme`、监听 `ResizeObserver` 尺寸、暴露极简 `window.stars` 零依赖 API（让 LLM 直出 HTML 无需任何打包器即可交互）、并捕获 `window.onerror` / `unhandledrejection` 及首帧空白检测回传宿主。
2. **自动回退 + 故障熔断器**：同步/异步挂载报错、探针上报运行时错误、渲染超时或空白崩溃 → `replace` 自动弹栈恢复宿主默认视图，其余算子自动降级为宿主可定制兜底条（查看源码 / 重试 / 关闭）；同一挂载项连续故障达到阈值自动熔断。
3. **安全模式与受保护区**：内置 `engine.setSafeMode(true)` 一键旁路全部界面改造（天工侧绑定全局快捷键与恢复条）；插件管理页、权限/安装确认框、沙箱告警等安全敏感区不挂 `<star-anchor>`，确保任何情况下用户都能关闭异常插件。
4. **Owner 级原子回收**：`engine.disposeOwner(ownerId)` 一次性清空该插件或临时会话注册的全部静态锚点、动态 Surface、浮层、样式表、主题变量与状态订阅。

---

### 3.2 天工侧配套契约（后端最小稳态增强）

1. **Rust 后端锚点解耦与 `ui.contributions[]` 扩展**：
   - 不再以固定 `BUILTIN_SLOTS` 白名单卡死前端演进：改为通用点分语法校验（`group.name[.sub]`），同时保留 19 个存量 `slot` 的自动归一化映射；前端不存在某锚点时运行期静默忽略。
   - `UiContributionDecl` 增量支持 `anchor`（与旧 `slot` 兼容）、`op`、`position`、`layer`、`pointer_events`、`order`、`when`、`style`、`css_tokens`；`op: "style"` 时允许省略 `entry` HTML 并将样式资源纳入 `validate_ui_artifacts`。
   - 前端铺开宏 / 中 / 微三层语义锚点树（`app.root`、`app.shell`、`workbench.banner`、`workbench.dock.left|right|bottom`、`app.titlebar.left|center|right`、`sidebar.header|nav|session-item|footer`、`chat.viewport|empty`、`message.card|actions|thought|code-block`、`composer.box|toolbar|actions|footer`、`extension.panel|tabbar`），同步更新 `remote/policy.rs` 对话侧策略。
   - 国际化 `i18n_messages` 因现网前端尚无 `t()` 体系，本次不在核心主线强推全站文案抽离，留作后续独立扩展。
2. **宿主只读状态按需转发（`state.*`）**：
   - 桌面主窗口由 Host 筛选并发布公共字段：普通繁星插件直接订阅 `state.workbench`、`state.session.runtime`、`state.session.metrics`、`state.workspace.status`，无需 `permissions`、`capabilities.events` 或 Rust IPC，不包含会话 ID 和工作区路径。临时界面仍仅允许 `state.workbench`。
   - 真实 ID 和完整路径分开授权：`state.session.meta` 需 `session.meta`，`state.workspace` 需 `workspace.read`。Rust `bridge_subscribe` 校验插件、`capabilities.events`、受控域白名单与对应权限，不登记后端推流。其他能力调用权限不变。
   - 前端 `StateHub` 按需挂接 `useStore` 与 `liveTpsTracker`；绑定会话的视图不接收其他会话的快照。指标按 400ms 采样，隐藏时暂停推送，恢复时补发变更。字段与使用示例见[插件开发文档](./plugin-development.md)。
3. **私有 UI 工具隔离与输入框上下文胶囊**：
   - `ToolDecl.visibility`（可选 `["model" | "app"]`，缺省两者皆可）：在 `PluginAdapter::tool_specs()`、`PluginAdapter::handle()`、`registry::local_plugin_inventory()`、动态 `parse_tool_specs_response()`、`enabled_plugin_fingerprint()` 五处一致过滤，仅 `"app"` 的工具绝不暴露给 LLM、不占 Context Token、不扰动 KV Cache；
   - `session.input.attachContext` 与配对 `session.input.detachContext`（需 `session.write` 权限）：按 `(plugin_id, id)` 幂等更新输入框上方可移除胶囊（支持可选 `session_id` 与复用现有附件安全校验），随下一条用户消息或输入队列一并提交。
4. **底座加固与死分支清理**：
   - `bridge-storage.json` 增加 per-plugin `Mutex` + 同目录临时文件 `sync_all` + 原子 `rename`（Windows 短重试）；
   - 删除 `bridge/mod.rs` 零调用的 `TERMINAL_HANDLER`/`BROWSER_HANDLER`（含不可达的 `"tool." if method.starts_with("browser.")` 分支）与 `PluginSandbox.tsx` 空 `native` 分支；将 `manifest.rs` 中的 `command`/`terminal` ID 特判归入 `host_policy`；
   - 前端统一桥接后端 Tauri 事件 `plugins_changed` 到引擎 `disposeOwner` / 增量重载，确保 `plugin-creator` 安装与自动升级即时热生效。

---

## 4. 四步渐进实施路径

| 阶段 | 目标与交付物 | 验证方式 |
| :--- | :--- | :--- |
| **阶段 0：繁星（Stars）最小 MVP 独立验证（已完成）** | 在 `packages/stars/` 脱离天工落地完整纯前端引擎 MVP：`StarsEngine`、`<star-anchor>` 原生 Web Component（含咨询态原生兜底卡片）、`DomTargetManager`（根部无埋点动态目标引擎）、`IframeHost`（`MessagePort` + 双向命令 RPC + 断网 CSP + `userActivation` 防伪造探针 + 错误/白屏探针 + `ResizeObserver` + `ephemeral` 策略 + 旧 `postMessage` 兼容）、`ShadowHost`、规则级 `StyleManager`（含兄弟组合器与 `@keyframes` 命名空间隔离）、`StarsCommandBus`、`StarsEventBus`、`PopoverHost`、`StateHub`、`GuestBridge`、React/Vue 零依赖适配器、在线插件方案 1+2、三层自举门户与完整单测 | `packages/stars` 11 个测试文件 / 45 用例全绿 + 浏览器实测独立门户与 Playground |
| **阶段 1：天工根部无埋点接入与绞杀者兜底（当前已完成）** | 天工现有 React 壳与存量 22 个插件、`PluginIframe`/`PluginSandbox`/`@tiangong/plugin-sdk` 保持原样作为繁星 `app.root` 兜底层（100% 零回归）；天工仅在 [App.tsx](file:///Users/hubertshelley/Documents/silent/tiangong/frontend/src/App.tsx) 根部单一接入 `TiangongStarsRoot`（`DomTargetManager` 根部无埋点映射 + Tauri `BridgeAdapter` + 安全模式 + 统一桥接 `plugins_changed`）；繁星保持纯粹 `stars_host_context` 协议与零宿主依赖。（Rust `bridge-storage` 并发锁与死分支清理已拆分至独立分支 `chore/plugin-runtime-hardening`。） | `packages/stars` 11 测试文件 / 46 用例全绿 + `frontend` 72 测试文件 / 636 用例全绿 + Vite 生产构建通过 + 桌面端实测无埋点热插拔、A2UI 咨询与安全模式 |
| **阶段 2：天工 `<star-anchor>` 接入与数据/输入联动** | Rust 放开通用锚点校验与旧 Slot 映射、`state.*` 鉴权、`ToolDecl.visibility` 全路径过滤、`session.input.attachContext/detachContext`；前端铺开三层 `<star-anchor>` 锚点树并接入 `StateHub`、主题 `css_tokens` 与输入框胶囊 | 全链路单测 + 真实插件桌面端验收 |
| **阶段 3：Generative A2UI 闭环与工作台驱动桥** | 打通 LLM 运行时直出 `<star-anchor>` 动态前端组件（消息内持久化回看 + 右侧 `workbench.dock.right` 画布 + 同 `surface_id` 热更新 + 失败秒级回退 + 交互回流输入框），并按权限分级补齐工作台驱动桥 | 端到端对话生成交互式组件与故障回退实测 |
