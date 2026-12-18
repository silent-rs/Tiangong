# 可停靠的独立 App 插件窗口：设计方案（Issue #805）

> 状态：**历史设计稿**。现行实现分两部分：桌面宿主提供通用 Tab 弹出／收回、可见性、原生锚点和生命周期；浏览器 0.2 是首个接入插件，拥有自己的窗体、工具栏和 WKWebView。macOS 采用跟随停靠，宿主退出即回收，不引入跨退出保活的 App Host。两部分先集成验收，再各自拆分支；浏览器分支基于桌面 Tab 接口。安装与验收见[浏览器插件 README](../plugins/tiangong-plugin-browser/README.md)。下文保留原始选型，不作为 0.2 的实现规范。
> 日期：2026-11-30
> Issue：[#805 设计讨论：支持可停靠的独立 App 插件窗口（以浏览器为验证对象）](https://github.com/silent-rs/Tiangong/issues/805)
> 基线：`main` @ `656f6bba`，分支 `feature/dockable-app-plugin`
> 关联：[插件开发指南](./plugin-development.md)、[Plugin Harness 设计（6.2 容器 / 6.7 拓展区三态）](./plugin-harness-design.md)、[插件生命周期 runtime 所有权](./plugin-runtime-lifecycle.md)、[插件运行时职责边界](./plugin-runtime-module-boundaries.md)、[RFC 0016 浏览器 per-session](./rfc/0016-browser-per-session.md)、[Tabs 与会话绑定](./tabs-session-binding.md)

本文把 Issue #805 的方向整理成可评审的方案：先陈述代码里的事实与硬约束，再给出选型、架构、协议与分期，最后列出进入开发前必须先做的 POC 和需要拍板的决策点。**所有「现状」均以基线代码为准；平台行为凡未在真机验证的，一律标注为 POC 项，不当结论使用。**

---

## 0. 摘要

- 现状的根因只有一条：**页面是桌面进程的子 WebView，页面寿命等于桌面进程寿命**。只要页面还在桌面进程里，「桌面退出后保留活页面」「无桌面时 CLI 开页」都做不到；把页面放进插件 sidecar 又会撞上「sidecar 随宿主退出」和「沙箱内拿不到图形会话」两条既有约束。
- 推荐方案：新增**官方承载进程（App Host）**——同一可执行文件的 `app-host` 子命令，脱离桌面生命周期运行，持有页面引擎与实例登记；桌面只管布局（下发锚点矩形），CLI / Server 是它的对等客户端。插件看到的 `webview.*` 原语、`instance_resources` 契约、拓展区标签与会话恢复路径都不变，只是实现位置下沉。
- 停靠分三档，由宿主按平台协商：**原生贴合**（Windows `SetParent`：子窗口随父移动、被父裁剪）、**跟随贴合**（macOS：无边框窗口按锚点跟踪摆放并紧贴宿主窗口层级，存在可见接缝，须 POC 定夺算不算「支持」）、**独立窗回退**（不贴合，拓展区显示代理卡）。全程不以全局置顶保证贴合。
- 进入开发前先做三项 POC：承载进程独立存活与重连、停靠机制（延迟 / 层级 / 焦点）、无桌面开页读取。POC 结论决定 macOS 停靠档位与 Windows 停靠是否进首期。
- 需要拍板的 10 个决策点集中在 §17。确认之前本分支只有文档，不动代码。

---

## 1. 现状：代码事实与硬约束

### 1.1 浏览器插件现在怎么运行

| 事实 | 依据 |
|---|---|
| 浏览器插件是纯 Desktop TypeScript 工具插件：`entrypoints: ["desktop"]`，无 sidecar；11 个工具全部由桌面里的 TS 壳执行，再转调宿主 `webview.*` 原语 | [`plugin.json`](../plugins/tiangong-plugin-browser/plugin.json)、[`shell.ts`](../plugins/tiangong-plugin-browser/src/shell.ts) 的 `TOOL_METHOD` 映射 |
| 页面是主窗口的**子 WebView**：`window.add_child(...)` 挂在 `main` 窗口下；新建一律落在屏幕外 `HEADLESS_RECT = (-10000, -10000, 1024, 720)`，显隐靠改位置与尺寸 | [`manager/webview.rs`](../src-tauri/src/webview_host/manager/webview.rs) |
| 「按内容矩形同步」由插件管理界面驱动：`App.vue` 用 `ResizeObserver` + 120ms 节流读取 `.content-anchor` 的 `getBoundingClientRect()`，调用 `webview.instanceShow {tab_id, x, y, width, height}`，坐标系是主窗口客户区的逻辑坐标 | [`App.vue`](../plugins/tiangong-plugin-browser/src/App.vue)、[`bridge.rs`](../src-tauri/src/webview_host/bridge.rs) |
| 实例归属是 `(plugin_id, session_id) + instance_id`；webview 沙箱的资源方是宿主 webview 层：关标签即 `tab_close`；切会话由 `detach_session` 隐藏全部实例；切回按 `listInstances` 以同一编号恢复标签；删会话 `destroy_session` | [`plugin_instances.rs`](../src-tauri/src/plugin_instances.rs)、[`TabsContainer.tsx`](../frontend/src/components/TabsContainer.tsx) |
| 页面引擎（导航、快照、观察者、抓取、表单协作、批注）七千余行 Rust 加注入脚本全在 `src-tauri` 内，并与桌面强耦合：页面变化经 `ToolInjection` 注入会话，事件经 Tauri `bridge_event` 送到插件界面，协作命令经 `BrowserCommand` 通道消费 | [`webview_host/`](../src-tauri/src/webview_host)、[`main.rs`](../src-tauri/src/main.rs) |

### 1.2 五条硬约束

下列约束决定了哪些方案可行，均来自现有代码或平台事实：

- **C1 页面不能跨进程搬迁。** WKWebView / WebView2 / WebKitGTK 的页面归属创建它的进程。桌面退出，页面随之销毁；没有把活页面交给另一个进程的公开机制。
- **C2 无桌面时浏览器插件不可用。** 清单校验规定「无 sidecar 的清单工具只能声明 desktop 入口」（[`manifest.rs`](../crates/plugin/tiangong-plugin-runtime/src/contract/manifest.rs) 的 `validate_ts_tools`）；`webview.*` / `app.*` 处理器只在桌面入口注入（[`main.rs`](../src-tauri/src/main.rs)），其余入口连处理器都没有。
- **C3 sidecar 的寿命绑定宿主。** stdio 传输下 stdin EOF 即 `exit(0)`，并监视宿主 pid（[`stdio.rs`](../crates/plugin/tiangong-plugin-sidecar/src/stdio.rs)）；Windows 侧 sidecar 放在带 `KILL_ON_JOB_CLOSE` 的 Job Object 里（[`process.rs`](../crates/plugin/tiangong-plugin-runtime/src/transport/sidecar/stdio/process.rs)）。sidecar 不能用来给页面保活。
- **C4 沙箱内拿不到图形会话。** Seatbelt 配置以 `(deny mach-lookup)` 兜底，只放行列举的服务（[`seatbelt.rs`](../crates/sandbox/tiangong-sandbox/src/sandbox/seatbelt.rs)）。仓库里唯一需要访问图形会话的官方插件 computer-use 因此整体不进沙箱，策略表注释写明「bubblewrap 隔离会切断 AT-SPI2 会话总线与图形会话访问」「AppContainer 令牌为低完整性级别」（[`host_policy/table.rs`](../crates/plugin/tiangong-plugin-runtime/src/host_policy/table.rs)）。「沙箱内进程完全无法连接窗口服务」需实机确认（POC-1 附带项），但方案不依赖它成立。
- **C5 跨进程没有统一的「贴合」API。** 进程内 Tauri 2.12.5 提供 `parent()`：macOS 加为子窗口、Windows 设为 owner、Linux 设为 transient（[docs.rs](https://docs.rs/tauri/2.12.5/tauri/webview/struct.WebviewWindowBuilder.html#method.parent)）。跨进程只剩各平台原生手段：Windows `SetParent`、X11 重父化、Wayland `xdg-foreign`（协议自述为实验性，只表达「把自己的 surface 叠放在另一客户端 surface 之上」）。

---

## 2. 目标与完成判据

把 Issue 的方向改写成可验证的判据：

| 编号 | 目标 | 完成判据 |
|---|---|---|
| R1 | 无桌面可用 | 桌面未启动时，CLI 通过浏览器插件 `browser_open` + `web_page_text` 打开并读取测试页，结果与桌面内执行一致 |
| R2 | 独立窗体 | 用户可把某实例唤起为插件自己的窗口，窗口内页面与管理界面都可用 |
| R3 | 停靠 | 桌面拓展区可把该实例贴合到内容区，跟随主窗口移动与标签可见性；弹出、重新停靠只切换展示，页面文档不重建 |
| R4 | 寿命解耦 | 桌面退出再启动，实例仍在，未提交的表单内容不丢；「关闭窗口」不等于「关闭实例」 |
| R5 | 可选与兼容 | 停靠是 App 插件的可选能力；未声明的现有插件零改动；无法可靠贴合的平台回退独立窗 |
| R6 | 不串页 | 实例仍按 `(plugin_id, session_id)` 隔离；多宿主（CLI + 桌面）并存时归属明确 |

**非目标**（本轮不做）：终端等由 sidecar 持有资源的插件迁移；远程模式（Web 前端）下的窗体；中枢模式内的停靠；投影式（截帧流 + 输入转发）嵌入；更换页面引擎。理由见 §10。

---

## 3. 术语

- **实例**：`(plugin_id, session_id, instance_id)` 标识的一个 App，`instance_id` 即拓展区标签编号（scru128，宿主生成）。浏览器插件里一个实例就是一个页面。
- **承载**：持有实例页面与业务资源的进程。现状是桌面进程（下称**内嵌承载**）。
- **呈现态**：实例此刻怎么被看到，三态互斥——`hidden`（无窗口，页面照常运行）、`window`（插件独立窗）、`docked`（贴合在桌面拓展区）。切换呈现态不重建页面。
- **锚点**：宿主下发给承载方的一块屏幕矩形及附着信息，是「宿主管布局」的全部内容。
- **解除停靠（弹出）**：`docked → window`。**关闭窗口**：`window → hidden`。**关闭实例**：销毁页面与资源。
- **贴合档位**：`native`（原生贴合）、`tracked`（跟随贴合）、`none`（不贴合，独立窗回退）。

---

## 4. 方案选型

| 方案 | 做法 | 满足 | 不满足 / 代价 |
|---|---|---|---|
| A 现状 + 快照恢复 | 页面仍在桌面；退出前序列化，重启后还原 | R5 | R1、R2；R4 只做到「看起来没丢」——文档被重建，脚本状态丢失，「原文档不变」不成立 |
| B 插件 sidecar 自带窗口与引擎 | 浏览器 sidecar 内起 GUI 引擎并开窗 | R1–R4（理论上） | 撞 C3 与 C4，需要「脱离宿主的 sidecar」新形态与新沙箱能力；每个 App 插件自带引擎；三方插件获得画任意窗口的能力（仿冒宿主界面的钓鱼面） |
| **C 官方承载进程（App Host）** | 同一可执行文件以 `app-host` 子命令运行，脱离桌面寿命，持有引擎与实例登记；桌面 / CLI / Server 都是它的客户端 | R1–R6 | 新增一个常驻进程与一套本地协议；页面引擎要从 `src-tauri` 下沉为共享 crate；跨进程贴合有平台接缝（§7） |
| D 投影 | 承载方截帧流 + 输入转发，拓展区显示「远程画面」 | R1–R4（弱） | 延迟与保真损失，IME、光标、辅助功能、弹窗都有缺口；工作量不低于 C 而体验更差 |

**选 C。** 它是唯一同时绕开 C1–C4 的形态：页面在不随桌面退出的进程里（C1、C3）；该进程是宿主代码、不在插件沙箱内（C4）；引擎仍只有一份且由官方维护，不扩大三方能力面。A 可作为内嵌承载插件的后续增强，不在本方案范围；B 留作将来需要特殊引擎（如真 Chromium）的官方插件的出口；D 不采用。

对应 Issue 中「进程由哪一方托管待定」：**进程由宿主方托管（官方二进制），实例与页面在逻辑上归插件所有**——宿主不解释页面内容，只提供承载、布局与授权。

---

## 5. 总体架构

```mermaid
flowchart LR
    subgraph Plugin["浏览器插件"]
        UI["管理界面（entry HTML，shadow 容器契约不变）"]
        SC["sidecar：工具策略层（无界面可执行）"]
    end
    subgraph Hosts["宿主入口（鉴权 / 授权 / 会话归属 / 布局）"]
        DESK["Desktop"]
        CLI["CLI"]
        SRV["Server"]
    end
    AH["承载进程 App Host<br/>（同一可执行文件 · app-host 子命令）<br/>页面引擎 · 实例外壳窗口 · 实例登记"]
    PAGE["页面 WebView（进程内子视图）"]

    UI -- "bridge.call（经宿主）" --> DESK
    SC -- "宿主调用通道（stdio 帧）" --> DESK
    SC -- "宿主调用通道" --> CLI
    DESK -- "承载协议（本地 IPC）" --> AH
    CLI -- "承载协议" --> AH
    SRV -- "承载协议" --> AH
    AH --- PAGE
    DESK -. "锚点矩形 + 贴合档位" .-> AH
```

三个角色：

1. **插件**（验证对象是浏览器）：声明工具、清单与可选的 `hosting`；提供管理界面（`entry` HTML，shadow 容器契约不变）和一份可无界面执行的工具策略层（sidecar）。插件不直接连接承载进程。
2. **宿主入口**（Desktop / CLI / Server）：鉴权与授权（沿用现有 bridge 权限规则）、会话归属、实例生命周期编排、布局（计算锚点）、把页面事件转成会话注入。桌面额外负责拓展区标签与停靠。
3. **承载进程**（App Host）：持有页面引擎（现有 `webview_host` 逻辑下沉）、实例外壳窗口、实例登记；执行 `webview.*` 原语；只执行已连接宿主的指令，自己不做授权判断。

一次 `web_fetch` 的数据流：模型工具调用 → 运行时按握手能力把调用路由到浏览器 sidecar（`tool:web_fetch`）→ sidecar 经**宿主调用通道**请求 `webview.fetch` → 宿主按 `webview.use` 权限校验 → 转发承载进程 `primitive.call` → 引擎执行 → 结果逐级返回。桌面里管理界面的 `bridge.call` 走同一个宿主入口，只是入口在前端命令。

设计原则：

- 页面与实例登记只在承载进程有一份；宿主进程里不留页面状态。
- 承载进程不读插件目录、不加载注册表、不启动 sidecar；入口 HTML、资源、桥接一律经宿主中继。
- 插件看到的原语不变：`webview.*`、`app.open` / `app.close`、`instanceClosed` / `listInstances` 语义保持，新增的只有呈现态相关的一小部分（§8.4）。

与本地分支 `feature/plugin-system-v3` 草案的关系：该草案提出 `popover / tab / page` 呈现面与 `data-tg-anchor` 锚点机制。本方案刻意不依赖它；若 v3 落地，本文的锚点可作为 `extension.*` 锚点的一种提供方对接。

---

## 6. 实例模型与生命周期

### 6.1 身份、登记与在管宿主

- 身份沿用 `(plugin_id, session_id, instance_id)`。承载进程把实例登记原子落盘；进程重启后据此列出实例（页面已死的标 `lost`，见 6.3）。
- 每个实例至多有一个**在管宿主**（attached host）：负责中继该实例管理界面的桥接调用、接收它的页面事件。创建者默认在管；桌面切到某会话或启动恢复时**采用**（adopt）该会话下的全部实例；CLI 只在管自己创建的实例。
- 在管宿主断开（CLI 退出、桌面关闭）时实例保留：管理界面的桥接调用返回 `host_offline`，页面变化事件不再外送。宿主重连后 `adopt` 恢复。

### 6.2 呈现态与状态迁移

```mermaid
stateDiagram-v2
    [*] --> hidden: instance.create
    hidden --> window: presentation.set(window)
    window --> hidden: 关闭窗口
    window --> docked: presentation.set(docked, anchor)
    docked --> window: 解除停靠 / 弹出
    docked --> hidden: 宿主离线 / 桌面退出（缺省）
    hidden --> docked: 标签可见且锚点有效
    hidden --> [*]: instance.close
    window --> [*]: instance.close
    docked --> [*]: instance.close
```

- 任何呈现态切换都只动窗口，不触发导航，不重建 webview。
- `docked` 且锚点不可见（切到别的标签、收起面板、进入矩阵态、宿主窗口全屏 / 最小化 / 隐藏）时，承载方隐藏贴合窗口但保持 `docked`，对应今天把子 WebView 移到屏幕外。
- **桌面退出**：该桌面的全部 `docked` 实例转为 `hidden`（缺省）；提供设置项「桌面退出时把停靠中的实例弹出为独立窗」。页面不动。
- **桌面启动 / 切回会话**：`instance.list` → 以同一编号恢复标签（现有 `restoreInstanceTabs` 路径）→ 标签可见时再下锚点。
- **切换会话**：离开会话的 `docked` 实例锚点置为不可见（现有 `detach_session` 语义）。**删除会话**：关闭该会话全部实例（现有 `release_session`）。
- **插件停用 / 卸载 / 升级**：关闭该插件全部实例，原因记为 `plugin_disabled`；升级在换代前先关实例，避免旧版本页面与 sidecar 残留。
- **空闲回收**：承载进程在「无实例且无连接」持续一段时间后退出；`hidden` 且无在管宿主的实例超过保留期后关闭（保留期是决策点 D4 / D5）。

### 6.3 三种「关闭」

| 动作 | 触发 | 效果 | 与现状的关系 |
|---|---|---|---|
| 解除停靠（弹出） | 标签右键「在独立窗口打开」、`app.present {presentation: "window"}` | `docked → window`，页面不动 | 新增 |
| 关闭窗口 | 独立窗的关闭按钮、`app.present {presentation: "hidden"}` | `window → hidden`；实例与页面保留，拓展区标签保留并标「已隐藏」 | 新增（今天的面板收起只是隐藏子 WebView，语义相近） |
| 关闭实例 | 拓展区标签 ×、`app.close {instance_id}` 或 `{all: true}`、删除会话、插件停用 | 销毁页面与资源，宿主走 `instanceClosed` 收尾 | 现有 `handleCloseTab` → `plugin_instance_closed` |

`browser_close` 工具的语义本期不变（带 `tab_id` 关一个实例，不带则关该插件全部实例），避免工具描述与行为变化影响既有会话。

**承载进程退出**（空闲、用户关闭、崩溃）：登记文件保留；下次启动把这些实例标为 `lost`，桌面显示「页面已失效」并提供按地址重开，不假装恢复。

### 6.4 与 `instance_resources` 契约的兼容

现有契约（[插件开发指南 · 实例资源与生命周期](./plugin-development.md)）规定「拓展区标签是实例资源的唯一所有者」，资源方是 sidecar 或宿主 webview 层。本方案只把 webview 沙箱的资源方从「桌面进程」换成「承载进程」：

| 宿主动作 | 现状 | 之后 |
|---|---|---|
| 关标签 → `instanceClosed` | `tab_close` | 协议 `instance.close` |
| 切会话恢复 → `listInstances` | 读桌面内存里的标签快照 | 协议 `instance.list` |
| 会话离开 → `detach_session` | 隐藏该会话 webview | 该会话 `docked` 实例锚点置不可见 |
| 核查无标签资源 → `reconcile` | 桌面直接关闭 | 宽限期规则不变，经协议关闭 |
| 删除会话 → `release_session` | `destroy_session` | 协议批量关闭 |

对 sidecar 持有资源的插件（如终端）没有任何变化；对插件管理界面，`hostContext.app` 仍是 `{instance_id, visible}`，只是多一个 `presentation` 字段。

---

## 7. 停靠机制

### 7.1 贴合的对象是「实例外壳窗口」

每个实例在承载进程里有且只有一个**外壳窗口**，里面是：承载条（宿主绘制：插件图标、标题、「重新停靠」「隐藏」）+ 插件管理界面（shadow 容器）+ 页面 WebView（进程内子视图，仍由管理界面用 `webview.instanceShow` 按矩形摆放，机制与今天完全相同）。

- `docked`：外壳去装饰、去阴影、隐藏承载条，整窗贴合到锚点；外观与今天的拓展区标签一致（上方管理界面，下方页面）。
- `window`：外壳恢复装饰与阴影，显示承载条，成为普通独立窗。
- 页面 WebView 始终是同一个窗口的子视图，**在呈现态切换中从不重父化**。

这样做的理由：插件管理界面只在一个地方运行（避免桌面和承载进程各跑一份而状态分叉）；页面矩形同步留在承载进程内部，跨进程只传一个外壳锚点；桌面的拓展区标签对这类实例只渲染一个占位区。

### 7.2 锚点

```jsonc
{
  "presentation": "docked",
  "dock": "native",                       // native | tracked，由宿主按平台与会话状态决定
  "rect": { "x": 1200, "y": 88, "width": 640, "height": 812 },  // 物理像素，全局屏幕坐标
  "scale_factor": 2.0,
  "host_window": { "kind": "hwnd", "value": "…" },   // native：停靠位 HWND；tracked：宿主窗口号
  "visible": true
}
```

- Issue 所说的「相对位置和内容尺寸」在这里落到拓展区内容区（标签栏以下）的矩形，再换算成全局屏幕坐标：主窗口 `innerPosition()` + 逻辑坐标 × `scaleFactor()`。跨进程摆放窗口只有全局坐标可用。
- 更新时机：窗口移动 / 缩放 / 缩放因子变化、面板开合与分栏拖动、标签切换、矩阵态切换、全屏与 Space 变化；移动中按帧节流（约 16ms）。
- 裁剪：`native` 由系统裁剪；`tracked` 取锚点与宿主窗口在屏可见区域的交集来近似（只能裁右 / 下溢出，左 / 上溢出不裁）。

### 7.3 三档贴合

| 档位 | 机制 | 跟随移动 | 裁剪 | 层级 | 已知接缝 |
|---|---|---|---|---|---|
| `native` | Windows：桌面在内容区放一个无边框「停靠位」子窗口；承载方把外壳窗口 `SetParent` 进去并填满，解除停靠时还原样式 | 系统保证 | 系统保证 | 在宿主窗口树内 | 焦点进入子窗口时激活的是承载进程线程；两端 DPI 感知模式必须一致；页面的下拉 / 对话框是承载进程的顶层窗口 |
| `tracked` | macOS：外壳为无边框、无阴影窗口，按锚点设窗口 frame，并以宿主窗口号 `order(.above, relativeTo:)` 紧贴其上；监听宿主应用被激活后重排 | 靠跟踪，约一帧延迟 | 无裁剪，用矩形交集近似 | 需在应用切换后重排 | 焦点在页面时激活的是承载进程：菜单栏、快捷键、宿主窗口的非激活观感；全屏 Space 无法跟随 |
| `none` | 不贴合：独立窗出现在锚点所在屏幕附近；拓展区该标签显示代理卡（标题、地址、「显示」「重新停靠」） | 不跟随 | — | 普通窗口 | 无（这就是回退形态） |

平台初判（**全部待 POC 确认**）：Windows → `native`；macOS → `tracked` 候选，POC 不通过则 `none`；Linux X11 → `native` 可行但不在首期，Wayland → `none`。宿主窗口全屏、最小化、隐藏或切到其他 Space 时，`tracked` 的锚点置为不可见，回到普通窗口后恢复。

Windows 的依据：MSDN 在 `SetParent` 说明里把跨进程重父化单列为一种情形，并指出它不修改子窗口的 `WS_CHILD` / `WS_POPUP` 样式（需调用方在重父化前后自行切换）；父子窗口处于不同 DPI 感知模式时，跨进程情形会**强制重置子窗口进程的 DPI 感知**（[SetParent 文档](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setparent)）。承载进程与桌面是同一可执行文件，感知模式一致，后者可规避。macOS 的依据：`addChildWindow(_:ordered:)` 以 `NSWindow` 对象为参数，只能作用于本进程的窗口；`order(_:relativeTo:)` 接受窗口号，文档未说明跨应用的排序是否稳定，这正是 POC-2b 要测的。

### 7.4 Issue 列出的六个难点

| 难点 | 处置 |
|---|---|
| 窗口层级 | 不用全局置顶。`native` 在宿主窗口树内；`tracked` 始终排在宿主窗口紧上方，宿主应用被激活时由承载方重排；被其他应用遮挡时随宿主一起被遮 |
| 裁剪 | 见 7.2；`tracked` 的裁剪是近似的，写进平台能力说明 |
| 焦点 | 接受「焦点在页面即承载进程获焦」，做三项缓解：承载进程用 accessory 激活策略，不占程序坞与任务栏；自备最小编辑菜单保证复制 / 粘贴等快捷键；把本地未处理的组合键经协议转发给桌面触发对应动作 |
| 缩放 | 锚点带物理像素与 `scale_factor`；两端 DPI 感知一致；页面缩放沿用 `webview.setZoom` |
| 多显示器 | 锚点是全局屏幕坐标，跨屏与混合 DPI 由系统换算，不手工枚举显示器 |
| 弹窗遮挡 | 页面自身的下拉、右键菜单、对话框是承载进程的顶层窗口，天然在外壳之上；管理界面的模态在外壳内部，无需跨进程处理 |

---

## 8. 协议与契约

### 8.1 清单扩展

```jsonc
{
  "entrypoints": ["desktop", "cli", "server"],
  "sidecar": { "runtime": "node", "entry": "sidecar/main.mjs" },
  "ui": {
    "sandbox": "webview",
    "contributions": [{
      "slot": "extension.tab",
      "id": "browser",
      "open_mode": "multi",
      "instance_resources": true,
      "hosting": "independent",   // 新增，缺省 "embedded"（现状）
      "dock": "auto"              // 新增，auto | none；仅 hosting=independent 时可声明
    }]
  }
}
```

校验规则：

- `hosting` 仅对 `extension.tab` 生效；`independent` 首期要求 `sandbox: webview` 且 `instance_resources: true`（页面引擎本就是宿主原语，实例生命周期必须由宿主接管）。
- `dock` 缺省 `auto`：平台支持即贴合；`none` 表示永不贴合，只提供独立窗。
- 贡献声明结构体带 `deny_unknown_fields`，**旧宿主导入带新字段的清单会失败**：发布顺序必须宿主先行，插件目录要给旧宿主保留上一版（见 §16）。

### 8.2 承载协议（宿主 ↔ 承载进程）

本地 IPC：macOS / Linux 用 Unix 域套接字，Windows 用命名管道；JSON Lines 帧，`request` / `response` / `event` 三种，双向都可发起请求。端点与令牌写在存储根下的宿主保护路径（见 §11）。

| 方向 | 方法 / 事件 | 负载要点 | 说明 |
|---|---|---|---|
| 宿主 → | `hello` | `protocol`、`host_kind`、`host_pid`、`app_version`、`token` | 返回 `protocol`、`pid`、`graphical_session`、支持的贴合档位；协议不兼容时明确报错 |
| 宿主 → | `instance.create` | `plugin_id`、`contribution_id`、`session_id`、`instance_id` | 建立外壳但不显示；页面按需由原语创建 |
| 宿主 → | `instance.list` | `session_id` | 与现有 `listInstances` 同语义：webview 沙箱按作用域列出标签，含地址、标题、呈现态、在管状态 |
| 宿主 → | `instance.close` | 三元组 | 关闭实例，幂等 |
| 宿主 → | `instance.adopt` | `session_id` | 调用方成为该会话实例的在管宿主 |
| 宿主 → | `presentation.set` | 三元组、`presentation`、锚点 | 切换呈现态；`docked` 必带锚点 |
| 宿主 → | `primitive.call` | `plugin_id`、`session_id`、`method`、`params` | 在承载进程内执行 `webview.*`，实现即现有 `handle_webview_primitive` |
| 宿主 → | `page.ack` | 事件批次 | 页面变化已注入会话后的应答，对应现有 `ack_browser_events` |
| 宿主 → | `shutdown` | — | 关闭全部实例并退出 |
| 承载 → | `bridge.call` / `bridge.subscribe` / `bridge.unsubscribe` | `plugin_id`、`method`、`payload` | 外壳内管理界面的桥接，由在管宿主走现有 `bridge_call_with_workspace` 鉴权后返回 |
| 承载 → | `ui.openEntry` / `ui.readResource` | `plugin_id`、`contribution_id`、路径 | 承载进程不读插件目录，入口与资源由宿主提供 |
| 承载 → | `webview.event` | 同现有页面事件负载 | 宿主经 `bridge_emit_to` 转给管理界面 |
| 承载 → | `page.changed` | 地址、标题、变化内容 | 宿主执行现有会话注入逻辑 |
| 承载 → | `presentation.changed` | 三元组、新呈现态、原因 | 用户在独立窗上关闭窗口、点「重新停靠」等 |
| 承载 → | `instance.closed` | 三元组、原因 | 宿主移除标签并走 `instanceClosed` 收尾 |
| 承载 → | `exiting` | — | 承载进程即将退出，宿主标记离线 |

协议里没有任何插件名、工具名或业务字段，满足运行时的公共中立约束。

### 8.3 sidecar 宿主调用通道

浏览器 sidecar 要执行 `webview.*` 与 `app.*`，而沙箱内 sidecar 没有现成的「调用宿主服务」通道（今天的进度帧只支持单向的 `app.open` / `app.close`）。在 stdio 协议上增加一对请求 / 响应帧：

```text
sidecar → 宿主（stdout）：{"type":"host_request","id":"hr-1","method":"webview.navigate","payload":{…}}
宿主 → sidecar（stdin）： {"type":"host_response","id":"hr-1","ok":true,"result":"{…}"}   // 或 ok:false + error
```

- 宿主侧统一走 `bridge_call_with_workspace(plugin_id, method, payload)`，权限按清单校验；首期只放行 `webview.*` 与 `app.*` 两个命名空间。
- sidecar 的业务请求保持挂起，宿主调用并发处理；Rust SDK（`run_stdio`）与 Node SDK（`plugins/sdk-sidecar`）各加一个 `hostCall`，未知帧类型的旧 sidecar 忽略即可。
- 备选是让宿主 spawn 时递一条已连接的套接字给 sidecar 直连承载进程；它少一跳，但要多一套鉴权与平台管道处理，且绕过了宿主的权限校验点，仅在延迟或队头阻塞成为问题时再考虑。

### 8.4 桥接原语与 SDK 增量

- 新原语 `app.present {session_id, instance_id, presentation}`（权限 `app.use`）：插件主动切换呈现态。「用户需要查看时唤起独立窗」在桌面未运行时走它；桌面在运行时仍走现有 `app.open` 进入拓展区。
- `hostContext.app` 增加 `presentation`；SDK 增加 `setAppPresentation`。
- 现有 `app.open {instance_id, mode}`、`app.close`、`openExtensionApp`、`createToolProvider` 签名不变。

---

## 9. 验证对象：浏览器插件的改造

| 改动 | 内容 |
|---|---|
| 入口与 sidecar | `entrypoints` 扩到 `desktop` / `cli` / `server`；新增 Node sidecar，握手能力逐项声明 `tool:<工具名>`（与终端插件同写法）。运行时据此把工具调用路由到 sidecar（[`invocation/mod.rs`](../crates/plugin/tiangong-plugin-runtime/src/invocation/mod.rs) 的 `select_ts_handler`），桌面不再依赖隐藏挂载的 TS 壳来接工具 |
| 策略层共享 | 把 `shell.ts` 里的工具到原语映射与结果格式化抽成独立模块，桌面管理界面与 sidecar 共用，避免两份策略漂移 |
| 管理界面 | `App.vue` 保留为纯管理界面：地址栏、工具栏、历史、批注；矩形同步逻辑原样保留，在桌面与外壳里都能工作 |
| 原语调用 | sidecar 经宿主调用通道请求 `webview.*`；`browser_open` 在没有在管桌面时追加 `app.present {presentation: "window"}` |
| 清单 | `hosting: "independent"`，见 8.1 |

CLI 下首期只保证**工具结果路径**（`web_fetch`、`web_page_text` 等的返回值）。页面变化的主动注入（今天的 `ToolInjection`）在 CLI 没有等价消费方，留到 M4 评估。

---

## 10. 各宿主入口的边界

| 入口 | 角色 | 说明 |
|---|---|---|
| Desktop | 承载客户端 + 拓展区停靠 | 标签、恢复、核查、释放路径不变，实现改走协议 |
| CLI | 承载客户端 | 创建的实例呈 `hidden`；用户要查看时，若桌面在运行则由桌面采用并停靠，否则唤起独立窗 |
| Server | 承载客户端 | 实例归属远程会话；窗口只在服务器本机有意义，缺省 `hidden`、不弹窗 |
| 远程 Web 模式 | 不参与 | 沿用现状「远程模式不开放拓展区」，无原生窗口 |
| 中枢模式 | 不停靠 | 中枢模式没有拓展区面板，页面保持 `hidden` 或独立窗 |

图形登录会话边界：`hello` 返回 `graphical_session`；为 `false` 时 `instance.create` 返回 `no_graphical_session`，工具结果明确提示「当前无图形登录会话，无法打开页面」，不静默降级。按实例授权：每个请求携带 `(plugin_id, session_id)`，承载进程校验与实例归属一致，跨插件访问直接拒绝。

---

## 11. 安全与权限

- **承载进程是宿主代码**，与桌面同等信任，不在插件沙箱内；它只接受通过握手的宿主连接，不做授权判断——授权点仍在宿主的 bridge 权限规则。
- **插件永远不直连承载进程。** 端点与令牌文件加入 `tiangong_protected_paths`（读写双禁），沙箱内 sidecar 读不到也伪造不了；套接字校验对端凭证为同一用户，命名管道 ACL 限定当前用户。
- **不监听网络端口**，只用本机套接字 / 命名管道。
- **窗口身份**：独立窗标题为「插件名 · 天工」，承载条带天工图标；插件不能改窗口外框，降低仿冒宿主界面的风险。
- 页面 WebView 的能力与现状一致（剪贴板、调试开关照旧），不因换了承载进程而放宽。
- 沙箱本身不新增能力：`browser_runtime` 等既有授权保持不变，本方案不要求任何插件获得窗口访问权。

---

## 12. 代码落点

| 位置 | 变化 |
|---|---|
| `crates/app-host/tiangong-webview-engine`（新，库） | 现 `src-tauri/src/webview_host` 的引擎部分（manager、types、page_fetcher、fetch_scheduler、watcher、polling、session_registry、session_store、注入脚本）下沉；桌面特有的钩子（事件外送、命令入口）抽象为 trait |
| `crates/app-host/tiangong-app-host-protocol`（新） | 帧类型与方法表，无业务语义 |
| `crates/app-host/tiangong-app-host-client`（新） | 发现、连接、握手、重连、心跳 |
| `src-tauri` | 新增 `app-host` 子命令入口（与 `cli` 分支并列）；桌面侧 `webview_host` 收缩为客户端；`plugin_instances` 的 webview 分支改走协议；拓展区新增停靠位与代理卡 |
| `tiangong-plugin-runtime` | D1 契约：清单新字段校验；D5 进程与传输：sidecar 宿主调用帧（协议定义在 `tiangong-plugin-sidecar`）。runtime 不认识「停靠」或「窗口」，停靠逻辑只在桌面与承载进程 |
| `plugins/sdk`、`plugins/sdk-sidecar` | `presentation`、`setAppPresentation`、`hostCall` |
| `plugins/tiangong-plugin-browser` | `sidecar/` 与共享策略模块 |

---

## 13. 分期

| 里程碑 | 内容 | 退出标准 |
|---|---|---|
| M0 方案确认 | 本文件 + §17 决策 | 决策点全部有结论，POC 结论回填 |
| M1 无桌面可用（R1） | 引擎下沉、承载进程骨架、承载协议、sidecar 宿主调用、浏览器 sidecar；桌面不变，开发开关控制 | 桌面未启动时 CLI 完成验收场景 S1；现有浏览器 e2e 全绿 |
| M2 独立承载进桌面（R2、R4） | 桌面采用实例；webview 沙箱插件退出内嵌承载；独立窗与代理卡；桌面退出保留 | S3、S6、S10 通过；M1 之前的功能无回归 |
| M3 停靠（R3） | Windows `native`；macOS 按 POC 取 `tracked` 或 `none` | S4、S5、S8 通过 |
| M4 收尾 | Server 删除会话回收、开发文档、发布顺序、默认开关 | 文档与发布检查通过 |
| M5 推广评估 | 其他 App 插件是否采用 | 另立 issue |

M1 与 M2 之间要避免**双引擎并存**：两端进程同时打开同一会话的页面会争用同一数据目录（`~/.tiangong/browser-data/<session>`、全局历史与缩放文件）。因此 M1 只在桌面未运行时启用，M2 切换后桌面不再内嵌承载 webview 沙箱实例。

---

## 14. POC 清单

POC 用一次性工程验证可行性，不进主干；结论回填本文后再进入 M1。

| 编号 | 目标 | 方法 | 通过标准 |
|---|---|---|---|
| POC-1 | 承载进程独立存活 | 桌面以脱离方式启动 `app-host`（Unix 新会话、Windows 脱离 Job），退出并重开桌面，重连；macOS 另确认同一 bundle 的第二个进程能正常建窗且不出现第二个程序坞图标 | 三平台 pid 不变、连接重建；注销 / 关机时的退出行为有记录；附带确认沙箱内进程能否连接窗口服务（验证 C4） |
| POC-2a | Windows 原生贴合 | 两个同栈进程做跨进程 `SetParent`，覆盖拖动、最小化、混合 DPI、点击页面、页面下拉、解除停靠 | 无错位与渲染异常；焦点接缝现象被记录并可接受 |
| POC-2b | macOS 跟随贴合 | 无边框窗口跟踪主窗口锚点；跨应用按窗口号排序；应用切换后重排；全屏 | 锚点更新到窗口就位的延迟 p95 ≤ 33ms（两帧内），拖动中无持续可见错位；切换应用后 200ms 内恢复层级；焦点接缝经评审接受，否则 macOS 定为 `none` |
| POC-3 | 无桌面开页读取 | CLI → 浏览器 sidecar → 宿主调用通道 → 承载进程开页 → `web_fetch` / `web_page_text`；另测无图形会话的失败路径 | 结果与桌面一致；失败信息明确 |

---

## 15. 验收场景

| 编号 | 步骤 | 预期 |
|---|---|---|
| S1 | 桌面未启动；CLI `browser_open` 打开测试页，`web_page_text` 读取 | 成功；输出含页面正文 |
| S2 | 启动桌面，切到该会话 | 标签以同一编号出现；停靠后是同一页面（脚本写入的标记仍在） |
| S3 | 在停靠页面里输入未提交内容 | 内容可见、可编辑 |
| S4 | 切到其他标签再切回；收起再展开拓展区 | 页面不重建，内容不丢 |
| S5 | 弹出为独立窗，再重新停靠 | 始终是同一文档，输入内容保留 |
| S6 | 退出桌面并重开 | 实例仍在，输入内容保留；桌面未运行的时段页面继续运行 |
| S7 | 另一会话同时打开同名站点 | 两会话页面互不可见、互不串页 |
| S8 | 在不支持贴合的平台或 `dock: none` 时重复 S4–S5 | 独立窗可用，拓展区显示代理卡 |
| S9 | 手动结束承载进程 | 桌面明确提示「页面已失效」，可按地址重开；不出现静默空白 |
| S10 | CLI 创建页面后退出 CLI，再启动桌面 | 页面仍在，被桌面采用 |
| S11 | 停用 / 升级浏览器插件 | 该插件实例全部关闭，原因可见；重新启用后可正常开页 |

---

## 16. 风险

| 风险 | 影响 | 应对 |
|---|---|---|
| macOS 跟随贴合的接缝（延迟、层级、焦点）超出可接受范围 | 停靠在 macOS 不可用 | POC-2b 前置；不通过即 `none`，功能仍完整（独立窗 + 寿命解耦） |
| 页面引擎下沉涉及七千余行强耦合代码 | 浏览器工具回归 | 整体搬迁而非重写；桌面钩子用 trait 保持现状行为；现有 e2e 作为门槛；内嵌承载保留为开发开关直到 M3 稳定 |
| 新旧宿主与插件版本不匹配 | 导入失败或功能缺失 | 宿主先行发布；插件目录保留上一版；承载协议带版本握手，桌面升级后遇旧承载进程时明确提示重启（会丢失活页面） |
| 常驻进程的资源占用与残留 | 内存占用、僵尸进程 | 无实例且无连接时退出；单例守卫沿用淘汰制（端点探活不可达即启动新进程）；异常退出的登记可被识别并标为失效 |
| 隐藏实例无限累积 | 磁盘与内存增长 | 保留期回收（D4 / D5）；拓展区显示「已隐藏」实例供用户清理 |
| 双引擎并存争用数据目录 | 页面创建失败或状态损坏 | M1 仅限桌面未运行时启用；M2 一次性切换 |

---

## 17. 待确认决策点

| 编号 | 决策 | 建议 |
|---|---|---|
| D1 | 进程归属：官方承载进程，还是插件 sidecar 自带窗口 | 官方承载进程（§4） |
| D2 | 首期承载范围：仅 webview 沙箱 App，还是同时开放纯 shadow / iframe App | 仅 webview 沙箱；纯界面 App 的「跨桌面重启保留」另评估 |
| D3 | macOS 跟随贴合是否算「支持」 | 以 POC-2b 定；建议接受标准写死在 §14，不临时放宽 |
| D4 | 关闭窗口的缺省语义与隐藏实例保留期 | 关窗即隐藏、实例保留；保留期建议 24 小时 |
| D5 | CLI 退出后页面是否保留 | 保留（对应 Issue 场景）；提供 `--dispose` 之类的显式关闭参数 |
| D6 | 无图形会话的行为 | 明确失败并提示；是否降级到沙箱无头引擎另立 issue |
| D7 | 浏览器插件工具改由 sidecar 承接 | 接受；桌面 TS 壳退为纯管理界面 |
| D8 | 是否保留内嵌承载作为回退开关 | 保留到 M3 验收通过，之后移除 |
| D9 | 桌面升级后仍在运行的旧承载进程如何处理 | 协议版本可兼容则继续用，否则提示重启并说明会丢活页面 |
| D10 | Windows 原生贴合是否进首期 | 进首期，但以 POC-2a 结论为准 |

---

## 18. 参考资料

- Issue：[silent-rs/Tiangong#805](https://github.com/silent-rs/Tiangong/issues/805)
- Tauri 2.12.5 `WebviewWindowBuilder::parent`（macOS 子窗口 / Windows owner / Linux transient）：[docs.rs](https://docs.rs/tauri/2.12.5/tauri/webview/struct.WebviewWindowBuilder.html#method.parent)
- Apple NSWindow：[`addChildWindow(_:ordered:)`](https://developer.apple.com/documentation/appkit/nswindow/addchildwindow(_:ordered:))、[`order(_:relativeTo:)`](https://developer.apple.com/documentation/appkit/nswindow/order(_:relativeto:))
- Windows `SetParent`（跨进程、样式与 DPI 说明）：[Microsoft Learn](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setparent)
- Wayland `xdg-foreign`（实验性，跨客户端 surface 叠放）：[wayland-protocols](https://gitlab.freedesktop.org/wayland/wayland-protocols/-/raw/main/unstable/xdg-foreign/xdg-foreign-unstable-v2.xml)
- 仓库内先例：终端插件在 CLI 下的无界面执行 [`terminal_headless_e2e.rs`](../tests/plugin-sidecar-e2e/tests/terminal_headless_e2e.rs)、握手能力声明 [`dispatch.rs`](../plugins/tiangong-plugin-terminal/sidecar/src/service/dispatch.rs)
