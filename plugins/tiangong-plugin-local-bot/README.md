# 天工·中枢 Local Bot 0.1（桌面开发版）

侧栏与右侧工作区由插件通过繁星 `global.command` 贡献挂载。返回、选择普通会话或停用插件时还原工作台，不使用宿主专用模式、事件或会话 ID。

语音 Sidecar 默认不开麦。当前安装包提供本地转写，不向普通会话投递，不读取宿主模型密钥。独立 Bot Core 使用插件自己的存储目录；接入真实模型和 Worker 执行端需要额外的运行时装配，独立测试不代表安装包已接通。

## 运行条件

普通对话和多人讨论共用 Rust 语音管线。CPAL 采集与播放使用支持 48 kHz 的默认设备。默认半双工，外放打断使用 AEC3，检测到音频失步或疑似回声时退回半双工。识别和合成使用 sherpa-onnx、ONNX Runtime 等原生库，不启动 Python，不依赖 uv、虚拟环境或旧版语音脚本。

Piper 可在模型准备后离线合成。可选的 Tensa 需另行运行本机 `127.0.0.1:8420` 的 VoxCPM2 服务，首次使用会在 `voice/assets/tensa-voice.wav` 保存合成参考音色。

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

本版不包含自动主持、会议持久化或用户自定义状态共创。普通和讨论状态在开麦前选择。物理设备、宿主沙箱和签名安装须实机验收。
