# 浏览器插件（Browser）

## 独立浏览器 sidecar + 宿主原生 Tab 数据桥（#805，0.2.0）

浏览器独立 Rust sidecar 在同一原生窗口持有地址栏、工具栏和 WKWebView。入口只声明 `stars-data` 协议；天工通过繁星数据桥管理停靠区，不挂载插件 UI，不执行入口脚本。需要配套支持 `native-window-v1` 的桌面宿主。网页导航只改变刷新图标状态，不增减工具栏高度。

- 与其他 App 共用宿主 Pop 标题栏、拖动拆分、合并和融合回主窗口。只把既有页面换到目标窗口的锚点，不重新创建 WKWebView。主窗和每个 Pop 都可各自显示一个浏览器标签。插件工具栏只在源码 `--dock` 预览提供自管弹出入口。
- 拖动由 `tiangong-plugin-sidecar/docking` 公共驱动执行。macOS 14+ 按住左键时，位置按 CADisplayLink 显示帧更新，前台层级在按下、松开时立即校验，持续拖动时按约 32 ms 合并校验；启动、旧系统或信号中断时使用计时器。100 ms 仅用于空闲检查。跨进程窗口不保证同帧合成。
- 后台仅在原生锚点有效、区域在宿主内且层级校验通过时保持停靠，不全局置顶。最小化、切换标签或空间时隐藏；全屏无法停靠时保留原生回退。融合回主窗口保留实例；关闭 Pop 标签或整窗走 App 关闭流程。
- 本版发行包仅提供 macOS Apple Silicon。仅接受 HTTP/HTTPS 与空白页，下载与网页权限请求禁用。旧版批注尚未迁移。

### 站点数据与历史

- macOS 14+ 正式页面使用 WebKit 命名持久数据仓。存储根与对话相同的标签（含 Pop）共用该仓，切换对话或存储根则隔离。Cookie、LocalStorage、IndexedDB、缓存由 WebKit 自行管理，不导出登录凭据。会话 Cookie、站点主动登出及过期规则不变。之前无痕页的登录态不能恢复。
- 旧系统不支持命名数据仓，继续使用临时存储以防对话串号。工具栏、源码预览也使用临时存储。
- 前进和后退用 WebKit 的当前页导航栈。工具栏的历史列表在同一存储根内跨对话共享，最多 1000 条，记录网址、标题与时间，不收录后台抓取、空白页及部分登录回调。首次无新记录文件时兼容读取存储根下的 `browser-history.json`，新记录写入 `data/browser/history.json`。删除和清空只影响新列表，不修改旧文件或站点登录数据。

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
- 入口：`sandbox: "shadow"` 沿用已授权的入口类型，`<meta name="stars-data" content="native-window-v1">` 选择无脚本原生模式；`open_mode: "multi"` + `instance_resources: true`。
- 宿主通过 `window-anchor.sample` 计算激活实例的锚点，按窗口下发 `sidecar.syncAnchor`；插件只实现客户区布局，见[接入说明](../../docs/plugin-development.md#原生窗口型-tab)。
- 资源协议：`instanceClosed` / `listInstances`
