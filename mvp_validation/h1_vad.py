import sherpa_onnx as so

from common import M, dialog, report


def detector(min_duration=0.12, silence=0.2):
    cfg = so.VadModelConfig()
    v = cfg.silero_vad
    v.model = str(M / "vad.onnx")
    v.min_silence_duration = silence
    v.min_speech_duration = min_duration
    v.window_size = 512
    return so.VoiceActivityDetector(cfg, buffer_size_in_seconds=60)


def segments(x):
    vad = detector()
    out = []
    for i in range(0, len(x), 512):
        vad.accept_waveform(x[i : i + 512])
        if i + 512 >= len(x):
            vad.flush()
        while not vad.empty():
            s = vad.front
            out.append(
                {"start_ms": s.start // 16, "end_ms": (s.start + len(s.samples)) // 16}
            )
            vad.pop()
    return out


def aligned(segs, labels):
    return len(segs) == len(labels) and all(
        abs(s[k] - l[k]) <= 250
        for s, l in zip(segs, labels)
        for k in ["start_ms", "end_ms"]
    )


if __name__ == "__main__":
    x, labels = dialog()
    s = segments(x)
    report(
        1,
        bool(s) and aligned(s, labels),
        segments=s,
        total_ms=sum(v["end_ms"] - v["start_ms"] for v in s),
    )
