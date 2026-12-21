# 天工 × tensa 实时语音（官方 Rust sidecar）设计方案 v4

> ⚠️ 本文是**演进记录**（v1–v4.8）。**整合稿/单一事实源**见 `tiangong-tensa-voice-final-design.md`（v5，含功能验证清单 FVT）。

- 状态：**草案 v4**（v2 = 官方 Rust sidecar；v3 = 繁星左栏 Bot + 独立工作区，§19 起；v4 = 与「天工·中枢」合流评估，§28 起；**v4 修订：不使用 qwen / `/v1/chat/completions`，只用 tensa realtime 栈**）
- 目标工程：`plugins/tiangong-plugin-tensa-voice/`（天工**官方插件**，Rust 原生 sidecar）
- 定位：**天工「本地语音 Bot」**——全链路本地（tensa realtime 栈：ATD 轮次检测 / Thinker 对话 / VoxCPM2 TTS 都在本机；**不用 qwen、不用 `/v1/chat/completions`**），不依赖任何云 API Key
- 依据：`docs/plugin-development.md`、`docs/plugin-harness-design.md`、`packages/stars`（繁星引擎）、天工源码（bridge / session_input / sandbox / host_policy / xtask / plugin-host）、`plugins/tiangong-plugin-volcengine/`（官方 Rust sidecar 样板）、tensa `master@67d50c2`

---

## 0. v1 → v2 变更（前提变化：天工 owner 可签官方插件，可用原生 sidecar）

| 项 | v1（自建 node-sidecar） | v2（官方 Rust sidecar） |
| --- | --- | --- |
| 插件形态 | node-sidecar 模板（Vue3 + Vite + 常驻 node） | `plugins/tiangong-plugin-tensa-voice/`：`protocol` crate + `sidecar` crate（原生二进制）+ 手写 `app/*.html` |
| 采音 | spawn ffmpeg（avfoundation） | `cpal` 直接采 + 线性重采样 16k（`volcengine/sidecar/src/record_session.rs` 同款） |
| 播音 | spawn ffplay | `cpal` 输出队列（`volcengine/sidecar/src/playback.rs::StreamPlayer` 同款） |
| 外部依赖 | 本机装 ffmpeg / ffplay | 无（crates：`cpal` / `tokio-tungstenite` / `reqwest`） |
| 构建部署 | `plugin_creator build` + install（dev 自动签） | `cargo run -p xtask -- build-plugin tensa-voice`：`cargo build --release` → staging → `release.json`（sha256 + minisign 签）→ 原子部署到 `~/.tiangong/plugins/tensa-voice` |
| 最大不确定 | 沙箱里 ffmpeg 采音 / ffplay 播放是否可用 | **已被 volcengine 官方插件验证**：cpal 录音（`record_session.rs`）、cpal 播放（`playback.rs`）、`tokio-tungstenite` WS（`speech.rs`）都在它的 sidecar 里跑 |

除「实现语言 / 运行形态」外，架构、ATD 状态机、barge-in、会话桥接与 tensa 契约不变。

---

## 0.1 v2 → v3 变更（新增：繁星左栏 Bot 入口 + 独立 Bot 工作区）

- 左侧栏出现 **Bot** 入口（繁星锚点 `sidebar.nav`，宿主在 `AppSidebar` 加 `<star-anchor>`）；点击把主区切成 **独立 Bot 工作区**（繁星锚点 `bot.view`，宿主用 store `botOpen` 控制显隐）——不依赖 `extension.tab`、也不依赖会话。
- Bot **完全独立**：自己的对话历史（sidecar 落盘）、自己的对话大脑（tensa realtime Thinker，`/v1/realtime/chat`）、不写天工会话；切换/新建会话不影响 Bot，退出 Bot 后原会话草稿仍在。
- 原 v2 的「会话内语音」保留为可选第二模式（`brain=tiangong-session`），默认不启用。
- 宿主侧改动仅 6 处小改（§20）：`AppSidebar` 锚点、`botOpen` store、`MainApp` Bot 容器、`host.bot.*` 宿主命令、`state.workbench` 加 `botOpen`、修正死锚。
- 语音链路（ATD 状态机 / speech-run 回溯 / barge-in / cpal 采放音 / TTS / ASR）完全沿用 §4–§7，只把「回复来源」从 `session.stream.text` 换成本地 realtime Thinker（`/v1/realtime/chat`，§22）。

---

## 1. 目标与非目标

**目标（本地语音 Bot 模式）**

1. 用户对麦克风说话 → 天工**当前会话的 Agent** 回复 → 语音播报；全程本地（tensa serve + 天工本地模型）。
2. 多人场景：ATD 判为 `background_third_party`（旁人说话）时不触发轮次、不打断播报。
3. barge-in：播报中用户开口（ATD `EvTaken`）→ 立即停播、取消在途 TTS、截断「已听到」文本、让出话权；ATD 会话**不**断开。
4. 全链路使用天工会话的上下文与工具（回复不是 tensa Thinker 生成的）。

**非目标**

- 不使用 tensa `/v1/realtime` 的一体化全双工链路（回复必须走天工会话）。
- 不自研 VAD / 轮次判定，轮次完全信任 tensa ATD。
- 不做语音唤醒（wake word）；开关由用户点状态栏 🎤 或启动时自动开启（可选设置）。
- 不替换 volcengine 语音插件（按住说话、自动朗读），可共存（§14 R8）。

**既定架构决定（不变）**

- tensa 只提供实时输入信号（ATD）与本地 ASR / TTS；回复编排留在天工。
- `/v1/atd/session` 长连接必须保持：断连会丢 ATD 会话状态、要重新 preroll 1.28s。
- `playing` 由插件准确上报（= 天工侧 TTS 是否在播）；它直接影响 ATD 的 barge-in / backchannel 判定。

---

## 2. 官方插件机制（与本案有关，已核对源码）

| 能力 | 结论 | 依据 |
| --- | --- | --- |
| 插件目录 | `plugin.json` + `protocol/`（`[package.metadata.tiangong] business-protocol = 1`）+ `sidecar/`（`[[bin]]`）+ `app/*.html` + `assets/*.svg` | `plugins/tiangong-plugin-volcengine/` |
| 注册 | 根 `Cargo.toml` 加 members + `[workspace.dependencies]` protocol；`xtask/src/main.rs` 加 `const TENSA_VOICE: PluginConfig`、`plugin_config()` 分支、`plugin_ui_entries()` 与 `plugin_ui_assets()` 列表 | `Cargo.toml:39-40,95`；`xtask/src/main.rs:200,489-515,331-470` |
| 构建 / 部署 | `cargo run -p xtask -- build-plugin <id>`：`cargo build -p <sidecar> --release` + 拷 `plugin.json`/UI 入口 → staging（`~/.tiangong/plugins/.<id>-staging-*`）→ `write_signed_release`（sidecar & 各 UI 入口 sha256，minisign 签 `release.json`，用 `TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH` [+ `_PASSWORD`]）→ 验签通过才 `deploy_atomically` | `xtask/src/main.rs:606-707, 776-856` |
| sidecar 入口 | `let config = tiangong_plugin_sidecar::SidecarConfig::new("volcengine"); tiangong_plugin_sidecar::run(config, \|\| Ok(Arc::new(Service)))`；`impl SidecarService { async fn dispatch(&self, Request) -> Response }`；必须处理 `HANDSHAKE_OPERATION`（返回 `HandshakeResponse{plugin_id, plugin_version, sidecar_version, protocol_version, business_protocol, capabilities, instance_id, status}`） | `volcengine/sidecar/src/main.rs`、`service.rs:41-100` |
| sidecar → UI | `tiangong_plugin_sidecar::server::emit_notification(channel, payload)`；宿主包成 `{"channel","payload"}` 经 `sidecar.event` 投递给插件 UI | `tiangong-plugin-sidecar/src/server.rs:291`；`src-tauri/src/main.rs:758-770` |
| UI → sidecar | `bridge.call('sidecar.<op>', json)` → sidecar `Request.operation`（如 `voice.start`；模板用 `sidecar.demo.echo` → `demo.echo`） | `bridge/mod.rs:70,193`；volcengine `app/auto-read.html` 的 `sidecar.speak` / `sidecar.stop` |
| 会话流事件 | UI 声明 `capabilities.events: ["session.*","sidecar.*"]` → 收到 `session.stream.text` `{session_id,message_id,content}`（最终回复 `Delta`/`SummaryText` 增量）与 `session.turn.completed` `{session_id,status}` | `src-tauri/src/commands.rs:1028-1075` `forward_session_event_to_plugins` + `bridge_emit`（`bridge/mod.rs:776-793`） |
| lifecycle | `capabilities.lifecycle: true` → sidecar 收到 `lifecycle.on_turn_finished`（`PluginSession` 快照 = 本轮消息，首条用户输入 + … + 最终回复）、`lifecycle.on_turn_started` 等；可作为 UI 不在时的兜底朗读源 | `invocation/plugin.rs:186-200, 336-345` |
| 音频 | cpal 采集 + 线性重采样 16k + 分包（`LIVE_CHUNK_BYTES`）样板；`StreamPlayer::start(source_rate)` → `PlayerFeed::push_pcm16` / `stop()` / `is_running()` | `volcengine/sidecar/src/record_session.rs:1-120`、`playback.rs:1-120` |
| WebSocket | `tokio-tungstenite 0.29`（rustls，`connect_async_tls_with_config`）已被 volcengine `speech.rs` 使用 | `volcengine/sidecar/src/speech.rs:22-23,602-606` |
| reqwest | workspace `reqwest = { version = "0.13", default-features = false }`，按需加 `features = ["json","rustls","stream","multipart"]` | 根 `Cargo.toml:151`；reqwest 0.13 features 已核对 |
| 沙箱 | 与 v1 相同：网络放行、`process-exec/fork` 放行、统一 macOS 规则含 CoreAudio + `device-microphone`（TCC 由系统把关）；**原生 sidecar 默认 `lifecycle=resident`**（`sidecar_lifecycle()`：Native → Resident） | `host_policy/table.rs:92-106`、`seatbelt.rs:238-280`、`contract/manifest.rs:420-450` |
| UI | 官方插件 UI 多为手写自包含单文件 `app/*.html`（全局 `bridge` 对象，`bridge.call` / `bridge.on('sidecar.event')`），无需 Vite | volcengine `app/*.html`、`docs/plugin-development.md` |

---

## 3. 总体架构

```
┌──────────────────────────────── 天工 App ────────────────────────────────┐
│ 会话（Agent / 工具 / LLM —— 天工自己配置的模型，与本插件无关）          │
│    ▲ session.input.sendText（转写文本）        │ session.stream.text      │
│    │                                           ▼ （最终回复增量）          │
│ ┌──────────── tiangong-plugin-tensa-voice ────────────────────────────┐  │
│ │ app/voice-status.html  global.status-item（常驻控制，唯一订阅流）      │  │
│ │ app/voice-panel.html   extension.tab（状态 / 时间线 / 诊断）          │  │
│ │ app/voice-settings.html settings.plugin-page（iframe 配置）           │  │
│ │      │ bridge.call('sidecar.*')      ▲ sidecar.event(=emit_notification)│
│ │      ▼                               │                               │  │
│ │ tiangong-tensa-voice-sidecar（Rust，resident）                        │  │
│ │   capture.rs(cpal) → turn.rs(ATD 状态机) → asr.rs → notify(transcript)│  │
│ │   assistant.delta → 分句 → tts.rs(reqwest stream) → playback.rs(cpal) │  │
│ └───────┬──────────────────────────────────────┬────────────────────────┘  │
└─────────┼──────────────────────────────────────┼───────────────────────────┘
     WS /v1/atd/session                 POST /v1/audio/transcriptions | /v1/audio/speech
          ▼                                        ▼
   tensa serve 127.0.0.1:8420（fish-atd 9.75G / fish-thinker 20.8G / voxcpm2-8bit 3.2G；ASR 仅会话模式需要）
```

三条链路不变：

- **输入**：mic → 320ms chunk → `/v1/atd/session` → token → 状态机。
- **文本桥**：`EvTurnEnd` → ASR → `session.input.sendText` → 天工 Agent 流式回复 → `session.stream.text`。
- **输出**：回复增量 → 分句 → `/v1/audio/speech`（`stream:true`）→ cpal 播放；`playing` 回灌 ATD chunk。

**关键约束（同 v1）**：`session.stream.text` 只在 UI 侧可达（`bridge.on`）；sidecar 只有 `lifecycle.on_turn_finished` 整轮快照。→ 常驻控制器放 `global.status-item`（不随 tab 卸载），面板只做配置与诊断。

---

## 4. 一次交互的时序

