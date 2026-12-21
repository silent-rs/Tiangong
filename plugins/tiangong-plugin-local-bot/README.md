# 天工·中枢 Local Bot 0.1（桌面开发版）

侧栏与右侧工作区由插件通过繁星 `global.command` 贡献挂载。返回、选择普通会话或停用插件时还原工作台，不使用宿主专用模式、事件或会话 ID。

Sidecar 自持一个 BotRuntime，首次发送时创建，退出时关闭。普通会话的草稿、模型、工作区与注册表均不参与。没有连接 WorkerPort 时不注册派工工具。

## 配置独立模型

可直接点击输入区的「添加模型」，填写 API 地址、模型 ID 和可选密钥后保存。该入口只新增，不覆盖同名配置。密钥以明文保存在插件私有文件内，保存不发起推理。也可在 `<storage_root>/data/local-bot/bot-models.json` 配置别名到 `ModelEndpoint` 的映射。限制文件访问权限，不要提交密钥。以下为本机 OpenAI Chat Completions 兼容服务示例，请替换地址和模型名：

```json
{
  "本机": {"base_url":"http://127.0.0.1:11434/v1", "model":"your-local-model", "api_key":""}
}
```

空闲时重新打开工作区加载配置。没有可用端点时仅本地转写，不回退到宿主模型或 OAuth。对话保存在同目录的 `sessions/primary.json`；切换模型会向新模型提供历史。界面展示最近 150 条用户消息和最终回复。默认不开麦；配置模型后，确认通话才会向选定模型发送普通语音转写或讨论策略选中的内容并持久化。未送模型的旁听转写仅本次显示。回答期间的新语音发言只转写、不排队。只有确认后的最终回复进入语音合成。

打包需要已按锁文件准备依赖的 `frontend/` 和 Node。xtask 仅打包插件控制器和输入适配层，不打包 React 或宿主组件。需使用支持繁星 `mountComponent` 的宿主。插件只选用 `chat.composer`，其余页面、通话、模型配置及后端由插件自行管理。

## 运行条件

普通对话和多人讨论共用 Rust 语音管线。CPAL 采集与播放使用支持 48 kHz 的默认设备。默认半双工，外放打断使用 AEC3，检测到音频失步或疑似回声时退回半双工。识别和合成使用 sherpa-onnx、ONNX Runtime 等原生库，不启动 Python，不依赖 uv、虚拟环境或旧版语音脚本。

Piper 可在模型准备后离线合成。可选的 Tensa 需另行运行本机 `127.0.0.1:8420` 的 VoxCPM2 服务，首次使用会在 `voice/assets/tensa-voice.wav` 保存合成参考音色。

## 构建与验证（从仓库根运行）

```sh
cargo run -p xtask -- validate-plugin local-bot
cargo build --release -p tiangong-plugin-local-bot-sidecar
# 将示例路径换成桌面端实际存储根目录；可在末尾追加本地缓存目录
./target/release/tiangong-local-bot-sidecar --prepare-voice /tmp/tiangong-root
cargo test -p tiangong-plugin-local-bot-core -p tiangong-plugin-local-bot-sidecar
# 可选：已备齐测试 WAV 和本机 Tensa 时运行完整回归
LOCAL_BOT_TEST_VOICE=/tmp/tiangong-root/data/local-bot/voice cargo test -p tiangong-plugin-local-bot-sidecar -- --include-ignored --test-threads=1
```

准备命令将资源写入 `<storage_root>/data/local-bot/voice/models`。缓存目录按 [资源清单](sidecar/src/models.rs) 平铺同名文件（含 `piper.tar.bz2`），缺失项从网络下载。写入前校验 SHA-256，Piper 只解包模型、词表、模型卡和发音数据。已有独立模型校验不符时停止，不覆盖；已有解包目录只检查必要文件。旧版用户也需执行一次准备命令以补齐新版 Piper 资源。

`mvp_validation` 仅保留对照实验，完整测试读取其 `assets/` 下的合成 WAV，不执行脚本，不访问真实设备。构建时需获取对应平台的原生推理库，Linux 构建 CPAL 需 ALSA 开发包。正式分发前需核对模型和原生库许可，使用官方签名与安装流程，见 [插件开发文档](../../docs/plugin-development.md)。单独的 sidecar 可执行文件不是安装包。

本版不包含自动主持、会议持久化或用户自定义状态共创。普通和讨论状态在开麦前选择。物理设备、宿主沙箱和签名安装须实机验收。
