# 天工插件开发指南

> **WASM 组件形态已淘汰**：宿主不再装载任何 WASM 组件（v0.17.12 起），
> WIT 契约与 wasmtime 运行时已整体移除。插件逻辑层统一为 **sidecar**
>（原生二进制或 Node/Python 解释器）+ **manifest 清单声明**（tools /
> prompt / ui / mention）；清单为宽松解析，未知字段忽略。本文中涉及
> WASM 的章节仅作历史形态参考，新插件请勿采用。

本文说明当前插件化开发阶段如何创建、构建和本地导入 UI、TypeScript 与
清单声明插件。UI 运行时类型位于 [`plugins/sdk`](../plugins/sdk)。

## 开发流程总览

插件开发分两个循环：**本地开发循环**（改代码 → 打包 → 导入验证）与后续的
**分发流程**（CI 打包、OSS 发布）。日常开发只需要本地循环。

```text
选择形态 → 开发 → 打包 → 本地导入 → 验证 → （迭代） → 分发（后续）
```

### 1. 选择插件形态

| 形态 | 适用 | 参考工程 |
| --- | --- | --- |
| 纯 UI 插件 | 面板、工具页、输入区动作，仅需宿主桥接 | `plugins/templates/ui-app` |
| Desktop TypeScript 工具插件 | 带 UI 的工具提供器、审批与用户征询 | `plugins/tiangong-plugin-interaction`（Vue 3 + Vite） |
| sidecar 逻辑层插件 | 工具、提示词、生命周期、动态能力 | `plugins/tiangong-plugin-fs` 等 |
| 混合（sidecar 逻辑层 + UI 挂载） | UI 需要 sidecar 或原生能力 | `plugins/screenshot-input` |

脚手架：`cargo run -p xtask -- new-plugin <id>` 生成纯 UI 最小骨架
（不含交互权限，按需在 manifest 声明）。

### 2. 开发

- 纯 UI 插件：标准前端工程（推荐 Vue 3 + Vite，见参考工程结构），
  桥接与类型用本地 SDK `plugins/sdk`（`@tiangong/plugin-sdk`）。
- 当前本地导入流程按清单复制 UI 入口，工程化插件应产出**自包含单文件**
  （JS/CSS 内联，如 `vite-plugin-singlefile`），避免安装后缺少关联资源；iframe
  的 `srcdoc` 入口同样不能依赖原开发服务器路径。
- WASM 插件：Rust + WIT，见「实现 WASM Component」。

### 3. 打包（开发期）

统一命令产出可导入的插件包目录（`release/`：plugin.json + 构建产物，
不含源码与 node_modules），打包即校验清单与入口就位：

```bash
# 纯 UI 插件（工程目录内）
yarn package

# WASM 插件（仓库根目录）
cargo run -p xtask -- build-plugin <id>
```

### 4. 本地导入与验证

天工「设置 → 插件管理 → 导入本地插件」选择 `release/`（纯 UI）或构建输出
目录（WASM 插件）——走正式导入流程（清单校验 → 事务安装 → 注册表加载），
完整验证真实安装链路。验证要点：

- 设置页贡献正常渲染、拓展区 App 可打开；
- 桥接调用（storage / plugin.*）与主题跟随正常；
- 修改代码后重新 `yarn package`，对已装插件热加载或重新导入新版本。

#### 本地测试包准备脚本

从仓库根运行，明确指定插件项目目录和已有的天工根。这是开发者在自己的 shell 中使用的工具：
需要签名私钥和该根目录的写权限，不经过宿主的原生确认框。

```sh
sh scripts/prepare-local-plugin.sh <项目目录> <天工根> [--key <签名私钥文件>]
sh scripts/prepare-local-plugin.sh <项目目录> <天工根> --package <已有官方签名包目录>
sh scripts/prepare-local-plugin.sh <项目目录> <天工根> --reuse
sh scripts/prepare-local-plugin.sh <项目目录> <天工根> --status
```

默认调用项目的 `yarn package --output <临时目录>`；签名私钥取 `--key`，否则取
`TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH`（密码经 `TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PASSWORD`）。
请只对信任的本地项目使用。打包脚本不支持 `--output` 时，请先按项目说明打包，再用 `--package` 指定产物。
`--reuse` 安装收件箱 `plugins/.inbox/<插件 ID>` 中的已有包，不重新构建，也不比较最新源码。

脚本仅接受官方签名包：包先复制到 `plugins/.transactions/` 下的暂存副本，`xtask verify-official-release`
官方公钥验签与全部制品哈希校验通过后，才原子改名到 `<天工根>/plugins/<插件 ID>`；验签不过不落盘。
已存在同 ID 插件时按宿主升级协议替换：旧目录整体移入 `plugins/.rollback/<插件 ID>`，`runtime`、
`logs`、`data` 与停用标记由新版本接管，`.verifications` 记录随之失效（宿主启动后补验证 sidecar 能力）；
新版本不得低于已安装版本，卸载后只剩 `data/` 的目录按全新安装接管，其他异常残留拒绝处理；任一步失败
恢复原目录。安装不是热加载：正在使用该根目录的天工实例需重启才会加载新版本。`--status` 只读复核正式
目录中的版本、启用状态、签名与制品哈希，未就绪时返回非零。

### 5. 分发（后续）

CI 打包（GitHub Actions）与 OSS 目录发布属后续发布流程，开发期不涉及；
三方插件亦可通过 `TIANGONG_PLUGIN_CATALOG_URL` 指向自建静态目录（规划中）。

---

## 插件组成

一个可安装插件至少包含 `plugin.json` 及清单引用的运行制品。schema v2 纯 UI
插件可以不含 WASM；WASM、sidecar 和 UI 也可按需要组合。原生 sidecar 仅对带
有效天工官方签名的发布包开放：

```text
WASM Component
    |  通用 Host 接口
    v
天工插件运行时
    |  通用认证与 JSON Lines 协议
    v
可选 sidecar
```

- UI 入口负责界面与 Desktop TypeScript 行为，可通过宿主桥接访问获准能力。
- WASM 负责跨入口工具、提示词注入和生命周期等逻辑能力。
- sidecar 负责数据库、文件系统、原生库或长时间运行的业务。
- 天工只负责加载、资源限制、sidecar 进程管理和消息转发，不理解插件业务负载。
- WASM 与 sidecar 之间的私有业务协议由插件自己维护。

## WASM Runtime 公共中立约束

`tiangong-plugin-runtime` 是所有插件共享的基础设施，后续开发必须保持公共、中立和业务无关。Runtime 只能提供任意插件都能复用的加载、隔离、资源限制、生命周期转发、通用反馈、sidecar 传输和制品管理能力。

禁止在 Runtime、公共 WIT 或通用 sidecar 协议中加入：

- 具体插件 ID、工具名、操作名或基于插件身份的条件分支；
- 具体插件的请求、响应、事件、配置和数据结构；
- 具体插件的数据目录、兼容路径、迁移规则或生命周期策略；
- 仅为某个插件服务的便捷方法、错误码、状态字段或特殊传输流程；
- 对 JSON 业务负载内容的解析、改写、筛选或语义判断。

单个插件需要的功能必须放在以下位置之一：

- 插件 WASM：工具行为、提示词、生命周期编排和宿主通用能力调用；
- 插件私有协议：WASM 与 sidecar 共用的业务操作、请求和响应；
- 插件 sidecar：数据库、原生库、业务处理和插件自己的兼容逻辑。

确需扩展 Runtime 时，改动必须同时满足：

1. 不知道调用方是哪一个插件也能正确工作；
2. 接口和实现不引用任何具体插件的名称或类型；
3. 至少能合理服务两类不同插件，而不是把单插件逻辑包装成“通用”接口；
4. Runtime 只转发不透明负载或通用数据，不解释业务含义；
5. 新能力有独立的通用测试，插件自己的行为测试留在插件目录。


代码审查发现单插件需求进入 Runtime 时，应退回插件侧实现。不得以临时兼容、示例插件或当前只有一个使用方为理由增加特化处理。

