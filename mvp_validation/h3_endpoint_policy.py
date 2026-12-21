from common import dialog, now, report
from h1_vad import aligned, segments
from h2_smartturn import load, predict


def policy(x, segs, threshold=0.9, silence=700, fallback=1100):
    load()
    start = None
    rows = []
    for i, s in enumerate(segs):
        if start is None:
            start = s["start_ms"]
        end = s["end_ms"]
        gap = (segs[i + 1]["start_ms"] if i + 1 < len(segs) else len(x) // 16) - end
        if gap < silence:
            continue
        t = now()
        p = predict(x[16 * start : 16 * end])
        cost = now() - t
        decision = "TurnEnd" if p >= threshold else "Eager" if p >= 0.5 else "Wait"
        initial = decision
        wait = silence
        if decision != "TurnEnd" and fallback and gap >= fallback:
            decision = "TurnEnd"
            wait = fallback
        rows.append(
            {
                "initial": initial,
                "index": i,
                "start_ms": start,
                "speech_end_ms": end,
                "silence_ms": wait,
                "p": p,
                "decision": decision,
                "ms": cost,
            }
        )
        if decision == "TurnEnd":
            start = None
    return rows


def evaluate(x, labels, segs, threshold=0.9, silence=700, fallback=1100):
    rows = policy(x, segs, threshold, silence, fallback)
    truth = {i for i, l in enumerate(labels) if l["end"]}
    pred = {r["index"] for r in rows if r["decision"] == "TurnEnd"}
    for r in rows:
        r["latency_ms"] = (
            r["speech_end_ms"]
            + r["silence_ms"]
            + r["ms"]
            - labels[r["index"]]["end_ms"]
        )
    baseline = {r["index"] for r in rows}
    delay = max((r["latency_ms"] for r in rows if r["index"] in truth), default=1e9)
    return {
        "rows": rows,
        "baseline_errors": len(baseline ^ truth),
        "false_end": len(pred - truth),
        "missed": len(truth - pred),
        "delay_ms": delay,
        "ok": pred == truth and delay <= 1500 and bool(baseline - truth),
    }


if __name__ == "__main__":
    x, labels = dialog()
    s = segments(x)
    if not aligned(s, labels):
        report(3, False, segments=s)
    result = evaluate(x, labels, s)
    report(3, result["ok"], strict=evaluate(x, labels, s, fallback=None), **result)
