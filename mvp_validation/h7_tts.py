import numpy as np
import soundfile as sf
from piper_tts import PiperVoice

from common import M, R, now, report
from fixtures import texts


def load():
    return PiperVoice.load(M / "voice.onnx")


def synth(voice, text):
    x = np.concatenate([chunk.audio_float_array for chunk in voice.synthesize(text)])
    if not np.isfinite(x).all() or not np.any(x):
        raise ValueError("silent TTS")
    return x


if __name__ == "__main__":
    start = now()
    voice = load()
    cold = now() - start
    sr = voice.config.sample_rate
    rows = []
    audio = []
    for text in [
        "你好，很高兴认识你。",
        *texts,
        "欢迎使用天工语音助手。",
        "现在开始测试 DeepSeek API。",
        "今天天气不错，我们可以一起去看看附近的博物馆，然后再去公园散步，晚上回家吃饭。",
        "好的，我明白了。",
    ]:
        t = now()
        x = synth(voice, text)
        rows.append({"ms": now() - t, "duration_ms": len(x) * 1000 / sr})
        audio.append(x)
    sf.write(R / "tts.wav", np.concatenate(audio), sr)
    rtf = sum(r["ms"] for r in rows) / sum(r["duration_ms"] for r in rows)
    first = rows[0]["ms"]
    report(
        7, rtf <= 0.5 and first <= 500, rtf=rtf, first_ms=first, load_ms=cold, rows=rows
    )