### 依赖方向

插件基础设施位于 `crates/plugin/`：

| crate | 职责 |
|---|---|
| `tiangong-plugin-sidecar` | 宿主与插件共用的通信协议（`protocol`）、宿主注入的环境变量（`env`），以及插件侧 sidecar 运行库 |
| `tiangong-plugin-update` | 插件发布与更新约定：官方目录、签名清单数据结构、官方公钥与发布者标识 |
| `tiangong-plugin-runtime` | 宿主运行时：WASM 加载、sidecar 进程管理、插件安装/更新与验签 |

依赖方向固定为：

```text
插件 sidecar ─────────────────┬──> tiangong-plugin-sidecar
（仅自更新插件，如 memory）───┼──> tiangong-plugin-update
tiangong-plugin-runtime ──────┴──> 以上两者
```

- 插件 crate（`plugins/**`）只依赖 `tiangong-plugin-sidecar`，不得依赖 `tiangong-plugin-runtime`；需要自更新的插件另依赖 `tiangong-plugin-update`。需要推理时启用 `host-model`。旧的 Sidecar `model` 特性已移除，不能通过 SDK 获取宿主端点或凭据。
- `tiangong-plugin-sidecar` 不得依赖 `tiangong-plugin-runtime` 或 `tiangong-plugin-update`：更新约定变化时只影响宿主与自更新插件，不牵动全部插件。
- 新增双方共用的协议或常量时，按用途定义在 `tiangong-plugin-sidecar` 或 `tiangong-plugin-update`，Runtime 按原路径重新导出。
- Plugin CI 按依赖选择插件：`tiangong-plugin-sidecar` 变化检查全部带 sidecar 的插件；`tiangong-plugin-update` 变化只检查依赖它的插件；`tiangong-plugin-runtime` 变化不触发插件检查。
- 宿主与插件对接的端到端测试与依赖方向护栏放在 `tests/plugin-sidecar-e2e`（crate `tiangong-plugin-sidecar-e2e`，只用于测试，不被任何 crate 依赖）：Rust sidecar 运行库与 Node SDK 的协议往返、官方插件清单校验、Plugin Creator 真实产物安装、官方目录安装链。
- `tiangong-plugin-runtime` 的测试不读取 `plugins/` 下的任何目录，只使用仓库级 fixture（`tests/fixtures/`，经 `test_support` 取路径）。Node SDK 的测试副本位于 `tests/fixtures/node-sidecar-sdk/`，与 `plugins/sdk-sidecar/index.mjs` 的一致性由 e2e 的 `fixture_sync` 测试保证。

## 开发环境

当前仓库使用 Rust 2024 edition：

```bash
cargo check -p tiangong-plugin-runtime
```

需要修改天工前端时使用 yarn：

```bash
yarn --cwd frontend install
yarn --cwd frontend dev
```

## 目录结构

建议把同一插件的源码放在一个目录中：

```text
plugins/ui-example/
├── plugin.json
├── package.json
├── index.html
├── src/
│   ├── main.ts
│   └── App.vue
├── scripts/package.mjs
└── vite.config.ts

plugins/tiangong-plugin-example/
├── plugin.json
├── protocol/          # 可选，WASM 与 sidecar 共用的私有协议
├── wasm/
└── sidecar/           # 可选
```

最终导入的是构建后的完整目录，不是源码目录。纯 UI 插件的发布目录通常为：

```text
release/
├── plugin.json
└── dist/
    └── index.html
```

纯 WASM 插件无需签名；官方 sidecar 插件还必须包含签名清单：

```text
example-plugin/
├── plugin.json
├── example_plugin.wasm
├── example-sidecar      # 清单声明 sidecar 时必须提供
├── release.json         # 官方 sidecar 插件必须提供
└── release.json.sig     # 官方 sidecar 插件必须提供
```

`runtime`、`logs` 和 `data` 由天工管理，不需要放进导入目录。

## 插件清单

`plugin.json` 使用以下格式：

```json
{
  "schema_version": 1,
  "id": "example",
  "version": "0.1.0",
  "wasm": {
    "binary": "example_plugin.wasm"
  },
  "sidecar": {
    "binary": "example-sidecar",
    "startup_timeout_ms": 15000,
    "request_timeout_ms": 30000
  },
  "permissions": ["sidecar.invoke"]
}
```

约束如下：

- `schema_version: 1` 用于既有 WASM 插件；声明 UI Slot 或纯 UI 形态时使用 `2`。
- `id` 只能包含 ASCII 字母、数字、点、下划线和连字符。
- `version` 必须是语义版本，例如 `0.1.0`。
- `wasm.binary` 和 `sidecar.binary` 必须是插件目录内的安全相对路径。
- WASM `describe()` 返回的 ID、版本必须与清单完全一致。
- 声明 sidecar 时，插件权限必须包含 `sidecar.invoke`，且发布包必须带有效官方签名。
- `model-config.read` 允许 sidecar 取得包含模型配置的应用存储根目录，仅用于需要直接调用模型的官方插件。
- `app-storage.read` 允许 sidecar 取得应用共享存储根目录，用于兼容 Index、Scheduler、Skill、MCP 等既有业务数据；该权限同样只接受官方签名授权。
- `model-config.read` 与 `app-storage.read` 都是敏感权限，不得仅通过修改 `plugin.json` 自行获取。
- Windows 制品在清单名称后自动使用 `.exe` 后缀，清单本身不要重复添加平台后缀。

不需要 sidecar 的插件应删除整个 `sidecar` 字段，并可将 `permissions` 留空。

### 申请 CoreManagerPlugin（Rust stdio）

启用 `tiangong-plugin-sidecar` 的 `host-manager` 特性，实现 `ManagerAware`，并在 `SidecarService::manager_receiver` 返回 `Some(self)` 即可。SDK 在 stdio 握手时自动申请整个 `CoreManagerPlugin`，无需在清单中逐项声明 Manager 权限。`sidecar.invoke` 仍是启动 Sidecar 的基础权限。默认返回 `None`，即使编译了该特性也不会自动申请。

桌面宿主可用时，SDK 在首个业务请求分发前同步注入一次。回调中只保存句柄，不等待 IPC：

```rust
use std::sync::OnceLock;
use tiangong_plugin_sidecar::host_manager::{HostManager, ManagerAware};

#[derive(Default)]
struct Service { manager: OnceLock<HostManager> }
impl ManagerAware for Service {
    fn inject_manager(&self, manager: HostManager) {
        let _ = self.manager.set(manager);
    }
}
// 在 impl SidecarService for Service 中增加：
// fn manager_receiver(&self) -> Option<&dyn ManagerAware> { Some(self) }
```

业务请求中可用 `self.manager.get()` 检查是否已注入，并将 `manager.plugin()` 放入插件自己创建的 Core 的 `.plugins(...)`。当前 stdio 仅提供按需注入，不发布 Worker 工具。进程内接入 `WorkerPort` 时可提供派工、控制和查询。插件不提供工作区审批入口，接入不会授予目录访问权。TCP、未注册 Manager 的宿主及旧宿主不会注入。
### 使用宿主只读工具（ToolProvider v1）

这是插件**消费**工具的接口，不是为宿主提供工具的 `tool.provide` / `tool.resolve`。宿主显式安装 `ToolProvider` 后才可用；不透传任意插件操作。Rust stdio Sidecar 使用 `tiangong-plugin-sidecar` 的 `host-tools` 特性，UI 使用 `bridge.call` 和 `createHostTools(bridge)`。除对应入口权限外，按用途声明：