1. 用户点状态栏 🎤 → UI `bridge.call('sidecar.voice.start', {session_id})`。
2. sidecar：`capture.rs` 起 cpal 流（默认输入设备 → 16k 单声道 i16，线性重采样）→ 攒块：**首块 5360 样本，其后 5120（320ms）** → 连 `ws://127.0.0.1:8420/v1/atd/session`，逐块发 `{"pcm16_b64":"…","playing":<bool>}`（按实时节拍）。
3. 每块收 `ChunkResult`（`chunk`, `t_end_s`, `raw_token`, `aggregated_token`, `decoded_token`, `probs`, `step_ms`, …）→ `turn.rs` 状态机（§5）→ `emit_notification('tensa-voice.timeline', …)`（节流）。
4. `EvTaken` → 记 speech run 起点；若在播 → barge-in（§6）。
5. `EvTurnEnd` → 取 `[speech_run_start_chunk, now)` 的 16k 音频 → 加 WAV 头 → `POST /v1/audio/transcriptions`（multipart `file`，`model=cohere-transcribe-nano`）→ text。
6. `emit_notification('tensa-voice.transcript', {text, turn_id, duration_ms})` → UI → `bridge.call('session.input.sendText', JSON.stringify({text}))` → 天工把文本作为用户消息发送（等价回车）。
7. 天工 Agent 流式回复 → UI 收 `session.stream.text`（过滤 `session_id === 当前`）→ `bridge.call('sidecar.assistant.delta', {message_id, content})`。
8. sidecar：累积增量 → 分句（句末标点 / 100 字上限）→ 逐句 `POST /v1/audio/speech {model:'voxcpm2-8bit', input, stream:true, response_format:'pcm'}` → 读 `audio/pcm` 流（`x-audio-sample-rate`，VoxCPM2 = 48000）→ `playback.rs` 的 `StreamPlayer`（`push_pcm16`）。
9. 第一段 PCM 写入 → `playing=true`（下一个 ATD chunk 起）；播完（`is_running()==false` 或队列空）→ `playing=false`。
10. `session.turn.completed` → UI → `sidecar.assistant.completed` → 冲掉残余句子，播完 → 回 `Idle`。

### 4.1 tensa 端点契约（已核对）

| 端点 | 方法 | 请求 | 响应 |
| --- | --- | --- | --- |
| `/v1/atd/session` | WS | `{"pcm16_b64":"<16k PCM16 base64>","playing":bool}`；首块 5360 样本，之后 5120 | 每块一个 `ChunkResult` JSON（`chunk`/`t_end_s`/`raw_token`/`aggregated_token`/`decoded_token`/`probs[8]`/`step_ms`/`reset_due`…）；出错 `{"error":"…"}` |
| `/v1/audio/transcriptions` | POST multipart | `file`（wav）、`model`（默认 `cohere-transcribe-nano`）、可选 `language`/`response_format` | OpenAI 风格 JSON（`text`） |
| `/v1/audio/speech` | POST JSON | `{model, input, stream:true, response_format:"pcm", voice?, speed?, instruct?}` | `audio/pcm; rate=<sr>; channels=1; format=s16le` 流 + 头 `x-audio-sample-rate`（VoxCPM2=48000） |
| `/health` | GET | — | `{status:"ok", service:"tensa", version, device, backend, loadedModels, …}` |
| `/v1/models` | GET | — | 已注册模型 id |

`tensa serve` 启动参考（此前实测命令 + `--asr-model-dir`；Thinker 本插件不用，保留只为沿用已实测启动）：

```bash
tensa serve --bind 127.0.0.1:8420 --data-dir /tmp/tensa_data \
  --fish-atd-model-dir ~/.cache/huggingface/hub/_realtime_models/fish-atd \
  --fish-thinker-model-dir ~/.cache/huggingface/hub/_realtime_models/fish-thinker \
  --tts-model ~/.cache/huggingface/hub/_realtime_models/voxcpm \
  --asr-model-dir ~/.cache/huggingface/hub/_realtime_models/cohere-asr \
  --memory-budget-gib 46
```

---

## 5. ATD token 映射与状态机（`sidecar/src/turn.rs`，纯逻辑 + 单测）

`decoded_token` 8 类（`tensa/models/fish-realtime/crates/atd/src/decode_chain.rs:26-44`）：

| token | 含义 | 插件行为 |
| --- | --- | --- |
| `BgSilent` | 静默 | 无 |
| `BgSpeak` | 用户在说（未成轮） | 若上块不是 speech run → `voice_run_start_chunk = chunk`；phase → `Listening` |
| `BgThirdParty` | 旁人在说话 | `third_party = true`（UI 指示）；不计 speech run、不触发轮次、不打断 |
| `EvTaken` | 用户取得话权 | `Speaking`（或生成中）→ **barge-in**；否则确保 speech run 起点并 → `UserSpeaking` |
| `EvBackchannel` | 用户附合（"嗯"/"对"） | 播报中：忽略；`Idle` 时按配置视作 `EvTaken`（默认关） |
| `EvEager` | 提前判结束 | 记 `pending_end`；可选 eager 预取（提前 ASR），默认关 |
| `EvResumed` | 用户又接着说 | 清 `pending_end`，回 `UserSpeaking` |
| `EvTurnEnd` | 轮次正式结束 | finalize：ASR → sendText → `Thinking` |

状态：`Idle → Listening → UserSpeaking → Thinking → Speaking → (barge-in → UserSpeaking) → …`

- 进 `Speaking`：第一段 TTS PCM 写入播放器；
- 出 `Speaking`：播完 **且** `assistant.completed` 到达；
- 每次 token 变化 `emit_notification('tensa-voice.state')`。

**Speech-run 回溯（对齐 tensa duplex 的 Bug1 修复）**

- 维护 `all_audio`（最近 20s，按 chunk 索引对齐）、`voice_run_start_chunk`、`last_turn_end_chunk`。
- `voice_set = {BgSpeak, EvTaken, EvResumed, EvBackchannel}`：`decoded_token ∈ voice_set` 且上块 ∉ voice_set → `voice_run_start_chunk = chunk`。
- `EvTurnEnd` 后 `last_turn_end_chunk = chunk`，清 `voice_run_start_chunk`。
- `start = max(voice_run_start_chunk, last_turn_end_chunk + 1)`，音频从 `start` 起拼。
  **不能只用 `EvTaken` 之后的音频**：`EvTaken` 常晚 ~1s，会丢句首。
- 索引：`ChunkResult.chunk` = 我们发送的第几个 chunk；`chunk 0 = 5360 样本`，`k≥1 = 5120`。

---

## 6. barge-in

触发：`phase == Speaking`（或 generation 活跃 / TTS 在途）时收到 `EvTaken`。

1. `generation += 1`（迟到的 TTS chunk / 播放回调按 generation 丢弃）；
2. abort 该 generation 的在途 `/v1/audio/speech`（每个 TTS 任务一个 `CancellationToken`/`AbortHandle`）；
3. `StreamPlayer::stop()`（cpal 播放线程立即静音并退出，队列清空）；
4. `heard_text = 完整播完的句子 + 当前句 chars.ceil(已播样本/总样本)` → `emit_notification('tensa-voice.barge_in', {heard_text})`；
5. `playing=false` → 下一 ATD chunk 起生效；
6. phase → `UserSpeaking`（speech run 起点按 §5 回溯）；
7. **不**关闭 / 不重连 `/v1/atd/session`。

边界：

- `Thinking`（已 sendText，天工未回）用户又开口 → 视为新轮（停掉在播若有），新转写照常 `sendText`。
- 播报中 `EvBackchannel` 不打断。
- `Idle` 后的 `EvTaken` 只是新轮开始，不触发取消。
- 延迟现状：`EvTaken` 相对开口 ~0.6–1s（实测 903 / 968ms）；另有 ~1/3 漏判（§15 R4）。

---

## 7. 音频 I/O（原生 Rust，无外部命令）

### 7.1 采集 `sidecar/src/capture.rs`（cpal）

- 照 `volcengine/sidecar/src/record_session.rs` 的线程模型：cpal `Stream` 不能 `Send` —— 由采集线程独占；回调里多通道混单声道 f32 → 有界 `std::sync::mpsc` → 采集线程做线性重采样到 **16 kHz** → i16 → 送 `tokio::sync::mpsc::UnboundedSender<Vec<i16>>` 给引擎。
- 引擎侧 `Chunker`：首块 **5360** 样本，其后 **5120**（对齐 ATD preroll 口径），送 base64 编码。
- 采集失败（无设备 / TCC 拒绝）→ `tensa-voice.error{code:"mic_permission_denied"}`；可复用 `RecordStats::peak == 0`（系统屏蔽麦克风时典型现象）做检测。
- 语音识别/播放共用同一设备策略：默认输入/输出设备，不提供设备切换（v1）；`mic_device` 预留。
- TCC：volcengine 的 cpal 录音已在官方 sidecar 里工作 → 弹「天工 想使用麦克风」；Info.plist 已有 `NSMicrophoneUsageDescription`。

### 7.2 播放 `sidecar/src/playback.rs`（cpal `StreamPlayer`，直接照搬 volcengine）

- `StreamPlayer::start(source_rate)` 打开默认输出设备 → `PlayerFeed::push_pcm16(bytes)` 写 16bit 单声道 PCM（内部线性重采样到设备采样率）→ `stop()` 立即停 → `is_running()`。
- 每个 generation 一个 player；同轮多句复用**同一个 player/同一 stdin**（不断流）；generation 结束 `finish`；barge-in `stop()`。
- `source_rate = x-audio-sample-rate`（48000）。
- `playing` = 本轮 player 活跃（已收到 PCM 且 `is_running()`）。

---

## 8. 桥接契约

### 8.1 UI → sidecar（`bridge.call('sidecar.<op>', json)` → `dispatch(operation)`）

| op | 入参 | 返回 | 说明 |
| --- | --- | --- | --- |
| `get_config` | `{}` | `{config}` | |
| `set_config` | `{patch}` | `{config}` | 校验 + 落盘（`TIANGONG_PLUGIN_STORAGE_DATA_DIR/config.json`） |
| `voice.start` | `{session_id}` | `{state}` | 起 capture + 连 ATD WS；幂等 |
| `voice.stop` | `{}` | `{state}` | 停 capture / WS / 播放，清状态 |
| `voice.status` | `{}` | `{state}` | 面板首次加载 |
| `assistant.delta` | `{session_id, message_id, content}` | `{}` | 来自 `session.stream.text` |
| `assistant.completed` | `{session_id, status}` | `{}` | 来自 `session.turn.completed` |
| `debug.inject_chunk` | `{pcm16_b64}` | `{}` | 可选回放测试 |

（另：宿主自动转发 `lifecycle.on_turn_finished` / `on_turn_started` / `on_session_ready` / `on_session_ended` / `set_workspace` → 同样进 `dispatch`；`lifecycle.on_turn_finished` 可作兜底：UI 未收到流式文本时，从 `PluginSession.messages` 取最终回复文本朗读。）

### 8.2 sidecar → UI（`emit_notification(channel, payload)` → UI `bridge.on('sidecar.event')`）

| channel | payload | 说明 |
| --- | --- | --- |
| `tensa-voice.state` | `{phase, playing, third_party, session_id, error?}` | 状态变化 |
| `tensa-voice.transcript` | `{turn_id, text, duration_ms}` | UI 收到后必须 `session.input.sendText` |
| `tensa-voice.timeline` | `{chunk, decoded, probs[8], t_end_s, step_ms}` | 面板订阅，节流 ~10/s |
| `tensa-voice.barge_in` | `{heard_text, at_chunk}` | |
| `tensa-voice.error` | `{code, message}` | `mic_permission_denied` / `atd_unreachable` / `asr_failed` / `tts_failed` |

### 8.3 UI → 宿主

- `bridge.on('session.stream.text')` → 过滤 `session_id` → `bridge.call('sidecar.assistant.delta', …)`
- `bridge.on('session.turn.completed')` → `bridge.call('sidecar.assistant.completed', …)`
- `bridge.call('session.input.sendText', JSON.stringify({text}))`（权限 `session.write`）
- 可选 v2：`sendText` 带 `attachments` + `render:{view:'voice-bubble', data}`（需 `session.message-item` 贡献）。

---

## 9. plugin.json（v2 草案；v3 见 §21）

```json
{
  "schema_version": 2,
  "id": "tensa-voice",
  "name": "Tensa Voice",
  "description": "tensa 本地实时语音（ATD 轮次检测 + 本地 ASR/TTS）——天工本地语音 Bot 模式",
  "version": "0.1.0",
  "entrypoints": ["desktop"],
  "permissions": ["bridge.call", "session.write", "sidecar.invoke"],
  "capabilities": {
    "events": ["session.*", "sidecar.*"],
    "lifecycle": true
  },
  "ui": {
    "sandbox": "shadow",
    "contributions": [
      {
        "slot": "global.status-item",
        "id": "voice-toggle",
        "title": "实时语音",
        "description": "开/关 tensa 本地实时语音（常驻控制，订阅会话回复流）",
        "icon": "mic",
        "entry": "app/voice-status.html",
        "context": ["workspace"]
      },
      {
        "slot": "extension.tab",
        "id": "voice-panel",
        "title": "实时语音",
        "description": "tensa 本地实时语音：状态、ATD 时间线、诊断",
        "icon": "audio-lines",
        "entry": "app/voice-panel.html",
        "open_mode": "singleton",
        "context": ["session", "workspace"]
      },
      {
        "slot": "settings.plugin-page",
        "id": "voice-settings",
        "title": "Tensa 语音",
        "description": "tensa 地址、模型、音色与行为配置",
        "icon": "settings",
        "entry": "app/voice-settings.html",
        "sandbox": "iframe"
      }
    ]
  },
  "sidecar": {
    "binary": "tiangong-tensa-voice-sidecar",
    "transport_protocol": "0.1.0",
    "business_protocol": 1,
    "startup_timeout_ms": 15000,
    "request_timeout_ms": 30000,
    "lifecycle": "resident"
  },
  "resources": ["assets"]
}
```

