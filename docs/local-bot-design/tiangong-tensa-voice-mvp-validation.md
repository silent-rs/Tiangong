# 天工·中枢 语音插件 · MVP 功能验证方案（脚本版，不依赖 tensa）

> 目的：在写正式插件 / sidecar 之前，**用 Python（推荐）或 Rust 脚本**验证 10 个核心假设，拿到阈值与数字。
> 不依赖 tensa 服务、不依赖天工 App、不依赖插件桥接。tensa 仅在可选对照里出现。
> 配套设计：`tiangong-tensa-voice-final-design.md`（v5 整合稿，§4 模型账 / §5–§9 管线与策略）。

---

## 0. 一句话

把「VAD + Smart Turn + CAM++ + Piper + ASR」这条 lite 链路**脱壳成脚本**跑一遍：输入 wav → 产出 turn 边界、speaker 标签、TTS 音频、时间戳 JSON；每条假设对应一个脚本、一个 PASS/FAIL 判据。

---

## 1. 要验证的假设（H1–H10）

| ID | 假设 | 方法 | 通过标准（Go） |
| --- | --- | --- | --- |
| **H1** | Silero VAD 能在我们的音频上稳定切出语音段 | `silero-vad` 跑 wav（16k），打印 speech segments | 与人工标注一致（语句不丢）；打印总语音时长合理 |
| **H2** | Smart Turn v3 CPU 对中文**整句/半句**有区分度 | 整句 wav vs 从中间截断的 wav → ONNX → `p_complete` | 整句 p ≥ 0.8；半句 p ≤ 0.4；分离度 ≥ 0.4 |
| **H3** | 「静音 700ms → SmartTurn ≥ 0.9 → TurnEnd」比**纯静音阈值**好 | 录一段带句内停顿的对话，比较 `silence_only` 基线 vs `VAD+SmartTurn` | 不出现「句中停顿被当结束」误判；turn end 延迟（说完 → 决策）≤ 1.5 s |
| **H4** | barge-in：播放中 VAD 语音 ≥150ms 能及时停 | 时间轴模拟：播放 TTS 音频，在 x 秒注入 interrupt wav；测「语音起始 → stop 调用」的帧差 | ≤ 150 ms（软件层；另测 wall-clock） |
| **H5** | CAM++ 对 2–3 个说话人有区分度 | 3 人各 ≥3 段 → embedding → cosine 矩阵 | 同人 cosine − 异人 ≥ 0.15（可分区间存在） |
| **H6** | 在线自注册可用：首段 → 后续分类 | 序列回放：S1 先 3 句（注册）→ 插入 S2/S3 → 判 | 分类正确率 ≥ 90%（≥15 段） |
| **H7** | Piper 中文 TTS 质量/延迟可用 | 10 句中文 → 合成 → 量 RTF、首句耗时 | RTF ≤ 0.5；首句 ≤ 500 ms；输出非空 |
| **H8** | 离线 ASR 可用（不用 tensa） | sherpa-onnx zipformer（或 faster-whisper）跑 5 个 wav | CER ≤ 15%（口语）；≤ 300 ms / 5s 音频 |
| **H9** | 状态机（turn + interject + barge-in）逻辑正确 | 纯 Python 单测（假时钟，无模型） | 25+ 条转换用例全通过 |
| **H10** | 离线端到端闭环：wav → ASR → stub LLM → TTS → wav | `h10_e2e.py` 串起 H1–H3/H7/H8 | 产出 `out.wav` + `timeline.json`；全程无错 |

---

## 2. 环境与依赖

Python 3.11+（推荐；ML 部分 Python 最快）：

```bash
python3 -m venv .venv && source .venv/bin/activate
pip install numpy soundfile onnxruntime silero-vad piper-tts sherpa-onnx psutil
# 可选：pip install faster-whisper   （H8 对照）
# 可选：sounddevice                   （实时播放，H4 真播）
```