- `tool.list` → `tool.list {}` 返回按权限过滤的 `ToolSpec[]`，没有项目或会话数据。
- `tool.invoke` → `tool.invoke {id,name,arguments}`、`tool.next {id}`、`tool.cancel {id}`。调用返回 `accepted`，轮询返回 `{done:false}` 或终态 `{done:true,result}` / `{done:true,error}`。同一插件一次一个任务，15 秒无轮询或 120 秒到期；请求上限 16 KiB，结果上限 128 KiB。调用方取消、断线或插件停用、换代后不得继续取结果。原生确认窗口可能仍需关闭，迟到的批准不生效。
- `workspace.read` → `workspace_current`（默认工作区）、`workspace_list`、`workspace_search {query}`、`workspace_read {workspace,path}`。仅默认及已确认工作区，搜索根和直接子目录；只读项目根或 `docs` 中的 README、TODO、PLAN、PROGRESS、STATUS、ROADMAP、进度、计划（md/txt，32 KiB）。不允许任意绝对路径、隐藏路径、软链接。引用不是访问凭证。
- `session.read` → `session_list`、`session_search {query}` 按标题查找，最多 20 条；`session_history {session}` 单独确认，最近 12 条用户输入与最终回复，每条最多 1600 字符。没有推理内容、工具结果或原始会话文件。
- 官方文件插件可用时额外提供 `current_time {}`。桌面端每次实际调用均须原生确认，资料可能进入插件对话、历史和所选模型。未授权或旧宿主应降级，不得让模型自己决定批准。

```rust
use tiangong_plugin_sidecar::host_tools;
let tools = host_tools::list().await?;
if tools.iter().any(|t| t.name == "workspace_search") {
    let projects = host_tools::invoke("workspace_search", serde_json::json!({"query":"demo"})).await?;
}
```

```ts
const tools = createHostTools(bridge);
const specs = await tools.list();
if (specs.some(t => t.name === 'workspace_search')) {
  const projects = await tools.invoke('workspace_search', { query: 'demo' });
}
```

### 使用天工模型（原生 Provider v1）

插件只需模型推理时，使用这套接口，**不要**申请 `model-config.read` 或复制密钥。普通插件和官方插件使用相同的模型权限；安装和进程启动仍遵守各自的验签、信任与沙箱规则。

| 权限 | 方法 | 边界 |
|---|---|---|
| `model.list` | `model.list` | 返回 Chat 目录的 `id`、注册名 `name`、供应商 `provider`、厂商模型 ID `model_id`、显示名 `label`、默认标识、能力和上下文窗口；不含 URL、密钥或认证头。|
| `model.invoke` | `model.invoke`、`model.next`、`model.cancel` | 仅已启用且声明该权限的插件可用。桌面和无界面宿主均不弹出模型审批；停用、卸载、升级或重载会取消未完成的调用。|

「设置 → 插件管理 → 已安装」为声明 `model.invoke` 或 `model-config.read` 的插件显示「使用天工 LLM」标签，仅作提示，不设单独的授权开关。仅声明 `model.list` 的插件只能读取目录，不显示该标签。`model_requirements` 只描述能力依赖，不授予调用权限。

Rust stdio Sidecar 在 `plugin.json` 声明 `sidecar.invoke`、`model.list`、`model.invoke`，依赖 `tiangong-plugin-sidecar` 的 `host-model` 特性。在握手完成后的业务处理里：

```rust
use tiangong_plugin_sidecar::host_model;

let model = host_model::resolve(None).await?; // None 解析当前默认 Chat，Some(id) 严格选定
// 有独立 Agent 的插件：在原有 builder 上调用 .model_provider(model)，
// 空闲时用 core.switch_model(host_model::resolve(Some(id)).await?)? 切换。
// 只做一次推理，不需要创建 Core：
let answer = model.bind("my-session")?.stream(messages)?.collect_text().await?;
```

保存偏好时仅存不透明 `id`，不要把展示名、原始模型 ID 或密钥当引用。默认路由需重新跟随时再次 `resolve(None)`。指定项失效则提示重新选择，不自动替换。调用前可 `host_model::list().await?`。也可通过 `HostModelProvider` 的 `LlmProvider::stream` 或 `complete` 直接消费一次通用 `ProviderRequest`。Rust SDK 丢弃未完成流会自动发送取消。

- 图片理解：`host_model::multimodal().await?` 由宿主按 Chat 路由、Lite 路由、注册名顺序选取可用的多模态模型，随后使用 `.client()` 或 `.bind(...)`。普通 `list()` 仍只返回对话目录。
- 宿主只代理普通 `ProviderRequest`。选定模型后，可用 `model.complete(request).await?` 获取统一响应。多模态输入可用于看图，但宿主不转发原生图片、音频或文件输出。需要生成媒体时，由插件自行接入相应服务、解析结果并归档，不向宿主传入端点或认证头。

纯 UI 插件使用 `bridge.call` 和上述两项模型权限，`@tiangong/plugin-sdk` 提供 `createHostModels(bridge)`：

```ts
const models = createHostModels(bridge);
const entries = await models.list();
const request = { messages: [{ role: 'user' as const, content: [{ text: '你好' }] }] };
for await (const event of models.stream(request, signal)) {
  if (typeof event === 'object' && 'TextDelta' in event) show(event.TextDelta);
}
// 或 await models.complete(request, signal)，得到完整事件数组。
```

**原生传输契约**：不是 OpenAI 网关，也不经过宿主 Agent。stdio 使用扩展帧 `host_call { request_id, method, payload }` 和 `host_reply { request_id, result, error }`，UI 使用同名桥接方法。`request_id` 仅关联单次 RPC；生成任务用调用方产生的 `id`（1–96 字符，ASCII 字母、数字、连字符）。

1. `model.invoke { id, request, expected? }`：新版 Rust SDK 绑定模型时附带 `expected: { provider, model }`，仅用来拒绝已改绑的引用，路由仍由宿主查表。`request` 为 `tiangong_llm::request::ProviderRequest`，`model` 填目录 ID 或空串（默认），不允许 `metadata`，`max_tokens` 范围 1–131072。返回 `accepted` 仅表示受理，执行结果随流返回。
2. `model.next { id }` → `{ events, done, error, retryable }`，按顺序批量返回 `ProviderStreamEvent`。空批次稍后再取；`MessageEnd` 后仍可能有用量，读到 `done` 才结束。工具由调用方执行，宿主不执行工具、不持久化消息。调用方拥有重试和取消，宿主按请求只调用一次厂商 Provider，关闭其生成重试；认证刷新和连接建立回退仍按已有适配器处理。
3. `model.cancel { id }` 释放本连接的任务；断连、停用或闲置 30 秒也会终止未完成请求。每插件最多 3 个任务，单次最多 300 秒，请求与事件总输出各限 4 MiB。宿主按插件隔离会话缓存键，并只统计供应商上报的用量。旧宿主或 TCP 插件不提供该反向通道，不回退读取模型文件。

### 工具展示信息（`tool_icons` / `tool_titles`）

工具插件的界面展示信息由插件在清单中自行声明，宿主各端（桌面前端、CLI）经运行时查询使用：

```json
{
  "tool_icons": {
    "generate_image": "image",
    "file_read:action=list": "assets/folder.svg",
    "*": "flame"
  },
  "tool_titles": {
    "generate_image": "生成图片",
    "file_read:action=list": "列出目录"
  }
}
```

- 键为工具原名，或特指键 `工具名:参数=取值`（按调用参数取值选用，特指优先于通用）。
- `tool_icons` 的值为宿主内置图标名（小写字母、数字、`-`，对应 lucide 图标），或插件目录内 png/svg/jpg 资源相对路径（须位于 `resources` 声明目录内随包分发）；键 `*` 为本插件其余工具的默认图标。
- `tool_titles` 的值为 1-32 字的折叠行标题；不支持 `*` 默认键。与 `session.message-item` 视图贡献的 `titles` 同键语义，前端先查视图声明再查本表，均未声明时显示通用标题「工具调用」。
- 声明不合法的条目只跳过并告警，不影响插件装载。


## 逻辑层：sidecar（WASM 形态已淘汰）