要点：

- 权限 `bridge.call` + `session.write` + `sidecar.invoke`（同 volcengine 的子集）。
- `capabilities.events: ["session.*","sidecar.*"]` + `capabilities.lifecycle: true`（常驻 sidecar 收 lifecycle 钩子）。
- `sidecar.binary` = sidecar crate 的 `[[bin]] name`，xtask 按 `sidecar_artifact` 找 `target/release/tiangong-tensa-voice-sidecar`。
- 不声明 `instance_resources`：语音引擎归 sidecar **全局**（单例），extension.tab 只是视图。
- 不声明 `tools` / `prompt` / `mention`：本插件不是工具提供器（后续若要「让 Agent 控制语音」再加工具）。

---

## 10. 目录 / Cargo / 构建

```
plugins/tiangong-plugin-tensa-voice/
  plugin.json
  protocol/
    Cargo.toml            # [package.metadata.tiangong] business-protocol = 1
    src/lib.rs            # 操作名/通知 channel/请求响应结构（含 AtdToken、ChunkResult 等）
  sidecar/
    Cargo.toml            # [[bin]] tiangong-tensa-voice-sidecar
    src/main.rs           # tracing + tiangong_plugin_sidecar::run
    src/service.rs        # SidecarService::dispatch：handshake + §8.1 ops + lifecycle
    src/voice.rs          # VoiceEngine：tokio select 主循环（命令 / pcm / atd / tts / 定时）
    src/turn.rs           # 状态机 + speech-run 回溯（纯逻辑 + 单测）
    src/atd.rs            # /v1/atd/session WS 客户端（tokio-tungstenite）
    src/capture.rs        # cpal 采集 → 16k → 分块（照 record_session.rs）
    src/playback.rs       # cpal 播放 StreamPlayer（照 volcengine playback.rs）
    src/tts.rs            # /v1/audio/speech stream → PCM chunk
    src/asr.rs            # WAV 封装 + multipart → /v1/audio/transcriptions
    src/config.rs         # 配置（tiangong_plugin_sidecar::storage）
  app/
    voice-status.html
    voice-panel.html
    voice-settings.html
  assets/icon.svg
```

`sidecar/Cargo.toml` 依赖草案：

```toml
[package]
name = "tiangong-plugin-tensa-voice-sidecar"
version = "0.1.0"
edition = "2024"
license = "Apache-2.0"
publish = false

[[bin]]
name = "tiangong-tensa-voice-sidecar"
path = "src/main.rs"

[dependencies]
tiangong-plugin-tensa-voice-protocol = { workspace = true }
tiangong-plugin-sidecar = { workspace = true }
anyhow = { workspace = true }
async-trait = { workspace = true }
base64 = { workspace = true }
serde = { workspace = true, features = ["derive"] }
serde_json = { workspace = true }
tokio = { workspace = true, features = ["rt", "rt-multi-thread", "signal", "macros", "sync", "time"] }
tracing = { workspace = true }
tracing-subscriber = { workspace = true, features = ["env-filter"] }
reqwest = { workspace = true, default-features = false, features = ["json", "rustls", "stream", "multipart"] }
tokio-tungstenite = { version = "0.29", default-features = false, features = ["connect", "__rustls-tls"] }
rustls = { version = "0.23", default-features = false, features = ["aws_lc_rs", "std", "tls12"] }
futures-util = { workspace = true, features = ["sink"] }
cpal = { workspace = true }
```

要改的仓库胶水：

1. 根 `Cargo.toml`：`members` 加 `plugins/tiangong-plugin-tensa-voice/protocol`、`.../sidecar`；`[workspace.dependencies]` 加 `tiangong-plugin-tensa-voice-protocol = { path = "plugins/tiangong-plugin-tensa-voice/protocol" }`。
2. `xtask/src/main.rs`：`const TENSA_VOICE: PluginConfig { id: "tensa-voice", name: "Tensa Voice", protocol_crate: Some("tiangong-plugin-tensa-voice-protocol"), sidecar_crate: Some("tiangong-plugin-tensa-voice-sidecar"), sidecar_artifact: Some("tiangong-tensa-voice-sidecar"), plugin_root: "plugins/tiangong-plugin-tensa-voice", plugin_manifest: ".../plugin.json", protocol_manifest: ".../protocol/Cargo.toml" }` + `plugin_config` 分支 + `plugin_ui_entries("tensa-voice") => ["app/voice-status.html","app/voice-panel.html","app/voice-settings.html"]` + `plugin_ui_assets("tensa-voice") => ["assets/icon.svg"]`。
3. 构建部署：
   ```bash
   cargo check -p tiangong-plugin-tensa-voice-protocol -p tiangong-plugin-tensa-voice-sidecar
   cargo test  -p tiangong-plugin-tensa-voice-sidecar        # turn.rs 单测
   cargo run -p xtask -- validate-plugin tensa-voice
   TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH=<官方私钥> \
     cargo run -p xtask -- build-plugin tensa-voice
   # → 部署 ~/.tiangong/plugins/tensa-voice（未签过官方公钥验证时会跳过部署）
   ```

---

## 11. 配置（`config.json`，sidecar 落盘）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `tensa_url` | `http://127.0.0.1:8420` | ATD WS 由其派生（http→ws） |
| `asr_model` | `cohere-transcribe-nano` | |
| `tts_model` | `voxcpm2-8bit` | |
| `tts_voice` | 空（默认音色） | |
| `tts_speed` | `1.0` | |
| `sentence_max_chars` | `100` | 分句上限 |
| `barge_in_enabled` | `true` | |
| `backchannel_when_idle` | `false` | `Idle` 时 `EvBackchannel` 是否当 `EvTaken` |
| `eager_asr` | `false` | `EvEager` 时提前 ASR 预取 |
| `interrupt_while_thinking` | `true` | |
| `auto_start` | `false` | 启动即开（本地 Bot 常驻） |
| `local_barge_in_energy` | `false` | 本地能量兜底（§15 R4） |

---

## 12. 错误处理 / 降级

| 场景 | 处理 |
| --- | --- |
| tensa 不可达 / `/health` 失败 | `atd_unreachable`，面板红点 + 重试 backoff |
| ATD WS 断开 | `playing=false`；重连即**新** ATD 会话（忘掉 chunk 索引，首块重新 5360） |
| 麦克风 TCC 拒绝 / 无设备 | `mic_permission_denied` + 系统设置指引（`RecordStats::peak == 0` 可辅助探测「麦克风被系统屏蔽」） |
| ASR 失败 / 空文本 | 不 sendText，「没听清」提示 |
| TTS 失败一句 | 丢该句并继续；整轮失败 → `tts_failed` |
| 用户切会话（`session_id` 变） | 停播 + 重绑 |
| 关插件 / 退出 | `voice.stop`：停 cpal 流、关 WS、停 player |
| tensa 模型卸载 | on error → 停，提示 |
| UI 不在（无 `session.stream.text`） | 兜底：`lifecycle.on_turn_finished` 的 `PluginSession.messages` 取最终回复 → 分句 TTS（整轮后朗读） |

---

## 13. 延迟预算（待 M2 实测补齐）

| 段 | 量级 | 依据 |
| --- | --- | --- |
| mic → chunk | 320 ms | 协议 |
| ATD step | ~83 ms/chunk（M2 Max Metal 实测） | `/tmp/rt_test` |
| `EvTurnEnd` 相对停止说话 | ~0.3–1 s（模型决断） | 样例日志 |
| ASR（cohere-transcribe-nano） | 待测（目标 <300ms） | |
| Agent 首 token | 天工 / 模型侧 | |
| TTS 首包（stream:true） | 待测 | |
| cpal 起播 | 设备缓冲（~几十 ms） | |

---

## 14. 本地语音 Bot 模式的 UX（v2；v3 见 §24–§25）

- 状态栏 🎤（`global.status-item`）：○ 关闭 / 🎙 监听 / 💭 思考 / 🔊 播报 / 👥 旁人在说（third-party）；点击 = `voice.start` / `voice.stop`。
- 面板（`extension.tab`）：连接状态、当前会话、最近 30 条 ATD 时间线（chunk/token/probs）、最近转写、最近 TTS 句与播放状态、错误。
- 设置（`settings.plugin-page`）：tensa URL、模型、音色/语速、`auto_start`、`barge_in_enabled` 等。
- 切会话自动停；关插件自动停。
- 「本地」体现在：ATD（fish-atd 9.75G）、Thinker（fish-thinker 20.8G）、TTS（voxcpm 3.2G）都是本机 tensa（会话模式还用到 cohere ASR 0.9G）—— 不配云 key 也能跑。

---

## 15. 风险与缓解

| # | 风险 | 缓解 |
| --- | --- | --- |
| R1 | cpal 采集在 sidecar 里已有先例（volcengine），但**长时运行**（ATD 常开会话）是否稳（设备热插拔 / 休眠恢复） | 采集线程看 `StreamError` 走重连；收到 error → `mic_permission_denied`/`capture_failed`，UI 可重试 |
| R2 | 播放器句间衔接（`StreamPlayer` 是否支持持续喂流；volcengine 是一句一个 player） | 复用其结构，按 generation 保活；若 `StreamPlayer` 只支持一次性输入 → 每句一 player 并在句间预启动下一个（gap 允许 ~50ms） |
| R3 | **tensa 已知 bug：warm 状态 VoxCPM2 流式 TTS 句子截断（0.34–0.64s）** | 复现并修 tensa；插件 M2 先标注 |
| R4 | **ATD barge-in 漏判 ~1/3**（run3 无 `EvTaken`） | 留 chunk 序列给 tensa 分析；可选 `local_barge_in_energy` 兜底；或 `probs[EvTaken] > 0.5` 连续 2 块触发 |
| R5 | barge-in 固有延迟 0.6–1 s | 同上；UI 显示「正在打断」 |
| R6 | 回复里的代码块 / 链接 / 表格不适合朗读 | 分句过滤 code fence、去 markdown、URL 念「链接」；可配 |
| R7 | `session.stream.text` 只在 UI 侧可达 | `global.status-item` 常驻；`lifecycle.on_turn_finished` 兜底 |
| R8 | 与 volcengine「自动朗读」同时播 | 提示关掉另一个；或接入其 `Symbol.for('tiangong.playback-owner')` 抢占约定 |
| R9 | 内存：ATD 9.75G + Thinker 20.84G + TTS 3.2G（+ ASR 0.9G 仅会话模式） | 常驻 ~34G；`--memory-budget-gib 46`（实测） |
| R10 | 官方签名 / 部署需要私钥 env | `TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH`(+`_PASSWORD`)；无 key 时 `build-plugin` 仍产 staging，但不部署（跳过并告警） |
| R11 | 语音连太多轮把上下文撑爆 | 语音只是输入方式；面板提供「新会话再开始」 |

---

## 16. 里程碑与验收

**M0 骨架（半天）**

- `plugins/tiangong-plugin-tensa-voice/{plugin.json,protocol,sidecar/app}` 建好；`xtask` 注册；`cargo check` 过；`build-plugin` 能产出 staging。
- 验收：`cargo test -p tiangong-plugin-tensa-voice-sidecar`（turn.rs 用例）；`cargo run -p xtask -- validate-plugin tensa-voice` 通过。

**M1 sidecar 能力**

- `capture.rs`（cpal → 16k chunk）能连续出块；`service.rs` 的 `voice.start/stop/status` + `get_config/set_config`；WS 连 `/v1/atd/session` 收 `ChunkResult`。
- 验收：在日志里看到逐块 `decoded_token`（与 `/tmp/rt_test/atd_session_client.mjs` 同一 wav 回放结果一致）。

**M2 单轮端到端**

- turn 状态机 → ASR → notify transcript → UI `sendText` → `session.stream.text` → 分句 TTS → cpal 播放。
- 验收：说「请用一句话介绍太阳系八大行星」→ 天工收到正确文本且听到播报；面板时间线可见 `EvTurnEnd` / 转写 / TTS 句数。

**M3 barge-in + 第三人 + UX**

- barge-in 全套；`BgThirdParty` 指示与忽略；`playing` 准确；状态栏/面板/设置页。
- 验收：①播报中打断 → 立即静音 + 新轮成功；②`talking_to_other` 素材（10/10 触发 BgThirdParty）→ 不触发轮次；③`background_speech` → 与 ATD 基线一致（约 8/10）。

**M4 打磨**

- eager 预取、markdown 过滤、多会话切换、重连、`auto_start`、文档。

---

## 17. tensa 侧建议（不阻塞本插件）

1. `/v1/atd/session` 事件化：`ChunkResult` 加 `event`（`speech_started` / `third_party_speech_started` / `barge_in_candidate` / `turn_ended`），或加 `events` 数组 —— 省掉每客户端复刻 speech-run 回溯。
2. barge-in 漏判（`BgSpeak…EvEager→EvTurnEnd` 无 `EvTaken`）：`playing=true` 时 `BgSpeak` 连续 N 块兜底给 `EvTaken`。
3. VoxCPM2 warm 流式截断 bug 修复。
4. `--asr-model-dir` 自动发现：`_realtime_models/cohere-asr` 不在 `~/.cache/huggingface/hub/models--*` → 必须显式传；写进文档示例。
5. `docs/` 补 `/v1/atd/session` 协议文档（chunk 5360/5120、16k、`playing` 语义、8 token 含义）。

