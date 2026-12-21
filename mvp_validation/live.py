"""Microphone conversation. Audio stays in memory. Use --aec for speaker barge-in or --headphones for isolated audio."""

import argparse
import json
import queue
import threading
import time
from collections import deque
from http.client import HTTPException

import numpy as np
import sounddevice as sd

import h2_smartturn as turn
import h7_tts as tts
import h8_asr as asr
from common import A, wav
from h1_vad import detector
from h10_e2e import Magpie

FRAME = 512
RATE = 16000


class Listener:
    def __init__(self):
        self.vad = detector(0.032, silence=0.064)
        self.pre = deque(maxlen=12)
        self.frames = []
        self.pos = 0
        self.end = None
        self.checked = False
        self.confirmed = False

    def feed(self, frame, busy):
        """One 32 ms frame. Pause speculatively; cancel only for sustained speech."""
        self.pos += FRAME
        self.vad.accept_waveform(frame)
        active = self.vad.is_speech_detected()
        event = None
        if self.frames:
            self.frames.append(frame)
        else:
            self.pre.append(frame)
        if active:
            if not self.frames:
                self.frames = list(self.pre)
                self.pre.clear()
                event = "pause" if busy else "start"
            self.end = None
            self.checked = False
            # Include VAD context and trailing hangover before confirming an interruption.
            if (
                not self.confirmed
                and self.pos - self.vad.current_segment.start >= RATE * 0.42
            ):
                self.confirmed = True
                event = "cancel" if busy else "speech"
        while not self.vad.empty():
            seg = self.vad.front
            if not active:
                self.end = seg.start + len(seg.samples)
            self.vad.pop()
        if not self.frames:
            return event, None
        if self.end is not None and not self.confirmed and busy:
            self.frames = []
            self.end = None
            return "resume", None
        gap = 0 if self.end is None else self.pos - self.end
        finish = len(self.frames) * FRAME >= RATE * 30 or gap >= RATE * 1.1
        if not finish and gap >= RATE * 0.7 and not self.checked:
            self.checked = True
            finish = turn.predict(np.concatenate(self.frames)[:-gap]) >= 0.9
        if not finish:
            return event, None
        self.gap_ms = gap // 16
        audio = np.concatenate(self.frames)
        self.frames = []
        self.end = None
        self.confirmed = False
        self.checked = False
        if active:
            self.vad.reset()
            self.pos = 0
        return "end", audio[: len(audio) - gap]


def sentences(response, started=None):
    buf = ""
    for line in response:
        if not line.startswith(b"data:"):
            continue
        raw = line[5:].strip()
        if raw == b"[DONE]":
            break
        obj = json.loads(raw)
        kind = obj.get("type")
        delta = obj.get("delta", {})
        if kind == "error" or delta.get("stop_reason") == "max_tokens":
            raise RuntimeError("stream error")
        if kind == "message_stop":
            break
        if delta.get("type") != "text_delta":
            continue
        if started is not None and delta["text"]:
            print(
                f"[DeepSeek] 首段正文 {(time.monotonic() - started) * 1000:.0f} ms",
                flush=True,
            )
            started = None
        for ch in delta["text"]:
            buf += ch
            if (
                ch in "。！？!?；\n"
                or len(buf) >= 100
                or (ch in "，、," and len(buf) >= 8)
            ):
                if buf.strip():
                    yield buf.strip()
                buf = ""
    else:
        raise RuntimeError("incomplete stream")
    if buf.strip():
        yield buf.strip()


class Playback:
    def __init__(self):
        self.lock = threading.Lock()
        self.chunks = deque()
        self.generation = 0
        self.paused = False
        self.pending = False
        self.tail = 0
        self.played = 0

    def cancel(self):
        with self.lock:
            self.generation += 1
            self.chunks.clear()
            self.pending = False
            self.paused = False

    def render(self, out, frames, timing, status):
        out.fill(0)
        with self.lock:
            if self.paused:
                return
            i = 0
            while self.chunks and i < frames:
                x = self.chunks.popleft()
                n = min(len(x), frames - i)
                out[i : i + n, 0] = x[:n]
                i += n
                if n < len(x):
                    self.chunks.appendleft(x[n:])
            if i:
                latency = (
                    max(0, timing.outputBufferDacTime - timing.currentTime)
                    if timing is not None
                    else 0
                )
                self.tail = time.monotonic() + latency + 0.60
                self.played += i

    @property
    def busy(self):
        return self.pending or bool(self.chunks)