WASM Component 形态（WIT 契约、`wit-bindgen`、`wasm32-wasip2` 构建）已随
运行时整体移除：插件逻辑层统一为 sidecar（原生二进制或 Node/Python 解释器）
+ manifest 清单声明（tools / prompt / ui / mention），详见下文「接入
sidecar」与官方插件源码（如 `plugins/tiangong-plugin-fs`）。

工具与提示词声明按插件顺序保存到会话，并由 Core 的 `PreparedPlugins`
使用。普通 turn 和 Core 重建恢复这份声明，不按工具的临时健康状态重新
增删；压缩成功或清理上下文时重新采集。读取失败沿用该插件的旧声明，
不能把错误伪装成空列表。执行权限和可用性仍在调用入口检查。

工具不可用时 sidecar 返回明确的失败结果；检测到恢复后，可发送
Notification 帧 `runtime.tools_recovered`，payload 为
`{"tools":["模型可见的工具名"]}`。宿主通过插件反馈通道向相关的活动
Agent 追加 `plugin_availability` 信息，不修改 system prompt/tools，也不
唤醒已结束 turn。后台恢复事件应只在不可用到可用的转换时发送，避免
重复通知。

## 接入 sidecar

sidecar 启动时由天工注入以下环境变量。前三项始终可用；共享存储根只有签名权限授权后才会注入：

| 环境变量 | 内容 |
| --- | --- |
| `TIANGONG_PLUGIN_ID` | 插件 ID |
| `TIANGONG_PLUGIN_VERSION` | 插件发布版本 |
| `TIANGONG_PLUGIN_ENDPOINT` | 旧 TCP 传输下 sidecar 写入 endpoint 的文件路径；stdio 传输下仅为占位，不得写入（见下文） |
| `TIANGONG_PLUGIN_TRANSPORT` | 传输方式；当前宿主固定为 `stdio` |
| `TIANGONG_PLUGIN_DATA_DIR` | 插件安装目录下的 `data/`（随插件升级保留） |
| `TIANGONG_PLUGIN_STORAGE_DATA_DIR` | 存储根下的插件自有数据目录 `~/.tiangong/data/<插件 id>`，由宿主在启动前创建；新数据推荐放这里 |
| `TIANGONG_STORAGE_ROOT` | 天工应用共享存储根；仅官方签名的 `model-config.read` 或 `app-storage.read` 插件可获得 |

### 沙箱写域

宿主默认在 OS 沙箱（macOS Seatbelt / Linux bubblewrap / Windows AppContainer）内以 stdio 传输启动 sidecar。在 `~/.tiangong` 下，sidecar **只能写**以下位置：

| 可写位置 | 用途 |
| --- | --- |
| `data/<插件 id>/`（`TIANGONG_PLUGIN_STORAGE_DATA_DIR`） | 插件自有持久数据、运行态文件（锁、leader、endpoint 等） |
| `plugins/<插件 id>/data/`（`TIANGONG_PLUGIN_DATA_DIR`） | 安装目录内的插件数据 |
| `media/` | 跨插件媒体交换 |
| `tmp/<插件 id>/`、`TMPDIR`、系统 `/tmp` | 临时文件 |

存储根本身、`logs/`、插件安装目录的其他位置（包括 `runtime/`）、其他插件的数据目录，以及旧版本使用的顶层数据目录（如 `memory/`、`agents/`、`skills/`、`index/`）**都是只读的**；`keys/`、`auth/` 等敏感目录读写都被禁止。写入这些位置会返回 `Operation not permitted`（EPERM）。路径用 `tiangong_plugin_sidecar::storage::storage_data_dir(<id>)` 获取，不要自己拼接 `~/.tiangong/<id>`。

开发时注意：

- **stdio 传输不需要 endpoint 文件**。宿主通过 stdin/stdout 通信，`TIANGONG_PLUGIN_ENDPOINT` 指向的 `plugins/<id>/runtime/endpoint.json` 在沙箱内不可写。用 `tiangong_plugin_sidecar::stdio::stdio_requested()` 判断传输方式，stdio 下不要写这个路径。插件自己需要的进程间发现文件（例如给 `--mcp`、`--daemon` 等外部进程使用）放在 `data/<id>/runtime/` 下。
- **判断进程是否存活时，`kill(pid, 0)` 只有返回 `ESRCH` 才表示进程不存在**。沙箱内探测非子进程会得到 `EPERM`，这时进程是存在的，必须按存活处理，否则会误判旧实例已退出，导致两个实例同时写数据，或迁移时复制到写了一半的数据库。
- **旧数据迁移由插件自己负责**（Runtime 不提供迁移逻辑）：
  1. 启动时把旧目录逐项复制到 `data/<id>/`：先复制到同级的临时名，再原子改名；全部成功后写完成标记。中途失败时中止启动、不写标记，下次启动继续。
  2. 旧目录仍被存活进程占用时拒绝迁移。
  3. 新目录已有数据库时不要整库覆盖。
  4. 旧目录原样保留，不要删除（沙箱内它是只读的）。
  5. 升级期间旧版本进程可能在首次迁移之后继续写旧目录，需要做一次**增量补迁**：按主键和更新时间把旧目录中新增或更新的记录合并进新目录，冲突时以较新的一方为准，完成后写独立标记，并补齐受影响记录的检索索引。参考 [Memory 迁移实现](../plugins/tiangong-plugin-memory/core/src/migration.rs)。
- 旧目录在沙箱内只读，SQLite 不能在原地以 WAL 模式打开它。需要读取旧库时，把 `*.db`、`*.db-wal`、`*.db-shm` 一起复制到自有目录下的临时位置再打开。

sidecar 必须：

1. 实现 stdio 传输（`TIANGONG_PLUGIN_TRANSPORT=stdio`）：stdin 读帧、stdout 写帧，首帧以 `TIANGONG_PLUGIN_STDIO_TOKEN` 认证，stdin EOF 即退出。Rust 插件直接使用 `tiangong_plugin_sidecar::stdio::run_stdio`。
2. 仅旧 TCP 传输（兼容）：监听本地端口，将 host、port、PID、Token 写入 `TIANGONG_PLUGIN_ENDPOINT`；stdio 下不得写该路径。
3. 使用运行时 `0.1.0` JSON Lines 帧协议完成认证、请求和响应。
4. 实现 `runtime.handshake`，返回插件 ID、插件版本、传输协议版本、业务协议版本和运行状态。
5. 保证握手中的插件版本与 `plugin.json`、WASM `describe()` 一致。
6. 只写沙箱可写域（见上文“沙箱写域”）。启动阶段任一写入失败都会让握手超时，宿主报“就绪握手失败”。

协议类型见 [`protocol.rs`](../crates/plugin/tiangong-plugin-sidecar/src/protocol.rs)，环境变量约定见 [`env.rs`](../crates/plugin/tiangong-plugin-sidecar/src/env.rs)，宿主侧进程行为见 [`sidecar.rs`](../crates/plugin/tiangong-plugin-runtime/src/sidecar.rs)。可运行示例见 [Memory sidecar](../plugins/tiangong-plugin-memory/sidecar/src/main.rs)。

## 本地导入与调试

完成插件目录后：

1. 启动天工并打开“设置”。
2. 进入“插件管理”。
3. 点击“导入本地插件”图标。
4. 选择包含 `plugin.json` 的完整插件目录。

导入过程会复制制品，不会直接从开发目录运行。天工随后依次检查：

- 清单格式和语义版本；
- 清单声明的 WASM 与当前平台 sidecar 是否为实际文件；
- `release.json` 与 `release.json.sig` 是否成对存在；
- 带 sidecar 时是否为有效官方签名，签名权限是否与清单一致，签名覆盖的清单、WASM 和 sidecar 哈希是否匹配；
- WASM 是否能实例化；
- WASM 描述符与清单 ID、版本是否一致；
- sidecar 是否能启动并通过身份、版本和协议握手。

全部检查成功后才会切换插件。导入失败时继续使用原版本。

版本规则：

