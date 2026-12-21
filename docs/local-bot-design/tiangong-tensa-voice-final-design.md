# 天工·中枢 语音插件（tiangong-plugin-tensa-voice）整合设计 v5 · 功能验证版

> **单一事实源（single source of truth）**。把 v1–v4.8 的全部决议合成一份可直接做功能验证的设计；
> 演进细节与证据（源码行号、实测数据、否决项）见 `tiangong-realtime-voice-plugin-design.md`（v1–v4.8 附录）。
> 状态：**草案 v5**（2026-12-19）。所有「默认」以本文为准。

---

## 0. 一句话

官方 Rust sidecar 插件 `tiangong-plugin-tensa-voice`：把 **天工·中枢**（可改名）变成设备里「能听、能说、能参与多人讨论、必要时举手请求插话」的本地语音参与者。
默认 `lite` 引擎（**≈1.5 GB 内存**，可压到 ≈0.3 GB）；对话走**天工自己的 Agent**——**不用 qwen、不用 Thinker**。

---

## 1. 范围（功能单元）

| # | 单元 | 说明 |
| --- | --- | --- |
| F1 | 语音输入 | cpal 采音 → 16k → VAD → 端点判定 → ASR → 文本 |
| F2 | 语音输出 | 分句 → TTS → cpal 播放队列；可 barge-in |
| F3 | 轮次判定 | `lite`：Silero VAD + Smart Turn v3；`tensa` 高配：ATD 8 类 token |
| F4 | 说话人归属 | 多人讨论：speaker embedding 聚类 `S1/S2/…`；**在线自注册**（不单独采集） |
| F5 | 发言策略 | `addressed`（默认）/ `question` / `free` |
| F6 | 主动插话 | 举手 → 同意 → 发言（UI 按钮 / 语音裁决） |
| F7 | 天工·中枢合流 | 左栏入口（繁星锚点）+ 全屏工作区 + mode 泛化 + 可改显示名 + `central-hub` 会话 |
| F8 | 安装/设置/状态/错误 | plugin.json、settings、状态栏、错误与降级 |

**非目标**：唤醒词（wake word）；qwen / `/v1/chat/completions`；tensa Thinker；云端服务；替换中枢控制面（central-host/central-plugin/central-state 留在 host）。

---

## 2. 术语

| 术语 | 含义 |
| --- | --- |
| 天工·中枢 | mode 的展示名（默认 `天工·中枢`，可 `modeDisplayName` 改名）；id = `tiangong-central` |
| `central-hub` | 中枢对话固定 session id（`crates/tiangong-types/src/central_session.rs:16`） |
| `engine` | `lite`（默认，小模型）｜ `tensa`（高配，ATD + VoxCPM2） |
| speaker | 讨论参与者 `S1/S2/…`（CAM++ 聚类） |
| interject | 天工主动「举手」请求插话 |
| brain / 目标 | `tiangong-central`（中枢会话）｜ `tiangong-session`（当前普通会话，可选） |

---

## 3. 总体架构

```
┌──────────────────────────────── 天工 App ────────────────────────────────┐
│ 会话：天工·中枢（central-hub） / 普通会话                                 │
│   ▲ session.input.sendText（带 speaker 的文本）  │ session.stream.text     │
│   │                                              ▼ （最终回复增量）         │
│ ┌──────────── tiangong-plugin-tensa-voice ────────────────────────────┐  │
│ │ app/sidebar.html  左栏入口「天工·中枢」  (Stars anchor: sidebar.nav)  │  │
│ │ app/mode-view.html 全屏工作区（转录/参与人/举手卡片/状态）(anchor: app.mode)│
│ │ app/voice-settings.html settings.plugin-page                         │  │
│ │      │ bridge.call('sidecar.*')      ▲ sidecar.event(=emit_notification)│
│ │      ▼                               │                               │  │
│ │ tiangong-tensa-voice-sidecar（Rust，resident）                        │  │
│ │  capture(cpal16k) → vad(Silero/TEN-VAD) → endpoint(SmartTurn) → asr  │  │
│ │  speaker(CAM++) → policy → sendText / interject FSM                  │  │
│ │  session.stream.text → 分句 → tts(Piper/VoxCPM) → playback(cpal)      │  │
│ └──────┬───────────────────────────────┬───────────────────────────────┘  │
└────────┼───────────────────────────────┼──────────────────────────────────┘
   tensa serve 127.0.0.1:8420        （lite）ASR: cohere-transcribe-nano
   （高配: ATD /v1/atd/session、TTS /v1/audio/speech）
```

**关键事实（已核对）**：中枢模式时 `activeSessionId === 'central-hub'`（`frontend/src/features/central/lib/centralConversation.ts`）；中枢 Core 的流事件经 `start_stream_consumer → emit_session_stream_event → forward_session_event_to_plugins`（`src-tauri/src/commands.rs:1019-1021,1028-1075`，**不按 session 过滤**）→ 插件 UI 订 `session.stream.text` 能收中枢回复；`CentralModeView` 复用 `LazyMessageInput` → `session.input.sendText` 在中央模式落到 `central-hub`。

---

## 4. 模型账（实测 / HF 量过）

### 4.1 tensa 高配模型（实测 `allocatedBytes`，M2 Max 64GB，tensa 0.1.0 metal3，`--memory-budget-gib 46`）