TENSA_RATE = 48000


class TensaError(RuntimeError):
    pass


def fixed_voice(path=A / "tensa-voice.wav"):
    """Persist only synthetic speech, never microphone or conversation audio."""
    import base64
    import io

    import soundfile as sf

    if not path.exists():
        print("首次生成天工固定参考音色…", flush=True)
        audio = np.concatenate(
            list(
                tensa_audio(
                    "你好，我是天工，很高兴和你聊天。今天想聊些什么呢？",
                    voice="customer-assistant",
                )
            )
        )
        if len(audio) < TENSA_RATE * 2 or not np.any(audio):
            raise TensaError("参考音频过短或为空")
        buf = io.BytesIO()
        sf.write(buf, audio, TENSA_RATE, format="WAV", subtype="PCM_16")
        path.parent.mkdir(parents=True, exist_ok=True)
        try:
            with path.open("xb") as f:
                f.write(buf.getvalue())
        except FileExistsError:
            pass
    data = path.read_bytes()
    try:
        info = sf.info(io.BytesIO(data))
    except sf.LibsndfileError as exc:
        raise TensaError(f"无法读取参考音色：{path}") from exc
    if info.format != "WAV" or info.channels != 1 or not 2 <= info.duration <= 15:
        raise TensaError(f"参考音色需要 2–15 秒单声道 WAV：{path}")
    return base64.b64encode(data).decode("ascii")


def tensa_audio(text, reference=None, *, voice=None):
    from urllib.request import ProxyHandler, Request, build_opener

    from h10_e2e import NoRedirect

    payload = {
        "model": "voxcpm2-8bit",
        "input": text,
        "response_format": "pcm",
        "stream": True,
    }
    if reference:
        payload["refAudioBase64"] = reference
    if voice:
        payload["voice"] = voice
    request = Request(
        "http://127.0.0.1:8420/v1/audio/speech",
        json.dumps(payload).encode(),
        {"Content-Type": "application/json"},
    )
    try:
        with build_opener(ProxyHandler({}), NoRedirect()).open(
            request, timeout=20
        ) as response:
            headers = response.headers
            if (
                headers.get_content_type() != "audio/pcm"
                or headers.get("x-audio-sample-rate", headers.get_param("rate"))
                != str(TENSA_RATE)
                or headers.get_param("channels", "1") != "1"
                or headers.get_param("format", "s16le") != "s16le"
            ):
                raise TensaError("Tensa 返回的音频不是 48 kHz 单声道 PCM16")
            received = False
            while data := response.read(1920):
                if len(data) % 2:
                    raise TensaError("Tensa PCM 数据不完整")
                received = True
                yield np.frombuffer(data, dtype="<i2").astype(np.float32) / 32768
            if not received:
                raise TensaError("Tensa 未返回音频")
    except (OSError, HTTPException) as exc:
        raise TensaError(
            "请检查本机 Tensa :8420 和 voxcpm2-8bit，或改用 --tts piper"
        ) from exc


def resembles_echo(text, reference):
    from difflib import SequenceMatcher

    def normalize(s):
        return "".join(c for c in s.casefold() if c.isalnum())

    heard, spoken = normalize(text), normalize(reference)
    if len(heard) < 4:
        return False
    if heard in spoken:
        return True
    blocks = SequenceMatcher(None, heard, spoken, autojunk=False).get_matching_blocks()
    return len(heard) >= 8 and sum(b.size for b in blocks if b.size >= 2) >= 0.8 * len(
        heard
    )


