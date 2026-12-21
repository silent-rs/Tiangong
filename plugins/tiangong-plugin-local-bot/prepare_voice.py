"""Provision the local speech assets only; no plugin installation or credentials."""

import argparse
import shutil
import subprocess
from pathlib import Path

src = Path(__file__).resolve().parents[2] / "mvp_validation"
parser = argparse.ArgumentParser()
parser.add_argument("storage_root", type=Path)
args = parser.parse_args()
root = args.storage_root.resolve() / "data" / "local-bot" / "voice"
files = [
    "encoder.onnx",
    "decoder-fp32.onnx",
    "joiner.onnx",
    "tokens.txt",
    "speaker.onnx",
    "vad.onnx",
    "turn.onnx",
    "segmentation.onnx",
    "voice.onnx",
    "voice.onnx.json",
]
if any(not (src / "models" / name).is_file() for name in files):
    raise SystemExit("请先运行 mvp_validation/download.py")
if any(d.is_symlink() for d in [root.parent.parent, root.parent, root]):
    raise SystemExit("语音目录不允许符号链接")
if root.exists():
    raise SystemExit("语音目录已存在，拒绝覆盖")
(root / "models").mkdir(parents=True)
for name in files:
    shutil.copyfile(src / "models" / name, root / "models" / name)
(root / "assets").mkdir()
if (src / "assets/tensa-voice.wav").exists():
    shutil.copyfile(src / "assets/tensa-voice.wav", root / "assets/tensa-voice.wav")
subprocess.run(["uv", "venv", "--python", "3.12", root / ".venv"], check=True)
subprocess.run(
    [
        "uv",
        "pip",
        "install",
        "--no-progress",
        "--python",
        root / ".venv",
        "-r",
        src / "requirements.txt",
    ],
    cwd=root,
    check=True,
)
print("语音依赖已就绪：", root)