| 模型 | GiB | 载入 | 备注 |
| --- | --- | --- | --- |
| `fish-realtime1-mini-atd` | **9.06** | 秒级 | Automatic Turn Detection（0.6B enc + 4B GDN） |
| `fish-realtime1-mini-thinker` | **19.40** | ~10.2 s | **不用**（v4.3 起移除） |
| `voxcpm2-8bit` | **3.06** | ~1.45 s | TTS 48k；`voxcpm-4bit` 实测 HF 2.3GB，没小多少 |
| 三者合计 / unload 后 | 31.52 → 0 | — | `trackedModelBytes`：33,847,195,280 → 0 |
| 预算 | 46 GiB（49,392,123,904）；recommended 51.84 GiB | | |
| `cohere-transcribe-nano` | 1.17–1.57（README） | | 本次 serve 未注册（需 `--asr-model-dir`） |

> tensa README：启动 0.00 GiB；按需加载；默认 TTL 300 s；LRU 淘汰；`unload --all` 回收回 0.00 GiB（实测 0）。

### 4.2 lite 模型（HF 文件大小）

| 角色 | 候选 | 体量 |
| --- | --- | --- |
| VAD | Silero VAD ONNX int8 **0.64 MB**（fp32 2.24 MB）或 TEN-VAD ONNX 0.32 MB | ~1 MB |
| 端点 | **Pipecat Smart Turn v3.2 CPU ONNX 8.7 MB**（gpu 32.4 MB；8M 参数，Whisper Tiny encoder + 线性头；23 语言含中文；16k PCM ≤8s，不足前面补零） | 8.7 MB |
| 说话人 | **CAM++ `3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx` 28.3 MB**（或 wespeaker zh resnet34 26.5 MB；eres2netv2 71.4 MB 更准） | 28.3 MB |
| ASR | tensa `cohere-transcribe-nano` **1.4 GiB**（质量最好，99–103× RT）｜ sherpa zipformer 中英 int8 ~0.2 GB ｜ SenseVoice int8 0.24 GB ｜ whisper.cpp small-q5 190MB | 0.2–1.4 GB |
| TTS | **Piper `zh_CN-huayan-medium` 63 MB** ｜ macOS `say` 0（仅 macOS）｜ Kokoro-82M q8f16 86 MB ｜ sherpa VITS zh 121 MB ｜（高配）tensa VoxCPM2 3.06 GiB | 63 MB–3 GiB |

### 4.3 引擎档位

| engine | 组成 | 常驻内存 |
| --- | --- | --- |
| **`lite`（默认）** | Silero + SmartTurn + CAM++ + cohere ASR + Piper | **≈1.5 GB** |
| `lite-min`（可选） | Silero + SmartTurn + CAM++ + sherpa/SenseVoice + Piper | **≈0.35 GB** |
| `tensa`（高配） | ATD 9.06 + cohere 1.4 + VoxCPM2 3.06 | **≈13.5 GiB** |
| ~~tensa+thinker~~ | —（不要；+19.4 GiB） | — |

> 任何 16GB 机器都能跑 `lite`；`tensa` 需 ≥32GB。
> 内存策略：tensa 模型按需加载 + `keep-alive` 300 s 自动卸 + `POST /v1/runtime/models/unload` 主动回收；插件关闭即 `voice.stop`（停止使用 tensa 模型）。

---

## 5. 语音输入管线

1. **采集**：`cpal` 默认输入设备（照 `volcengine/sidecar/src/record_session.rs`）→ 混单声道 → 线性重采样 **16 kHz i16** → `Chunker`：**首块 5360 样本，其后 5120**（320 ms/块，对齐 tensa ATD 协议；lite 下同块粒度，供 VAD 帧切分）。
2. **VAD**：Silero VAD（32 ms 帧，int8 ONNX；备选 TEN-VAD）→ `speech_prob`。
   - `prob ≥ 0.5` 连续 2 帧 → 语音开始；`prob < 0.35` 持续 → 进入静音候选。
3. **端点判定（lite）**：静音 **≥ 700 ms**（`endpoint_silence_ms`）→ 取「本轮至今的音频（≤8 s，前补零）」送 Smart Turn v3 → `p = complete 概率`：
   - `p ≥ 0.9` → **TurnEnd**；
   - `0.5 ≤ p < 0.9` → **Eager**（可配：预取 ASR / 预取 LLM，不播）；
   - `p < 0.5` → 不结束，继续等（下次静音再判）。
4. **ASR**：TurnEnd 后 `POST /v1/audio/transcriptions`（multipart `file`=wav，`model=cohere-transcribe-nano`）→ `text`（lite-min 可换 sherpa/SenseVoice/whisper 本地库）。
5. **说话人**：该轮音频 → CAM++ embedding → 与已有 speaker 比 cosine（见 §8）。
6. → 文本交给 **发言策略**（§8.3）决定是否 `sendText`。

> `engine=tensa` 时改为：`WS /v1/atd/session` 逐块发 `{"pcm16_b64":“…","playing”:<bool>}`，收 `ChunkResult` 8 类 token（`BgSilent/BgSpeak/BgThirdParty/EvTaken/EvBackchannel/EvEager/EvResumed/EvTurnEnd`）；speech-run 回溯规则同 tensa duplex（`voice_run_start_chunk` / `last_turn_end_chunk`）。
> `playing` 字段只在 `engine=tensa` 有意义（= 天工侧 TTS 是否在播）。

---

## 6. 语音输出管线

