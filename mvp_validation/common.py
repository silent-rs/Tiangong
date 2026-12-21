import json
import sys
import time
from pathlib import Path

import psutil

ROOT = Path(__file__).resolve().parent
A = ROOT / "assets"
M = ROOT / "models"
R = ROOT / "results"
R.mkdir(exist_ok=True)


def now():
    return time.perf_counter() * 1000


def wav(path):
    import soundfile as sf

    x, sr = sf.read(path, dtype="float32")
    if sr != 16000 or x.ndim != 1 or not len(x):
        raise ValueError(path)
    return x


def save(path, data):
    path.write_text(
        json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False),
        encoding="utf-8",
    )


def peak_bytes():
    if sys.platform == "win32":
        return psutil.Process().memory_info().peak_wset
    import resource

    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss * (
        1 if sys.platform == "darwin" else 1024
    )


def report(n, passed, **data):
    data.update(
        passed=bool(passed),
        rss=psutil.Process().memory_info().rss,
        peak=peak_bytes(),
    )
    save(R / f"h{n}.json", data)
    print(str(data)[:500])
    print("RESULT:", "PASS" if passed else "FAIL")
    sys.exit(0 if passed else 1)


def dialog():
    path = Path(sys.argv[1]) if len(sys.argv) > 1 else A / "dialog_single.wav"
    return wav(path), json.loads(path.with_suffix(".json").read_text())
