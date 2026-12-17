# 天工插件繁星化清单

[宿主接入 PR #824](https://github.com/silent-rs/Tiangong/pull/824) 合并时，[plugins/](../plugins/) 下 22 个插件中，19 个声明了 27 个 UI 入口。截图输入已接入，剩余 18 个插件、26 个入口可分批迁移。`analyze-attachment`、`command`、`fetch` 没有 UI 入口，无需迁移。

每项对应 `plugin.json` 中的一个插件 ID 和 Slot。建议先做单入口，再处理跨视图联动和实例资源。每迁完一项，按[接入指南](plugin-development.md#繁星视图接入天工)检查构建产物中的 `stars-ui` 声明，验证启停、重挂无重复视图或残留订阅，再勾选并附上 PR。优先原位渲染，不必为了迁移改变入口位置或扩大权限。

## 已接入的参考实现

- [x] `screenshot-input` · `global.command` — [截图按钮](../plugins/screenshot-input/index.html)通过 `chat.composer.actions` 锚点插入主窗口输入区。

## 第一批：单入口设置页

建议从 `prompt` 开始，验证独立配置页关闭再打开后能读回修改，再复用到其他设置页。

- [x] `prompt` · `global.command`（原 `settings.plugin-page`）— 通过繁星无埋点语义目标 `data-stars-anchor="settings.agent"` 直接插入「智能体」配置区（不再占独立侧栏菜单，主窗设置弹窗与独立配置页统一生效），验证编辑、保存和关闭重开回读提示词。
- [x] `index` · `settings.plugin-page` — 接入繁星原位全铺满 iframe 视图与长耗时 `timeoutMs` 调用支持，补充删除二次确认与 `host.notify` 宿主消息提醒，验证索引状态刷新、重建计数与删除清理。
- [x] `memory` · `settings.plugin-page` — 接入繁星原位全铺满 iframe 视图，移除手写 `postMessage` 样板并复用 `timeoutMs` 与 `host.notify` 提醒，替换沙箱阻塞的 `window.confirm` 为页内确认框，验证记忆列表加载、编辑保存、配置热保存与深度整理。
- [x] `skill` · `settings.plugin-page` — 接入繁星原位全铺满 iframe 视图，移除手写 `postMessage` 与旧遮罩样板并改用 `window.stars.call`（65s 超时）与 `host.notify` 提醒，补齐模态框提交锁定、环境变量读取失败保护与名校验，验证技能列表、启停切换、说明编辑与删除清理。
- [x] `generate-image-openai` · `settings.plugin-page` — 接入繁星原位全铺满 iframe 视图并改用 `window.stars.call`（65s 超时）与 `host.notify` 提醒；sidecar `get_config` 改为脱敏视图（移除内部 `resolved` 缓存与明文 `api_key` 回传，仅返回 `has_api_key`），`set_config` 留空保留原密钥，前端补齐保存锁定、显隐切换与卸载清理。
- [x] `mcp` · `settings.plugin-page` — 接入繁星原位全铺满 iframe 视图，移除手写 `postMessage` 与旧遮罩样板并改用 `window.stars.call`（65s 超时）与 `host.notify` 提醒；修复 `parseKeyValue` 按逗号拆分破坏含逗号环境变量/Header 的问题，补齐单服探测与启停并发锁、模态框提交锁定与 `pagehide` 卸载清理。

## 第二批：会话与消息

同开两个会话，切换后确认动作、消息和异步结果仍归属原会话。

- [x] `coding` · `session.input-status` — 状态随会话切换（同批已接入 `session.message-action` 与 `extension.tab` 繁星视图，见提交 `85c7fa6e`）。
- [x] `computer-use` · `session.input-action` — 接入繁星原位 Shadow 视图，收起隐藏态外层 `[data-stars-slot-host="computer-use"]` 占位容器，将阻塞式 `window.alert` 替换为 `host.notify` 原生 Toast，补齐状态代际防乱序、防连击与会话切换/停用完整清理。
- [x] `fs` · `session.message-item` — 接入繁星原位 Shadow 视图，适配 `hostContext.data.message` 上下文读取与 `registerCleanup` 退订清理，验证多工具调用隔离、运行中到完成态增量更新、深浅主题配色与双会话切换无串话。
- [x] `interaction` · `global.command`（原 `session.interaction`）— 完全切换至繁星无埋点模式（统一经 `global.command` 由 `TiangongStarsRoot` 直挂 `workbench.body`，不定制额外 Slot；经 `state.session.meta` / `state.workbench` 订阅会话与中枢切换、`host.composer.setBlocked` 联动输入区锁定，远程模式按交互能力过滤放行）；切会话与切中枢均不卸载视图、保留输入草稿，经单次结算守卫保证提交、取消和超时只结算一次，宿主权限提示（`alertdialog` / `data-star-protected`）仍在保护区内。
- [x] `bot` · `settings.plugin-page` — 接入繁星原位全铺满 iframe 视图，移除手写 `postMessage` 样板并改用 `window.stars.call`（65s 超时覆盖微信 35s 长轮询）与 `host.notify` 提醒；改用页内模态层与确认框并白名单净化扫码二维码 SVG，补齐单平台启停/解绑并发锁、扫码与日志代际防乱序、手动保存锁定、密钥显隐切换及 `pagehide` 完整清理。
- [x] `bot` · `session.message-item` — 接入繁星原位 Shadow 视图，适配 `context.data.message` 上下文读取与 `registerCleanup` 退订清理，补齐附件链接协议安全过滤，验证飞书/QQ/微信渠道卡片、多媒体附件与双会话切换无串话。
- [x] `scheduler` · `settings.plugin-page` — 接入繁星原位全铺满 iframe 视图，移除手写 `postMessage` 与旧遮罩样板并改用 `window.stars.call`（65s 超时）与 `host.notify` 提醒；补齐删除二次确认模态框、Cron 步长 0 与越界值校验、列表与执行历史代际防乱序、单任务启停/触发并发锁、表单提交锁定及 `pagehide` 完整清理。
- [x] `scheduler` · `session.message-item` — 接入繁星原位 Shadow 视图，适配 `context.data.message` 上下文读取与 `registerCleanup` 退订清理，兼容 CRLF 换行并绑定 `job_id`/`run_id` 任务标识，验证任务卡片展开收起、复制反馈与双会话切换无串话。

## 第三批：拓展区应用

验证标签切换、弹出和停靠。对声明 `instance_resources` 的应用，用业务 `app.instance_id` 归属资源，不能把视图重挂当作业务实例关闭。

- [x] `workspace-files` · `extension.tab` — 入口声明原位 `<meta name="stars-ui" content="1">`（无外部目标，仍渲染在拓展区标签内），上下文改为经 `data.session` / `data.app` 读取并兼容旧容器顶层字段；切工作区时清空文件树、展开集合与预览，只按新根目录重新加载，切会话不串目录。
- [x] `plugin-creator` · `extension.tab` — 入口声明原位 `<meta name="stars-ui" content="1">` 并关闭 `modulePreload`（确保 Shadow 经典脚本无 `import.meta`），仍渲染在拓展区单实例标签与后台工具执行壳中；新增 `src/host-context.ts` 归一化繁星 `data.session` / `data.app` 上下文（隐藏态不冗余拉取项目列表、切回可见或切换会话再刷新）与 `src/invocation-guard.ts` 同窗单次受理/闭合守卫（按会话隔离、前后台重放去重、`tool.closed` 抑制迟到结算）；补齐构建中锁定与失败日志尾部展示、页面直查 `dev:<id>` 构建日志及 `host.notify` 提醒，卸载同步退订全部事件通道。
- [x] `subagent` · `extension.tab` — 入口声明原位 `<meta name="stars-ui" content="1">` 并关闭 `modulePreload`（确保 Shadow 经典脚本无 `import.meta`）；新增 `src/host-context.ts` 归一化繁星 `data.session` / `data.app` 与旧容器上下文（隐藏态不冗余拉取快照，切回可见或切换会话/工作区时刷新）；移除阻塞式 `window.confirm` 改用页内确认框并补齐表单提交锁、代际防乱序、选中展开项保持/失效清理、消息发送失败保留草稿、`host.notify` 提醒及卸载同步退订 `sidecar.event` 与上下文监听。
- [x] `subagent` · `session.message-item` — 接入繁星原位 Shadow 视图，适配 `context.data.message` 上下文读取与 `registerCleanup` 退订清理，写入 `agent_id` / `agent_name` / `kind` / `run_tag` 匹配对应智能体，补齐段落折叠事件委托、复制反馈态与附件链接协议安全过滤，验证多智能体消息卡片与双会话切换无串话。
- [x] `terminal` · `extension.tab` — 入口声明原位 `<meta name="stars-ui" content="1">`（无外部目标，仍渲染在拓展区标签与独立弹出窗口内），新增 `src/host-context.ts` 归一化繁星 `data.session` / `data.app` 与旧容器顶层上下文，兼容繁星桥接销毁报错口径；重挂（弹出、停靠、切会话、安全模式旁路）仅销毁视图与订阅不断开 PTY，重挂后按 `app.instance_id` 经 `terminalFind` 直接复连并重放历史；移除跨窗口会误杀其他窗口 PTY 的局部 `terminalGc` 对账，明确关闭标签仅按单实例精确调用 `terminalClose` 并配合宿主幂等 `instanceClosed` 释放对应资源（sidecar 同步清理附着表与活动工具表）。
- [x] `browser` · `extension.tab` — 合并独立浏览器 Rust sidecar（`tiangong-plugin-browser-sidecar`，macOS 原生窗口 + `WKWebView` + 独立预览）与通用窗口跟随/Tab 呈现能力（繁星 `ShadowHost` / `StarsSlotView` 与旧容器统一注入 `registerTabPresentation` / `sampleTabAnchor`、宿主注册 `window-anchor.sample` 并与 PR #817 宿主弹出窗无冲突共存，同时保留 `sandbox: "webview"` 0.1.x 的繁星 Shadow 兼容）；入口声明原位 `<meta name="stars-ui" content="1">` 并关闭 `modulePreload`，`TrackedTab.vue` 经 `src/host-context.ts` 归一化繁星 `data.session` / `data.app` 上下文、支持 `registerBeforeClose` / `registerCleanup` 全量清理与安全模式恢复，验证多标签切换、弹出/收回重挂保持浏览实例可用且关闭单标签不影响同会话其他实例。

## 第四批：火山引擎语音联动

按配置、录音和朗读分别迁移。新旧入口并存期间，重点检查停止录音、切换会话和停用插件时的清理。

- [x] `volcengine` · `settings.plugin-page` — 接入繁星原位全铺满 iframe 视图，移除手写 `postMessage` 样板并改用 `window.stars.call`（65s 超时）、`host.notify` 提醒与 `host.openExternal` 外链打开；protocol/sidecar 新增 `VolcengineConfigView` 脱敏回传（仅返回 `has_api_key`、不回传明文 `api_key`），`set_config` 留空保留原密钥并原子落盘，前端补齐显隐切换、刷新代际防乱序、保存锁定与 `pagehide` 卸载清理。
- [x] `volcengine` · `session.input-action` — 接入繁星原位内联 Shadow 视图（`data-stars-inline="true"`），适配 `context.data.session.id` 上下文读取与 `onHostContextChange`/`registerCleanup` 退订清理，替换阻塞式 `window.alert` 为 `host.notify` 并防连击重复打开覆盖层。
- [x] `volcengine` · `session.input-overlay` — 接入繁星原位全铺满 Shadow 视图（`data-stars-auto-size="none"`），繁星 `<star-anchor>` 新增显式 `focusContent()` 能力（避免全局 `delegatesFocus` 误抢焦点且保留正常 `Tab` 导航），宿主 `InputOverlayPluginHost` 改经 `focusContent()` 聚焦并透传 `visible`；补齐代际/录音 ID 防乱序守卫、启动态取消竞态保护、覆盖层隐藏/失焦/切会话/停用清理及 `transcribing` 跨会话防串投。
- [x] `volcengine` · `session.message-item` — 接入繁星原位 Shadow 视图，适配 `context.data.message` 上下文读取与 `registerCleanup` 退订清理，替换 `window.alert` 为 `host.notify`，补齐播放轮询代际守卫、跨视图播放归属协调、复制反馈态与卸载停播清理。
- [x] `volcengine` · `session.message-action` — 接入繁星原位内联 Shadow 视图（`data-stars-inline="true"`），适配 `context.data.message` 读取、跨消息朗读互斥与 `host.notify` 错误提醒，补齐 `registerCleanup` 在切会话与停用插件时及时停止播放。
- [x] `volcengine` · `global.status-item` — 接入繁星原位内联 Shadow 视图（`data-stars-inline="true"`），适配 `context.data.session.id` 读取与 `localStorage` 容错，联动跨视图播放归属协调保证自动朗读开关、播放态与实际底层音频状态一致，并在关闭开关、切换会话或停用插件时立即退订与停播。
