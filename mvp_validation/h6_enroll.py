from collections import Counter

from common import report
from h5_speaker import samples, unit


def replay(data, threshold):
    order = ["s1_a", "s1_b", "s1_c"] + sorted(
        set(data) - {"s1_a", "s1_b", "s1_c"}, key=lambda k: (k[3:], k[:2])
    )
    centers = []
    rows = []
    counts = Counter()
    for name in order:
        x = data[name]
        scores = [float(c @ x) for c in centers]
        score = max(scores, default=-1)
        if score < threshold:
            i = len(centers)
            centers.append(x)
        else:
            i = scores.index(score)
            centers[i] = unit(0.8 * centers[i] + 0.2 * x)
        pred = f"s{i + 1}"
        truth = name[:2]
        counts[truth + "->" + pred] += 1
        rows.append({"file": name, "pred": pred, "owner": i == 0, "score": score})
    return {
        "accuracy": sum(r["file"][:2] == r["pred"] for r in rows) / len(rows),
        "confusion": dict(counts),
        "rows": rows,
    }


if __name__ == "__main__":
    data = samples()
    result = replay(data, 0.7)
    report(
        6,
        len(data) >= 15 and result["accuracy"] >= 0.9,
        **result,
        sweep={t: replay(data, t)["accuracy"] for t in [0.4, 0.5, 0.6, 0.7, 0.8]},
    )