- 未安装的插件可以直接导入。
- 同版本允许重新导入，便于本地开发调试。
- 更高版本按升级处理，并保留一个可回滚版本。
- 更低版本会被拒绝，需要使用“回滚”或修改插件版本。
- 替换时保留当前插件的 `runtime`、`logs` 和 `data`；开发目录中的这些内容不会被导入。

本地目录由用户主动选择，但本地选择不能绕过原生代码边界：未签名纯 WASM 可以导入；任何带 sidecar 的插件都必须携带有效官方签名。第三方开发者应使用纯 WASM 和受限 Host 接口，不应获得官方签名私钥。OSS 安装还会先校验目录声明的 SHA-256，再执行统一签名验证。

## Memory 参考构建

Memory 插件同时包含私有协议、WASM 和 sidecar，可用一条命令完成检查、构建、本地部署和 OSS 制品生成：

```bash
TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH=~/.tiangong/keys/plugin-signing.key \
  cargo run -p xtask -- build-plugin memory
```

该命令会生成 `release.json` 与 `release.json.sig`。签名私钥只应保存在天工官方发布环境或本地受保护的开发密钥目录，绝不能写入插件包或提交到仓库；签名密码可通过 `TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PASSWORD` 提供。

生成的 OSS 上传目录位于：

```text
target/plugin-dist/
```

Memory 的目录和构建说明见 [`plugins/tiangong-plugin-memory/README.md`](../plugins/tiangong-plugin-memory/README.md)。

## 常见问题

### 提示清单与组件 ID 或版本不一致

同时更新 `plugin.json` 和 WASM `describe()`。带 sidecar 时还要更新握手返回的插件版本。

### 提示当前平台 sidecar 不存在

确认完整插件目录包含当前操作系统和架构可执行的 sidecar。Windows 文件名应带 `.exe`。

### sidecar 启动后仍显示异常

先看 `~/.tiangong/plugins/<id>/logs/sidecar.log` 的最后几行：

- 出现 `Operation not permitted` 或“写入 … 失败”：说明 sidecar 写了沙箱可写域以外的位置，最常见的是在 stdio 下仍然写 `TIANGONG_PLUGIN_ENDPOINT`、往存储根或旧顶层目录写数据。按“沙箱写域”一节调整路径。
- 出现“选举失败”或“仍被进程占用”：检查存活判断是否把 `EPERM` 误判为进程不存在。

检查插件目录下的 `logs/sidecar.log`，并确认 endpoint 文件由当前进程生成、握手协议为 `0.1.0`。

### 导入同版本后代码没有变化

确认选择的是构建制品目录而不是源码目录，并先重新构建 WASM 或 sidecar。导入成功后插件会立即替换，无需重启天工。

## GitHub Actions 发布到 OSS

短期官方插件只通过 OSS 静态目录独立发布，不建设插件服务平台。独立工作流位于 [`.github/workflows/publish-plugins.yml`](../.github/workflows/publish-plugins.yml)，可手动填写一个插件 ID，或使用 `plugin/<plugin-id>/v<version>` 标签触发。工作流不维护插件下拉白名单，而是让仓库构建配置核对该 ID 是否对应 `plugins/` 下的 `plugin.json` 与声明的制品（WASM、protocol、sidecar、UI）；每次只构建、签名和上传所选插件。发布形态由 `plugin.json` 决定：纯 UI 插件（如 `interaction`、`browser`）只发布单文件页面，跳过 WASM 构建，无 sidecar 则不生成签名清单；带 sidecar 的插件（如 `terminal`）仍要求官方签名并在三平台矩阵构建原生二进制。

日常发布一次只触发一个插件，并等待任务结束后再发布下一个。首次集中发布多个插件时每批最多触发两个，确认本批任务全部结束后再触发下一批；不要同时推送大量插件标签，因为共享发布锁只负责串行写入，等待中的任务可能被后续任务取消。

仓库需要配置以下 GitHub Actions Secrets：

- `TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY`：插件专用签名私钥内容，不得与应用更新私钥复用。
- `TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PASSWORD`：插件签名私钥密码；无密码时可留空。
- `ALIYUN_OSS_ACCESS_KEY_ID`、`ALIYUN_OSS_ACCESS_KEY_SECRET`：OSS 上传凭据。

发布顺序为：

1. macOS Apple Silicon、Linux x86_64、Windows x86_64 分别构建所选插件；带 sidecar 的插件同时生成平台签名，纯 WASM 插件不生成签名清单。
2. 三个平台产物上传为短期 Actions Artifact，签名临时文件立即删除。
3. Linux 汇总任务只合并所选插件，校验其 ID、版本、清单与 WASM 完全一致；带 sidecar 的插件必须具备三个平台的 sidecar 和签名清单，纯 WASM 插件的 sidecar 为空且不要求签名清单。
4. 发布任务使用所有插件共享的串行锁，读取 OSS 当前总目录并仅替换本次插件条目；读取失败时直接停止，不允许用空目录继续发布。
5. 先上传 `plugins/<id>/<version>/` 不可变制品及 `plugins-index/releases/<id>.json` 独立入口。
6. 合并后的完整目录按客户端结构、版本、地址和校验值规则验证通过后，保存上一份目录，再更新 `plugins-index/catalog.json`。
7. 从 OSS 回读正式目录并再次验证结构和 SHA-256；失败时立即恢复上一份目录并核对恢复结果。

任何平台构建、单插件目录合并、旧目录下载或制品上传失败都不会执行最后的总目录更新，因此客户端不会发现半发布版本。完整目录包含任何无效插件条目时也会在上传前终止。不同插件可以同时构建，但必须按上述批次限制进入发布阶段；发布阶段串行读取和更新总目录，不会互相覆盖。合并逻辑可在本地对一个插件准备好的平台目录执行：

```bash
TIANGONG_PLUGIN_EXPECTED_PLATFORMS=darwin-aarch64,linux-x86_64,windows-x86_64 \
  cargo run -p xtask -- merge-plugin-dist memory target/plugin-platforms target/plugin-release
```

将该插件独立发布目录合入现有总目录：

```bash
cargo run -p xtask -- merge-plugin-catalog \
  current-catalog.json \
  target/plugin-release/plugins-index/catalog.json \
  catalog.merged.json
```

单独验证一个完整目录：

```bash
cargo run -p xtask -- validate-plugin-catalog catalog.json
```

## v2 插件形态（Plugin Harness）：纯 UI 插件与界面挂载

> 关联设计：`docs/plugin-harness-design.md`；SDK：`plugins/sdk/README.md`。

`schema_version: 2` 在 v1（WASM 逻辑层）之上新增两类能力：

1. **纯 UI 插件**：`wasm` 字段可省略——只要 HTML/CSS/JS 就能做出现在拓展区矩阵的
   App（无工具/生命周期等逻辑能力，经宿主桥接 `storage.*` 持久化数据）。
2. **界面挂载声明**：`ui.contributions` 把界面挂到宿主 Slot（拓展区标签页、设置页
   等），不再局限于设置页。

### 先区分虚拟 DOM 与渲染容器

两者可以同时使用，不是互斥的插件模式：

| 概念 | 决定内容 | 选择方式 |
| --- | --- | --- |
| Vue/React 虚拟 DOM | 插件内部如何根据状态更新界面 | 插件自己的前端技术选型 |
| Shadow DOM | 插件如何嵌入 App，样式隔离但共享 JavaScript 环境 | `sandbox: "shadow"`（默认） |
| iframe | 插件运行在独立文档，脚本隔离更强 | `sandbox: "iframe"` |

官方轻量 UI 插件推荐 **Vue 3 虚拟 DOM + Shadow DOM 容器**。需要加载不可信页面
或要求脚本强隔离时使用 iframe；是否使用 Vue 不影响容器选择。

### 最小零构建示例

```sh
# 1. 生成骨架（仓库根目录执行）
cargo run -p xtask -- new-plugin com.example.myboard

# 2. 编辑 dist/plugins/com.example.myboard/app/index.html 实现界面

# 3. 天工「设置 → 插件管理 → 导入本地插件」选择该目录
#    拓展区矩阵中出现「看板」，打开即用
```

