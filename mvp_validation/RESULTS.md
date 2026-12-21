# 本地语音 MVP 验证记录

基线 `9096a454`，macOS / Python 3.12.9。依据 `docs/local-bot-design/tiangong-tensa-voice-mvp-validation.md`。**调整后的合成样本测试通过，允许进入真人验证；不是原始默认参数全部通过，也不是实时插件验收。**

## 复跑

从仓库根目录执行。首次需要 uv、ffmpeg 和 macOS 中文语音（Tingting、Eddy、Flo）。模型、语料、虚拟环境和结果仅保存在本机。`fixtures.py` 会重建同名样本，勿覆盖人工录音。

```sh
cd mvp_validation
uv venv --python 3.12
source .venv/bin/activate
uv pip install -r requirements.txt
python download.py
python fixtures.py
python run.py                 # 离线，H10 用 stub
python run.py --magpie        # 真实会话，向 Magpie 提交识别文本和对话历史，可能消耗额度
```

已有环境只需 `cd mvp_validation && .venv/bin/python run.py --magpie`。H10 单跑默认真实模型，`--offline` 切换基线；H4 单跑需先运行 H7。Magpie 从 `${TIANGONG_ROOT:-/tmp/tiangong-root}/models.json` 读取唯一的 magpie/deepseek 条目，限本机 Anthropic 接口，模型 `raccoon/sn-deepseek-v4-1-flash-1214-p`，不复制密钥。失败不回退 stub。脚本使用本地音频，只有真实会话需要网关。

## 实测（Magpie 套件）

| 项目 | 实测 | 判据与结论 |
|---|---|---|
| H1 Silero | 5/5 段，语音 12.344 s | 对齐合成标注 ±250 ms，通过 |
| H2 Smart Turn v3.2 | 整句 0.914，截半 0.114 | ≥0.8、≤0.4、差≥0.4，通过 |
| H3 端点 | 4 轮，误切/遗漏 0/0，最大约 1232 ms | ≤1500 ms，调整后通过 |
| H4 打断 | 注入 2300 ms，暂停 2396 ms，计算 0.27 ms | 软件时间轴 ≤150 ms，提前暂停通过；原始策略失败 |
| H5 CAM++ | 同异人均值差 0.514，最小同人 0.686，最大异人 0.670 | ≥0.15 且有间隔，通过 |
| H6 在线注册 | 15/15，含首次注册，EMA 0.2 | ≥90%，阈值 0.70 通过 |
| H7 Piper huayan | 10 句，RTF 0.0216，首句 56 ms，另加载 127 ms | ≤0.5、≤500 ms，通过；首次安装后曾测到首句 522 ms，冷启动有波动 |
| H8 Zipformer | 5 句 CER 6.25%，按 5 秒折算最慢 189 ms | ≤15%、≤300 ms，通过 |
| H9 FSM | 39/39 | ≥25 且全通过 |
| H10 | 4 轮真实会话 7.72 s，输出 15.34 s / 22050 Hz；离线 4 轮 1.61 s | 两套 WAV 和 timeline 均生成，通过 |

真实四次模型请求约 1976、1161、1953、943 ms。H10 为批处理，不含等人说话、真实播放或音频设备时延。`results/suite.json` 和 `suite_offline.json` 记录套件内各阶段 psutil RSS 和系统峰值。`run.py` 在单一进程依次执行，真实/离线峰值分别 1.178/1.240 GB（门槛 2 GB）；不含独立网关。分别启动十个独立解释器时，各次 RSS 快照相加超过 2 GB，不推荐并行部署，未验证十进程并发。`results/h*.json` 为最新一次各项测量；`results/out.wav`、`results/timeline.json` 为真实模型产物，`results/offline/` 为对照。

## 取舍与复核边界