| 模型 | 文件（HF） | 大小 | 用于 |
| --- | --- | --- | --- |
| Silero VAD | `silero-vad` pip 包内置（或 `onnx-community/silero-vad/onnx/model_int8.onnx`） | 0.64 MB | H1 / H3 |
| Smart Turn v3.2 CPU | `pipecat-ai/smart-turn-v3/smart-turn-v3.2-cpu.onnx` | 8.7 MB | H2 / H3 |
| CAM++（中文） | `csukuangfj/speaker-embedding-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx` | 28.3 MB | H5 / H6 |
| Piper zh | `rhasspy/piper-voices/zh/zh_CN/huayan/medium/zh_CN-huayan-medium.onnx(.json)` | 63.2 MB | H7 |
| sherpa zipformer（中英 int8） | `csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20`（encoder int8 182MB + decoder 13 + joiner 6.5 + tokens） | ~0.2 GB | H8 |
| （可选）whisper.cpp | `ggerganov/whisper.cpp/ggml-small-q5_1.bin`（190MB）或 `base` | 0.15–0.5 GB | H8 对照 |

合计下载 ≈ 0.3–0.5 GB。

---

## 3. 测试数据（`assets/`，全部 16k mono WAV）

- **已有**：`/tmp/rt_test/{q1,q2,intr}.wav`（转为 16k；`tto61.wav` 也可用）。
- **新录（人工，最重要）**：
  - `s1_a.wav`…：本人 ≥3 句，其中至少 1 句带**逗号停顿**（「我们看下这个方案，……大概是这样」）、1 句**半句**（「我想问一下那个……」）
  - `s2_a.wav`…：另一人（或 `say -v Meijia`）≥3 句
  - `s3_a.wav`…：第三人（`say -v "Eddy (Chinese (China mainland))"`）
  - `interrupt.wav`：「等一下，我先说」
- **组合**：
  - `dialog_single.wav`：一人多轮（≥4 轮，含句内停顿）
  - `dialog_multi.wav`：S1/S2 交替 ≥6 段 + 一次 `interrupt.wav`
- 统一转换：`ffmpeg -i in -ar 16000 -ac 1 -c:a pcm_s16le out.wav`（或 `soundfile` 重采样）。

---

## 4. 目录与脚本清单

```
mvp_validation/
  requirements.txt
  assets/                # wav（见 §3）
  models/                # §2 的 onnx 文件
  common.py              # load_wav16 / resample / report / 计时
  h1_vad.py
  h2_smartturn.py
  h3_endpoint_policy.py
  h4_bargein.py
  h5_speaker.py
  h6_enroll.py
  h7_tts.py
  h8_asr.py
  h9_fsm_test.py
  h10_e2e.py
  RESULTS.md             # 结果表（§7 模板）
```

约定：每个脚本 `python hN_*.py [assets...]` → 打印 + 写 `results/hN.json`；最后一行 `RESULT: PASS|FAIL`。

### h1_vad.py — VAD 分段
- 输入：wav 列表。用 `silero-vad` 的 `load_silero_vad()` + `get_speech_timestamps`（16k）。
- 输出 JSON：`[{file, segments:[{start_ms,end_ms}], total_ms}]`
- 看：语句是否完整切出；说话间静音段是否被正确跳过。

### h2_smartturn.py — Smart Turn 概率
- 输入：`full.wav`、`trunc.wav`（把 full 从 ~50% 处截断）。
- 预处理照官方：16k mono → **Whisper-Tiny log-mel（80 维）** → 取 8s 窗口（不足**前面**补零）→ ONNX 推理 → `p = sigmoid(logit)`。
- 输出：`{"full": 0.xx, "trunc": 0.xx}` → `PASS` 条件见 §1。

### h3_endpoint_policy.py — 端点策略对比
- 输入：`dialog_single.wav`（可多文件）。
- 同时跑两个策略并出表：
  - `silence_only`: 静音 ≥700ms 即 TurnEnd（基线）
  - `vad_smartturn`: 静音 ≥700ms → 截本轮音频 → SmartTurn → `p≥0.9` 才 TurnEnd（`0.5–0.9` 记 Eager；`<0.5` 继续等）
- 输出 JSON：`[{turn, speech_end_ms, silence_ms, p, decision, latency_ms}]`
- 人工对齐「真实句末」→ 统计误判次数与延迟。