脚手架适合直接编写 HTML/CSS/JS。需要响应式状态、组件或工程化构建时，再按下文
改为 Vue 工程。两种写法使用同一份 schema v2 清单。

### Vue 3 + Vite 工程结构

纯 UI 工程可参考 `plugins/tiangong-plugin-interaction`；带 WASM/sidecar 的混合插件可参考
`plugins/screenshot-input`。Vue 工程的界面部分结构如下：

```text
my-plugin/
├── plugin.json
├── package.json
├── yarn.lock
├── index.html
├── src/
│   ├── main.ts       # 读取 Shadow 运行时、挂载和卸载 Vue
│   └── App.vue       # 虚拟 DOM 界面与 scoped 样式
├── scripts/
│   └── package.mjs   # 组装 release/
├── tsconfig.json
└── vite.config.ts    # Vue + 单文件内联构建
```

清单将 UI 声明为 Shadow 贡献，并指向构建产物：

```jsonc
{
  "schema_version": 2,
  "id": "com.example.myboard",
  "version": "0.1.0",
  "entrypoints": ["desktop"],
  "permissions": ["storage.private"],
  "ui": {
    "sandbox": "shadow",
    "contributions": [
      { "slot": "extension.tab", "id": "board", "title": "看板",
        "entry": "dist/index.html", "open_mode": "multi" }
    ]
  }
}
```

字段约束：`slot` 必须是宿主登记的合法挂载点（非法值导入即拒）；
`open_mode` 仅对 `extension.tab` 生效（`singleton` 聚焦已有 / `multi` 每次新建，
缺省 `singleton`）；`sandbox` 缺省 `shadow`（挂载主 DOM 树），`iframe` 强隔离，
`native` 仅官方签名。

Vue 入口必须从 SDK 取得实际插件根节点。Shadow 模式不能使用
`document.querySelector('#app')` 代替 `runtime.root`，否则会误查宿主页面：

```ts
import { createApp } from 'vue';
import { getShadowHostRuntime } from '@tiangong/plugin-sdk';
import App from './App.vue';

const runtime = getShadowHostRuntime();
const target = (runtime?.root ?? document).querySelector('#app');
if (!(target instanceof HTMLElement)) throw new Error('缺少 #app 挂载节点');

Object.assign(target.style, {
  boxSizing: 'border-box',
  width: '100%',
  height: '100%',
  margin: '0',
});

const app = createApp(App);
app.mount(target);
runtime?.registerCleanup(() => app.unmount());
```

`registerCleanup` 不可省略。插件更新、禁用、卸载或 Slot 销毁时，宿主会调用登记的
清理函数；事件订阅和定时器也应在 Vue 卸载阶段一并释放。

### 繁星视图接入天工

主窗口、独立配置页和插件弹窗分别通过 `Stars.attach` 建立窗口级 Host。同一窗口内，一个插件的多个贡献共享一次安装，视图按挂载分别回收。插件仍由天工发现，无需加载独立 Stars 脚本或额外的 Profile。

- **原位渲染**：在入口 HTML 声明 `<meta name="stars-ui" content="1">`，不指定外部目标。普通对话框内只允许宿主明确放置的局部视图；权限提示和显式保护区不开放挂载。
- **外部投射**：使用 `data-stars-anchor` 或 `data-stars-selector`，支持 `insert`、`replace` 和 `layer`。窗口级繁星附着在 `document.body`，所有窗口（主窗、配置页、插件弹窗，含 Portal 弹窗）统一扫描 `global.command` 下带外部目标的入口与 `TIANGONG_TARGET_ALIASES`（如 `chat.composer.actions`、`settings.agent`）。命中节点不授予该节点的业务数据访问权。
- **上下文**：Shadow 通过 `hostContext.data` 读取首包、通过 `onHostContextChange(ctx => …)` 读取 `ctx.data`；iframe 使用 Stars Guest 桥的 `onContextChange`，对应 `stars_host_context` 的 `data`。按 Slot 已提供的内容读取可选的 `session.id`、`session.workspace`、`app.instance_id`、`app.visible` 和 `message`。Stars 的 `identity.instanceId` 只标识本次渲染，不是业务标签编号。
- **兼容**：未声明 Meta 的旧页面仍走原容器。只认识 `tiangong_host_context` 的 iframe 应先适配 Guest 协议，不能只加 Meta。原生 WebView 不经此路径转换。

### 繁星视图读取宿主状态（桌面主窗口）

入口 HTML 含 `<meta name="stars-ui" content="1">` 的繁星视图，可以用 `on` 订阅只读 JSON 快照。普通插件可直接订阅公共频道，不用声明 `capabilities.events` 或额外权限，不发起 Rust IPC。只有受控频道需要在清单中同时声明频道和读取权限。

| 频道 | 额外权限 | 首包与更新字段 |
| --- | --- | --- |
| `state.workbench` | 无 | `theme`（`light` / `dark`） |
| `state.session.runtime` | 无 | `isNewConversation`、`runPhase`、`isGenerating`（非空闲） |
| `state.session.metrics` | 无 | `runPhase`、`active`、`tps`、`elapsedMs`；按 400ms 采样，空闲时分别为 `idle`、`false`、`0`、`null` |
| `state.workspace.status` | 无 | `hasWorkspace`，不含路径、目录名或标识 |
| `state.session.meta` | `session.meta` | `sessionId`（含新对话预留 ID，未就绪时为 `null`）、`isNewConversation`、`runPhase` |
| `state.workspace` | `workspace.read` | `path`（会话目录，回退到工作区目录，缺失时为 `null`） |

`runPhase` 为 `idle` / `executing` / `streaming`，根据宿主运行状态和流式消息标记派生。指标沿用宿主 `liveTpsTracker` 的采样口径，不等同于计费统计。工作区路径不会随会话元信息发送；正文、草稿、工具参数不在这些状态域内。

例：仅显示运行阶段时，直接订阅 `state.session.runtime`，不需要改清单。若还要读取真实会话 ID，另在 `plugin.json` 合入以下受控频道配置（不要覆盖其他贡献或权限）：

```json
{
  "permissions": ["session.meta"],
  "capabilities": { "events": ["state.session.meta"] }
}
```

```js
// Shadow 入口；iframe 内使用 window.stars.on，在组件卸载时调用返回的 stop。
const stop = bridge.on('state.session.runtime', raw => {
  const { runPhase } = JSON.parse(raw);
  pluginRoot.querySelector('[data-phase]').textContent = runPhase;
});
registerCleanup(stop);
```

- 全局视图跟随当前会话；绑定会话的 Slot（含投射到外部 DOM 的视图）仅在该会话活跃时接收其状态。工作台不受会话限制。隐藏期间停发，恢复时仅补发尚未收到的最新值。
- 公共频道直接从本窗口 `StateHub` 读取。受控频道经 Rust `bridge_subscribe` 鉴权，插件集变更时暂停并复核，拒绝后停止。`state.*` 不登记后端推流，不通过 Sidecar 轮询。临时 A2UI 仍只开放 `state.workbench`。主动调用宿主能力的权限不变。
- 此接口不向旧容器推流，不提供跨窗口同步、后台会话查询或共享写入。

### 原生窗口型 Tab

仅在支持该协议的 macOS 桌面宿主使用。`extension.tab` 保持 `sandbox: "shadow"` 的既有信任要求和 `instance_resources: true`，入口 `<head>` 声明 `<meta name="stars-data" content="native-window-v1">`。Host 只读取声明，不挂载 Stars 视图或执行入口脚本；这不会授予额外权限。旧宿主不支持此声明，需要配套升级。

