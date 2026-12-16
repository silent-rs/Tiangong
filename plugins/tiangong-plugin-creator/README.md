# plugin creator（插件创作）

自建插件辅助插件（RFC 0017 §11）：官方签名插件，贡献「插件创作」`extension.tab`
单实例页面、按需 Node sidecar（内置 devkit 工具链）与统一 `plugin_creator` 工具
入口（`action=init/validate/build/add/run/logs/install`）。页面与 Agent 工具
共用同一后端：开发工具链走 `sidecar.devkit.*`，安装、收件箱导入与项目列表走
宿主受限通道 `plugin-dev.*`。

## 用户旅程

1. 用户对 Agent 说「帮我做一个 XX 插件」（或在创作页新建）；
2. `action=init` 按模板生成骨架到 `~/.tiangong/plugins-dev/<id>/`；
3. Agent 按需求在该目录填充代码；
4. `action=validate` → `action=build`（零构建模板直接打包；工程模板执行
   `yarn install/build/package`，需 Node ≥ 20 与 yarn）；
5. `action=install` → `source=dev` 由宿主按构建指纹核验后以本机用户密钥自动签名
   安装；`source=inbox` 经宿主原生确认对话框批准后导入；
6. 迭代：修改 → 重新 build/install；故障：`action=logs` 或页面「日志」按钮查看
   最新日志尾部。

## 繁星接入

入口 `index.html` 声明原位繁星视图 `<meta name="stars-ui" content="1">`，不指定
`data-stars-anchor` / `data-stars-selector`：视图仍渲染在拓展区「插件创作」标签
位置（以及后台会话工具接应的隐藏壳中），只把容器从旧宿主换成繁星 Shadow 容器。

- 上下文：`src/host-context.ts` 归一化繁星 Shadow（`data.session` / `data.app` /
  `scopeId`）与旧容器顶层字段，仅由隐藏切回可见或切换活跃会话时刷新项目列表，
  后台隐藏壳挂载时不冗余拉取列表。
- 工具与事件订阅：`src/invocation-guard.ts` 提供同窗共享的单次受理与闭合守卫，
  配合 `shouldHandleInvocation` 按会话隔离，防止 `bridge_subscribe` 重放或前后台
  实例并存导致重复执行；收到 `tool.closed` 后阻止迟到 `tool.resolve`，页面卸载
  时同步退订 `tool.requested`、`tool.closed`、`plugins.changed` 与上下文监听。
- 构建与日志：构建期间锁定当前操作并展示进度，失败时直接呈现 `failed_step`、
  错误信息与 `log_tail`，并支持经「日志」按钮直查 `dev:<id>` 最新构建日志，关键
  结果通过 `host.notify` 提醒宿主。
- 无页面之外的后端资源（sidecar 为按需进程），不声明 `instance_resources`，标签
  关闭只依赖 `registerCleanup` 卸载页面。

## 模板

模板随插件包分发（`resources: ["templates", "assets"]`），与仓库
`plugins/devkit/templates/` 同源，涵盖 `ui-app`、`ts-tool`、`ts-npx`、
`node-sidecar`、`node-tool`。

## 开发

```bash
yarn install
yarn build      # vue-tsc 类型检查 + vite 单文件构建 + sidecar 打包
yarn package    # 组装 release/（含 templates、sidecar 与内容树清单）
```

构建校验：`cargo run -p xtask -- validate-plugin plugin-creator`（以及
`build-plugin plugin-creator`）。

## 权限面

`tool.provide`（工具集）、`bridge.call`（页面通信）、`plugin-dev.use`（受限
开发通道：写范围锁定 `plugins-dev` 开发目录与安装/导入）、`sidecar.invoke`
（按需 devkit sidecar）、`storage.private`（安装历史）、`session.write`
（委派 Agent 创建）。不可触达信任库、公钥库与宿主设置。
