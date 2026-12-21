import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

models = Path(__file__).resolve().parent / "models"
models.mkdir(exist_ok=True)
files = {
    "segmentation.onnx": "onnx-community/pyannote-segmentation-3.0/resolve/main/onnx/model.onnx",
    "vad.onnx": "https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad.onnx",
    "turn.onnx": "pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx",
    "speaker.onnx": "csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",
}
for suffix in ("", ".json"):
    files["voice.onnx" + suffix] = (
        "rhasspy/piper-voices/resolve/main/zh/zh_CN/huayan/medium/zh_CN-huayan-medium.onnx"
        + suffix
    )
for part in ("encoder", "decoder", "joiner", "tokens"):
    name = part + "-epoch-99-avg-1.int8.onnx" if part != "tokens" else "tokens.txt"
    local = part + ".onnx" if part != "tokens" else name
    if part == "decoder":
        name = "decoder-epoch-99-avg-1.onnx"
        local = "decoder-fp32.onnx"
    files[local] = (
        "csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/main/"
        + name
    )

sizes = {"speaker.onnx": 28281139, "voice.onnx": 63201294, "encoder.onnx": 181895032}


def chunk(args):
    path, url, start, end = args
    tmp = path.with_suffix(f".{start}.part")
    if not tmp.exists() or tmp.stat().st_size != end - start:
        subprocess.run(
            [
                "curl",
                "-fsSL",
                "--retry",
                "4",
                "--max-time",
                "240",
                "-r",
                f"{start}-{end - 1}",
                url,
                "-o",
                tmp,
            ],
            check=True,
        )
    if tmp.stat().st_size != end - start:
        raise ValueError(tmp)
    return tmp


failed = []
for name, url in files.items():
    path = models / name
    if path.exists():
        continue
    if not url.startswith("https:"):
        url = "https://huggingface.co/" + url
    tmp = path.with_suffix(".part")
    print(name, flush=True)
    if name in sizes:
        size = sizes[name]
        step = 4000000
        with ThreadPoolExecutor(12) as pool, tmp.open("wb") as out:
            for piece in pool.map(
                chunk,
                [(path, url, i, min(i + step, size)) for i in range(0, size, step)],
            ):
                with piece.open("rb") as src:
                    shutil.copyfileobj(src, out)
        tmp.replace(path)
        continue
    if (
        subprocess.call(
            ["curl", "-fsSL", "--retry", "2", "--max-time", "200", url, "-o", tmp]
        )
        or tmp.stat().st_size < 1000
    ):
        failed.append(name)
    else:
        tmp.replace(path)
if failed:
    raise SystemExit(str(failed))