- 原生标签与其他 App 一样由宿主 Pop 负责拆分、合并、融合回主窗口和关闭，不注册自管弹出按钮。Stars 数据桥发送 `sidecar.syncAnchor {session_id, instance_id, anchor, theme}`，宿主校验窗口归属后补充 `layout_owner` 与 `layout_seq`，防止旧窗口的延迟消息覆盖新布局。锚点结构见 SDK `TabAnchor`，返回 `{mode: "tracked" | "hidden" | "window", follow: boolean}`。
- 持窗端开启 `tiangong-plugin-sidecar` 的 `docking` feature。`DockWindow::new(window, content)` 包装隐藏的 Tao 窗口，`DockContent::layout` 只布局客户区。解析 `LayoutOrigin`，用 `accepts` 校验顺序，`occupies` 限定同一宿主窗口的互斥范围，`sync_anchor` 应用布局。宿主 PID 来自启动环境。主线程在 `MainEventsCleared` 用 `DockDriver::update` 返回值设置 `WaitUntil`。每个主窗或 Pop 都可有自己的活动锚点。
- 生命周期按下节处理。参考 `plugins/tiangong-plugin-browser/sidecar/src/desktop.rs`，插件只需处理业务实例、内容和协议分发。

### 实例资源与生命周期（`instance_resources`）

App 实例若持有页面之外的后端资源（PTY、子进程、远程会话、webview 页面等），在
`extension.tab` 贡献上声明 `"instance_resources": true`，由宿主统一编排生命周期。
原则：**拓展区标签是资源的唯一所有者**，归属分两层——作用域
`(plugin_id, session_id)` + 实例编号 `instance_id`（即标签编号，宿主生成 scru128）。

```json
{ "slot": "extension.tab", "id": "console", "title": "控制台",
  "entry": "dist/index.html", "open_mode": "multi", "instance_resources": true }
```

- 只允许用于 `extension.tab`；非 webview 沙箱必须声明 `sidecar`（资源方）。
- 资源一律按 `instance_id` 归属；旧容器从 `runtime.context.app.instance_id` 取得编号，繁星视图从上述上下文的 `data.app.instance_id` 取得。繁星 Shadow 的入口资源按真实贡献 ID 和业务标签读取；视图重挂只注销旧的 `registerBeforeClose` 回调，不代表业务标签关闭。
- sidecar 必须实现两个宿主协议操作（幂等）：
  - `instanceClosed {session_id, instance_id}` → 释放该实例资源，未知编号返回成功；
  - `listInstances {session_id}` → `{instances: [{instance_id}]}`，列出会话下仍持有的实例。
- 后台（工具）创建资源的统一流程：预留编号 → 经 `host_action` 进度帧发
  `app.open {session_id, instance_id, mode: "background"}` → 有上限地等待页面附着
  （`protocol::FRONTEND_ATTACH_WAIT_MS`，超时照常执行）→ 使用。
- 关闭唯一路径：`registerBeforeClose` 只做状态保存 → 宿主移除标签后保证发出
  `instanceClosed`。不要在 `beforeClose` 里做唯一一次释放。
- 会话切换：离开的会话由宿主隐藏实例；切回时宿主按 `listInstances` 以同一编号恢复
  标签，并核查——资源方持有但没有标签的实例会被直接释放（记 warn 日志）。
- 逻辑删除会话：宿主释放该会话下全部实例。

无后端资源的 App 不要声明该字段，只用 `registerCleanup` 释放页面内资源即可。

### 桌面 App 弹出／收回

桌面宿主在 `extension.tab` 标签栏提供统一的「弹出标签页」。插件无需注册回调、声明 Pop 权限或创建窗口。点击弹出（或右键弹出）时，若当前会话已有独立窗口，标签会直接并入最近活跃的独立窗口，仅在尚无独立窗口时新建窗口；同一窗口可组合不同插件的标签。弹出后，标签从主窗口的标签栏和 App 内容区隐藏，但仍属于原会话和实例，沙箱与桥接权限不变，标签与系统窗口标题、深浅主题及会话工作区目录均由宿主实时同步。

独立窗口与主窗口的标签标题均支持拖动：将标签标题拖出窗口外松手可拆分为新独立窗口，拖到另一独立窗口或主窗口松手即可直接合并（拖到主窗口即收回并聚焦该标签），在同窗标签栏内左右拖动可调整顺序。独立窗口标题栏提供「融合回主窗」按钮以整窗收回全部标签；点击独立窗口内单个标签的关闭按钮或直接关闭独立窗口，则按与主窗口关闭标签一致的生命周期关闭对应 App 实例并释放资源。切换会话时会收回原会话的独立窗口。

插件界面在不同窗口的宿主页面中重新挂载，不应依赖临时 DOM 跨窗口保留；需要保留的数据按实例 ID 存储。对于 `webview` 容器，已经打开的原生页面由宿主在主窗与各独立窗之间直接迁移，布局仍使用既有 `webview.instanceShow` 等原语，不需要接入新接口。

### 样式与主题

Vue 组件统一使用 `<style scoped>`。Shadow 会隔离插件选择器，而 App 根节点的 CSS
变量、字体和 `color-scheme` 会自然继承进 Shadow，不需要订阅主题或复制颜色：

```vue
<style scoped>
.panel {
  border: 1px solid hsl(var(--border, 214.3 31.8% 91.4%));
  border-radius: var(--radius, 0.5rem);
  background: hsl(var(--background, 0 0% 100%));
  color: hsl(var(--foreground, 222.2 47.4% 11.2%));
}
</style>
```

注意事项：

- 颜色 token 保存的是 HSL 通道，使用时写成 `hsl(var(--foreground))`，不要把通道值
  当成完整 CSS 颜色。
- `scoped` 只约束组件样式，不能设置 Shadow 宿主尺寸；固定尺寸的 Slot 应在
  `main.ts` 设置 `#app`，外层尺寸由宿主 Slot 决定。
- Shadow 入口解析后只注入 `head`/`body` 的子节点，不要依赖插件样式中的
  `html`、`body`、`:root` 选择器。iframe 兼容路径可在 `main.ts` 中只对自己的文档
  做页面重置。
- `onContextChange` 用于会话等非样式信息。若脚本必须判断当前明暗主题，可读取 App
  根节点 class 或计算后的 CSS 变量；纯样式适配不应建立主题订阅。

### 宿主桥接

插件 UI 内经统一桥接访问宿主（两种容器自动适配，见 `plugins/sdk`）：

```ts
import {
  createTiangongBridge,
  openExtensionApp,
  pluginStorage,
} from '@tiangong/plugin-sdk';
const bridge = await createTiangongBridge();
await pluginStorage.set(bridge, 'tasks', JSON.stringify(list));

// 仅 extension.tab App 可用；false 表示建立可见标签但不自动展开拓展区。
await openExtensionApp(bridge, { sessionId, showPanel: false });
```

- `storage.get/set/delete/list`：私有数据，落盘在插件 `data/` 目录，需声明
  `storage.private` 权限。
- `plugin.*`：转发到本插件 WASM 逻辑层（带逻辑层的 v2 插件与 v1 插件通用）。
- `session.*`、`tool.*` 等宿主能力按清单权限开放，负载使用 JSON 字符串。
- `openExtensionApp`：声明 `extension.tab` 且具有 `app.use` 权限的 App 插件打开自身实例；`showPanel` 由插件决定是否自动展开拓展区。
- iframe 通过 `tiangong_host_context` 接收主题 token；Shadow 直接继承 App 根变量。

不要在插件中调用 Tauri API 或宿主内部函数；所有跨边界行为都应走 SDK 桥接，宿主
会按 `plugin.json` 的权限校验。

### 构建、打包与本地导入

Vite 使用 `vite-plugin-singlefile` 内联脚本和样式：

```ts
import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { viteSingleFile } from 'vite-plugin-singlefile';

export default defineConfig({
  base: './',
  plugins: [vue(), viteSingleFile()],
});
```

开发循环：

```sh
yarn install
yarn typecheck
yarn package
```

纯 UI 插件的 `yarn package` 应先构建，再组装仅包含 `plugin.json` 与 `dist/` 的
`release/`，并校验清单入口存在。带 sidecar 的混合插件还必须包含 WASM、当前平台
sidecar、`release.json` 与官方签名；具体脚本参考
`plugins/screenshot-input/scripts/package.mjs`。不要导入源码目录，也不要把
`node_modules`、`dist` 或 `release` 提交到 Git。