class Chat:
    def __init__(self, offline=False, barge=False, backend="piper"):
        self.client = None if offline else Magpie()
        self.model = asr.load()
        self.voice = tts.load() if backend == "piper" else None
        self.reference = fixed_voice() if backend == "tensa" else None
        self.sample_rate = (
            TENSA_RATE if self.voice is None else self.voice.config.sample_rate
        )
        turn.load()
        self.listener = Listener()
        self.player = Playback()
        self.barge = barge
        self.aec = False
        self.last_output = ""
        self.output_at = 0
        self.jobs = queue.Queue(1)
        self.history = []
        self.muted = False
        self.completed = 0
        self.failed = 0
        self.discussion = None
        self.diarizer = None
        self.worker = threading.Thread(target=self.work, daemon=True)
        self.worker.start()

    def work(self):
        while True:
            job = self.jobs.get()
            if job is None:
                return
            gen, audio = job
            p = self.player
            try:
                text = audio if self.discussion else asr.transcribe(self.model, audio)
                if gen != p.generation or not text:
                    continue
                if (
                    not self.discussion
                    and self.aec
                    and self.barge
                    and time.monotonic() - max(self.output_at, p.tail) < 4
                    and resembles_echo(text, self.last_output)
                ):
                    self.barge = False
                    self.muted = True
                    print("疑似回声，已丢弃并切换半双工", flush=True)
                    continue
                if not self.discussion:
                    print("你：", text, flush=True)
                messages = self.history[-16:] + [{"role": "user", "content": text}]
                answer = ""
                if self.client:
                    started = time.monotonic()
                    print("[DeepSeek] 正在请求…", flush=True)
                    with self.client.request(messages, stream=True) as response:
                        for sentence in sentences(response, started):
                            if not self.speak(
                                gen, sentence, started if not answer else None
                            ):
                                break
                            answer += sentence
                else:
                    answer = (
                        "已获准参与讨论。" if self.discussion else "我听到：" + text
                    )
                    self.speak(gen, answer)
                if gen == p.generation:
                    if not answer:
                        raise RuntimeError("empty response")
                    self.history = messages + [{"role": "assistant", "content": answer}]
                    self.completed += 1
            except (
                RuntimeError,
                OSError,
                ValueError,
                KeyError,
                TypeError,
                HTTPException,
                EOFError,
            ) as exc:
                if gen == p.generation:
                    self.failed += 1
                    print(
                        "对话失败，可继续说话：",
                        str(exc) if isinstance(exc, TensaError) else type(exc).__name__,
                        flush=True,
                    )
            finally:
                with p.lock:
                    if gen == p.generation:
                        p.pending = False

    def speak(self, gen, text, started=None):
        p = self.player
        if gen != p.generation:
            return False
        chunks = (
            tensa_audio(text, self.reference)
            if self.voice is None
            else (tts.synth(self.voice, text),)
        )
        first = True
        for audio in chunks:
            if self.voice is not None and self.sample_rate == 48000:
                from echo import upsample

                audio = upsample(audio, self.voice.config.sample_rate)
            with p.lock:
                if gen != p.generation:
                    return False
                if getattr(self, "aec", False) and first:
                    self.last_output = (self.last_output + text)[-180:]
                    self.output_at = time.monotonic()
                    first = False
                p.chunks.append(audio)
            if started is not None:
                print(
                    f"[TTS] 请求至首段音频入队 {(time.monotonic() - started) * 1000:.0f} ms",
                    flush=True,
                )
                started = None
        print("天工：", text, flush=True)
        return True

    def show_people(self, now):
        counts = self.diarizer.people.counts(now)
        if self.people_counts != counts:
            self.people_counts = counts
            print(
                f"人类发言者：已确认 {counts[0]}，近一分钟活跃 {counts[1]}，候选 {counts[2]}",
                flush=True,
            )

    def enable_discussion(self, policy, share, limit=None, diarize=False):
        from discussion import Discussion, Speakers

        self.diarizer = None
        if diarize or policy == "auto":
            from diarization import Diarizer

            self.diarizer = Diarizer(limit)
            self.people_counts = None
            print("说话人分割：自动估计人数；至少两段独立发言后确认", flush=True)
        else:
            limit = limit or 2
            self.speakers = Speakers(limit)
        # Do not implicitly send private conversation while the count is uncertain.
        if policy == "auto":
            policy = "question"
        self.discussion = Discussion(policy, share)
        self.invitation = None
        if policy == "question":
            phrase = "我可以补充一句吗？"
            self.invitation = (
                np.concatenate(list(tensa_audio(phrase, self.reference)))
                if self.voice is None
                else tts.synth(self.voice, phrase)
            )
        print(
            "讨论策略：",
            policy,
            "人数上限",
            limit or "自动",
            "共享最近发言" if share else "只提交触发回复的发言",
            flush=True,
        )

    def ask_permission(self):
        clip = self.invitation
        if self.voice is not None and self.sample_rate != self.voice.config.sample_rate:
            from echo import upsample

            clip = upsample(clip, self.voice.config.sample_rate)
        self.discussion.fsm.deadline = None
        self.last_output = "我可以补充一句吗？"
        self.output_at = time.monotonic()
        with self.player.lock:
            self.player.chunks.append(clip)
        print("🙋 天工：我可以补充一句吗？", flush=True)

    def push(self, frame, captured_at=None):
        p = self.player
        if captured_at is None:
            captured_at = time.monotonic()
        if not self.barge and (p.busy or captured_at < p.tail):
            self.muted = True
            return
        if self.muted:
            self.listener = Listener()
            self.muted = False
        meeting = self.discussion
        at = round(captured_at * 1000)
        if meeting and getattr(self, "diarizer", None) and not self.listener.frames:
            self.show_people(at)
        if meeting and not p.busy and self.completed > meeting.seen_replies:
            meeting.seen_replies = self.completed
            meeting.answered(at)
        asking = (
            meeting
            and meeting.fsm.state == "Requesting"
            and meeting.fsm.deadline is None
        )
        if asking and not p.busy and captured_at >= p.tail:
            meeting.fsm.deadline = at + 4000
            print("请在 4 秒内说「可以」或「不用」", flush=True)
            asking = False
        # Even a short response such as 可以 is a decision, not a backchannel.
        event, audio = self.listener.feed(frame, p.busy and not asking)
        if asking and event == "start":
            p.cancel()
        if meeting:
            meeting.playback(p.busy, at)
            if event in ("start", "pause"):
                meeting.start(at)
            elif event == "resume":
                meeting.finish("S?", "", at)
            elif (
                not self.listener.frames
                and audio is None
                and not p.busy
                and meeting.tick(at)
            ):
                self.ask_permission()
        if event == "pause":
            p.paused = True
        if event == "resume":
            p.paused = False
        if event == "cancel":
            p.cancel()
            print("已打断", flush=True)
        if audio is not None:
            if meeting:
                if self.diarizer:
                    parts = self.diarizer.decode(audio, self.model)
                    text = "".join(r[3] for r in parts)
                else:
                    text = asr.transcribe(self.model, audio)
                if (
                    self.aec
                    and self.barge
                    and captured_at - max(self.output_at, p.tail) < 4
                    and resembles_echo(text, self.last_output)
                ):
                    self.barge = False
                    self.muted = True
                    meeting.finish("S?", "", at)
                    print("疑似回声，切换半双工")
                    return
                end = at + 32 - self.listener.gap_ms
                if self.diarizer:
                    rows = self.diarizer.align(audio, parts, end)
                    self.show_people(at)
                    audio = meeting.route_rows(rows, end)
                else:
                    speaker = self.speakers.identify(audio) if text else "S?"
                    audio = meeting.finish(speaker, text, end)
                if not audio:
                    return
            p.cancel()
            p.pending = True
            try:
                self.jobs.get_nowait()
            except queue.Empty:
                pass
            self.jobs.put((p.generation, audio))

    def close(self):
        self.player.cancel()
        try:
            self.jobs.get_nowait()
        except queue.Empty:
            pass
        self.jobs.put(None)
        self.worker.join(timeout=2)


