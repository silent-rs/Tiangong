# 浏览器插件（Browser）

## 独立浏览器 sidecar + 宿主原生 Tab 数据桥（#805，0.2.0）

浏览器独立 Rust sidecar 在同一原生窗口持有地址栏、工具栏和系统 WebView。入口只声明 `stars-data` 协议；天工通过繁星数据桥管理停靠区，不挂载插件 UI，不执行入口脚本。需要配套支持 `native-window-v1` 的桌面宿主。网页导航只改变刷新图标状态，不增减工具栏高度。

- 与其他 App 共用宿主 Pop 标题栏、拖动拆分、合并和融合回主窗口。只把既有页面换到目标窗口的锚点，不重新创建 WKWebView。主窗和每个 Pop 都可各自显示一个浏览器标签。插件工具栏只在源码 `--dock` 预览提供自管弹出入口。
- `tiangong-plugin-sidecar/docking` 只在跟随有效宿主锚点时订阅对应进程和窗口的 Darwin 通知。移动和缩放提示触发位置采样；激活和遮挡变化提示立即校验层级，约 16 ms 后复查。提示不携带坐标、不续租、不直接决定显隐。CLI 和独立窗不需要通知。
- macOS 14+ 拖动时合并 CADisplayLink 与移动提示，按键边沿立即校验层级，持续拖动时约每 32 ms 校验一次。旧宿主、通知不可用或显示帧中断时保留计时器兜底。跨进程窗口不保证同帧合成。排查时可给 sidecar 设置 `TIANGONG_DOCK_TRACE=1`，从 stderr 查看帧回调到消费的等待时间 `callback_us` 和停靠刷新耗时 `refresh_us`；逐帧日志会影响性能，默认关闭。
- 后台仅在原生锚点有效、区域在宿主内且层级校验通过时保持停靠，不全局置顶。最小化、切换标签或空间时隐藏；全屏无法停靠时保留原生回退。融合回主窗口保留实例；关闭 Pop 标签或整窗走 App 关闭流程。
- 构建目标为 macOS Apple Silicon（WKWebView）、Windows x64（WebView2 Runtime）和 Linux x64（GTK 3 + WebKitGTK 4.1）。三端均由插件独立进程持窗，不使用旧版宿主网页容器。Windows 使用 HWND 所有者关系，Linux X11 使用 WM_TRANSIENT_FOR，均按宿主客户区物理像素采样；租约 1800 ms，隐藏或过期时撤销跟随，不设全局置顶。原生 Wayland 不提供跨进程全局坐标，退回独立窗；XWayland 需宿主与插件均使用 X11。关闭宿主标签释放实例。仅接受 HTTP/HTTPS 与空白页，下载与网页权限请求禁用。工具栏支持在所在主窗或 Pop 新建标签、开启批注和提取框选元素。导航会清空当前批注结果。

### 站点数据与历史

- 仅首次建页时打开数据，不从磁盘恢复标签、网址或 Pop。macOS 14+ 由 `data/browser/profile.json` 记录 WebKit 数据仓 UUID。同一存储根内各对话、标签和 Pop 共用站点登录态，标签和工具目标仍按对话隔离。浏览器进程在最后一个标签关闭后仍持有原生数据仓；进程重启时按原 UUID 重新打开，只有站点允许持久化的数据能跨进程保留。独立存储根首次生成不同 UUID；旧版会话数据仓不自动合并。Cookie、LocalStorage、IndexedDB、缓存由 WebKit 管理，不导出凭据。过期、主动登出、临时 Cookie 仍遵循站点与 WebKit 规则。
- Windows、Linux 按 `data/browser/<系统>/<UUID>` 共享站点目录，数据格式不跨引擎迁移。macOS 旧系统、工具栏及源码预览使用临时数据仓。缩放在各标签间同步并保存为 `data/browser/zoom.json`，首次兼容读取原 `browser-zoom.json`。macOS 上 Cmd/Ctrl 配合 `+`、`-`、`0` 调整或重置，双击比例也可重置。
- 前进和后退用系统 WebView 的当前页导航栈。工具栏的历史列表在同一存储根内跨对话共享，最多 1000 条，按 20 条滚动加载，记录网址、标题与时间，不收录后台抓取、空白页及部分登录回调。首次无新记录文件时兼容读取存储根下的 `browser-history.json`，新记录写入 `data/browser/history.json`。删除和清空只影响新列表，不修改旧文件或站点登录数据。

## 不启动天工：桌面源码预览

在有图形桌面的目标系统上，从仓库根运行。预览复用正式插件的窗口、工具栏和系统 WebView，不安装插件，不读取天工配置，也不改变正式插件的签名和启动限制。

```sh
# 独立浏览器窗，打开内置测试页
cargo run --locked -p tiangong-plugin-browser-sidecar --features dev-preview --example browser-preview

# macOS、Windows、Linux X11：模拟停靠：在测试页输入文字，再弹出、重新停靠，检查输入是否保留
cargo run --locked -p tiangong-plugin-browser-sidecar --features dev-preview --example browser-preview -- --dock

# 手动验收（不在 CI 中运行）：在 Windows 或 Linux X11 桌面检查窗口位置、大小、弹出、重新停靠与隐藏（同进程模拟宿主）
cargo run --locked -p tiangong-plugin-browser-sidecar --features dev-preview --example browser-preview -- --dock-test

# 用真实系统 WebView 和本机测试页验证 11 个工具
cargo run --locked -p tiangong-plugin-browser-sidecar --features dev-preview --example browser-preview -- --tools
```

独立预览也可在命令末尾加 `-- --url https://example.org` 打开指定网页。`--tools` 只访问监听于 `127.0.0.1` 的内置测试页，逐项打印结果；全部通过时汇总 11 项，失败返回非零状态。

## 在隔离的天工中验证

```sh
sh scripts/prepare-local-plugin.sh plugins/tiangong-plugin-browser /tmp/tiangong-root --key <官方签名私钥文件>
TIANGONG_STORAGE_ROOT=/tmp/tiangong-root cargo tauri dev --no-watch
```

通用用法见[插件开发指南](../../docs/plugin-development.md#本地测试包准备脚本)。

## 与宿主的协议

- 权限：`tool.provide` + `sidecar.invoke` + `bridge.call` + `app.use`
- 入口：`sandbox: "shadow"` 沿用已授权的入口类型，`<meta name="stars-data" content="native-window-v1">` 选择无脚本原生模式；`open_mode: "multi"` + `instance_resources: true`。
- 宿主通过 `window-anchor.sample` 计算激活实例的锚点，按窗口下发 `sidecar.syncAnchor`；插件只实现客户区布局，见[接入说明](../../docs/plugin-development.md#原生窗口型-tab)。
- 资源协议：`instanceClosed` / `listInstances`
