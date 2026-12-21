"""Generate labelled synthetic fixtures on macOS; never use microphone data."""

import json
import subprocess
import tempfile
import wave
from pathlib import Path

A = Path(__file__).resolve().parent / "assets"
A.mkdir(exist_ok=True)
texts = [
    "今天下午我们一起去图书馆看书",
    "请帮我介绍一下北京的天气",
    "我们明天上午几点开始开会",
    "我想知道这个问题应该怎么解决",
    "谢谢你的帮助我们下次再见",
]


def write(name, data):
    with wave.open(str(A / (name + ".wav")), "wb") as f:
        f.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        f.writeframes(data)


def say(text, voice="Tingting"):
    with tempfile.TemporaryDirectory() as tmp:
        path = tmp + "/out.aiff"
        subprocess.run(["say", "-v", voice, "-r", "175", "-o", path, text], check=True)
        return subprocess.check_output(
            [
                "ffmpeg",
                "-loglevel",
                "error",
                "-i",
                path,
                "-af",
                "silenceremove=start_periods=1:start_threshold=-50dB,areverse,silenceremove=start_periods=1:start_threshold=-50dB,areverse",
                "-ar",
                "16000",
                "-ac",
                "1",
                "-f",
                "s16le",
                "-",
            ]
        )


def silence(ms):
    return bytes(ms * 32)


if __name__ == "__main__":
    samples = {}
    for i, voice in enumerate(
        [
            "Tingting",
            "Eddy (Chinese (China mainland))",
            "Flo (Chinese (China mainland))",
        ],
        1,
    ):
        for letter, text in zip("abcde", texts):
            name = f"s{i}_{letter}"
            samples[name] = say(text, voice)
            write(name, samples[name])
    intr = say("等一下，我先说")
    write("interrupt", intr)
    write(
        "dialog_multi",
        silence(900).join(
            [
                samples["s1_a"],
                samples["s2_a"],
                samples["s1_b"],
                intr,
                samples["s2_b"],
                samples["s1_c"],
                samples["s2_c"],
            ]
        ),
    )
    full = samples["s1_b"]
    write("full", full)
    write("trunc", full[: len(full) // 4 * 2])
    write("half", say("我想问一下那个"))
    audio = silence(300)
    labels = []
    for data, end in [
        (say("如果明天下雨的话"), False),
        (say("我们应该带什么东西"), True),
    ] + [(samples["s1_" + c], True) for c in "bcd"]:
        start = len(audio) // 32
        audio += data
        labels.append({"start_ms": start, "end_ms": len(audio) // 32, "end": end})
        audio += silence(1300 if end else 900)
    write("dialog_single", audio)
    (A / "dialog_single.json").write_text(json.dumps(labels, indent=2))
    (A / "references.json").write_text(
        json.dumps(
            dict(zip(["s1_" + c for c in "abcde"], texts)), ensure_ascii=False, indent=2
        )
    )