1. 收到 `session.stream.text`（过滤 `session_id === 目标会话`）增量 → 累积 → 分句（句末标点 / `sentence_max_chars` 100）。
2. 逐句 TTS：`lite` → Piper（本地 ONNX）；`tensa` → `POST /v1/audio/speech {model:'voxcpm2-8bit', input, stream:true, response_format:'pcm'}`（48k s16le）；`say` 可选。
3. 播放：cpal `StreamPlayer`（照 `volcengine/sidecar/src/playback.rs`：`start(source_rate)` → `push_pcm16` → `stop()` / `is_running()`）；同一轮多句复用同一播放器。
4. **barge-in（人类优先）**：播放中任一人 VAD 语音 **≥150 ms** → 立刻：`generation++` → abort 在途 TTS → `StreamPlayer::stop()` → 截 `heard_text` → 清队列。播放中 **<250 ms** 的短语音按 **backchannel** 忽略。
5. 播完 + 无新输入 → 回 `Listening`。

---

## 7. 轮次事件模型（统一化）

lite 与 tensa 都折算成同一套事件（sidecar 内部接口不变）：

| 统一事件 | lite 来源 | tensa(ATD) token |
| --- | --- | --- |
| `SpeechStart` | VAD speech 开始 | `BgSpeak` |
| `TurnTaken` | 第一个 speech 段 | `EvTaken` |
| `TurnEnd` | 静音≥700ms + SmartTurn ≥0.9 | `EvTurnEnd` |
| `Eager` | SmartTurn 0.5–0.9 | `EvEager` |
| `Resume` | 结束后又出声 | `EvResumed` |
| `Backchannel` | 播放中 <250ms 短语音 | `EvBackchannel` |
| `OtherSpeaker` | speaker ≠ owner（§8） | `BgThirdParty` |
| `Silence` | VAD 无声 | `BgSilent` |

---

## 8. 多人讨论（天工是参与者之一）

### 8.1 说话人聚类

- 每个 VAD 语音段（≥1.5 s 参与聚类）→ CAM++ embedding → 与现有 speaker 比 cosine：
  - `≥ 0.6` → 同一 speaker（`emb = EMA(emb, new)`）；
  - `< 0.6` → 新建 `S<n>`。
- `owner`（可选）：首段语音默认 `S1·我`（可在 UI 点「这是我」/改名 `张三`）；**在线自注册，不单独采集**。
- 数据：`discussion/speakers.json`（`{id, emb, utt_count, total_ms, is_owner, name}`）、`discussion/log.jsonl`（`{turn_id, speaker, text, start_ms, end_ms}`）。
- 短段（<1 s）不参与聚类，标 `S?` 或归上一 speaker。

### 8.2 送天工的文本格式

`[S1·我] 你们怎么看这个方案？`；被点名时 `[S1 → 天工] …`。`pass_owner_label` 可关。

### 8.3 发言策略 `discussion.policy`

| policy | 何时 `session.input.sendText` |
| --- | --- |
| **`addressed`（默认）** | 文本命中 `bot_names[]`（天工 / 小助手 / Bot …）→ 才送 |
| `question` | `addressed` + 问句后 `interject_silence_ms`（1500）无人接话 → 天工补一句（走 §9 插话/或直接回） |
| `free` | 每轮都回（旧单用户行为） |
| 未命中 | 只记录 + 屏幕显示，不触发 turn |

### 8.4 声纹 / 身份

- **BgThirdParty 语义** = 「另一位发言者」（不是过滤）：`speaker != owner` → 标 `OtherSpeaker`。
- 冷启动：`voiceprint` 为空 / 累计 <2 s → 全部当 owner（lite 退化为无 third-party 判定）。
- 被拒异常（如 >50% 段判别的）→ 提示「重新学习声纹 / 清除声纹」。
- （可选高精度）声纹模型 `3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx` 71.4 MB。

---

## 9. 主动插话：举手 → 同意 → 发言

```
Listening ──trigger──▶ Requesting（🙋 举手：卡片 / 短语）
Requesting ──grant──▶ Preparing ──▶ Speaking（可被 barge-in）
Requesting ──deny / timeout / 有人继续说话──▶ Listening（撤回）
```

- **触发源 `interject.triggers`**：
  - `silence_after_question`（默认开）：问句结束 + 1500 ms 无人接；
  - `name_mentioned`：提到 `bot_names[]` 但非点名提问；
  - `manual`：UI「让天工说一句」/ 说「天工你也说说」；
  - `model_judged`（可选，后续，默认关）。
- **呈现 `interject.presentation`**：`ui` 卡片（🙋 天工想插一句 · 同意/忽略 + 理由 + 预览）｜`voice` 短语（`interject_phrase` 默认「我可以补充一句吗？」）｜**`both` 默认**。
- **裁决**：UI「同意」→ `sidecar.interject.decide {grant:true}`；语音（`Requesting` 状态下一条人类语音的 ASR）：
  - 同意词：`可以 / 说吧 / 好 / 请讲 / 你说 / 嗯 / OK…`
  - 拒绝词：`不用 / 等会儿 / 先别 / 不了 / 一会儿再说…`
  - 其它 → 按普通发言处理并撤回；⚠️ 该语音**不**当新 `sendText`。
  - 超时 `interject_timeout_ms` 4000 → 撤回。
- **grant 后**：组好的 `interject_text`（带 speaker 标签，前缀 `[S?(→天工·已获同意插话)]`）→ `sendText` → 天工回复 → 分句 TTS → 回 `Listening`。
- **节流**：`interject_min_interval_s` 60；`interject_max_per_10min` 3；`interject_on_deny: silent`；记录 `interject_requests[{at,trigger,granted,latency_ms}]`。

---

## 10. 天工·中枢合流（host 侧）

### 10.1 保留 host 的控制面

不重写：`crates/central/central-host`（dispatch/execution_router/authorization/events/reports/recovery/activity/mode_*）、`central-plugin`（人设+工具白名单）、`central-state`、`tiangong-central`；`ensure_central_core` 直接持有、固定 `central-hub`、`{storage_root}/central/sessions/`。**不做 C3（内核插件化）**。

