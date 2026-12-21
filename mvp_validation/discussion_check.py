"""Replay a labelled synthetic meeting via the live input and playback paths."""

import argparse
import time

import numpy as np
import soundfile as sf

from common import A, R, save, wav
from fixtures import say, write
from live import FRAME, Chat

SCENE = [
    (1, "我建议明天上午开会"),
    (2, "我觉得下午三点更合适"),
    (3, "我们需要提前准备会议资料"),
    (1, "你们觉得这个方案怎么样"),
    (1, "可以"),
    (1, "小助手请总结一下刚才的讨论"),
]


def clips():
    voices = [
        "Tingting",
        "Eddy (Chinese (China mainland))",
        "Flo (Chinese (China mainland))",
    ]
    for i, (speaker, text) in enumerate(SCENE):
        name = f"meeting_{i}"
        path = A / (name + ".wav")
        if not path.exists():
            write(name, say(text, voices[speaker - 1]))
        yield wav(path)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--magpie", action="store_true")
    parser.add_argument("--tts", choices=["tensa", "piper"], default="piper")
    args = parser.parse_args()
    chat = Chat(not args.magpie, False, args.tts)
    chat.enable_discussion("question", True, 3)
    t = 0
    counts = []
    rendered = []
    out = np.empty((chat.sample_rate // 50, 1), np.float32)
    try:
        for x in clips():
            samples = np.pad(x, (3200, 32000))
            for i in range(0, len(samples) - FRAME + 1, FRAME):
                chat.push(samples[i : i + FRAME], t)
                t += 0.032
                deadline = time.monotonic() + 45
                while chat.player.busy:
                    before = chat.player.played
                    chat.player.render(out, len(out), None, None)
                    if chat.player.played > before:
                        rendered.append(out[: chat.player.played - before, 0].copy())
                    if time.monotonic() > deadline:
                        raise TimeoutError("meeting replay")
                    time.sleep(0.002)
                chat.player.tail = 0
            counts.append(chat.completed)
            if len(counts) > 1 and counts[-1] > counts[-2]:
                rendered.append(np.zeros(chat.sample_rate // 2, np.float32))
        d = chat.discussion
        labels = [s.split("]")[0][1:] for s in d.recent]
        passed = (
            labels == ["S1·我", "S2", "S3", "S1·我", "S1·我"]
            and counts == [0, 0, 0, 0, 1, 2]
            and d.events == ["listen"] * 4 + ["request", "grant", "reply"]
            and chat.failed == 0
            and chat.player.played > 0
            and d.fsm.state == "Listening"
        )
        if passed and args.magpie:
            sf.write(R / "discussion.wav", np.concatenate(rendered), chat.sample_rate)
        result = {
            "events": d.events,
            "labels": labels,
            "counts": counts,
            "messages": chat.history,
            "played": chat.player.played,
            "passed": passed,
            "backend": args.tts,
        }
        save(
            R / ("discussion.json" if args.magpie else "discussion_offline.json"),
            result,
        )
        print(labels, counts, d.events, "PASS" if passed else "FAIL")
        if not passed:
            raise SystemExit(1)
    finally:
        chat.close()


if __name__ == "__main__":
    main()
