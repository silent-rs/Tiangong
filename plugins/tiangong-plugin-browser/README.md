# 浏览器插件（Browser）

浏览器能力的 manifest v2 插件化（繁星原位 Shadow 管理界面 + 宿主 webview 容器原语）：
- 工具声明（`browser_open` / `browser_navigate` / `browser_close` / `browser_eval` 与页面协作工具 `web_*`）及 prompt 来自本清单；
- 工具执行路由到宿主 **webview 容器原语**（`sandbox: "webview"`，通用中立原语，非浏览器业务代码）；
- 页面本体由宿主原生 webview 承载，地址栏与工具栏经 `<meta name="stars-ui" content="1" />` 原位渲染在繁星 Shadow 容器内，与主文档共享坐标系以同步子 webview 位置；
- 声明 `open_mode: "multi"` 与 `instance_resources: true`，各标签以业务 `app.instance_id` 归属宿主页面实例，切换标签、独立弹出、停靠回主窗与繁星安全模式恢复均不销毁浏览实例。

## 开发循环

```sh
yarn package   # 构建 + 组装 release/（导入天工验证）
```

## 与宿主的协议

- 权限：`tool.provide` + `webview.use` + `bridge.call` + `app.use`
- 桥接方法：`webview.*`（实例展示/隐藏、导航、缩放、历史、批注与页面协作）、`app.open` / `app.close`、`tool.resolve`
- 事件通道：`tool.requested` / `tool.closed`、`webview.event`
- 容器：UI 贡献声明 `sandbox: "webview"` 与 `instance_resources: true`，页面生命周期由 App 拓展区顶部标签统一管理