def replay(chat):
    # Drain using the same playback callback without opening hardware.
    out = np.empty((chat.sample_rate // 50, 1), np.float32)
    x = wav(A / "dialog_single.wav")
    for i in range(0, len(x) - FRAME + 1, FRAME):
        chat.push(x[i : i + FRAME])
        deadline = time.monotonic() + 60
        while chat.player.busy:
            chat.player.render(out, len(out), None, None)
            if time.monotonic() > deadline:
                raise TimeoutError("replay")
            time.sleep(0.002)
        chat.player.tail = 0
    print("完成轮数", chat.completed, "播放采样数", chat.player.played)
    if chat.completed != 4 or chat.failed or not chat.player.played:
        raise SystemExit("回放失败")


def configure_output(args, chat):
    device = sd.query_devices(args.output, kind="output")
    name = device["name"]
    # Pin the checked device instead of resolving the default again at open.
    args.output = device["index"]
    if chat.barge and not any(
        label in name.casefold()
        for label in ("headphone", "headset", "airpods", "earbuds", "耳机", "耳麦")
    ):
        chat.barge = False
        print("未识别为耳机，已忽略 --headphones，防止回声自激。")
    print(
        "输出设备：",
        name,
        "耳机打断模式" if chat.barge else "外放防回声模式",
        flush=True,
    )


def devices(args, chat):
    if chat:
        configure_output(args, chat)
    q = queue.Queue(32)
    lost = threading.Event()

    def capture(data, frames, timing, status):
        if status:
            lost.set()
        try:
            age = (
                max(frames / RATE, timing.currentTime - timing.inputBufferAdcTime)
                if timing.inputBufferAdcTime > 0
                else frames / RATE
            )
            q.put_nowait((time.monotonic() - age, data[:, 0].copy()))
        except queue.Full:
            lost.set()

    def output(data, frames, timing, status):
        if chat:
            chat.player.render(data, frames, timing, status)
        else:
            data.fill(0)

    sr = chat.sample_rate if chat else 22050
    with (
        sd.OutputStream(
            device=args.output,
            channels=1,
            samplerate=sr,
            blocksize=sr // 50,
            dtype="float32",
            callback=output,
        ),
        sd.InputStream(
            device=args.input,
            channels=1,
            samplerate=RATE,
            blocksize=FRAME,
            dtype="float32",
            callback=capture,
        ),
    ):
        print("设备检测中" if not chat else "开始聆听，Ctrl+C 退出", flush=True)
        start = time.monotonic()
        count = 0
        peak = 0
        while chat or time.monotonic() - start < 3:
            try:
                captured_at, frame = q.get(timeout=3)
            except queue.Empty:
                raise SystemExit("没有音频输入，请检查麦克风权限") from None
            if lost.is_set():
                lost.clear()
                if chat:
                    chat.listener = Listener()
                    chat.player.paused = False
                print("音频丢帧，已重置检测")
                continue
            if chat:
                chat.push(frame, captured_at)
            else:
                count += 1
                peak = max(peak, float(np.max(abs(frame))))
        print("收到帧数", count, "非静音", peak > 0)
        if not peak:
            raise SystemExit("输入全零，请检查麦克风授权和静音设置")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("list", "check", "replay", "offline", "headphones"):
        parser.add_argument("--" + name, action="store_true")
    for name in ("input", "output"):
        parser.add_argument("--" + name, type=int)
    parser.add_argument(
        "--tts",
        choices=("piper", "tensa"),
        default="piper",
        help="语音输出：Piper（默认）或本机 Tensa VoxCPM2",
    )
    parser.add_argument(
        "--aec", action="store_true", help="WebRTC 外放回声消除并允许打断"
    )
    parser.add_argument(
        "--discussion",
        nargs="?",
        const="addressed",
        choices=["addressed", "question", "free", "auto"],
    )
    parser.add_argument(
        "--share-context", action="store_true", help="回答时附上最近讨论内容"
    )
    parser.add_argument(
        "--max-speakers", type=int, help="可选人数上限，自动分割模式默认不设限"
    )
    parser.add_argument(
        "--diarize", action="store_true", help="讨论模式启用轮内分割及自动人数估计"
    )
    args = parser.parse_args()
    if args.diarize and not args.discussion:
        parser.error("--diarize 需要 --discussion")
    if args.max_speakers is not None and not 1 <= args.max_speakers <= 16:
        parser.error("--max-speakers 应为 1 至 16")
    if args.discussion and args.replay:
        parser.error("讨论回放请运行 discussion_check.py")
    if args.share_context and not args.discussion:
        parser.error("--share-context 仅用于讨论模式")
    if args.aec and (args.headphones or args.replay or args.check or args.list):
        parser.error("--aec 用于实时外放，不与耳机、回放或设备检查组合使用")
    if args.list:
        print(sd.query_devices())
        return
    if args.check:
        devices(args, None)
        return
    print(
        "离线复读" if args.offline else "识别文本将发往 Magpie DeepSeek；不保存录音",
        flush=True,
    )
    chat = Chat(args.offline, args.headphones, args.tts)
    if args.discussion:
        chat.enable_discussion(
            args.discussion, args.share_context, args.max_speakers, args.diarize
        )
    print("TTS:", args.tts, chat.sample_rate, "Hz", flush=True)
    try:
        if args.aec:
            from echo import duplex

            duplex(args, chat)
        elif args.replay:
            replay(chat)
        else:
            devices(args, chat)
    finally:
        chat.close()


if __name__ == "__main__":
    try:
        main()
    except TensaError as exc:
        raise SystemExit(str(exc)) from None
    except KeyboardInterrupt:
        print("已停止")
    except sd.PortAudioError as exc:
        raise SystemExit(
            f"音频设备不可用：{exc}。请检查设备编号及系统设置 → 隐私与安全性 → 麦克风"
        ) from None
