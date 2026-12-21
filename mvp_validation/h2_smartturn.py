import sys
from functools import lru_cache

import numpy as np
import onnxruntime as ort

from common import A, M, report, wav


@lru_cache
def load():
    from transformers import WhisperFeatureExtractor

    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 2
    return WhisperFeatureExtractor(chunk_length=8), ort.InferenceSession(
        str(M / "turn.onnx"), opts, providers=["CPUExecutionProvider"]
    )


def predict(x):
    extractor, session = load()
    x = x[-128000:]
    x = np.pad(x, (128000 - len(x), 0))
    features = extractor(
        x, sampling_rate=16000, return_tensors="np", do_normalize=True
    ).input_features
    return session.run(None, {"input_features": features})[0].item()


if __name__ == "__main__":
    full, trunc = map(wav, sys.argv[1:] or [A / "full.wav", A / "trunc.wav"])
    p, q = predict(full), predict(trunc)
    report(2, p >= 0.8 and q <= 0.4 and p - q >= 0.4, full=p, trunc=q)