---

## 18. 源码依据

天工（`~/Documents/silent/tiangong`）：

- `src-tauri/src/commands.rs:1028-1075` — `emit_session_stream_event` / `forward_session_event_to_plugins`（`session.stream.text` / `session.turn.completed`）
- `src-tauri/src/session_input.rs:83-180` — `session.input.sendText`（`text`/`attachments`/`render`）
- `crates/plugin/tiangong-plugin-runtime/src/bridge/mod.rs:184-198, 616-636, 672-700, 776-793` — 权限映射、`session.input.*` 白名单、事件订阅授权、`bridge_emit`
- `crates/plugin/tiangong-plugin-runtime/src/invocation/plugin.rs:186-200, 336-345` — lifecycle 钩子经 `lifecycle.<hook>` 转发给 sidecar
- `crates/plugin/tiangong-plugin-runtime/src/contract/manifest.rs:420-450` — native sidecar 默认 `lifecycle = resident`
- `xtask/src/main.rs:200-210, 489-515, 606-707, 776-856` — `PluginConfig` 表、`plugin_config`、`build_plugin`、`write_signed_release`
- `Cargo.toml:39-40, 95, 151` — workspace members / protocol 依赖 / reqwest
- `plugins/tiangong-plugin-volcengine/` — 官方 Rust sidecar 样板：`sidecar/src/main.rs`、`service.rs:41-100`、`record_session.rs:1-120`、`playback.rs:1-120`、`speech.rs:22-23,602-606`、`app/*.html`、`plugin.json`
- `crates/plugin/tiangong-plugin-sidecar/src/server.rs:291` — `emit_notification`
- `crates/plugin/tiangong-plugin-runtime/src/host_policy/table.rs:92-106`、`crates/sandbox/tiangong-sandbox/src/sandbox/seatbelt.rs:238-280` — 麦克风 / CoreAudio 规则
- `frontend/src/components/GlobalStatusPluginHost.tsx` — `global.status-item` 渲染

tensa（`~/Documents/ai/tensa`，`master@67d50c2`）：

- `crates/server/src/realtime.rs:1056-1125` — `WS /v1/atd/session`（`AtdWsChunkMsg`、`handle_atd_ws`）
- `models/fish-realtime/crates/atd/src/session.rs:29-56` — `ChunkResult`
- `models/fish-realtime/crates/atd/src/decode_chain.rs:26-44` — `TurnToken` 8 类
- `crates/server/src/tts.rs:396-470, 800-840` — `SpeechRequest`、`stream:true` → `audio/pcm; rate=…`
- `crates/server/src/asr.rs:502-600` — `/v1/audio/transcriptions` multipart
- `crates/server/src/routes.rs:121-151` — `/health`

---

## 附录 A：真实 `ChunkResult` 样例（`/tmp/rt_test/atd_test2.log`）

```
[0.9s] chunk=2  t=0.96s  raw=BgSpeak   agg=BgSpeak   dec=BgSpeak   step_ms=83.6 probs=[0.00,1.00,0.00,0.00,0.00,0.00,0.00,0.00]
[1.0s] chunk=4  t=1.60s  raw=EvTaken   agg=EvTaken   dec=EvTaken   step_ms=83.8 probs=[0.00,0.15,0.00,0.78,0.00,0.07,0.00,0.00]
[2.0s] chunk=15 t=5.12s  raw=EvEager   agg=EvEager   dec=EvEager   step_ms=83.5 probs=[0.01,0.03,0.00,0.00,0.00,0.96,0.00,0.00]
[2.1s] chunk=17 t=5.76s  raw=EvTurnEnd agg=EvTurnEnd dec=EvTurnEnd step_ms=83.8 probs=[0.02,0.00,0.00,0.00,0.00,0.00,0.00,0.97]
[3.1s] chunk=28 t=9.28s  raw=EvResumed agg=EvResumed dec=BgSpeak   step_ms=84.0 probs=[0.00,0.21,0.00,0.00,0.00,0.00,0.74,0.04]
```

（`probs` 顺序 = `BgSilent, BgSpeak, BgThirdParty, EvTaken, EvBackchannel, EvEager, EvResumed, EvTurnEnd`）


---

# 第二部分：v3 —— 繁星（Stars）左栏 Bot 入口 + 独立 Bot 工作区

## 19. 繁星特性盘点：哪些用在 Bot 上

| 繁星能力 | 用在哪 | 依据 |
| --- | --- | --- |
| `<star-anchor name>` 语义锚点 + `<meta name="stars-ui" data-stars-anchor=…>` | 左栏 Bot 入口（`sidebar.nav`）、Bot 工作区（`bot.view`） | `packages/stars/src/element/star-anchor.ts:733`（`engine.registerAnchor`）；`StarsSlotView.tsx:153` `buildStarsMountSpec` |
| `data-stars-op`（insert / replace / layer）、`data-stars-position`、`data-stars-inline`、`data-stars-auto-size`、`data-stars-title` | 侧栏条目 insert+append+inline；工作区 insert+append+auto-size none | `StarsSlotView.tsx:52-130`（meta 解析）、`:153-242` |
| 根部无埋点入口：`slot: global.command` + 外部 anchor → `TiangongStarsRoot` 统一 `runtime.mount()` 投射 | 两个贡献都写 `slot: "global.command"`（**只是载体**，位置由 anchor 决定，同 `interaction` 挂 `workbench.body`） | `TiangongStarsRoot.tsx:20,97-165`；`StarsSlotView.tsx:124` `hasExternalStarsTarget` |
| `window.stars.call(method, payload)` | 调 `sidecar.*` ops | `packages/stars/src/sandbox/csp.ts:330-390`（guest API） |
| `window.stars.on(channel, cb)` | 订 `sidecar.event`、`state.workbench` | `src/core/engine.ts:1032-1075` `subscribeBridge`（state.* 走 `subscribeState`） |
| `window.stars.execute('host.*')`（CommandBus） | 侧栏按钮 → 新增宿主命令 `host.bot.toggle` | `src/core/command-bus.ts:27,93`；天工 `tiangongStars.ts:275` `registerCommands` |
| `state.workbench`（StateHub 公开投影，**不需要** `capabilities.events` 声明） | 订阅 `botOpen` 显示激活态 | `tiangongHostState.ts:8-42,95`（PUBLIC_DOMAINS 免 IPC 鉴权） |
| `window.stars.getContext()` / `onContextChange(cb)` | 侧栏/工作区拿 workspace 上下文 | csp.ts guest API |

**不要用（已核对）**：

- `workbench.sidebar` 别名 → `[data-sidebar="sidebar"]`：该元素只在 `ui/sidebar.tsx:263` 的 `Sidebar` 组件里出现，而**这个组件没人使用**（`AppSidebar` 直接返回 `<aside>`）→ 死锚，必须新增真实 `<star-anchor name="sidebar.nav">`。
- `sidebar.nav-item` / `sidebar.panel` / `sidebar.bottom` 槽位：只在 `contract/slots.rs:135-155` 与前端 Slot 类型表里声明，**前端没有任何宿主组件读取**（`useSlotContributions` 的调用点没有 sidebar.*）→ v3 不走 Slot 路线。
- 跨贡献 EventBus（`window.stars.emit('<pluginId>.x')` + `window.stars.on('<pluginId>.x')`）：`subscribeBridge` 对非 state 通道会交 `bridgeAdapter.subscribe` → 宿主 `bridge_subscribe` 只放行 `state./session./tool./lifecycle./config./sidecar./plugins./webview.` 前缀（`bridge/mod.rs:82-95`），`<pluginId>.*` 会被拒 → **跨视图状态统一经 sidecar**（`emit_notification` → `sidecar.event`）与 `state.workbench`。

## 20. 宿主侧改动（tiangong repo，6 处小改）

| # | 文件 | 改动 |
| --- | --- | --- |
| 1 | `frontend/src/components/AppSidebar.tsx`（`content` 顶部操作块，第 395 行起） | 「新对话」操作块之后加 `<div className="px-2 pb-1 shrink-0"><star-anchor name="sidebar.nav" /></div>`。`star-anchor` JSX 类型已在 `TiangongStarsRoot.tsx:26-33` 全局声明 |
| 2 | `frontend/src/store/useStore.ts` | 加 `botOpen: boolean`（默认 false）+ `setBotOpen(v)` / `toggleBotOpen()` |
| 3 | `frontend/src/pages/MainApp.tsx`（`<main className="flex flex-1 flex-col min-w-0 bg-background">`，第 828 行） | ① 聊天区外层加 `botOpen ? 'hidden' : ''`（**CSS 隐藏而不是卸载**：保留草稿 / 滚动位置 / `session.stream.text` 订阅）；② 同 `<main>` 内加 `<div className={botOpen ? 'flex flex-1 min-h-0 flex-col' : 'hidden'}><star-anchor name="bot.view" style={{ display: 'flex', flexDirection: 'column', flex: '1 1 0', minHeight: 0 }} /></div>` |
| 4 | `frontend/src/plugin-host/tiangongStars.ts`（`registerCommands`，第 275 行起） | 注册宿主命令 `host.bot.toggle`（toggle 并返回 `{botOpen}`）、`host.bot.open`、`host.bot.close`（可选 `host.bot.state`）。仿 `host.composer.setBlocked` 的写法用 `useStore.getState()` |
| 5 | `frontend/src/plugin-host/tiangongHostState.ts`（`state.workbench` 域，31-42 行） | `getSnapshot` 加 `botOpen: useStore.getState().botOpen`；`subscribe` 条件加 `s.botOpen !== prev.botOpen` |
| 6 | （清理）`tiangongStars.ts:32-43` `TIANGONG_TARGET_ALIASES` | 删掉死的 `'workbench.sidebar'`（或改指向新锚点——非必需：`dom-targets.ts:353` `collectSelectorMounts` 只在没有 live anchor 时才用 alias） |

约束：

- 不碰权限模型、不新增 Slot、不加依赖。改完必须 `cd frontend && yarn build && yarn test`。
- 隐藏聊天区用 CSS `hidden`，不要条件渲染（会丢 `MessageInput` 草稿与 `MessageList` 订阅）。
- 宿主命令经 CommandBus 执行，guest 只能 `execute`；EventBus 有 `<ownerId>.*` 前缀校验，插件不能伪造 `state.*` 事件。
- `botOpen` 只是 UI 状态；语音起停由 `sidecar.bot.start/stop` 负责。

## 21. plugin.json（v3）——`ui.contributions` 取代 §9 的 v2 版

```json
{
  "schema_version": 2,
  "id": "tensa-voice",
  "name": "Tensa Voice",
  "description": "tensa 本地实时语音：繁星左栏 Bot（独立语音 Bot，本地 ATD/Thinker/TTS）",
  "version": "0.1.0",
  "entrypoints": ["desktop"],
  "permissions": ["bridge.call", "sidecar.invoke"],
  "capabilities": { "events": ["sidecar.*"] },
  "ui": {
    "sandbox": "shadow",
    "contributions": [
      {
        "slot": "global.command",
        "id": "bot-sidebar",
        "title": "Bot",
        "description": "左侧栏 Bot 入口（显示语音 Bot 状态）",
        "icon": "bot",
        "entry": "app/bot-sidebar.html",
        "context": ["workspace"]
      },
      {
        "slot": "global.command",
        "id": "bot-view",
        "title": "Tensa Bot 工作区",
        "description": "独立语音 Bot 工作区",
        "icon": "audio-lines",
        "entry": "app/bot-view.html",
        "context": ["workspace"]
      },
      {
        "slot": "settings.plugin-page",
        "id": "voice-settings",
        "title": "Tensa 语音",
        "description": "tensa 地址、Bot 大脑、音色与行为配置",
        "icon": "settings",
        "entry": "app/voice-settings.html",
        "sandbox": "iframe"
      }
    ]
  },
  "sidecar": {
    "binary": "tiangong-tensa-voice-sidecar",
    "transport_protocol": "0.1.0",
    "business_protocol": 1,
    "startup_timeout_ms": 15000,
    "request_timeout_ms": 30000,
    "lifecycle": "resident"
  },
  "resources": ["assets"]
}
```

- 与 v2 差异：去掉 `session.write` / `session.*` 事件 / `lifecycle`（默认独立 Bot，不碰会话）；若同时开「会话语音模式」再把这些加回来。
- 两个 `global.command` 贡献的 HTML 必须带外部 anchor（`TiangongStarsRoot.syncGlobalStarsPlugins` 只接 `hasExternalStarsTarget`，`StarsSlotView.tsx:124`）：

`app/bot-sidebar.html`
```html
<meta name="stars-ui" content="1"
      data-stars-anchor="sidebar.nav"
      data-stars-op="insert" data-stars-position="append"
      data-stars-inline="true" data-stars-title="Tensa Bot">
```

`app/bot-view.html`
```html
<meta name="stars-ui" content="1"
      data-stars-anchor="bot.view"
      data-stars-op="insert" data-stars-position="append"
      data-stars-auto-size="none" data-stars-title="Tensa Bot">
```

- 两条目由 `TiangongStarsRoot` 一次性 `runtime.mount(spec)`。`bot.view` 锚点只在 `botOpen=true` 时进 DOM —— `star-anchor` 元素注册即拿 plan（`dom-targets.ts:353` live anchor 优先）；`botOpen=false` 期间该挂载处于「无目标」不渲染（不报错）。`dom-targets.ts:778` 的 MutationObserver 负责新锚点出现后重算（M1 验收覆盖）。