### 10.2 通用「模式」设施（替代 `centralMode: boolean`）

| 项 | 现状 | 改为 |
| --- | --- | --- |
| store | `centralMode` 布尔 | `activeMode: string \| null`（保留 `centralMode = activeMode === 'tiangong-central'` 派生别名） |
| 模式注册 | host 硬编码 | `MODE_REGISTRY`，当前 `tiangong-central` |
| 视图 | host `<CentralModeView/>` | `<div className={activeMode?'flex flex-1 min-h-0 flex-col':'hidden'}><star-anchor name="app.mode" …/></div>`；普通布局 `hidden`（**不卸载**） |
| 宿主命令 | 无 | `host.mode.enter({id}) / exit() / toggle({id}) / state()`（`tiangongStars.ts` `registerCommands`） |
| 状态投影 | `state.workbench = {centralMode, theme}` | `{activeMode, theme}`（`tiangongHostState.ts`） |
| 标题 | `StatusPanel.tsx:175` 硬编码「天工·中枢」 | `modeDisplayName('tiangong-central')` |
| 快捷键 | Cmd/Ctrl+Shift+J | 不变 |

### 10.3 显示名可改

- 默认 `天工·中枢`；`modeDisplayName` 映射（`{"tiangong-central":"天工·中枢"}`）可改任意名（如「Jarvis」）。
- 改 5 处面向用户字面量；**不改**：`central-hub`、`[系统中枢]` 注入前缀、crate 名、persona 提示词。

### 10.4 宿主侧改动清单（小改）

| # | 文件 | 改动 |
| --- | --- | --- |
| 1 | `frontend/src/components/AppSidebar.tsx`（`content` 顶部操作块，约 395 行起） | 「新对话」块之后加 `<div className="px-2 pb-1 shrink-0"><star-anchor name="sidebar.nav" /></div>` |
| 2 | `frontend/src/store/useStore.ts` | 加 `activeMode: string \| null` + `setActiveMode()`（`centralMode` 派生） |
| 3 | `frontend/src/pages/MainApp.tsx`（`<main>` 828 行） | 聊天区 `activeMode ? 'hidden' : ''`；`<star-anchor name="app.mode" … />` 容器 |
| 4 | `frontend/src/plugin-host/tiangongStars.ts`（`registerCommands` 275 行起） | 注册 `host.mode.enter/exit/toggle/state` |
| 5 | `frontend/src/plugin-host/tiangongHostState.ts`（`state.workbench` 31-42 行） | 快照加 `activeMode`；subscribe 条件 |
| 6 | `TIANGONG_TARGET_ALIASES`（32-43 行） | 删掉死的 `workbench.sidebar`（`ui/sidebar.tsx:263` 的 `Sidebar` 组件没人用） |

> 约束：`hidden` 用 CSS 不卸载（保草稿/订阅）；不碰权限模型；改完 `cd frontend && yarn build && yarn test`。
> 注：v3 的 `botOpen` / `bot.view` 被本节 `activeMode` / `app.mode` 取代（「独立 Bot」被「天工·中枢」吸收）。

---

## 11. 繁星 UI 与 plugin.json

