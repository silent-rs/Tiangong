# Workspace Files 插件

在拓展区以「文件」标签浏览、预览和编辑当前会话工作区内的文件。

## 能力

- 文件树：按需展开目录，目录在前、名称不区分大小写排序；单目录最多返回 5000 项。
- 预览：UTF-8 文本（≤ 2 MB）可直接编辑；常见图片（≤ 10 MB）以内嵌方式预览；其余显示为二进制。
- 编辑：保存采用内容摘要（sha256）乐观锁，文件在外部被修改后拒绝覆盖并提示重新加载；
  写入走同目录临时文件 + rename，保留原文件权限。`Cmd/Ctrl+S` 保存。
- 管理：在文件树上右键操作——条目右键可新建文件/文件夹（建在该目录或文件所在目录）、重命名、复制相对路径、删除；空白处右键在根目录新建或刷新。快捷键：F2 重命名，Delete / ⌘⌫ 删除。删除二次确认后直接删除，不进回收站。

## 安全边界

- 只接受工作区相对路径；绝对路径、`..` 与经符号链接逃逸到工作区外的目标一律拒绝。
- sidecar 为按需生命周期（每次调用独立进程），宿主以会话权威工作区作为 OS 沙箱可写域；
  页面传入的工作区仅用于定位根目录，越界写入同时被沙箱拦截。宿主调用携带
  调用上下文时以上下文中的工作区为准。

## 繁星接入

入口 `index.html` 声明原位繁星视图 `<meta name="stars-ui" content="1">`，不指定
`data-stars-anchor` / `data-stars-selector`：视图仍渲染在拓展区「文件」标签的位置，
只把容器从旧宿主换成繁星的 Shadow 容器。

- 上下文：Shadow 下业务数据在 `data` 内（`data.session.id`、`data.session.workspace`、
  `data.app.instance_id`），旧容器仍在顶层；`src/host-context.ts` 统一归一化，
  页面只读这一份视图。
- 工作区是文件树的唯一根：切换工作区时清空已加载条目、展开集合与预览后按新根
  重新加载，因此切会话不会串目录；同一工作区下的会话 ID、实例编号与主题变化
  不重复拉取目录。
- 无页面之外的后端资源（sidecar 为按需进程），因此不声明 `instance_resources`，
  标签关闭只依赖 `registerCleanup` 卸载页面。

## 结构

```
plugin.json          清单（schema v2，extension.tab + 按需 sidecar）
index.html           入口（声明原位繁星视图）
assets/icon.svg      拓展区 App 图标（插件自带，经 resources 声明随包分发）
sidecar/             Rust sidecar（files.rs 文件操作，service.rs 请求分发）
src/                 Vue 页面（host-context.ts 上下文归一化，api.ts 桥接封装，
                     App.vue 文件树/预览/编辑）
```

## 开发

```bash
yarn install && yarn test                                  # 上下文归一化与工作区绑定用例
yarn typecheck && yarn build                              # 页面产物 dist/index.html
cargo test -p tiangong-plugin-workspace-files-sidecar     # sidecar 单元测试
cargo run -p xtask -- build-plugin workspace-files         # 打包插件
```