## 22. 独立 Bot 模式（`brain` 二选一 + 备选全托管；**不用 qwen**）

| 维度 | **Bot（独立，默认）** | 会话语音（v2，可选） |
| --- | --- | --- |
| 入口 | 左栏 Bot → 主区 Bot 工作区 | 会话内 extension.tab / status-item |
| 上下文 | sidecar 自己的 `bot/history.jsonl` | 天工当前会话 messages |
| 大脑 | tensa realtime Thinker（`brain=realtime-chat`） | 天工 Agent（`brain=tiangong-session`） |
| 生命周期 | 与 session 无关；切/新建会话不影响 Bot | 跟会话绑定 |

**Bot 数据流（`brain=realtime-chat`，默认）**

1. `botOpen=true` → `bot-view` 挂载 → `window.stars.call('sidecar.bot.start', {})`。
2. sidecar `bot.start`：起 capture + ATD WS（同 §4–§5）→ 状态机（轮次 / 打断都靠 ATD）。
3. `EvTurnEnd` → 取 `[speech_run_start_chunk, now)` 的 16k PCM（§5 回溯）→ 组 `messages`：
   `[{role:'system', content: 提示词}, ...history, {role:'user', content:[{type:'input_audio', input_audio:{data: <wav 或 pcm16 的 base64>, format:'wav'|'pcm16'}}]}]`
   → `POST /v1/realtime/chat`（`AudioChatRequest`；`enable_thinking:false`、`max_tokens: 512`）→ `AudioChatResponse.content`（文本）。
   - **不做 ASR**（Thinker 直接吃音频）；`cohere-transcribe-nano` 只有 `tiangong-session` 模式才需要。
4. `content` → `emit_notification('tensa-voice.bot.turn', {role:'assistant', text, done:true})` → 分句 → `/v1/audio/speech stream:true` → cpal 播放（同 v2 播放器 / `playing` 逻辑）。
5. history：每轮存 `{user_audio: bot/turns/<turn_id>.wav}` + `{assistant_text}`；下一轮重放最近 `bot_history_max_turns`（默认 4）轮（user 用 `input_audio` 重发、assistant 用文本；`AudioChatMessage` 支持 system/assistant/tool/user 文本）。不想重放音频就配 `bot_history_asr:true`（用 ASR 转文本后按纯文本重放，多一个 ASR 依赖）。
6. barge-in：同 §6（`generation++` → abort 在途 `/v1/realtime/chat` 与 TTS → `StreamPlayer::stop()` → `heard_text` 截断 → 已播部分标 `interrupted`）。
   - `/v1/realtime/chat` 是**整轮一次请求**（非流式）：被打断时请求还在途就直接 abort，本轮回复丢弃。
7. 关闭 Bot（侧栏再点 / 工作区 × / `host.bot.close`）→ `bot-view` 卸载前 `sidecar.bot.stop` → 停 capture/WS/播放；history 保留。

**`brain` 取值**

| brain | 路径 | 备注 |
| --- | --- | --- |
| `realtime-chat`（默认） | 该轮 16k PCM（wav base64）→ `POST /v1/realtime/chat`（Thinker）→ `content` → 分句 TTS | 不用 ASR、不用 qwen；非流式（一 turn 一请求）；Thinker 20.84G |
| `tiangong-session` | v2：ASR → `session.input.sendText` → `session.stream.text` → TTS | 用天工自己配置的模型；要 `session.write` + `session.*` 事件 |
| （备选，实验）`realtime-duplex` | `WS /v1/realtime` 全托管：送 24k PCM → tensa 内部 ATD→Thinker→TTS → `response.audio.delta` 24k PCM 播放；插件只显示 transcript、`response.cancel` 做 barge-in | 最省组件；与「不要全托管」的先前决定冲突 → 默认关，仅作对比实验 |

> 注：`tiangong-session` 在中枢模式下就是 `tiangong-central`（同一实现，按 `activeMode === 'tiangong-central'` 判定）；见 §34。

**prompt / 历史**
- 配置：`bot_system_prompt`（默认一段简短中文 system）、`bot_history_max_turns`（4）、`bot_history_asr`（false）、`bot_auto_start`。**没有** `bot_llm_model` / `/v1/models` chat 选择（不用通用 LLM）。
- 存储：`TIANGONG_PLUGIN_STORAGE_DATA_DIR/bot/history.jsonl` + `bot/turns/*.wav`；`bot.reset` 清空；`bot.history {limit}` 给 UI 渲染。

## 23. sidecar ops / 通知（v3 增量）

| op | 入参 | 返回 | 说明 |
| --- | --- | --- | --- |
| `bot.start` | `{}` | `{state}` | 起 Bot 语音会话（capture + ATD + 状态机） |
| `bot.stop` | `{}` | `{state}` | 停（history 保留） |
| `bot.status` | `{}` | `{state, brain}` | |
| `bot.reset` | `{}` | `{ok:true}` | 清空 history |
| `bot.history` | `{limit?}` | `{messages:[…]}` | |
| `bot.set_brain` | `{brain}` | `{config}` | |

| notify channel | payload | 说明 |
| --- | --- | --- |
| `tensa-voice.bot.turn` | `{role:'user'\|'assistant', text, done, interrupted?}` | bot-view 消息流（可增量 `done:false`） |
| 其余沿用 v2（`state` / `transcript` / `barge_in` / `timeline` / `error`） | | |

## 24. 侧栏入口 `app/bot-sidebar.html` UX

- 一行按钮（对齐「新对话」行高字号）：`🤖 Bot` + 状态点：灰=空闲 / 绿=监听 / 黄=思考 / 蓝=播报 / 紫=旁人在说。
- `onclick` → `window.stars.execute('host.bot.toggle')`。
- `window.stars.on('state.workbench')` → `botOpen` 高亮。
- `window.stars.on('sidecar.event')` → 状态点（`tensa-voice.state`）。
- 卸载 `registerCleanup`（`window.stars.on` 返回的退订）。
- shadow + inline（`data-stars-inline="true"`），写法比照 volcengine `app/auto-read.html`。

## 25. Bot 工作区 `app/bot-view.html` UX

- 顶栏：`Tensa Bot` + 状态徽标 + 「×」（`window.stars.execute('host.bot.close')`）+ 设置（`sidecar.get_config` 内联面板，或提示去设置页）。
- 主区：状态球（idle/listening/thinking/speaking）+ 「正在听…」 + 消息列表（`tensa-voice.bot.turn` 流式追加）+ 转写气泡。
- 底部：大按钮「开始对话 / 停止」（`sidecar.bot.start` / `sidecar.bot.stop`）。
- 卸载清理：`registerCleanup` → `sidecar.bot.stop`（可配 `bot_keep_alive`）。
- 尺寸：`html, body, #root { height: 100%; margin: 0 }`；根 `display:flex; flex-direction:column; flex:1; min-height:0`。

## 26. v3 风险 / 里程碑

| # | 风险 | 缓解 |
| --- | --- | --- |
| R12 | 宿主前端 6 处改动过 `yarn build` + vitest；`MainApp`/`AppSidebar` 是核心文件 | 只加锚点 / 隐藏类 / 状态 / 命令；`cd frontend && yarn build && yarn test`；不改既有逻辑 |
| R13 | `state.workbench` 加 `botOpen` 是公开投影 | 只加布尔，不泄露会话内容 |
| R14 | 独立 Bot 依赖 tensa `/v1/realtime/chat`（Thinker 20.84G 需加载） | `/health` 看 loadedModels；不可用切 `tiangong-session`；用完 `POST /v1/runtime/models/unload` |
| R15 | 内存：Thinker 20.84G + ATD 9.75G + TTS 3.2G（+ASR 0.9G） | `--memory-budget-gib 46`；Bot 停用后可卸载 Thinker（keep_alive） |
| R16 | 侧栏与 bot-view 状态不一致 | 单一真值在 sidecar（`tensa-voice.state` 通知）；`state.workbench.botOpen` 只管「是否打开」 |
| R17 | `botOpen=false` 时 `<star-anchor name="bot.view">` 不在 DOM | `dom-targets.ts:778` MutationObserver 在新锚点出现后重算；M1 验收覆盖 |

**里程碑（v3 增量）**

- M0+：宿主 6 处小改 + `cd frontend && yarn build && yarn test` 过；启动后 `sidebar.nav` 锚点存在；`window.stars.execute('host.bot.toggle')` 能切 `botOpen`。
- M1+：`bot.start/stop/status` + bot-view 挂载/卸载闭环（先不接 Thinker，只显示状态）。
- M2+：`realtime-chat`（该轮 wav → `/v1/realtime/chat` → 分句 → TTS → 播放）+ `bot.turn` 通知 + history 落盘。
- M3+：Bot barge-in；`bot.reset`；`tensa-thinker` 可选。
- 验收：左栏点 Bot → 主区切到 Bot（原会话聊天/草稿不动）→ 说「你好」→ 出现用户文本 + 流式回复 + 听到播报 → × 关闭回原会话草稿仍在。

## 27. 源码依据（v3 追加）

天工（`~/Documents/silent/tiangong`）：

- `frontend/src/plugin-host/tiangongStars.ts:32-43`（`TIANGONG_TARGET_ALIASES`，含死的 `workbench.sidebar`）、`:275`（`registerCommands`）
- `frontend/src/plugin-host/TiangongStarsRoot.tsx:20,97-165` — `global.command` 无埋点入口 / `syncGlobalStarsPlugins`
- `frontend/src/plugin-host/StarsSlotView.tsx:52-130,124,153-242` — stars-ui meta 解析、`hasExternalStarsTarget`、`buildStarsMountSpec`
- `frontend/src/plugin-host/tiangongHostState.ts:8-42,95` — PUBLIC_DOMAINS、`state.workbench` 快照
- `frontend/src/components/AppSidebar.tsx:395` — 侧栏顶部操作块（锚点插入点）
- `frontend/src/pages/MainApp.tsx:828` — `<main>` 区域
- `frontend/src/components/ui/sidebar.tsx:263` — 唯一 `data-sidebar="sidebar"`（`Sidebar` 组件未被使用 → 死锚）
- `crates/plugin/tiangong-plugin-runtime/src/contract/slots.rs:135-155` — `sidebar.*` 槽位仅协议声明
- `crates/plugin/tiangong-plugin-runtime/src/bridge/mod.rs:82-95,672-700` — 事件命名空间白名单
- `packages/stars/src/core/dom-targets.ts:353-420,778` — live anchor 优先 / MutationObserver
- `packages/stars/src/core/engine.ts:1017-1026,1032-1075` — `events.emit` / `subscribeBridge`
- `packages/stars/src/core/event-bus.ts` — `<ownerId>.*` 前缀校验
- `packages/stars/src/core/command-bus.ts:27,93` — `registerHost` / `execute`
- `packages/stars/src/sandbox/csp.ts:330-390` — `window.stars` guest API

tensa（`~/Documents/ai/tensa`）：

- `crates/server/src/realtime.rs:770-793,912-1000` — `/v1/realtime/chat`：`AudioChatRequest`/`AudioChatMessage`（`content` 可为 `input_audio{data,format}` + `text`）、`AudioChatResponse{content,reasoning_content,tool_calls}`
- `crates/server/src/realtime.rs:770-793` — `/v1/realtime/chat` 的 `AudioChatRequest` / `AudioChatResponse`


---

# 第三部分：v4 —— 与「天工·中枢」合流（评估 + 设计；**不用 qwen，只用 realtime 栈**）

## 28. 结论速览

| 问题 | 结论 |
| --- | --- |
| Bot 能否替代中枢模式？ | **能替代「交互面」（入口 + 对话 UI + 语音），不能替代「控制面」**。中枢内核（CentralPlugin 人设 + 工具白名单、central-host 调度/事件/报告/授权、central-state、固定 `central-hub` 的独立 Core、ModeCoordinator）留在宿主，不重写 |
| 中枢模式能否改成插件？ | **UI/入口层可以、建议做**（§31–§32）；**控制面内核不建议插件化**（插件拿不到「创建/驱动 Core 会话」「派发 worker」的宿主能力，§30） |
| 「天工·中枢」更名？ | 顶栏标题已经在用 `天工·中枢`（`StatusPanel.tsx:175`）；其余「中枢模式」字面量统一走 display name 取值 |
| 任意重命名？ | 加 `modeDisplayName`（默认 `天工·中枢`）；UI 全量引用该值；内部 id（`central-hub`、`[系统中枢]`、crate 名）**不改** |
| 大脑（LLM）？ | **不用 qwen**。独立 Bot 的默认大脑 = **tensa realtime Thinker**（`/v1/realtime/chat`，audio → text）；可选 `tiangong-session`（天工自己的模型）；**没有 `/v1/chat/completions`** |

**关键发现（已核对源码）**：中枢模式时 `activeSessionId === 'central-hub'`（`frontend/src/features/central/lib/centralConversation.ts`），中枢 Core 的流事件走同一个 `start_stream_consumer` → `emit_session_stream_event` → `forward_session_event_to_plugins`（`src-tauri/src/commands.rs:1019-1021,1028-1075`）→ **插件 UI 订 `session.stream.text` 也能收到中枢回复**；`CentralModeView` 复用 `LazyMessageInput` → `session.input.sendText` 在中央模式同样落到 `central-hub`。
→ 「语音说 → 中枢答 → 播报」可以直接复用 v2 的会话语音链路，**不需要另建一个聊天模型**。

