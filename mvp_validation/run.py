"""Run the suite in a single worker, reusing model imports instead of ten processes."""

import argparse
import json
import runpy
import sys

from common import ROOT, R, peak_bytes, save

parser = argparse.ArgumentParser()
parser.add_argument(
    "--magpie",
    action="store_true",
    help="Send ASR transcripts to the configured Magpie provider",
)
args = parser.parse_args()
items = {}
for n in [1, 2, 3, 5, 6, 7, 4, 8, 9, 10]:
    (script,) = ROOT.glob(f"h{n}_*.py")
    sys.argv = [str(script)]
    key = f"h{n}"
    if n == 10 and not args.magpie:
        sys.argv.append("--offline")
        key += "_offline"
    print(key, flush=True)
    try:
        runpy.run_path(str(script), run_name="__main__")
    except SystemExit as e:
        if e.code not in (0, 1):
            raise
        data = json.loads((R / (key + ".json")).read_text(encoding="utf-8"))
        items[key] = {"passed": data["passed"] and e.code == 0, "rss": data["rss"]}
peak = peak_bytes()
passed = peak <= 2000000000 and all(v["passed"] for v in items.values())
summary = {"items": items, "peak_bytes": peak, "passed": passed}
save(R / ("suite.json" if args.magpie else "suite_offline.json"), summary)
print(summary)
sys.exit(0 if passed else 1)