```json
{
  "schema_version": 2,
  "id": "tensa-voice",
  "name": "Tensa Voice",
  "description": "tensa 本地实时语音：天工·中枢 的语音参与者（多人讨论 / 主动插话）",
  "version": "0.1.0",
  "entrypoints": ["desktop"],
  "permissions": ["bridge.call", "session.write", "sidecar.invoke"],
  "capabilities": { "events": ["sidecar.*", "session.*"], "lifecycle": true },
  "ui": {
    "sandbox": "shadow",
    "contributions": [
      { "slot": "global.command", "id": "central-sidebar", "title": "天工·中枢", "entry": "app/sidebar.html", "context": ["workspace"] },
      { "slot": "global.command", "id": "central-view", "title": "天工·中枢 工作区", "entry": "app/mode-view.html", "context": ["workspace"] },
      { "slot": "settings.plugin-page", "id": "voice-settings", "title": "Tensa 语音", "entry": "app/voice-settings.html", "sandbox": "iframe" }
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

- 入口 HTML 的 `<meta name="stars-ui">`：
  - `app/sidebar.html`：`data-stars-anchor="sidebar.nav" data-stars-op="insert" data-stars-position="append" data-stars-inline="true"`
  - `app/mode-view.html`：`data-stars-anchor="app.mode" data-stars-op="insert" data-stars-position="append" data-stars-auto-size="none"`
- 两个 `global.command` 贡献由 `TiangongStarsRoot` 统一挂载（需外部 anchor，`StarsSlotView.tsx:124`）。
- 权限：`bridge.call` + `session.write` + `sidecar.invoke`；events `sidecar.*` + `session.*`；`lifecycle: true`（接收 `lifecycle.on_turn_finished` 兜底）。
- 不声明 `instance_resources`、`tools`、`prompt`、`mention`。

---

## 12. 桥接契约

### 12.1 UI → sidecar（`bridge.call('sidecar.<op>', json)`）

| op | 入参 | 返回 | 说明 |
| --- | --- | --- | --- |
| `config.get` / `config.set` | `{}` / `{patch}` | `{config}` | 落盘 `TIANGONG_PLUGIN_STORAGE_DATA_DIR/config.json` |
| `voice.start` | `{session_id, brain}` | `{state}` | 起 capture + 管线；`brain=tiangong-central｜tiangong-session` |
| `voice.stop` | `{}` | `{state}` | 停 |
| `voice.status` | `{}` | `{state}` | `{phase, engine, playing, speaker, interject, error?}` |
| `assistant.delta` | `{session_id, message_id, content}` | `{}` | 来自 `session.stream.text` |
| `assistant.completed` | `{session_id, status}` | `{}` | 来自 `session.turn.completed` |
| `interject.decide` | `{grant: bool}` | `{ok}` | 同意/忽略 |
| `discussion.state` | `{}` | `{speakers, policy}` | |
| `speaker.rename` | `{id, name}` | `{}` | 改名（S2→张三） |
| `speaker.forget` | `{}` | `{}` | 清空声纹/重新学习 |
| `debug.inject_chunk` | `{pcm16_b64}` | `{}` | 回放测试 |

（宿主自动转发 `lifecycle.on_turn_finished` 等 → `Dispatch` 亦可处理。）

### 12.2 sidecar → UI（`emit_notification(channel, payload)` → UI `bridge.on('sidecar.event')`）

| channel | payload | 说明 |
| --- | --- | --- |
| `tensa-voice.state` | `{phase, engine, playing, speaker, interject}` | 状态 |
| `tensa-voice.transcript` | `{turn_id, speaker, text, duration_ms}` | 转写（带 speaker） |
| `tensa-voice.reply` | `{text, done}` | 天工回复（展示用） |
| `tensa-voice.interject.request` | `{id, reason, timeout_ms}` | 举手卡片 |
| `tensa-voice.speaker` | `{speakers: [...]}` | 参与人变更 |
| `tensa-voice.barge_in` | `{heard_text}` | |
| `tensa-voice.error` | `{code, message}` | `mic_permission_denied`/`mic_missing`/`asr_failed`/`tts_failed`/`atd_unreachable`/`tensa_unavailable` |
| `tensa-voice.timeline` | `{chunk, token, probs}`（仅 engine=tensa） | 节流 10/s |

### 12.3 UI → 宿主

- `bridge.on('session.stream.text')` → 过滤 `session_id` → `sidecar.assistant.delta`
- `bridge.on('session.turn.completed')` → `sidecar.assistant.completed`
- `bridge.call('session.input.sendText', JSON.stringify({text}))`（含 speaker 前缀）
- `window.stars.execute('host.mode.toggle', 'tiangong-central')`（左栏入口）
- `window.stars.on('state.workbench')` → 高亮

---

## 13. 配置全表

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `engine` | `lite` | `lite` ｜ `tensa` |
| `asr` | `tensa-cohere` | `tensa-cohere` ｜ `sherpa` ｜ `sensevoice` ｜ `whisper` |
| `tts` | `piper` | `piper` ｜ `say` ｜ `kokoro` ｜ `tensa-voxcpm` |
| `tensa_url` | `http://127.0.0.1:8420` | |
| `brain` | `tiangong-central` | 或 `tiangong-session` |
| `bot_names` | `["天工","小助手","Bot"]` | 点名词 |
| `discussion.policy` | `addressed` | `addressed` ｜ `question` ｜ `free` |
| `endpoint_silence_ms` | `700` | VAD 静音→送 SmartTurn |
| `smart_turn_threshold` | `0.9` | ≥ 判 TurnEnd |
| `eager_range` | `[0.5, 0.9)` | 可预取 |
| `barge_in_ms` | `150` | 播放中语音阈值 |
| `backchannel_ms` | `250` | 短语音忽略 |
| `interject_triggers` | `["silence_after_question","name_mentioned","manual"]` | |
| `interject_silence_ms` | `1500` | |
| `interject_presentation` | `both` | `ui` ｜ `voice` ｜ `both` |
| `interject_phrase` | 「我可以补充一句吗？」 | |
| `interject_timeout_ms` | `4000` | |
| `interject_min_interval_s` | `60` | |
| `interject_max_per_10min` | `3` | |
| `interject_on_deny` | `silent` | |
| `sentence_max_chars` | `100` | 分句 |
| `bot_history_max_messages` | `20` | （可选）UI 历史 |
| `mic_device` | 默认设备 | |
| `auto_start` | `false` | 进工作区即开听 |

---

## 14. 错误处理 / 降级

| 场景 | 处理 |
| --- | --- |
| tensa 不可达 | `tensa_unavailable`；只可 `say`/本地 TTS 或停 |
| ASR 失败 / 空文本 | 不 sendText，提示「没听清」 |
| TTS 失败一句 | 丢句继续；整轮 → `tts_failed` |
| 麦克风 TCC 拒绝 / 无设备 | `mic_permission_denied` / `mic_missing` + 系统设置指引 |
| 切会话（`tiangong-session` 模式） | 停播 + 重绑 |
| 关闭 / 停用插件 | `voice.stop`：停 cpal/WS/播放 |
| `engine=tensa` WS 断 | `playing=false`；重连新 ATD 会话（首块 5360 重来） |
| 声纹被误学 | UI「重新学习 / 清除声纹」 |

---

## 15. 目录 / Cargo / 构建

```
plugins/tiangong-plugin-tensa-voice/
  plugin.json
  protocol/{Cargo.toml, src/lib.rs}       # [package.metadata.tiangong] business-protocol = 1
  sidecar/
    Cargo.toml  # [[bin]] tiangong-tensa-voice-sidecar
    src/{main.rs, service.rs, voice.rs, turn.rs, vad.rs, endpoint.rs, speaker.rs,
         asr.rs, tts.rs, playback.rs, capture.rs, config.rs}
  app/{sidebar.html, mode-view.html, voice-settings.html}
  assets/icon.svg
```