## 29. 中枢现状盘点（为什么不能简单替掉）

| 层 | 内容 | 位置 |
| --- | --- | --- |
| 控制面插件 | `CentralPlugin: tiangong_core::core::Plugin`：人设（`你是天工中枢…`，`persona.rs:17`）+ 工具白名单（dispatch_work / control / work / goal / get_context / inspect_context / list_models / search_history …） | `crates/central/central-plugin` |
| 调度宿主 | dispatch / execution_router / authorization / events / reports / recovery / activity / work_view / mode_coordinator / mode_commands / core_lifecycle | `crates/central/central-host/src/host/` |
| 状态 | goals / work items / events / reports / 已确认工作区 | `crates/central/central-state` |
| 领域类型 | WorkStatus / 事件 / 报告 | `crates/central/tiangong-central` |
| Core | `ensure_central_core`：app 直接持有（不经 CoreManager），固定 session `central-hub`（`crates/tiangong-types/src/central_session.rs:16`），单独存储 `{storage_root}/central/sessions/` | `src-tauri/src/app.rs`、`src-tauri/src/commands.rs:1010-1021` |
| 模式 | `ModeCoordinator`（Normal ↔ CentralActive、普通上下文快照归还、偏好 `central/mode-preference.json`）；8 个 Tauri command（`frontend/src/features/central/api.ts`） | `crates/central/central-host/src/host/mode_*.rs`（298 行） |
| 前端 | `centralMode` store、`CentralModeView`、`CentralWorkStatusBar`、`CentralCardsBar`、`CentralWorkDrawer`、`CentralTransition`、greeting、`Cmd/Ctrl+Shift+J`、顶栏「天工·中枢」 | `frontend/src/features/central/` |

规模：`crates/central` 非测试 ~8.6k 行 Rust；`frontend/src/features/central` 非测试 ~2.7k 行 TS/TSX。

**若用「tensa realtime Thinker 聊天的 Bot」直接替掉它，会丢**：

- `dispatch_work` 派发后台工作会话（CoreManager 创建 / 驱动 / steer 复用 worker session）与 `control / work / goal`；
- work 状态机（queued/running/waiting_user/report_queued/completed/failed/interrupted…）、事件日志、汇总报告；
- Workspace 授权票据（`central_approve_workspace` 绑定任务指纹）与决定卡片（`central_resolve_decision`）；
- `ModeCoordinator` 的普通上下文快照 / 偏好持久化；
- 激活问候、中枢模型兜底/接力、跨重启恢复；
- 与普通会话共享的 MessageList / MessageInput / 交互插件等 UI 能力。

## 30. 三种「替代」的取舍

| 方案 | 做什么 | 代价 | 结论 |
| --- | --- | --- | --- |
| A. 内核也换掉（Bot 全面替代中枢） | 删/废弃 central-*，Bot（tensa Thinker）当新中枢 | 重造 §29 的 8.6k 行；插件拿不到「创建/驱动 Core 会话」「派发 worker」的宿主能力（bridge 没有对应 API）；授权/事件/报告是宿主特权；Thinker 也没有工具运行器 | ❌ 不建议 |
| B. UI 插件化（推荐） | 中枢控制面不动；把「中枢模式」的入口 / 窗口 / 名字做成官方插件（Stars）； | host 泛化 mode（小）+ 插件 UI（分批） | ✅ 推荐 |
| C. 语音合流 | 「天工·中枢」= 中枢内核 + tensa 语音管线（v2 会话语音的 `sendText` / `session.stream.text`） | 复用 v2，几乎零新增 | ✅ 先做 |

## 31. 「模式」做成宿主通用设施（代替 `centralMode: boolean`）

现状：`centralMode` 是 store 布尔 + `useCentralMode` 派生；`MainApp` 里 `centralActive ? <CentralModeView/> : <普通布局/>`；`StatusPanel` 有切换按钮与标题；`ModeCoordinator` 是宿主事实源；`central_mode_*` 等 8 个 command 只有 central 用。

泛化设计（小改）：

| 项 | 现状 | 改为 |
| --- | --- | --- |
| store | `centralMode: boolean`（+ `setCentralMode`） | `activeMode: string \| null`；保留 `centralMode = activeMode === 'tiangong-central'` 派生别名（减少 ripple） |
| 模式来源 | host 硬编码 | `MODE_REGISTRY`：当前只有 `tiangong-central`（host 常量）；后续可来自插件贡献 |
| 视图 | host 渲染 `<CentralModeView/>` | `<div className={activeMode ? 'flex flex-1 min-h-0 flex-col' : 'hidden'}><star-anchor name="app.mode" …/></div>`（插件/宿主都能挂）；普通布局 `hidden` 不卸载 |
| 宿主命令 | 无（按钮 + 快捷键） | `host.mode.enter({id}) / exit() / toggle({id}) / state()`（`tiangongStars.ts` `registerCommands`） |
| 状态投影 | `state.workbench = {centralMode, theme}` | `{activeMode, botOpen, theme}`（`tiangongHostState.ts`） |
| 宿主协调 | `ModeCoordinator`（只认 central） | 原样保留（只对 `tiangong-central` 生效：快照/偏好）；其他 mode 走前端 store |
| 快捷键 | `Cmd/Ctrl+Shift+J` | 不变 |
| 标题 | `StatusPanel.tsx:175` 硬编码「天工·中枢」 | 取 `modeDisplayName('tiangong-central')` |

## 32. 「天工·中枢」插件方案（分阶段）

**C1（小，可立刻做）**：宿主泛化 mode（§31）+ 左栏入口插件化。
- `tensa-voice` 插件（或新官方插件 `tiangong-plugin-central`）新增贡献：
  - `sidebar.nav` 项：✦ 图标 + `modeDisplayName('tiangong-central')`（默认「天工·中枢」）；点击 `window.stars.execute('host.mode.toggle', 'tiangong-central')`。
  - `app.mode` 全屏视图：初期先不搬（`CentralModeView` 继续由 host 渲染）→ 插件只做入口与名字：「入口是插件、内容是 host」。

**C2（中）**：把中枢对话 UI 搬进插件（`app.mode` 的 Stars 视图）。
- 需要把 `frontend/src/features/central/api.ts` 的 8 个 command 暴露成 bridge 命名空间 `central.*`（native service，参照 `terminal.*` / `webview.*` 的接缝）；还要会话消息读写（`load_session_messages` / 发送）也要桥接。最大工作量是纯 UI 重写（2.7k 行 React → 手写 HTML）。
- 取舍：先只搬「工作状态条 + 卡片 + 抽屉 + 标题」这些小件（挂在 `app.mode` 内的锚点上），对话主体继续用 host 组件。**不推荐一步到位重写**。

**C3（大，不建议）**：把 control plane（CentralPlugin + central-host）改成 manifest sidecar 插件。需要宿主新开「插件创建/驱动 Core 会话」「插件派发 worker」「授权票据」等特权 API，签名/权限模型要重新设计 → 收益不抵成本，保持 host 内建。

## 33. 重命名（默认「天工·中枢」+ 任意自定义）

- 默认 display name：`天工·中枢`（`StatusPanel` 已在用）。
- 配置：`modeDisplayName`（JSON 映射 `{ "tiangong-central": "天工·中枢" }`，可编辑成任意名字如「我的 Jarvis」）；放插件设置页（`app/voice-settings.html`）或 host 设置。
- 取值函数：`getModeDisplayName(id)`；改 5 处面向用户的字面量（`StatusPanel.tsx:175` 标题、tooltip「进入中枢模式」/「退出中枢模式」、`CentralModeView` 问候语「你好，我是天工中枢」、工作抽屉文案）→ **只改显示，不改行为**。
- **不要改**：`central-hub`（session id，改了丢历史）、`[系统中枢]` 等系统注入前缀（`authorization.rs:79`、`dispatch.rs`、`recovery.rs`、`reports.rs`、`core_lifecycle.rs`）、crate/模块命名、persona 提示词里的「天工中枢」（模型身份；可另加「称呼」变量，可选）。
- 「任意重命名的模式」落地：`MODE_REGISTRY` 每个 mode 带 `{id, defaultName, icon, order}`；用户覆盖存 `modeDisplayName` 映射；`host.mode.*` 命令与 `state.workbench.activeMode` 只认 `id`，不认名字。

## 34. 语音接进中枢（v3 Bot → v4 合流）

- 在 `tiangong-central` 模式下：`activeSessionId = 'central-hub'` → 插件的 `session.input.sendText`（v2 链路）直接进中枢对话；`session.stream.text` 能收到中枢回复（`forward_session_event_to_plugins` 不按 session 过滤）。
- 所以 `brain` 增加 `tiangong-central`（≈ v2 的 `tiangong-session`，但明确当前是中枢会话）；**在中央模式里，Bot 的语音管线 = 天工·中枢 的语音输入输出**。
- v3 的「独立对话（`brain=realtime-chat`，tensa Thinker）」=「天工·中枢」之外的本地语音对话面（不依赖天工模型）；不会用 qwen。
- 权限回收：用中枢模式语音时插件要 `session.write` + `capabilities.events: ["session.*"]`（v2 已有）。

## 35. 风险 / 里程碑增量（v4）

| # | 风险 | 缓解 |
| --- | --- | --- |
| R18 | 泛化 `centralMode` → `activeMode` 触及 `MainApp`/`StatusPanel`/`useCentralMode`/`useStore` 多处与大量测试 | 保留 `centralMode` 派生别名先跑通；只加不减；`yarn build && yarn test` |
| R19 | 中枢 UI 搬到 Stars 需要新桥接（`central.*` + 会话消息读写） | 分阶段（§32 C1 只做入口） |
| R20 | 重命名可能漏改 / 误改内部 id | 只替换面向用户的 5 处字面量；`central-hub` / `[系统中枢]` 加测试锁 |
| R21 | 语音在中央模式下与 `request_user` 交互冲突 | barge-in 只停 TTS 不取消 central turn；交互插件优先（`host.composer.setBlocked` 等已有机制） |
| R22 | 独立 Bot（Thinker）非流式：整轮回复要等 `/v1/realtime/chat` 返回后才能开播（首字延迟 = 整轮生成） | 先把 TTS 分句流式；后续如要更低延迟，可评估 `realtime-duplex`（TTS 流式）或 `tiangong-session`（天工流式） |

**里程碑（v4 增量）**

- V4-1：`activeMode` 泛化 + `host.mode.*` 命令 + `state.workbench.activeMode` + display name（默认「天工·中枢」）。
- V4-2：`tensa-voice` 插件加 `sidebar.nav` 的「天工·中枢」入口（`host.mode.toggle`），StatusPanel 的按钮/标题改走 display name。
- V4-3：中央模式语音：`brain=tiangong-central`（`sendText` + `session.stream.text`）→ 说 → 中枢回 → 播报。
- V4-4（可选）：`central.*` bridge + 把工作状态条 / 卡片搬成 Stars 小件。
- 验收：左栏点「天工·中枢」→ 进入中央模式（会话列表隐藏，`CentralModeView` 显示）→ 说「帮我看看昨天的构建失败」→ 中枢派发/回复 → 听到播报；把名字改为「Jarvis」→ 左栏与顶栏都显示 Jarvis，功能不变。

## 36. 源码依据（v4 追加）

天工（`~/Documents/silent/tiangong`）：

- `crates/central/central-plugin/src/persona.rs:17` — 「你是天工中枢——…」
- `crates/central/central-host/src/host/mode_coordinator.rs:1-80` — ModeCoordinator（Normal ↔ CentralActive、快照、偏好）
- `crates/central/central-host/src/host/mode_commands.rs` — `central_mode_enter/exit/state`
- `crates/central/central-host/src/host/{dispatch,execution_router,authorization,events,reports,recovery}.rs` — 控制面
- `crates/tiangong-types/src/central_session.rs:16` — `CENTRAL_SESSION_ID = "central-hub"`
- `src-tauri/src/commands.rs:1010-1021` — `central_activation_greeting` → `start_stream_consumer(app, CENTRAL_SESSION_ID…)`
- `src-tauri/src/commands.rs:1028-1075` — `emit_session_stream_event` / `forward_session_event_to_plugins`（不按 session 过滤）
- `frontend/src/features/central/api.ts` — 8 个 Tauri command
- `frontend/src/features/central/hooks/useCentralMode.ts`、`lib/centralModePreference.ts` — 模式开关 / 偏好 / 快捷键
- `frontend/src/features/central/lib/centralConversation.ts` — `ensureCentralConversation`（`activeSessionId = central-hub`）
- `frontend/src/features/central/components/CentralModeView.tsx` — 复用 `LazyMessageList` / `LazyMessageInput`
- `frontend/src/components/StatusPanel.tsx:140-250` — 「天工·中枢」标题 + 切换按钮 + 快捷键提示
- `frontend/src/pages/MainApp.tsx:820-835` — `centralActive ? <CentralModeView/> : …`
- 规模：`crates/central` 非测试 ~8.6k 行；`frontend/src/features/central` 非测试 ~2.7k 行

tensa（`~/Documents/ai/tensa`）：