### h4_bargein.py — 打断时延
- 方案 A（离线时间轴，先做）：TTS 音频按时钟推进；在 `t=2300ms` 注入 `interrupt.wav` 的 VAD 帧序列 → 记录「语音起始帧 → 触发 stop」的帧差 / 毫秒。
- 方案 B（可选真播）：sounddevice 播放 TTS，同时用 Mic 实时 VAD（或把 interrupt 混进输入）→ 量 wall-clock。
- 输出：`{"inject_ms": 2300, "detect_ms": ..., "delay_ms": ...}`

### h5_speaker.py — 说话人余弦
- 输入：`s1_*`, `s2_*`, `s3_*`。每段 ≥1.5s → CAM++ ONNX（输入 80 维 fbank 16k）→ embedding（192 维，L2 归一化）。
- 输出：3×3 cosine 矩阵（每格均值）+ 同人/异人 min/max。
- 看：同人−异人 margin。

### h6_enroll.py — 在线自注册
- 序列：`s1_a`（注册）→ `s1_b, s2_a, s1_c, s3_a, s2_b, s1_d…`
- 规则：cosine ≥ 0.6 同一人；否则新建；`emb = EMA`；首段标 `owner`。
- 输出：预测 speaker 序列 vs 真实 → accuracy + 混淆。

### h7_tts.py — Piper
- 10 句（含长句 30–60 字、中英混排各 1）。
- 用 `piper`（CLI 或 `piper-tts` python）→ wav → 量 `合成耗时/音频时长`（RTF）、首句墙钟延迟。
- 输出：`{"rtf": x, "first_ms": y, "durations": [...]}`

### h8_asr.py — ASR
- `sherpa-onnx` 的 zipformer 流式模型（读 wav → 分块 feed → 得文本），或 `faster-whisper`。
- 对 5 个 wav（q1/q2/intr/s1_a/s2_a）出 transcript → 人工文本对比 → 算 CER。
- 输出：`{"file": text, "cer": x, "latency_ms": y}`

### h9_fsm_test.py — 纯逻辑单测（无模型）
用假时钟驱动的两个状态机：

- `TurnFsm`：`SpeechStart → TurnTaken → … → TurnEnd`；`Eager`；`Resume`；`Backchannel`；`BargeIn`。
- `InterjectFsm`：`Listening → Requesting → (grant) → Preparing → Speaking → Listening`；`deny` / `timeout` / `resume_cancel`；节流 `min_interval`、`max_per_10min`。
- 至少 25 条用例（含边界：连续 speech、超长静音、双人交替、请求中又有人说话、grant 后立刻 barge-in）。

### h10_e2e.py — 离线闭环
- 输入 `dialog_single.wav`。
- 流水线：VAD → 端点（h3 策略）→ ASR（h8）→ **stub LLM**（`reply = "好的，我听到：" + text`，或固定回复）→ Piper（h7）→ 拼接 `out.wav`。
- 输出 `timeline.json`：每段 `{t, event, detail, ms}`（含各阶段耗时）。
- PASS：跑通、产出 `out.wav`、无异常。

---

## 5. 执行顺序（约 3 天）

| 时间 | 做什么 | 产出 |
| --- | --- | --- |
| D0 | 装依赖、下模型（~0.5GB）、录音/转 16k | `assets/`, `models/` |
| D1 | H1 → H2 → H3 → H4 | 端点阈值定下来（`endpoint_silence_ms` / `threshold` / `barge_in_ms`） |
| D2 | H5 → H6 → H7 → H8 | speaker 阈值、TTS/ASR 数字 |
| D3 | H9 → H10 → `RESULTS.md` | Go/No-Go 结论 |

---

## 6. Go / No-Go 门（MVP 通过标准）