依赖（示意）：`tiangong-plugin-sidecar`、`cpal`、`ort`（ONNX：Silero/SmartTurn/CAM++/Piper）、`reqwest`（json,rustls,stream,multipart）、`tokio-tungstenite 0.29`（engine=tensa 的 ATD WS）、`serde/serde_json`、`tokio`、`tracing`；高配才需要 `tokio-tungstenite`。

胶水：根 `Cargo.toml` members + `[workspace.dependencies]` protocol；`xtask` 加 `const TENSA_VOICE: PluginConfig` + `plugin_config` 分支 + `plugin_ui_entries`（3 个 app html）+ `plugin_ui_assets`。
构建：`cargo run -p xtask -- build-plugin tensa-voice`（`TIANGONG_PLUGIN_SIGNING_PRIVATE_KEY_PATH` 必备）→ `~/.tiangong/plugins/tensa-voice`。

---

## 16. 里程碑

> MVP 之前的**脚本级功能验证**（不依赖 tensa / 天工）见 `tiangong-tensa-voice-mvp-validation.md`（H1–H10 + Go/No-Go 门）。

| 阶段 | 内容 |
| --- | --- |
| M0 | 宿主 6 处小改（§10.4）+ `yarn build && yarn test`；插件骨架 + `cargo check`；`xtask validate-plugin`；`cargo test -p …-sidecar`（turn/vad 纯逻辑单测） |
| M1 | sidecar：capture / VAD / SmartTurn / ASR / TTS / playback / voice.start/stop/status；`lite` 单轮端到端（不经天工，回显） |
| M2 | 天工·中枢合流：`brain=tiangong-central`（sendText + session.stream.text）+ `app.mode` 视图 + 左栏入口 + 显示名 |
| M3 | 多人讨论（speaker 聚类、policy、UI）+ 插话 FSM（触发器/卡片/同意/节流） |
| M4 | 高配 `engine=tensa`（ATD）、`lite-min`、barge-in 调优、错误与文档 |

---

## 17. 功能验证清单（FVT，可作为独立验收）

**约定**：`PASS` = 预期全部满足；每项记录 `结果（PASS/FAIL）| 备注 | 证据（日志/截图/JSON）`。

### A. 安装 / UI / mode

| # | 操作 | 预期 |
| --- | --- | --- |
| A1 | `cargo run -p xtask -- validate-plugin tensa-voice`；`build-plugin tensa-voice` | 通过；部署到 `~/.tiangong/plugins/tensa-voice`；sha256 已签 |
| A2 | 重启天工 | 左侧栏「新对话」下方出现「天工·中枢」入口（状态点=灰） |
| A3 | 点左栏「天工·中枢」 | 主区切到 天工·中枢 工作区；普通聊天隐藏但**不卸载**（草稿仍在）；顶栏标题为 display name |
| A4 | 再点一次 / 快捷键 Cmd+Shift+J | 回普通会话；原会话草稿、滚动位置仍在；`activeSessionId` 回到进入前 |
| A5 | 设置 `modeDisplayName` 改 `Jarvis` | 左栏 & 顶栏 & 工作区标题都显示 Jarvis；内部 session 仍 `central-hub` |
| A6 | 打开 `settings.plugin-page`，改 `engine`；关闭重开 | 保存成功且回读 |
| A7 | 在 天工·中枢 模式下发一条文字消息 | 与现有中枢对话一致（控制面没被破坏） |

### B. 采集 / VAD / 端点

| # | 操作 | 预期 |
| --- | --- | --- |
| B1 | 首次 `voice.start` | 系统弹麦克风授权；允许后 `tensa-voice.state.phase = listening` |
| B2 | 拒绝授权 | `tensa-voice.error{code:'mic_permission_denied'}` + UI 指引；不崩 |
| B3 | 静音 5 s | 无 transcript、无 sendText |
| B4 | 说「今天北京天气怎么样」并停 | ~700ms 静音 → Smart Turn complete → `tensa-voice.transcript`（带 speaker）；phase=thinking |
| B5 | 说半句「我想问一下那个……」停 800ms | Smart Turn incomplete → 不触发 TurnEnd；继续说完 → 才 TurnEnd |
| B6 | 播放中另一个人说「等一下」 | 语音出现后 **≤150ms** 停播（`barge_in` 通知，`heard_text` 被截断） |
| B7 | 播放中人说「嗯」「对」 | <250ms → 按 backchannel 忽略，不打断播放 |
| B8 | 接口 `debug.inject_chunk` 灌 `q1.wav` 16k 分块 | 同 B4 输出（可脚本复核） |

### C. ASR

| # | 操作 | 预期 |
| --- | --- | --- |
| C1 | 回放 `/tmp/rt_test/q1.wav`（16k–24k 转 16k） | transcript 文本与预期吻合（人工/脚本比对） |
| C2 | 静音/空文本 | 不调用 `session.input.sendText` |
| C3 | 停掉 tensa（或 ASR 模型不可用） | `tensa-voice.error{code:'asr_failed' 或 'tensa_unavailable'}`，不崩 |
| C4 | `asr=sherpa`（lite-min） | 同上 C1/C2 通过；内存 `trackedModelBytes` 不再含 cohere |

### D. TTS / 播放

| # | 操作 | 预期 |
| --- | --- | --- |
| D1 | 天工回复一段文本 | 分句 → Piper → 听到播报；`playing=true` |
| D2 | 播报中点同意/按下 `barge_in` 触发条件（另一人说话） | 立刻静音；队列清空；`playing=false` |
| D3 | 某句 TTS 失败（mock） | 丢句继续后句；日志 `tts_failed` |
| D4 | 切 `tts=tensa-voxcpm`（engine=tensa 高配） | 同上 D1/D2；`x-audio-sample-rate` 48000 生效 |