- `crates/server/src/realtime.rs:770-793,912-1000` — `/v1/realtime/chat`（`AudioChatRequest` / `AudioChatResponse` / `input_audio.data,format` 解析）
- `crates/server/src/realtime.rs:1056-1125` — `WS /v1/atd/session`
- （参考）`WS /v1/realtime` 全托管协议：之前实测的 `/tmp/rt_test/realtime_client.mjs`；`response.audio.delta` 24k PCM、`response.cancel`、transcript 事件

（v4 到此）

---

## 37. 重量与内存档位（v4.2：**实测** 内存占用）

- **插件本体很轻**：Rust sidecar 二进制（几 MB）+ 3 个自包含 HTML（几十 KB）；进程常驻内存几十 MB。**插件不加载任何模型**。
- 「重」的部分全在 `tensa serve` 的模型；以下是**真机实测**（2026-12-19，Apple M2 Max 64GB，tensa 0.1.0 metal3，`--memory-budget-gib 46`；`GET /v1/runtime/models` 的 `allocatedBytes` / `GET /v1/runtime/status` 的 `trackedModelBytes`）：

| 模型 | `allocatedBytes` 实测 | ≈GiB | 载入耗时 | 预估 `estimatedBytes` |
| --- | --- | --- | --- | --- |
| `fish-realtime1-mini-atd` | 9,729,027,328 | **9.06** | 秒级 | 10.0 GiB |
| `fish-realtime1-mini-thinker` | 20,833,523,584 | **19.40** | ~10.2 s | 21.0 GiB |
| `voxcpm2-8bit` | 3,284,644,368 | **3.06** | ~1.45 s | 1.37 GiB（实测高于预估） |
| 三个同时驻留 | trackedModelBytes 33,847,195,280；deviceAllocatedBytes 33,849,753,600 | **31.52** | — | — |
| `unload all` 之后 | trackedModelBytes 0；deviceAllocatedBytes 1,703,936（1.6 MiB 基线） | 0 | — | — |

- `cohere-transcribe-nano`：本次 serve 没注册（未传 `--asr-model-dir`）；tensa README 表：`1.17–1.57 GiB -> 0.00 GiB`。
- 预算：`memoryBudgetBytes = 49,392,123,904`（46 GiB，来自 `--memory-budget-gib 46`）；`recommendedMaxWorkingSetBytes = 55,662,788,608`（51.84 GiB）。
- tensa README 的说明（已对上）：启动 **0.00 GiB**、按需加载（first request）、默认 `keep-alive` TTL **300 s**（descriptor `defaultKeepAliveS: 300`）、LRU 预算淘汰、`tensa unload --all` 回收回 **0.00 GiB**（上面实测 tracked→0）。
- README 的其它参考值：`Qwen4-35B-A3B` 驻留 `31.9–32.9 GiB`；`VoxCPM2-8bit` `3.06–3.57 GiB`；`Cohere nano` `1.17–1.57 GiB`。→ 若装 qwen4：31.52 + ~32 ≈ 63.5 GiB > 46 GiB 预算，会触发 LRU 淘汰 → **不用 qwen 是对的**。

**档位（用实测值重算）**

| 档 | 组成 | 常驻（实测口径） |
| --- | --- | --- |
| **轻量档（建议默认）** | ATD 9.06 + Cohere nano ~1.4 + TTS 3.06 | ≈ **13.5 GiB** → 语音只做「天工·中枢 / 当前会话」的耳和嘴（`brain=tiangong-session` / `tiangong-central`，LLM 用天工自己配的） |
| 完整档 | 轻量档 + Thinker 19.40 | ≈ **32.9 GiB** → 才多出「独立 Bot（`brain=realtime-chat`，本地语音对话，不依赖天工模型）」 |
| 不用 ATD（本地 VAD，Silero ~2 MB） | VAD + ASR + TTS | ≈ **4.5 GiB**，但丢掉 third-party / backchannel / eager / barge-in 语义 → 不建议 |

- 余量：46 − 32.9 ≈ **13 GiB**（Metal 临时缓冲 / 并发用），够但不算宽裕；只开轻量档余量 ~32.5 GiB，很宽。
- 减重手段：懒加载 + 空闲卸载（`--keep-alive-s` 默认 300 s；`POST /v1/runtime/models/unload`）；Bot 关闭时主动 unload（ATD/Thinker）；`--memory-budget-gib` 限上限；TTS 可换 `voxcpm-4bit`。
- **决定（v4.2）**：默认 **轻量档**（不装 Thinker）；「独立 Bot（Thinker）」设置里按需开，开启前提示 +19.4 GiB 并懒加载；空闲 300 s 自动卸载（tensa TTL），实现「用完就还」。
- **v4.3 更新**：13.5 GiB 的「轻量档」对低内存机器还是重 → 见 §38，默认再降到 `lite` 引擎（Silero VAD + tensa cohere ASR + Piper，≈1.5 GB）；tensa 三件套降为高配档。


---

## 38. 2GB 轻量替代栈（v4.3，回应「没有 32G 显存跑不了」）

先说结论：**tensa 现有预设里没有能压到 2GB 的 ATD/TTS**——
`voxcpm-4bit` 实测 HF 文件 2.3 GB（model.safetensors 2297MB），`voxcpm-bf16` 5.0 GB，`voxcpm-8bit` 3.2 GB，`cohere-asr-full` 4.0 GB；ATD 只有 `fish-atd`（9.06 GiB）。→ **要 2GB 必须换栈**（用轻量 ONNX 模型 + macOS 系统语音）。

### 候选（HF 文件体量 = 磁盘 ≈ 加载后内存量级）

| 角色 | 候选 | 体量 | 备注 |
| --- | --- | --- | --- |
| **VAD**（替 ATD 9.06 GiB） | Silero VAD ONNX：fp32 2.24 MB / **int8 0.64 MB** | ✅ 几 MB | 32ms 帧语音概率；只分「有/无语音」，**没有** third-party / backchannel / eager 语义 |
| **ASR**（替 cohere 1.4 GiB） | tensa `cohere-transcribe-nano` | 1.4 GiB | 质量最好（README: 99–103× RT），tensa 已有 |
| | sherpa-onnx streaming zipformer 中英双语 2023-02-20（int8: encoder 182MB + decoder 13 + joiner 6.5） | **~0.2 GB** | 流式（边听边出字），CPU 实时 |
| | sherpa-onnx SenseVoice（int8） | **0.24 GB** | 离线、多语、带标点，快 |
| | whisper.cpp `ggml-small-q5_1` 190MB / `base` 148MB / `tiny` 78MB | 0.08–0.49 GB | 中英多语；CPU 偏慢（Metal 可加速，`whisper-rs`） |
| **TTS**（替 voxcpm 3.06 GiB） | macOS `say` / `AVSpeechSynthesizer`（Tingting 等） | **0** | 零模型；句级、非流式、仅 macOS |
| | Piper `zh_CN-huayan-medium` | **63 MB** | VITS ONNX，CPU 实时，带宽/音质一般 |
| | sherpa-onnx VITS zh（fanchen-C / vits-zh-ll） | ~121 MB | |
| | Kokoro-82M ONNX（q8f16 86MB / fp16 163MB；多语版 325MB+voices） | 0.09–0.33 GB | 音质较好 |
| **大脑** | 天工 Agent（`session.input.sendText` → `session.stream.text`） | **0** | 不再要 Thinker（19.4 GiB）；也可按 §22 的 `tiangong-central` |

### 组合

| 组合 | VAD | ASR | TTS | 合计 | 评价 |
| --- | --- | --- | --- | --- | --- |
| **A 极小** | Silero 0.64–2MB | whisper small-q5_1 190MB 或 sherpa zipformer ~200MB | Piper 63MB | **≈0.25–0.3 GB** | 最省；ASR/TTS 质量一般 |
| **B 推荐** | Silero 2MB | **tensa cohere nano 1.4 GiB** | Piper 63MB（或 `say` 0） | **≈1.5 GB** | ASR 用现有最好的；TTS 轻量 |
| **C 均衡** | Silero 2MB | SenseVoice int8 239MB | Kokoro q8 86MB | **≈0.33 GB** | 全小模型、离线、音质尚可 |
| （原）tensa 完整 | ATD 9.06 GiB | cohere 1.4 GiB | voxcpm 3.06 GiB | 13.5 GiB | 只在 32GB+ 机器做高配开关 |

### 取舍与缓解（丢掉 ATD 之后）

- **丢**：third-party（旁人）区分、backchannel（嗯/对）判定、eager（提前判结束）/resumed。
- **用 Silero VAD + 启发式顶上**：
  - turn end：静音持续 ~700ms（可配）→ `EvTurnEnd`；说话中 → 当作 `EvTaken`；
  - barge-in：播放中 VAD 连续 >150ms 且能量超阈值 → 立即停播（`StreamPlayer::stop()` + abort TTS）；
  - backchannel：播放中 <250ms 的短语音 → 忽略为附合（启发式）；空闲时的短语音按普通说话处理；
  - third-party：**无区分**（会当用户说）→ 需要时在设置里切回 `tensa` 高配（ATD）。
- **实现**：Rust sidecar 加 `ort`（ONNX Runtime，Silero/Piper/Kokoro 都是 ONNX）或 `sherpa-rs` / `whisper-rs`；VAD 用 int8 模型 0.64MB；TTS 用 Piper ONNX（`piper-rs` 或直接 ort 跑 VITS + 附带的 `.json` phonemize 规则）。
- **系统语音**：macOS `say -v Tingting`（写 AIFF → `afplay`）或 AVSpeechSynthesizer 零模型；跨平台用 Piper。

### 建议（v4.3）

- 插件加 `engine` 配置：`lite`（默认，§38 组合 B ≈1.5 GB）｜`tensa`（高配：ATD + VoxCPM2，13.5 GiB）｜`tensa+thinker`（完整，32.9 GiB）。
- 默认 **`lite` = Silero VAD + tensa cohere ASR（1.4 GiB）+ Piper zh_CN-huayan-medium（63 MB）**：**总 ≈1.5 GB，任何 16GB 机器都能跑**。
- 想再省 → 组合 A（whisper small-q5 / sherpa zipformer + Piper → ~0.3 GB），设置里选 `asr: sherpa|whisper`。
- 想更高质量 → 开 `tensa` 高配（+ATD 9.06、+VoxCPM 3.06）→ 需要 ≥32GB 机器。
- Thinker 彻底移除（不再做「独立 Bot 本地大脑」），所有对话都走天工 Agent。

---

## 39. 小模型「ATD 替代」：VAD + Pipecat Smart Turn v3（v4.4）

- 真·ATD 的量化不实用：社区量化版 `nocooo/realtime1-mini-atd-mlx-8bit` 5.09 GB、`abhinand/Fish-Realtime1-Mini-ATD-INT4-Sparse` 3.15 GB、`Jmica/Fish-Realtime1-Mini-ATD-GGUF-audiocpp` Q8 6.38 GB；tensa ATD loader 只认 bf16 原件（9.06 GiB）。→ 都到不了 2GB 级。
- **Pipecat Smart Turn v3.x**（BSD-2，8M params，Whisper Tiny encoder + 线性头）
  - HF `pipecat-ai/smart-turn-v3`：`smart-turn-v3.2-cpu.onnx` **8.7 MB**（int8）／`smart-turn-v3.2-gpu.onnx` 32.4 MB（fp32）；另有 v3.0/3.1/3.2 多版本
  - 23 语言含中文；输入 16k mono PCM，最长 8s（不足时**前面**补零）；输出「说完了没」的概率
  - 用法：Silero VAD 检测到静音时，把「本轮至今的音频」送 smart-turn → complete(>阈值) → turn end；否则继续等，下次静音再判
  - CPU 约 10 ms；与轻量 VAD 搭配使用（官方说明）
- 其它：`TEN-framework/TEN_Turn_Detection` 15.2 GB（不要）；Qwen3-0.6B / MobileLLM-140M turn-detection 微调（0.6–1.1 GB，英文为主，不划算）。
- VAD：Silero VAD int8 **0.64 MB**（fp32 2.24 MB）或 TEN-VAD ONNX **0.32 MB**。

**能力对照（ATD 8 类 → VAD + Smart Turn）**

| ATD token | lite 方案 |
| --- | --- |
| BgSilent | VAD 无语音 |
| BgSpeak | VAD 有语音 |
| EvTurnEnd | VAD 静音 → Smart Turn 判 complete → turn end |
| EvTaken | VAD 起说（首个语音帧） |
| EvResumed | Smart Turn 判 incomplete → 不结束（等价续说） |
| EvBackchannel | 播放中 <250ms 语音 → 忽略（启发式） |
| barge-in | 播放中 VAD 连续 ≥150ms 语音 → 停播（阈值可配） |
| BgThirdParty | ❌ 没有（要就切 tensa 高配 ATD） |
| EvEager | ❌ 没有（可选：静音 300ms 时先预取 ASR 近似） |

**2GB 预算（v4.4 默认 `lite`）**

| 组件 | 模型 | 大小 |
| --- | --- | --- |
| VAD | Silero VAD int8（0.64 MB）或 TEN-VAD 0.32 MB | ~1 MB |
| 端点判定 | Smart Turn v3.2 CPU ONNX | 8.7 MB |
| ASR | tensa cohere nano 1.4 GiB（或 sherpa/SenseVoice ~0.2 GB） | 0.2–1.4 GB |
| TTS | Piper zh_CN-huayan-medium | 63 MB |
| **合计** | | **≈1.5 GB（cohere 版）／≈0.3 GB（sherpa 版）** |