1. **端点**：句子中间停顿不被当结束（0 次误判）；说完 → 决策 ≤ 1.5 s。
2. **barge-in**：≤ 150 ms（软件层）。
3. **speaker**：同人−异人 cosine margin ≥ 0.15 且 online 自注册准确率 ≥ 90%。
4. **TTS**：RTF ≤ 0.5；首句 ≤ 500 ms。
5. **ASR**：CER ≤ 15%（中文口语）。
6. **内存**：以上所有脚本进程的 RSS 合计 ≤ 2 GB（`psutil` 实测）。
7. **FSM**：25+ 用例全过；**E2E**：离线闭环产出 `out.wav`。

任一项不过 → 调阈值 / 换候选（见 §8），把调整写回 `RESULTS.md`。

---

## 7. `RESULTS.md` 模板

```markdown
| H | 指标 | 实测值 | 判据 | PASS/FAIL | 采用阈值 |
| --- | --- | --- | --- | --- | --- |
| H1 | VAD segments ok | ... | 一致 |  |  |
| H2 | full / trunc p | 0.97 / 0.12 | ≥0.8 / ≤0.4 |  | threshold=0.9 |
| H3 | 误判 / 延迟 | 0 / 1.1s | 0 / ≤1.5s |  | silence=700ms |
| H4 | barge-in delay | 96ms | ≤150ms |  | barge_in_ms=150 |
| H5 | same−diff cosine | 0.31 | ≥0.15 |  | speaker=0.6 |
| H6 | enroll acc | 14/15 | ≥90% |  | EMA α=0.2 |
| H7 | RTF / first | 0.21 / 180ms | ≤0.5 / ≤500ms |  |  |
| H8 | CER / latency | 8% / 120ms | ≤15% / ≤300ms |  |  |
| H9 | fsm cases | 25/25 | all |  |  |
| H10 | e2e | out.wav ok | ok |  |  |
```

---

## 8. 备选（判据不过时换）

| 假设 | 备选 |
| --- | --- |
| H1/H3 | TEN-VAD（0.32MB）；调 `endpoint_silence_ms` 400–1200 |
| H2 | Smart Turn v3.2 GPU onnx（32MB，fp32，精度 +1%）；v3.1 对比 |
| H5/H6 | `3dspeaker_speech_eres2netv2_sv_zh-cn_16k-common.onnx` 71.4MB（更准）；wespeaker zh resnet34 26.5MB |
| H7 | Kokoro-82M q8f16 86MB；sherpa VITS zh 121MB；macOS `say` 0 |
| H8 | faster-whisper small；SenseVoice int8 239MB；tensa `cohere-transcribe-nano`（可选对照） |

---

## 9. Rust 脚本（可选）

如果更愿意用 Rust（`ort` + `hound` + `cpal`）：
- 优点：之后可以直接演进成 sidecar 的 `vad.rs` / `endpoint.rs` / `speaker.rs`；能测 cpal 采放音（H4 真播）。
- 缺点：ONNX 推理/预处理（Whisper mel、fbank）要自己写，比 Python 慢 3–5×。
- 建议：**MVP 用 Python 拿数字，Rust 只做「cpal 采集/播放 + 时延」两个小验证（H4 真播、H1 真麦）**。Python 的结论（阈值、模型、格式）直接搬进 Rust。

## 10. 与正式实现的映射

| 验证项 | 落到 sidecar 模块 |
| --- | --- |
| H1–H3 | `vad.rs` / `endpoint.rs` / `turn.rs`（阈值来自 RESULTS.md） |
| H4 | `playback.rs` 的 barge-in 逻辑 + `voice.rs` 主循环 |
| H5–H6 | `speaker.rs` |
| H7 | `tts.rs`（Piper） |
| H8 | `asr.rs`（sherpa/whisper；或 tensa cohere） |
| H9 | `turn.rs` / `interject.rs` 的 Rust 单测（把 Python 用例照搬） |
| H10 | `voice.rs` 主循环骨架 |

---

## 11. 可选：tensa 仅在对照里出现

- H8 用 tensa `POST /v1/audio/transcriptions`（`cohere-transcribe-nano`）与 sherpa 对比 CER/延迟（可选）。
- H2 可选与 ATP/ATD 对照（已有 `/tmp/rt_test/atd_session_client.mjs` 的 `ChunkResult` 日志，可复用）。
- 其余全部不需要 tensa。