### E. 单轮端到端（天工·中枢）

| # | 操作 | 预期 |
| --- | --- | --- |
| E1 | 在 天工·中枢 工作区说「请用一句话介绍太阳系八大行星」 | transcript → 自动 `sendText` → 天工·中枢 回复（文字） → 分句播报；central-hub 消息里能看到该 user/assistant |
| E2 | 天工回复含工具调用 / 思考 | 只播最终回复；不播思考/工具文本 |
| E3 | 说「天工，现在几点」等点名句 | 命中 `bot_names` → sendText |
| E4 | 未点名时（policy=addressed）旁人说「我去倒杯水」 | 只记录 transcript，不 sendText、不回复 |

### F. 多人讨论 / 声纹 / 发言策略

| # | 操作 | 预期 |
| --- | --- | --- |
| F1 | 两人交替各说一句 | transcript 分 `S1`/`S2`（颜色区分）；参与人 chips 有两人 |
| F2 | `policy=addressed`：S2 问「你们觉得呢？」（无名字） | 不回复（只记录） |
| F3 | S1 说「天工你怎么看」 | 命中原名 → 回复 |
| F4 | `policy=question`：S2 问句后 1.5 s 无人接 | 触发插话（§9）或直接回（按 `interject_triggers`） |
| F5 | 把 `S2` 改名 `张三` | transcript 显示「张三」；改名持久化 |
| F6 | 首段语音（≥1.5 s） | 自动 `S1·我`（owner 在线自注册，无需额外采集） |
| F7 | 换一个声音说一段 | 新建 `S3`（或归到 coincident cluster）；`voiceprint` 不污染 |
| F8 | 点「重新学习声纹」/ `speaker.forget` | 清空，回到冷启动（全部当 owner） |
| F9 | 播放中另一个人开口 | 人类优先：停播（同 B6） |

### G. 主动插话

| # | 操作 | 预期 |
| --- | --- | --- |
| G1 | 问句后 1.5 s 无人接 | `tensa-voice.interject.request` → 卡片「🙋 天工想插一句」+（both）语音短语 |
| G2 | 点卡片「同意」 | `interject.decide{grant:true}` → 天工发言（TTS）→ 回 listening |
| G3 | 说「可以」/「说吧」 | 识别为同意 → 同上；这条语音**不**当新 turn |
| G4 | 说「不用」/「等会儿」 | 撤回；什么都不播 |
| G5 | 4 s 不回应 | 超时撤回 |
| G6 | 举手期间另一个人继续说话 | 自动撤回（不打断讨论） |
| G7 | 连续触发（<60 s） | 被节流（不出现新请求）；10 min 最多 3 次 |
| G8 | 说「天工你也说说」/ 点 UI「让天工说一句」 | manual 触发 → 直接发言（或先请求，按配置） |

### H. 高配 engine=tensa（可后置）

| # | 操作 | 预期 |
| --- | --- | --- |
| H1 | `engine=tensa`：`voice.start` | WS `/v1/atd/session` 连上；`tensa-voice.timeline` 出现 `BgSpeak/EvTaken/EvTurnEnd` 等 |
| H2 | 旁人说一段 | 出现 `BgThirdParty`（UI 指示）；不触发回复 |
| H3 | 看 `/v1/runtime/status` | `trackedModelBytes ≈ 9.06 GiB（ATD）+ 3.06 G（voxcpm，加载后）` |
| H4 | 停用/空闲 300 s | 模型卸载 `trackedModelBytes → 0` |

### I. 内存 / 资源

| # | 操作 | 预期 |
| --- | --- | --- |
| I1 | `engine=lite` 起：`GET /v1/runtime/status` | `trackedModelBytes ≈ 1.4 GiB`（只有 cohere；silero/smartturn/CAM++ 在 sidecar 内，数百 MB 内） |
| I2 | 等 300 s 空闲 | tensa `trackedModelBytes → 0`（TTL 卸载） |
| I3 | `voice.stop` / 停用插件 | capture/WS/播放全停；无残留进程 |

### J. 异常

| # | 操作 | 预期 |
| --- | --- | --- |
| J1 | tensa 停掉后说一句 | `tensa_unavailable`（或 asr_failed），UI 红点；恢复后可继续 |
| J2 | 在普通会话模式（`brain=tiangong-session`）切会话 | 停播 + 重绑到新 session |
| J3 | 停用/卸载插件 | 所有资源释放；左栏入口消失 |
| J4 | 长时间连续对话（10 min） | 无内存泄漏（RSS 稳定）；`all_audio` 窗口有界（20s） |

---

## 18. 风险（合并）

| # | 风险 | 缓解 |
| --- | --- | --- |
| R1 | Smart Turn 对中文半句误判 | M0 用 `q1/q2/intr` + 自录中文句验证；阈值可调 |
| R2 | 声纹短段（<1 s）不稳 | 短段不聚类 / 归上一 speaker / 标 `S?` |
| R3 | 同性别近音混淆 | 阈值/EMA + UI 合并/拆开 speaker |
| R4 | 第一段是旁人被标 S1 | 「我」仅标签，可改名；不影响聚类 |
| R5 | 点名靠关键词漏判 | `bot_names` 可配 + `question` policy 兜底 |
| R6 | 主动插话太吵 | 限频（60s / 3 per 10min）+ ui 优先 |
| R7 | 「可以」被当新输入 | Requesting 状态拦截为裁决 |
| R8 | 中枢 UI 插件化（C2）需新桥接 `central.*` | 分期（C1 只做入口+名字） |
| R9 | `centralMode`→`activeMode` 改动面大 | 保留派生别名；`yarn build && yarn test` |
| R10 | 重命名漏改/误改内部 id | 只改 5 处 UI 字面量；`central-hub`/`[系统中枢]` 加测试锁 |
| R11 | tensa 高配内存（ATD 9.06） | 默认 lite；高配需用户确认；TTL 自动卸载 |
| R12 | 短时间重复申请插话 | 见 R6 |

