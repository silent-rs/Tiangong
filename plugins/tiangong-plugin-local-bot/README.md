# 天工·中枢 Local Bot 0.1（桌面开发版）

侧栏与右侧工作区由插件通过繁星 `global.command` 贡献挂载。按 Esc、选择普通会话或停用插件时还原工作台，不使用宿主专用模式、事件或会话 ID。

Sidecar 自持一个 BotRuntime，首次发送时创建，退出时关闭。普通会话的草稿、模型选择、工作区和会话注册表均不参与。没有连接 WorkerPort 时不注册派工工具。

## 使用天工的对话模型

在天工设置中统一配置模型。首次打开工作区使用默认 Chat 模型。输入区与普通对话一样按供应商分组，组内显示模型名；同名模型按各自的模型引用选择和恢复。首次推理需在宿主确认授权，消息会发送到对应供应商并可能消耗额度。插件使用 `model.list` 和 `model.invoke`，不读取 `models.json` 或 OAuth 凭据。首次发送后只在 `<storage_root>/data/local-bot/model-ref` 保存模型引用；旧版 `bot-models.json` 不再读取、修改或删除。

重新打开工作区刷新列表。无可用模型、原模型被删除或宿主不支持该能力时，保留本地转写，不静默换用其他模型。对话保存在同目录的 `sessions/primary.json`；切换模型会向新模型提供历史。界面展示最近 150 条用户消息和最终回复。默认不开麦；配置模型后，确认通话才会向选定模型发送普通语音转写或讨论策略选中的内容并持久化。未送模型的旁听转写仅本次显示。回答期间的新语音发言只转写、不排队。只有确认后的最终回复进入语音合成。

打包需要已按锁文件准备依赖的 `frontend/` 和 Node。xtask 仅打包插件控制器和输入适配层，不打包 React 或宿主组件。需使用支持繁星 `mountComponent` 的宿主。插件只选用 `chat.composer`，其余页面、通话、模型选择及后端由插件自行管理。内置 Core 通过 `model_provider` 接入[天工原生 Provider](../../docs/plugin-development.md#使用天工模型原生-provider-v1)。

## 实时转写与多人讨论

开麦确认后焦点回到文字输入框，语音识别不会改写文字草稿。模型回答期间可以编辑，回答结束即可发送下一条，不需要等播报完成。仅本地转写期间可为文字选择模型，不会改变本次通话的本地转写权限。

确认开启语音交互后，麦克风缺失、权限不足、格式不支持或中途断开不会挂断。已配置对话模型且扬声器和合成器可用时，可继续打字听回复。点击右上角「语音设置 → 音频输入设备」可在通话中刷新、切换或重试；默认跟随系统输入，连接失败时约每 2 秒重试。手动指定设备后仅重连同名且名称唯一的设备，不自动改用其他麦克风。同名设备请通过系统默认输入选择。选择仅在本次通话内生效；恢复时保留静音状态，挂断后停止重连。仅本地转写不会自动变为语音对话。

消息区右上角的悬浮胶囊集成模式、通话、任务与设置，滚动消息时位置不变。通话时胶囊向左展开，显示最新识别文字，长句自动跟随末尾。点击胶囊可查看完整预览或最近一轮分人结果；定稿在胶囊停留约 3.5 秒，完整记录保留在本次对话区。临时文字不写入历史，静音、挂断或隐藏工作区时清空预览。仅本地转写不加载语音合成器。

开麦前点右上角「普通对话 → 多人讨论」，征得参与者同意后开启。实时预览先显示「待区分」，停顿后按语音片段分配本次通话内的发言人编号。通常需要同一人至少两段有效发言、累计 3 秒且声纹匹配可靠；可在胶囊面板改名。短句或不确定的声音标为未确认。多人同时说话可检测重叠，但不会将混合音频拆成多路逐字稿，重叠段不独立触发回复。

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
