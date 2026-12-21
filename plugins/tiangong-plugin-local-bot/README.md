# 天工·中枢 Local Bot 0.1（桌面开发版）

复用 `central-hub`：进入中枢，在输入框工具栏按供应商选择已配置的 Chat 模型（或跟随默认）和思考强度（不思考、低、中、高、最大）。模型引用和强度随中枢会话保存，首次提问前即可配置，切换模型时下一轮校正端点，具体档位由提供方映射。密钥仍由宿主读取。插件不持有模型密钥，不直接连接 Magpie。旧宿主缺少中枢模型切换和输入确认事件，需使用本分支构建的桌面端。

在中枢输入区选择普通对话或多人讨论、Piper 或本机 Tensa、外放打断和可选讨论共享，点击「开启语音」。默认不开麦，不存麦克风录音。转写通过 `session.input.sendText` 作为用户输入，按现有信任设置可能触发任务；请在可信环境使用。讨论中未点名内容仅在本机处理，勾选共享后回答请求会附上最近讨论；须告知参与者。点名、同意插话均不是身份认证。只朗读匹配当前语音输入的中枢回复；手动停止、切换会话或卸载不会取消中枢工作。讨论五分钟无语音后关闭采集并回普通。页面心跳丢失超过五秒由 sidecar 回收语音进程。

## 构建与验证（从仓库根运行）

```sh
# 先按 mvp_validation/RESULTS.md 准备模型和语音测试环境
python3 mvp_validation/download.py
python3 plugins/tiangong-plugin-local-bot/prepare_voice.py /tmp/tiangong-root
cargo run -p xtask -- validate-plugin local-bot
cargo build --release -p tiangong-plugin-local-bot-sidecar
LOCAL_BOT_TEST_VOICE=/tmp/tiangong-root/data/local-bot/voice cargo test -p tiangong-plugin-local-bot-sidecar -- --include-ignored
```

准备脚本需要 uv、Python 3.12，创建 `<storage_root>/data/local-bot/voice`，拒绝覆盖已有目录；仅复制语音模型与可选合成参考音，不复制真人录音或 `models.json`。语音模块源码由 Rust 编译期嵌入，改动 `mvp_validation` 后需重建。Linux 需 PortAudio，Tensa 需本地 :8420 的 VoxCPM2。测试不访问真实设备。使用官方签名与安装流程，见 [插件开发文档](../../docs/plugin-development.md)。单独的 sidecar 可执行文件不是安装包。

本版不替换整个中央工作区，不包含自动主持、会议持久化或用户自定义状态共创。普通和讨论状态在开麦前选择。语音回传以当前会话和已接收文本匹配，尚无跨轮唯一消息关联；请避免同时投递相同文本。物理设备、宿主沙箱和签名安装须实机验收。
