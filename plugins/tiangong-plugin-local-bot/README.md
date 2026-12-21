# 天工·中枢 Local Bot 0.1（桌面开发版）

复用 `central-hub`：进入中枢，在输入框工具栏按供应商选择已配置的 Chat 模型（或跟随默认）和思考强度（不思考、低、中、高、最大）。模型引用和强度随中枢会话保存，首次提问前即可配置，切换模型时下一轮校正端点，具体档位由提供方映射。密钥仍由宿主读取。插件不持有模型密钥，不直接连接 Magpie。旧宿主缺少中枢模型切换和输入确认事件，需使用本分支构建的桌面端。

在中枢输入区选择普通对话或多人讨论、Piper 或本机 Tensa、外放打断和可选讨论共享，点击「开启语音」。默认不开麦，不存麦克风录音。转写通过 `session.input.sendText` 作为用户输入，按现有信任设置可能触发任务；请在可信环境使用。讨论中未点名内容仅在本机处理，勾选共享后回答请求会附上最近讨论；须告知参与者。点名、同意插话均不是身份认证。只朗读匹配当前语音输入的中枢回复；手动停止、切换会话或卸载不会取消中枢工作。讨论五分钟无语音后关闭采集并回普通。页面心跳丢失超过五秒由 sidecar 停止语音线程并释放设备。

## 运行条件

普通对话和多人讨论共用 Rust 语音管线。CPAL 采集与播放使用支持 48 kHz 的默认设备。默认半双工，外放打断使用 AEC3，检测到音频失步或疑似回声时退回半双工。识别和合成使用 sherpa-onnx、ONNX Runtime 等原生库，不启动 Python，不依赖 uv、虚拟环境或旧版语音脚本。

Piper 可在模型准备后离线合成。可选的 Tensa 需另行运行本机 `127.0.0.1:8420` 的 VoxCPM2 服务，首次使用会在 `voice/assets/tensa-voice.wav` 保存合成参考音色。语言模型仍使用中枢原有配置。

## 构建与验证（从仓库根运行）

```sh
cargo run -p xtask -- validate-plugin local-bot
cargo build --release -p tiangong-plugin-local-bot-sidecar
# 将示例路径换成桌面端实际存储根目录；可在末尾追加本地缓存目录
./target/release/tiangong-local-bot-sidecar --prepare-voice /tmp/tiangong-root
cargo test -p tiangong-plugin-local-bot-sidecar
# 可选：已备齐测试 WAV 和本机 Tensa 时运行完整回归
LOCAL_BOT_TEST_VOICE=/tmp/tiangong-root/data/local-bot/voice cargo test -p tiangong-plugin-local-bot-sidecar -- --include-ignored --test-threads=1
```

准备命令将资源写入 `<storage_root>/data/local-bot/voice/models`。缓存目录按 [资源清单](sidecar/src/models.rs) 平铺同名文件（含 `piper.tar.bz2`），缺失项从网络下载。写入前校验 SHA-256，Piper 只解包模型、词表、模型卡和发音数据。已有独立模型校验不符时停止，不覆盖；已有解包目录只检查必要文件。旧版用户也需执行一次准备命令以补齐新版 Piper 资源。

`mvp_validation` 仅保留对照实验，完整测试读取其 `assets/` 下的合成 WAV，不执行脚本，不访问真实设备。构建时需获取对应平台的原生推理库，Linux 构建 CPAL 需 ALSA 开发包。正式分发前需核对模型和原生库许可，使用官方签名与安装流程，见 [插件开发文档](../../docs/plugin-development.md)。单独的 sidecar 可执行文件不是安装包。

本版不替换整个中央工作区，不包含自动主持、会议持久化或用户自定义状态共创。普通和讨论状态在开麦前选择。语音回传以当前会话和已接收文本匹配，尚无跨轮唯一消息关联；请避免同时投递相同文本。物理设备、宿主沙箱和签名安装须实机验收。