- Silero 和 CAM++ 由 sherpa-onnx 加载；Smart Turn 按[官方推理](https://github.com/pipecat-ai/smart-turn/blob/main/inference.py)做 Whisper 特征，输出已含 sigmoid。纯 700 ms 静音误切一次；严格 p≥0.9 漏掉 4 个句末。保留 700 ms 语义判断，连续静音 1100 ms 兜底。样本停顿为 900/1300 ms，不能推断更长句中停顿也能识别。
- Silero 最短语音 150 ms 实际需 224 ms 才触发；改为 32 ms 预暂停，再用完整语段判断是否达 250 ms，短附和保留播放。96 ms 只代表暂停点，不是确认取消时间。未做真扬声器、麦克风或回声消除测试。
- 0.60 阈值把两种音色合并（10/15）；0.70 在同一组样本调参，尚无独立留出集。三种合成音色各五句，ASR 使用已知原文，不把未标注旧录音当真值。正式放行前需真人录音、独立人工标注、噪声和不同停顿长度复测，并人工听评 TTS。H1/H3 可传 WAV 路径，需同名 JSON 标注，格式见 `assets/dialog_single.json`。

## 麦克风实时对话（live.py）

在本目录执行，首次运行需在系统设置 → 隐私与安全性 → 麦克风允许启动脚本的终端。Ctrl+C 停止。实时模式不落盘录音，终端会显示转写和回复。

```sh
.venv/bin/python live.py --list                   # 查看设备编号
.venv/bin/python live.py --check                  # 3 秒本地检测，输出静音，不识别
.venv/bin/python live.py --offline                # 本地复读测试
.venv/bin/python live.py                          # 外放模式，发送文字至 Magpie
.venv/bin/python live.py --headphones             # 耳机模式，允许插话
.venv/bin/python live.py --replay --offline       # 不打开设备的四轮回放
.venv/bin/python -m unittest test_live
```

可加 `--input 编号 --output 编号`。默认在请求、播音及末尾 600 ms（另计设备输出延迟） 暂停识别以避免自激，不是声学回声消除。`--headphones` 不会切换设备，仅当输出设备名称识别为耳机时开启打断，否则自动使用外放模式。耳机模式持续监听，短附和先暂停再恢复，持续发声清空旧队列；取消不保证立即终止在途 HTTP 请求，旧结果按代次丢弃。对话上下文保留最近八轮完整文本，不追踪实际听到的位置。单次输入最长约 30 秒。实时入口暂不做声纹鉴权。

已验证：设备枚举和采样率查询，离线及 Magpie 流式四轮回放、播放回调、五项测试。回放不占用物理设备，未验收真实麦克风采集及扬声器听感。H1–H10 表为前次基线，重新运行会刷新对应 JSON。

### 可选 Tensa 语音输出

`.venv/bin/python live.py --tts tensa --headphones` 使用本机 `127.0.0.1:8420/v1/audio/speech` 的 `voxcpm2-8bit`，将分句文字发送给本机服务，流式播放 48 kHz 单声道 PCM16。使用外放时去掉 `--headphones`。加 `--replay` 可不打开设备验证四轮链路。默认仍为 `--tts piper`；`--offline` 关闭 DeepSeek，不会关闭显式选择的 Tensa 本机服务。

### 跨平台外放打断（实验）

```sh
python live.py --tts tensa --aec
python live.py --tts piper --offline --aec
python -m unittest test_echo test_live
```

在 mvp_validation 的 Python 3.12 虚拟环境中安装 requirements.txt。Windows 可用 `.venv\Scripts\python.exe`，Linux 需系统 PortAudio。LiveKit RTC 1.4.0 提供 macOS、Windows、Linux 原生轮子，仅调用本机 WebRTC APM，不建房间、不上传音频。不同平台仍需准备对应模型及 Magpie 本机网关（TIANGONG_ROOT 指向含 models.json 的目录）；Tensa 需另行提供本机服务；fixtures.py 生成测试语料仅适用 macOS。

`--aec` 不与耳机参数混用。要求输入输出同一 PortAudio 主机接口、支持 48 kHz 单声道双工。每 10 ms 配对实际播放与麦克风数据，使用声卡时间戳估计延迟；首播保护 300 ms，抑制残余回声。输出后短时间内转写与助手近期文本高度相似时丢弃并退回半双工，故意复述也可能触发；播音后丢帧同样降级。恢复需重启。设备不支持或仍有串音时去掉 `--aec`。实际扬声器、混响及 Windows/Linux 设备尚未验收。合成回声测试使用 40/120 ms 延迟和一次反射，并在第 6 秒加入插话；衰减包含残余门限效果，不代表实际房间表现。

### Tensa 固定音色

`--tts tensa` 首次使用 customer-assistant 预设生成 `assets/tensa-voice.wav`，不是用户录音。以后每个分句、每次启动通过 `refAudioBase64` 复用它。文件仅保存在本机，跨机器需要复制该文件；丢失时会生成新音色。`python voice_check.py` 用相同四句分别合成自由及固定音色，在 `results/voice-free.wav` 和 `results/voice-fixed.wav` 试听。一次 CAM++ 六对句间余弦均值 0.161 → 0.762，最低 −0.006 → 0.731；并非主观音质或逐次确定性保证。

### Zipformer 重复字排查

旧版 H8 的 6.25% 为全 INT8 基线。固定同一份 16 kHz 合成语音，仅将解码器换为同版本 `decoder-epoch-99-avg-1.onnx`（本地 `decoder-fp32.onnx`），编码器及 joiner 保留 INT8。原始识别结果“八大行行行星星星”恢复为“八大行星”，“天上的星星亮晶晶”“谢谢你帮我看看这个问题”正确，无文本去重。H8 五句合成语料 CER 0%，折算 5 秒最慢 190 ms。旧环境运行 `python download.py` 补齐新文件并重启；未保留现场录音，不能推断真人准确率。

## 多人讨论验证（设计 §8–9，CLI）

```sh
python live.py --discussion --tts tensa --aec
python live.py --discussion question --share-context --tts tensa --aec
python discussion_check.py
python discussion_check.py --magpie --tts tensa
python -m unittest test_discussion test_live test_echo
```

`addressed` 默认只回答点名（建议说“小助手”，天工有同音识别风险）。`question` 另在问句结束静音约 1500 ms 后终端举手；4 秒内开始说“可以”才授权，“不用”、超时或继续发言撤回；间隔 60 秒、十分钟最多三次。`free` 每轮回答。`--share-context` 会随回答请求发送包括当前在内最多 8 条近期发言和既有会话历史，开启前应告知参与者；不加则旁听内容不提交，不能总结未提交的讨论。短音频可能漏识别，空结果不授权。首个有效声纹标 S1·我，不是身份认证。实时声纹和旁听记录仅在内存，重启重新学习。

三种合成音色六次发言（含“可以”），使用 live.py 逐帧输入及软件播放回调，前四次仅听，授权和直接点名各回复一次。CAM++ 预测 S1/S2/S3/S1/裁决不入记录/S1；首轮总结误判共识，增加明确保留分歧提示后重测正确列出上午和下午三点两个候选及备资料任务。S2 的“更合适”漏了“适”，非逐字无误。合成验证脚本记录 results/discussion.json、discussion.wav；默认离线验证不访问会话服务，缺少样本时需 macOS say 生成。双人交替 7 段、短音不注册、策略、裁决、超时及节流见 test_discussion.py。

限界：按轮聚类，不做重叠语音分离；换人过快可能合并。合成回放不验证物理设备、实时抢话、UI 卡片、参与者改名或持久化。授权可由任一发言者给出。未接正式插件或 central-hub。

### 真人反馈后的讨论模式修订

`--discussion question` 默认最多登记两位人类，其他人数用 `--max-speakers 3` 等显式设置。声纹匹配与新建分开，弱匹配不更新中心，相似度差距不足或长段首尾声纹冲突标 S?，不作身份认证。两音色加噪、衰减和延迟反射 10 段交替测试均正确；不代表真实房间准确率。S1 仅表示首个有效声音。

举手短句「我可以补充一句吗？」在启动时用当前 TTS 合成缓存，不发给 DeepSeek。播完并经过保护时间后计 4 秒；明确同意才发言，复合闲聊不授权。处理“天空你有什么想说的吗说一下”等特定同音点名，直接回复。实际回放 `python discussion_check.py --magpie --tts tensa` 包含申请及两次回答；同音点名另以文本加模拟游戏上下文测试。真人抢话和混合语音仍需实测。

### 讨论点名与延迟诊断

“天空给我们呢总结一下”“天空你在吗”原本分别进入旁听和举手；现按同音点名直接回复。天工回答播放结束后 15 秒内下一轮明确总结指令可省略点名，普通闲聊不自动发送。`--share-context` 仍只附最近 8 条发言，不是全程会议记录。终端显示路由、模型请求开始、首段正文和首段音频入队；两项耗时均从开始请求算起，不是纯 thinking 或扬声器出声耗时。三条现场文本配模拟上下文重放均成功触发回复，非现场录音复现。音频失步保护和模型路由独立。

### Speaker Diarization 实验：自动发言人数与轮内切分

首次 `python download.py` 下载 [pyannote segmentation 3.0 ONNX](https://huggingface.co/onnx-community/pyannote-segmentation-3.0)（约 6 MB）。`python live.py --tts tensa --aec --discussion auto --share-context` 使用自动人数 + question 策略，不按人数放宽发言权限；也可 `--discussion addressed --diarize`。默认无人数上限，可用 `--max-speakers` 限制。原命令不加新参数仍走旧路径。自动模式不把 S1 当作本人。声纹仅驻留内存，重启重新学习。

当前为按轮处理：端点后每 10 秒分块，pyannote 检测局部说话人及重叠，逐段 Zipformer 转写，CAM++ 跨轮余弦匹配。至少两段不重叠的有效证据、每段 ≥1.2 秒、累计 ≥3 秒且匹配足够明确后确认，候选 30 秒到期，活跃窗口 60 秒。S? 未确认；重叠不登记、不单独唤醒。一次捕获只有最后一段可触发回复，之前内容仅作讨论背景。计数是发言声音估计，不是身份鉴定。未做重叠语音源分离、全程 DER 验收或长会话实测；分块边界可能切词，连续多人时 ASR 有漏字错字，较长语音同步推理可能造成积压。

`python -m unittest test_diarization test_discussion test_echo test_live`：32 项通过。三合成音色两轮无停顿交替，逐帧回放人数由 3 候选变为 3 确认，见 results/diarization.json；另测 1→2 人、重叠、过期、返回身份及发言路由。原声纹阈值及旧三人回放不代表新模式真人精度。
