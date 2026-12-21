import numpy as np
import sherpa_onnx as so

from common import A, M, report, wav


def unit(x):
    return x / np.linalg.norm(x)


def samples():
    extractor = so.SpeakerEmbeddingExtractor(
        so.SpeakerEmbeddingExtractorConfig(model=str(M / "speaker.onnx"))
    )
    result = {}
    for path in sorted(A.glob("s[123]_*.wav")):
        x = wav(path)
        if len(x) < 24000:
            raise ValueError(path)
        stream = extractor.create_stream()
        stream.accept_waveform(16000, x)
        stream.input_finished()
        result[path.stem] = unit(np.array(extractor.compute(stream)))
    return result


if __name__ == "__main__":
    data = samples()
    groups = [
        [v for k, v in data.items() if k.startswith(s)] for s in ("s1", "s2", "s3")
    ]
    same = []
    diff = []
    matrix = []
    for a in groups:
        row = []
        for b in groups:
            values = [float(x @ y) for x in a for y in b if x is not y]
            (same if a is b else diff).extend(values)
            row.append(float(np.mean(values)))
        matrix.append(row)
    margin = float(np.mean(same) - np.mean(diff))
    report(
        5,
        margin >= 0.15 and min(same) > max(diff) and min(map(len, groups)) >= 3,
        margin=margin,
        same=[min(same), max(same)],
        diff=[min(diff), max(diff)],
        matrix=matrix,
    )
