"""Turn-bounded local segmentation and session-wide speaker tracking."""

from dataclasses import dataclass
from itertools import groupby

import numpy as np
import onnxruntime as ort

from common import M
from discussion import Speakers
from h5_speaker import unit

RATE = 16000


@dataclass
class Profile:
    center: np.ndarray
    last: int
    samples: int
    hits: int = 1
    label: str = ""


class Participants:
    def __init__(self, limit=None):
        self.limit = limit
        self.profiles = []

    def expire(self, now):
        self.profiles = [p for p in self.profiles if p.label or now - p.last < 30000]

    def counts(self, now):
        self.expire(now)
        known = [p for p in self.profiles if p.label]
        return (
            len(known),
            sum(now - p.last < 60000 for p in known),
            len(self.profiles) - len(known),
        )

    def observe(self, emb, start, end):
        self.expire(start)
        duration = end - start
        if duration < 1200 or not np.isfinite(emb).all():
            return "S?"
        ranked = sorted(
            ((float(p.center @ emb), i) for i, p in enumerate(self.profiles)),
            reverse=True,
        )
        best = ranked[0][0] if ranked else -1
        if best >= 0.68:
            if len(ranked) > 1 and best - ranked[1][0] < 0.045:
                return "S?"
            p = self.profiles[ranked[0][1]]
            if start < p.last:
                return "S?"
            p.center = unit(0.8 * p.center + 0.2 * emb)
            p.last = end
            p.samples += duration
            p.hits += 1
            if not p.label and p.hits >= 2 and p.samples >= 3000:
                count = self.counts(end)[0]
                if self.limit is not None and count >= self.limit:
                    return "S?"
                p.label = f"S{count + 1}"
            return p.label or "S?"
        if self.limit is not None and self.counts(start)[0] >= self.limit:
            return "S?"
        self.profiles.append(Profile(emb, end, duration))
        return "S?"


class Diarizer:
    def __init__(self, limit=None):
        path = M / "segmentation.onnx"
        if not path.is_file():
            raise SystemExit("缺少分割模型，请先运行 python download.py")
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = 2
        self.model = ort.InferenceSession(
            str(path), opts, providers=["CPUExecutionProvider"]
        )
        self.speakers = Speakers()
        self.people = Participants(limit)

    def regions(self, x):
        # Local powerset labels: 0 silence, 1..3 single, 4..6 overlapping.
        # Never equate a local label across windows with a session speaker.
        if len(x) < 8000:
            return [(0, len(x), False)]
        regions = []
        for offset in range(0, len(x), 10 * RATE):
            block = x[offset : offset + 10 * RATE]
            padded = np.pad(block, (0, max(0, RATE - len(block))))
            labels = self.model.run(None, {"input_values": padded[None, None]})[0][
                0
            ].argmax(axis=1)
            labels[labels > 3] = 4
            frame = 0
            last = None
            for k, group in groupby(labels):
                a = round(frame * len(padded) / len(labels))
                frame += len(list(group))
                b = min(len(block), round(frame * len(padded) / len(labels)))
                if k == 0 or b - a < 1600:
                    continue
                a += offset
                b += offset
                if last == k and a - regions[-1][1] < 6400:
                    regions[-1] = (regions[-1][0], b, k == 4)
                else:
                    regions.append((a, b, k == 4))
                last = k
        return regions or [(0, len(x), True)]

    def label(self, x, overlap, start):
        if overlap or len(x) < 19200:
            return "S?"
        if (
            len(x) >= 4 * RATE
            and self.speakers.embed(x[: 2 * RATE]) @ self.speakers.embed(x[-2 * RATE :])
            < 0.32
        ):
            return "S?"
        return self.people.observe(self.speakers.embed(x), start, start + len(x) // 16)

    def decode(self, x, model):
        from h8_asr import transcribe

        spans = [s for s in self.regions(x) if s[1] - s[0] >= 4800]
        if not spans:
            return [(0, len(x), True, transcribe(model, x))]
        return [
            (
                a,
                b,
                overlap,
                transcribe(model, x if len(spans) == 1 else np.pad(x[a:b], (3200, 0))),
            )
            for a, b, overlap in spans
        ]

    def align(self, x, parts, end):
        start = end - len(x) // 16
        rows = []
        for a, b, overlap, text in parts:
            speaker = "重叠" if overlap else self.label(x[a:b], False, start + a // 16)
            if text:
                rows.append((speaker, text, start + b // 16))
        return rows