**落地**：sidecar 加 `vad` 模块（`ort` 跑 Silero/TEN-VAD + Smart Turn log-mel → ONNX）；turn 状态机沿用 §5（`engine=lite` 的本地逻辑继续产出 `EvTaken/EvTurnEnd/…` 同名事件，接口不变）。

**M0 验证**：用 `/tmp/rt_test` 的 `q1/q2/intr` 试：①静音 700ms 触发 smart-turn；②中文不完整句（「我想问一下那个……」）判 incomplete；③barge-in 延迟（VAD 150ms）。

---

## 40. BgThirdParty / EvEager 是不是只有 ATD 才有？（v4.5）

- **作为 token：是**。8 类（`BgSilent/BgSpeak/BgThirdParty/EvTaken/EvBackchannel/EvEager/EvResumed/EvTurnEnd`）是 Fish Realtime1-Mini ATD 自己的词表；其它模型不会输出同一套 token。
- **作为功能：可近似，代价不同**。

### BgThirdParty（旁人说话，用户静默时）

- ATD 是**免注册**的上下文判定（模型卡：`background_third_party` = bounded third-party or non-user sound，用户静默时）。
- 小模型替代：**声纹 + VAD** 自己拼——
  - `3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx` **28.3 MB**（中文，sherpa-onnx 可用）或 `wespeaker_zh_cnceleb_resnet34_LM.onnx` 26.5 MB；高精度 `3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx` 71.4 MB
  - 也有 `sherpa-onnx-pyannote-segmentation-3-0`（6 MB / int8 1.5 MB）做说话人分离
  - 流程：**在线自注册（不用单独采集）**——首段 ≥1.5s 的用户语音算 embedding 当初始声纹，之后每个 VAD 语音段比 cosine（详见 §41）
  - 局限：要一段参考语音（从对话里自动学）；短语音/电视声/音乐易误判；不是原生概率；旁人先说会学错（有重学入口）
- 不注册的近似：只能靠「用户静默时 VAD 有语音但 ASR 说得不像在对我说话」——不可靠，不采用。

### EvEager（提前判轮次结束）

- 不是模型能力而是**策略**：Smart Turn v3 给的是**概率** → 用**双阈值**实现 eager：
  - `0.5 ≤ p < 0.9` → 先预取 ASR（可选连 LLM 也预取），**先不播**（=eager）
  - `p ≥ 0.9` 或再次静音判定 → 正式 `EvTurnEnd`
  - 之后 VAD 又出声 → `EvResumed`（取消预取）
- 另有文本侧端点检测 `livekit/turn-detector`（`model_quantized.onnx` 165 MB / 全量 538 MB；吃转录文本）也可做 eager 判定。
- 学术上有 "eager end-of-turn prediction" 专门工作，但没有现成小模型现成可用。

| 能力 | ATD（9.06 GiB） | lite（VAD + Smart Turn ≈10 MB） | 需要加什么 |
| --- | --- | --- | --- |
| EvTaken / EvTurnEnd / EvResumed | 原生 | ✅ 等价 | — |
| EvBackchannel | 原生 | 启发式（播放中 <250ms 语音） | — |
| EvEager | 原生一类 | ≈ 概率 + 双阈值 + 取消 | 逻辑层 |
| BgThirdParty | 原生、免注册 | ❌ | 声纹模型 ~28 MB + 注册流程（近似） |
| BgSpeak / BgSilent | 原生 | ✅ VAD | — |

→ 如果**必须原样保留 BgThirdParty**（不注册也能区分旁人），只有 ATD（9.06 GiB）；能接受「声纹注册 + 近似」的话，lite 加 ~28 MB 也能做。EvEager 在 lite 里用 Smart Turn 概率即可近似。


---

## 41. BgThirdParty 声纹：从对话里在线自注册，不用单独采集（v4.6）

同意：**不需要专门录一段注册**。参考语音就来自用户自己的对话（`all_audio` 16k PCM / VAD 分段，已有，不新增采集）。

**流程**

1. 冷启动：`voiceprint` 为空或累计 <2s → 全部当用户（此时 lite 退化为「无 third-party 判定」，只有 VAD）。
2. 首段（≥1.5s）语音 → embedding（CAM++ zh-cn 28.3 MB ONNX，CPU 几十 ms，**不在关键路径上**，段结束后跑）→ `voiceprint = emb`。
3. 之后每个 VAD 段：cosine
   - ≥ 0.55–0.65 → 本人（`voiceprint = EMA(voiceprint, emb)`，适应麦克风/音量变化）
   - ≤ 0.40 → 第三方 → 忽略（不触发轮次；**在播不 barge-in**）
   - 中间 → 保守当本人（或等下一段再判）
4. 连续 N 段被判第三方 → 状态栏可提示「旁人在说话」；UI 给「重新学习声纹 / 清除声纹」入口。
5. 冷启动先验：用户点了开始（`bot.start`）之后的头几段语音默认当用户 → 降低「旁人先说」被误学的概率；被拒比例异常（如 >50%）可提示重学。

**开销**：多一个 ~28 MB 的 ONNX（CAM++）+ 每段一次几十 ms CPU；不新采集、不阻塞主链路、不需要 UI 注册向导。

**结论**：lite 里 `BgThirdParty` = VAD + **在线声纹自注册**（≈ +28 MB）。它跟 ATD 的「免注册原生类」不是一回事，但确实是「用户发起语音后就地处理」，无需单独采集。

---

## 42. 多人讨论模式：天工作为设备里的一个参与者（v4.7）

**需求变化**：不做「旁人过滤」，而是「多人一起讨论，天工是参与者之一」。→ BgThirdParty 的语义从「丢弃」改为「另一位发言者」。

### 42.1 影响

- **ATD 的 BgThirdParty 不够用了**：它是二值（用户/非用户），知道「有人在说但不是用户」，但**不知道「是谁」**。多人讨论需要「谁在说」→ **speaker embedding 聚类 / diarization**（CAM++ 28.3MB 本来就在 lite 里）。
- 必须引入 **发言策略**（何时该天工说话），不能每句都回。
- barge-in 策略：多人模式下任何人开口都应让天工停（人类优先）。
- 转写/历史要带 **speaker 标签**（谁说了什么），送天工的文字也要带。

### 42.2 数据模型

```
struct Speaker { id: String /* "S1" "S2" ... */, emb: Vec<f32> /* EMA */, utt_count: u32, total_ms: u64, is_owner: Option<bool>, name: Option<String> }
struct Utterance { turn_id: String, speaker: String, text: String, start_ms: u64, end_ms: u64 }
```

- 每个 VAD 语音段 → embedding → 和已有 speaker 比 cosine：≥ 0.6 → 同一人；否则新建 `S<n>`。
- 「我」= 可选 owner（默认第一段；或在 UI 点「这是我」）；之后可给 speaker 改名（S2→张三）。
- 存 `discussion/speakers.json`（emb 聚合 + 摘要）、`discussion/log.jsonl`。

### 42.3 发言策略（`discussion.policy`）

| policy | 何时把文字 sendText 给天工 |
| --- | --- |
| **`addressed`（默认）** | ASR 文本命中名字/别名（`bot_names[]`：「天工」「小助手」「Bot」…）→ 才 sendText |
| `question` | `addressed` + 任何问句（？/吗/呢/怎么/为什么…）后 ~500ms 无人接话 → 天工补一句 |
| `free` | 每轮都回（旧单用户行为） |
| 未命中 | 只记录 + 屏幕显示，不触发 turn |

- 给天工的文字带 speaker：`[S1·我] 你们怎么看这个方案？`、`[S2] 我觉得 A 更好`。
- 被点名时前缀：`[S1 → 天工] …`。

### 42.4 barge-in 与 backchannel

- 任何人 VAD 语音 ≥150ms 且非 backchannel → 停播（多人模式默认「人类优先」）。
- 播放中 <250ms 短语音 → 忽略（附合）。
- 可配 `barge_in_scope: any（默认）| addressed_only`。

### 42.5 界面

- 讨论工作区：按 speaker 分色的转写气泡；顶部参与人 chips（S1·我 / S2 / S3 + 正在说话高亮）；天工回复带 ✦。
- 状态栏：「在听（3 位发言者）」/「天工正在说」。

### 42.6 模型账

- lite + CAM++：VAD 0.64MB + Smart Turn 8.7MB + **CAM++ 28.3MB** + ASR（cohere 1.4G / sherpa 0.2G）+ Piper 63MB ≈ **1.5 GB / 0.3 GB**。
- **多人归属不需要 ATD**：ATD 的 BgThirdParty 只是「非用户」，给不了「谁是谁」；说话人归属靠 CAM++ 聚类。
- 若以后觉得 `backchannel` / `eager` 质量不够 → 再开 tensa 高配（ATD 9.06 GiB），但它仍不提供 speaker 身份。

### 42.7 风险

| # | 风险 | 缓解 |
| --- | --- | --- |
| R23 | 短段（<1s）embedding 不准 | 短段归上一 speaker 或标 `S?`，不参与聚类 |
| R24 | 同性别近音混淆 | 阈值/EMA 自适应；UI 可手动合并/拆开 speaker |
| R25 | 第一段是旁人 → S1 被当成「我」 | 「我」只是可选标签；改名为「张三」即可；不影响聚类 |
| R26 | 点名靠关键词，漏「你怎么看」 | `question` policy 兜底；`bot_names` 可配 |

---

## 43. 天工主动插话：举手 → 同意 → 发言（v4.8）

**需求**：必要时天工可主动**发起插话请求**，被同意后才发言（多人讨论里的「举手发言」）。

### 43.1 状态机

```
Listening ──trigger──▶ Requesting（🙋 举手：UI 卡片 / 轻提示 / 短语）
Requesting ──grant──▶ Preparing ──▶ Speaking（正常 TTS，可被 barge-in）
Requesting ──deny / timeout / 有人继续说话──▶ Listening（撤回，记录）
```

- `Requesting` 期间不打断正在进行的讨论；有人接着说话 → 自动撤回（等价 resumed）。
- `Speaking` 中不再触发（已有输出）。

### 43.2 触发源（`interject.triggers`，可开关）

| trigger | 条件 |
| --- | --- |
| `silence_after_question`（默认开） | 任一 speaker 的问句（`？` / 吗 / 呢 / 怎么 / 为什么…）结束后 `interject_silence_ms`（默认 1500）**无人接话** |
| `name_mentioned` | ASR 文本提到 `bot_names[]` 但不是在点名提问（如「天工刚才说的不对吧」） |
| `manual` | 用户点 UI「让天工说一句」，或说「天工你也说说」 |
| `model_judged`（可选，后续） | 把最近 N 句交给天工 Agent 判「要不要插话」（要一次额外 turn，默认关） |

### 43.3 请求的呈现（`interject.presentation`）

- `ui`：工作区/状态栏出「🙋 天工想插一句 · 同意 / 忽略」卡片 + 理由（"听到问题没人回答"）+ 一行预览；
- `voice`：播一句 `interject_phrase`（默认「我可以补充一句吗？」）；
- `both`（默认）：卡片 + 短语。

### 43.4 同意 / 拒绝的判定

- **UI**：点「同意」→ `sidecar.interject.decide {grant:true}`；「忽略」→ deny。
- **语音**（`Requesting` 状态下，下一条人类语音的 ASR 文本）：
  - 同意词：`可以 / 说吧 / 好 / 请讲 / 你说 / 嗯 / OK…`
  - 拒绝词：`不用 / 等会儿 / 先别 / 不了 / 一会儿再说…`
  - 判「同意」→ grant；判「拒绝」→ deny；都不是 → 按普通发言处理（撤回请求）。
  - ⚠️ 这条语音**不**当作新的 `sendText`，只作裁决。
- **超时**：`interject_timeout_ms`（默认 4000）无人回应 → 撤回。

### 43.5 grant 之后

- 触发时已组好 `interject_text`（带 speaker 标签的上下文）：
  - `silence_after_question` → 把该问句 + 最近 2–3 句送 `session.input.sendText`，前缀 `[S?(→天工·已获同意插话)]`；
  - `name_mentioned` → 同上。
- 天工正常流式回复 → 分句 TTS 播 → 回 `Listening`。

### 43.6 节流（别太吵）

- `interject_min_interval_s`（默认 60）：两次请求最小间隔；
- `interject_max_per_10min`（默认 3）；
- `interject_on_deny: silent`（拒绝就静默）；
- 记录 `interject_requests: [{at, trigger, granted, latency_ms}]` 供调阈值。

### 43.7 风险

| # | 风险 | 缓解 |
| --- | --- | --- |
| R27 | 太吵 / 频繁举手 | 限频 + 默认只「问句无人接」触发；`ui` 模式不发声 |
| R28 | 把「可以」误当新输入 | `Requesting` 状态拦截为裁决，不进 `sendText` |
| R29 | grant 后回复太长 | 分句播报 + 可 barge-in |
| R30 | 有人没听到请求 | `both` + 状态栏提示；卡片保留至超时 |
| R31 | 多人里只有一人同意（其他人没同意） | 只认「任一发言者同意」即可；可配 `(需全部同意)` 备用 |
