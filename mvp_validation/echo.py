"""Local WebRTC APM. Pair actual render and capture in one PortAudio callback."""

import queue
import threading
import time

import numpy as np
import sounddevice as sd
from livekit import rtc

RATE = 48000
BLOCK = 480


def upsample(x, rate):
    if rate == RATE:
        return x
    positions = np.arange(round(len(x) * RATE / rate)) * rate / RATE
    return np.interp(positions, np.arange(len(x)), x).astype(np.float32)


def pcm(x):
    return rtc.AudioFrame(
        bytearray(np.clip(x * 32768, -32768, 32767).astype(np.int16).tobytes()),
        RATE,
        1,
        BLOCK,
    )


class Echo:
    def __init__(self):
        self.apm = rtc.AudioProcessingModule(
            echo_cancellation=True, high_pass_filter=True
        )
        self.buffer = np.empty(0, np.float32)
        self.warmup = 0
        self.started = False
        self.tail = 0
        self.mic_power = 0.0

    def process(self, render, mic, delay):
        if len(render) != BLOCK or len(mic) != BLOCK:
            raise ValueError("expected paired 10 ms frames")
        if not self.started and np.any(render):
            self.started = True
            self.warmup = 30
        self.apm.process_reverse_stream(pcm(render))
        self.apm.set_stream_delay_ms(int(np.clip(delay, 0, 500)))
        frame = pcm(mic)
        self.apm.process_stream(frame)
        # Box filter before 3:1 decimation to the 16 kHz VAD/ASR stream.
        clean = (
            np.frombuffer(frame.data, np.int16)
            .reshape(-1, 3)
            .mean(axis=1, dtype=np.float32)
            / 32768
        )
        # Residual gate only while render audio or its acoustic tail is present.
        if np.any(render):
            self.tail = 30 + delay // 10
        if self.tail > 0:
            self.tail -= 1
            self.mic_power = max(float(np.mean(mic * mic)), self.mic_power * 0.85)
            if np.mean(clean * clean) < max(1e-6, self.mic_power * 0.01):
                clean.fill(0)
        if self.warmup:
            clean.fill(0)
            self.warmup -= 1
        return clean

    def feed(self, chat, render, mic, delay, at):
        self.buffer = np.concatenate((self.buffer, self.process(render, mic, delay)))
        if len(self.buffer) >= 512:
            chat.push(self.buffer[:512], at - (len(self.buffer) - 160) / 16000)
            self.buffer = self.buffer[512:]


def duplex(args, chat):
    paired = queue.Queue(60)
    lost = threading.Event()
    echo = Echo()
    chat.sample_rate = RATE
    chat.barge = True
    chat.aec = True

    def callback(indata, outdata, frames, timing, status):
        if status or frames != BLOCK:
            lost.set()
        chat.player.render(outdata, frames, timing, status)
        delay = timing.outputBufferDacTime - timing.inputBufferAdcTime
        age = (
            max(0.01, timing.currentTime - timing.inputBufferAdcTime)
            if timing.inputBufferAdcTime > 0
            else 0.01
        )
        try:
            paired.put_nowait(
                (
                    outdata[:, 0].copy(),
                    indata[:, 0].copy(),
                    round(delay * 1000),
                    time.monotonic() - age,
                )
            )
        except queue.Full:
            lost.set()

    with sd.Stream(
        device=(args.input, args.output),
        channels=1,
        samplerate=RATE,
        blocksize=BLOCK,
        dtype="float32",
        callback=callback,
    ) as stream:
        delay_ms = round(sum(stream.latency) * 1000)
        print(
            "WebRTC AEC 外放打断模式，48 kHz，设备延迟约",
            delay_ms,
            "ms；Ctrl+C 退出",
            flush=True,
        )
        while True:
            try:
                render, mic, delay, at = paired.get(timeout=3)
            except queue.Empty:
                raise SystemExit("音频设备无数据，请检查麦克风授权和设备") from None
            if not 0 < delay <= 500:
                delay = delay_ms
            if lost.is_set():
                lost.clear()
                chat.player.paused = False
                chat.muted = True
                if chat.player.played:
                    chat.barge = False
                    print("音频失步，已降级为半双工", flush=True)
                echo = Echo()
                continue
            echo.feed(chat, render, mic, delay, at)
