import json
import re

import numpy as np
import sherpa_onnx as so

from common import A, M, now, report, wav


def load():
    # The quantized decoder repeats Chinese tokens even on clean input.
    decoder = M / "decoder-fp32.onnx"
    if not decoder.is_file():
        raise FileNotFoundError(
            "缺少 Zipformer FP32 解码器，请在 mvp_validation 运行 python download.py"
        )
    return so.OnlineRecognizer.from_transducer(
        tokens=str(M / "tokens.txt"),
        encoder=str(M / "encoder.onnx"),
        decoder=str(decoder),
        joiner=str(M / "joiner.onnx"),
        num_threads=2,
    )


def transcribe(model, x):
    stream = model.create_stream()
    for i in range(0, len(x), 1600):
        stream.accept_waveform(16000, x[i : i + 1600])
        while model.is_ready(stream):
            model.decode_stream(stream)
    stream.accept_waveform(16000, np.zeros(9600, dtype=np.float32))
    stream.input_finished()
    while model.is_ready(stream):
        model.decode_stream(stream)
    return model.get_result(stream).strip()


def distance(a, b):
    row = list(range(len(b) + 1))
    for i, c in enumerate(a, 1):
        prev = row
        row = [i]
        for j, d in enumerate(b, 1):
            row.append(min(row[-1] + 1, prev[j] + 1, prev[j - 1] + (c != d)))
    return row[-1]


if __name__ == "__main__":
    model = load()
    refs = json.loads((A / "references.json").read_text(encoding="utf-8"))
    rows = []
    for name, ref in refs.items():
        x = wav(A / (name + ".wav"))
        t = now()
        text = transcribe(model, x)
        ms = now() - t
        rows.append(
            {
                "file": name,
                "text": text,
                "errors": distance(ref, re.sub(r"\W", "", text)),
                "ms": ms,
                "ms_per_5s": ms * 80000 / len(x),
            }
        )
    cer = sum(r["errors"] for r in rows) / sum(map(len, refs.values()))
    latency = max(r["ms_per_5s"] for r in rows)
    report(
        8,
        len(rows) >= 5 and cer <= 0.15 and latency <= 300,
        cer=cer,
        latency_ms=latency,
        rows=rows,
    )
