# 浏览器插件（Browser）

## 独立浏览器 sidecar + 繁星原位 Shadow 停靠锚点（#805，0.2.0）

macOS 版由浏览器独立 Rust sidecar（`tiangong-plugin-browser-sidecar`）创建原生窗口，在同一窗口内持有地址栏、工具栏与 `WKWebView`；前端入口（`TrackedTab.vue`）通过 `<meta name="stars-ui" content="1" />` 原位渲染在繁星 Shadow 容器内，经通用桌面 Tab 呈现与窗口锚点能力（`registerTabPresentation` / `sampleTabAnchor` → `window-anchor.sample`）与 sidecar 双向同步几何与呈现态。浏览器工具直接操作插件自己的实例，不依赖宿主 `webview.*` 页面原语。

- 停靠时，整个窗口去装饰并按锚点定位，只相对天工主窗口排序，不全局置顶。点击天工顶部 Tab 栏的「弹出标签页」或「收回标签页」只改变同一个窗口的呈现方式，不重新创建页面。插件工具栏按内容高度调整，窄窗换行；只有源码预览的 `--dock` 模式在插件工具栏提供弹出／收回入口。
- 拖动主窗时，插件直接读取当前锚点对应的 macOS 窗口位置，只平移浏览器窗。macOS 14 及以上，停靠时按住左键由浏览器原生窗口的 `CADisplayLink` 驱动位置采样，随所在屏幕的显示节奏切换；旧系统、回调尚未启动或停止回调时回退到约 8 ms 定时器，松手后恢复约 16 ms。主窗纯位移不重复发送布局，仍定期续租。分栏和缩放仍按宿主布局更新。旧宿主继续按绝对锚点跟随。两个窗口由不同进程管理，不能保证同帧呈现。
- 普通主窗失去焦点时，只要原生锚点有效、网页仍在主窗范围内且 macOS 确认浏览器紧邻主窗上方，就保留当前页面；后台不会抬升浏览器，其他应用仍可遮住它。切标签、收起面板、最小化、切换桌面空间或无法确认安全层级时隐藏；正常隐藏不会显示「正在连接浏览器窗口」。旧宿主没有原生主窗锚点时，仍在失焦时隐藏。主窗口全屏时不模拟停靠，可用插件独立窗。显式弹出的窗口可独立使用；原生关闭按钮隐藏它，关闭天工顶部标签才释放该实例。退出天工时，插件进程及其窗口一并退出。
- 本版发行包仅提供 macOS Apple Silicon，其他平台继续使用已安装的 0.1.x。首版仅接受 HTTP/HTTPS 与空白页，网页临时数据不沿用旧版的站点登录；下载与网页权限请求禁用，旧版批注和全局历史工具栏本次未迁移。

## 不启动天工：macOS 源码预览

在有图形桌面的 macOS 上，从仓库根运行。预览复用正式插件的窗口、工具栏和 WKWebView，不安装插件，不读取天工配置，也不改变正式插件的签名和启动限制。

```sh
# 独立浏览器窗，打开内置测试页
cargo run --locked -p tiangong-plugin-browser-sidecar --features dev-preview --example browser-preview

# 模拟停靠：在测试页输入文字，再弹出、重新停靠，检查输入是否保留
cargo run --locked -p tiangong-plugin-browser-sidecar --features dev-preview --example browser-preview -- --dock

# 用真实 WKWebView 和本机测试页验证 11 个工具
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
- 容器：`sandbox: "shadow"` + `<meta name="stars-ui" content="1" />` 原位繁星 Shadow 渲染，`open_mode: "multi"` 与 `instance_resources: true`
- 通用窗口跟随接口：`runtime.registerTabPresentation` / `runtime.sampleTabAnchor`（桥接 `window-anchor.sample`）
- 私有控制协议：`sidecar.syncAnchor` / `sidecar.setPresentation` / `instanceClosed` / `listInstances`