最后在天工「设置 → 插件管理 → 导入本地插件」选择 `release/`。修改已安装插件时
同步提升 `plugin.json` 和 `package.json` 的版本，再重新打包导入。

### 带逻辑层的 v2 插件

在 v1 清单基础上补 `schema_version: 2` 与 `ui`/`capabilities` 即可：WASM 侧
（工具/提示词/生命周期）零改动，界面从「仅设置页」升级为可挂拓展区矩阵。

### 工具结果延续标记（`@continuation`）
长任务的多次轮询调用（终端命令的空输入续等、构建进度、生成轮次等）可以用
**延续标记**告知宿主「本条结果是同一逻辑执行的延续轮次」：宿主界面把连续的
同 `key` 工具结果合并为一个逻辑条目（原命令/标题 + 状态标签 + 延续次数 +
累计耗时），而不是一串重复的独立调用。

**约定**：工具结果的 `stdout` 首行写标记行，其后是本轮真实输出：

```text
@continuation {"key":"terminal-send:tty-01","title":"make build","status":"running","status_label":"仍在执行 · 已 692 秒","elapsed_ms":692000,"round_label":""}
本轮新增输出……
```

| 字段 | 语义 |
| --- | --- |
| `key` | 逻辑执行键（必填）：同键的连续结果合并为一个逻辑条目（如「终端 × 命令」） |
| `title` | 逻辑条目展示标题（如原命令）；空时界面回退参数摘要 |
| `status` | 本轮状态：`running` / `completed` / `interactive` / `failed` 或自定义 |
| `status_label` | 状态的可读标签（模型也能据此读到命令状态） |
| `elapsed_ms` | 逻辑执行累计耗时（毫秒） |
| `round_label` | 本轮的可读标签（如「发送 Ctrl+C」「输入：y」）；空表示首轮/续等 |

规则与兼容性：

- 标记行必须**单行、紧贴 stdout 首行**；JSON 解析失败或缺 `key` 时宿主按普通
  输出展示，不影响工具执行。
- 宿主不按工具名解释字段，任何插件都可复用；不写标记就是普通的单次调用。
- **旧版本 App**：不识别标记行，工具执行与输出完全正常（优雅降级）——只是
  展示不合并，展开时会看到标记行原文；新 App + 不带标记的旧插件同样完全兼容。
- 标记随消息内容持久化，历史会话回放行为一致（旧 App 打开新会话、新 App 打开
  旧会话互不破坏）。
- 标记面向**展示与模型可见性**，不参与模型请求构造，也不影响工具语义。

## 交互处理器插件（审批与用户征询）

Desktop 可安装纯 TypeScript 工具插件，无需 sidecar。
插件在 manifest 的 `tools` 与 `prompt` 中声明工具规格和提示词，使用
`tool.provide` 权限接收 `tool.requested`，再通过 `tool.resolve` 提交完整工具结果。

默认交互处理器插件见 **`plugins/tiangong-plugin-interaction`**（Vue 3 + Vite 工程：
`plugin.json` 声明 `request_user`，`src/App.vue` 完成六类参数解析、界面、
15 秒倒计时和 answered/expired/cancelled 结果生成。宿主只转发不透明工具调用，
并保留会话归属和 20 秒通用兜底时限，不解释审批结果。审批结果返回 Agent 后，
由 Agent 自行决定后续步骤。

SDK 的通用封装是 `createToolProvider`（onRequested/onClosed/resolve），见
`plugins/sdk`。同一机制可供其他 Desktop TS 工具使用，运行时不识别
`request_user` 或任何征询类型。

## Subagent 消息卡片格式

这是**Subagent 特定消息的显示约定**，不是所有插件消息的通用格式。宿主界面
（`frontend/src/components/message/UserMessageGroup.tsx`）按消息开头的固定
文字格式识别并把消息渲染成卡片；不匹配这些格式的消息仍按普通用户消息气泡
展示，不会被加工。

**这些格式只决定消息如何显示，不能用来证明消息来源或授予权限。** 任何插件
都可以拼出同样文字，宿主不做来源校验。

### 支持的消息格式

四种格式都必须出现在**消息开头**（前缀之后不允许有其他文字），标点需要精确
匹配（全角冒号 `：`、全角括号 `【】`、半角方括号 `[]`、成员名与 `Subagent`
之间的间隔符为中点 `·` U+00B7）：

```text
【Subagent 任务】来自主会话：
任务正文

【Subagent 消息】来自成员「审查员」：
消息正文

【Subagent 回报】来自成员「审查员」：
回报正文

[Subagent·审查员] 任务完成：回报正文
```

- 前两种渲染为任务指派/协作消息卡片，「来自」后的来源原样显示在卡片头部。
- `【Subagent 回报】` 渲染为回报卡片，来源形如 `成员「某某」` 时剥去包装、
  头部显示成员名。
- `[Subagent·成员名]` 是 Hook 回报路径：状态词后跟正文，冒号与空白可省略。

### 支持的状态

Hook 回报支持四种状态，按正文开头的状态词识别：`任务完成`、`执行失败`、
`运行阻塞`、`等待审批`。没有匹配状态的 Hook 回报按普通「消息」样式展示。

### 任务附加信息

任务/消息卡片的正文按以下标记分段，各段渲染为独立的折叠行（默认收起）：

```text
任务正文

【任务工作区】
/workspace/path

【长期指令】
…

【长期记忆】
…

【成长约定】
…

【工作区状态】
…
```

第一个标记之前的内容是核心正文；每段内容延伸到下一个标记或正文末尾。正文
末尾形如 `（运行标记…）` 的片段会被识别为运行标记，从展示中剥离。

### 兼容与限制

- 推荐使用 `【任务工作区】` 新格式；旧的 `任务工作区：路径` 仅作为「任务
  工作区」一段的兼容写法保留，其余四种标记没有旧格式。
- 分段标记在正文中**任意位置**都会被识别（不要求行首），因此正文中应避免
  把这些标记当作普通文字使用，否则会被拆成折叠区。
- 前缀、空格与全角/半角标点须与上述格式完全一致，任何偏差都会导致卡片
  不生效、退回普通气泡展示。

### 显示行为

- 核心正文超过五行时折叠，可展开查看全部。
- 附加信息默认折叠，收起状态下预览开头少量文字。
- 卡片上的复制按钮始终复制**完整原始消息**（含前缀与全部标记）。

## 繁星：按需复用已有输入区

受信任的 Shadow 贡献可在自己的页面中调用 `mountComponent(name, target, provider)`。目前白名单仅含 `chat.composer`。组件通过命名 slot 投射到插件指定的 DOM 位置，使用宿主原有样式和编辑组件；插件自行布局、维护状态、决定请求发往哪里。不会接管普通会话，也不会自动注册 Git、工作区、普通会话附件或工具。iframe 不提供此入口。旧宿主应先检查 `typeof mountComponent === 'function'`。

```js
const state = {text: '', busy: false, disabled: false, models: ['本地'], model: '本地', effort: 'medium'};
const update = patch => { Object.assign(state, patch); view.update({...state}); };
const view = mountComponent('chat.composer', pluginRoot.querySelector('#input'), {
  change: text => update({text}), model: model => update({model}), effort: effort => update({effort}),
  send: text => sendToMyBackend(text), cancel: () => cancelMyRequest(),
});
view.update(state);
```

示例中的发送、取消由插件实现，发送成功后由插件确认是否清空草稿。可选回调 `addModel`、`attach`（配合 `attachTitle`）、`action`（配合 `action: {icon: 'audio' | 'hangup', title: string}`）。可选状态 `usage: {total, tps}`、`status`、`modelLocked`。只传显示名，不传凭据。一个目标同时只能挂载一次，可主动 `view.dispose()`；所属视图卸载时自动释放，失效后的更新不再渲染。