---

## 19. 依据（关键文件）

天工（`~/Documents/silent/tiangong`）：
- `src-tauri/src/commands.rs:1019-1021,1028-1075` — central `start_stream_consumer` / `forward_session_event_to_plugins`
- `crates/tiangong-types/src/central_session.rs:16` — `CENTRAL_SESSION_ID = "central-hub"`
- `frontend/src/features/central/**` — `api.ts`（8 command）、`useCentralMode.ts`、`centralConversation.ts`（activeSessionId=central-hub）、`CentralModeView.tsx`
- `frontend/src/components/StatusPanel.tsx:140-250` — 标题「天工·中枢」+ 切换按钮
- `frontend/src/pages/MainApp.tsx:820-835` — `centralActive ? <CentralModeView/> : …`
- `crates/central/{central-host,central-plugin,central-state}` — 控制面（保留）
- `crates/plugin/tiangong-plugin-runtime/src/bridge/mod.rs:82-95,616-636,672-700,776-793` — bridge 事件/权限
- `crates/plugin/tiangong-plugin-runtime/src/invocation/plugin.rs:186-200,336-345` — lifecycle 转发
- `crates/plugin/tiangong-plugin-runtime/src/contract/slots.rs:135-155` — sidebar.* 槽位仅协议声明
- `frontend/src/plugin-host/tiangongStars.ts:32-43,275`、`TiangongStarsRoot.tsx:20,97-165`、`StarsSlotView.tsx:52-130,124,153-242`、`tiangongHostState.ts:8-42,95`
- `frontend/src/components/AppSidebar.tsx:395`、`frontend/src/components/ui/sidebar.tsx:263`
- `packages/stars/src/{core/dom-targets.ts:353-420,778, core/engine.ts:1032-1075, sandbox/csp.ts:330-390}`
- `plugins/tiangong-plugin-volcengine/` — 官方 Rust sidecar 样板（`record_session.rs` cpal 采集、`playback.rs` StreamPlayer、`service.rs` handshake、`app/*.html`）
- `xtask/src/main.rs:200-210,489-515,606-707,776-856`、`Cargo.toml:39-40,95,151`

tensa（`~/Documents/ai/tensa`）：
- `crates/server/src/realtime.rs:770-793,912-1000,1056-1125` — `/v1/realtime/chat`、`/v1/atd/session`
- `crates/server/src/asr.rs:502-600`、`crates/server/src/tts.rs:396-470,800-840`、`crates/server/src/routes.rs:121-151`
- `models/fish-realtime/crates/atd/src/decode_chain.rs:26-44`（8 类 token）
- `models/fish-realtime/crates/atd/src/session.rs:29-56`（ChunkResult）

外部候选（HF 实测文件大小，2026-12-19）：
- `pipecat-ai/smart-turn-v3`（smart-turn-v3.2-cpu.onnx 8.7 MB）
- `onnx-community/silero-vad`（model_int8.onnx 0.64 MB）；TEN-VAD ONNX 0.32 MB
- `csukuangfj/speaker-embedding-models`：`3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx` 28.3 MB
- `rhasspy/piper-voices`：`zh_CN-huayan-medium.onnx` 63.2 MB
- `csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20`（int8 ~0.2 GB）、`sherpa-onnx-sense-voice-...-2024-07-17` int8 239 MB、`ggerganov/whisper.cpp`（tiny 78MB / base 148MB / small 488MB）
- `onnx-community/Kokoro-82M-v1.0-ONNX`（q8f16 86 MB）、`csukuangfj/kokoro-multi-lang-v1_0` 325 MB
- `livekit/turn-detector`（quantized ONNX 165 MB，文本侧）
- fish ATD 量化：`nocooo/realtime1-mini-atd-mlx-8bit` 5.09 GB、`abhinand/...INT4-Sparse` 3.15 GB、`Jmica/...GGUF-audiocpp` Q8 6.38 GB（均不可用）

---

## 20. 变更摘要（v1 → v5）

| 版本 | 内容 |
| --- | --- |
| v1 | 自建 node-sidecar（ffmpeg/ffplay）方案 |
| v2 | 官方 Rust sidecar（cpal / tokio-tungstenite / reqwest），ATD 状态机 + barge-in |
| v3 | 繁星左栏 Bot 入口 + 独立 Bot 工作区（Stars anchor） |
| v4 | 与「天工·中枢」合流：mode 泛化、display name、central 内核留 host；不用 qwen、不用 Thinker（thinker→realtime-chat 后移除） |
| v4.1–4.2 | 实测内存：ATD 9.06 / Thinker 19.40 / VoxCPM2 3.06 GiB；unload→0 |
| v4.3 | `lite` 引擎（≤1.5 GB）：Silero VAD + cohere ASR + Piper |
| v4.4 | 小模型 ATD 替代：Smart Turn v3（8.7 MB）+ VAD |
| v4.5–4.6 | BgThirdParty 用声纹在线自注册（CAM++ 28.3 MB，无单独采集） |
| v4.7 | 多人讨论模式（speaker 聚类、发言策略） |
| v4.8 | 主动插话（举手 → 同意 → 发言） |
| **v5** | **本文：整合 + 功能验证清单（FVT）** |
