"""Compare per-sentence speaker similarity, using local synthetic speech only."""

from itertools import combinations

import numpy as np
import sherpa_onnx as so
import soundfile as sf

from common import M, R
from h5_speaker import unit
from live import TENSA_RATE, fixed_voice, tensa_audio


def compare():
    extractor = so.SpeakerEmbeddingExtractor(
        so.SpeakerEmbeddingExtractorConfig(model=str(M / "speaker.onnx"))
    )
    reference = fixed_voice()
    for name, ref in [("free", None), ("fixed", reference)]:
        vectors = []
        clips = []
        for text in [
            "今天下午我们一起去图书馆看书。",
            "明天如果下雨，出门的时候记得带把伞。",
            "我可以帮你整理今天的会议记录。",
            "好的，我们稍后再聊这个问题。",
        ]:
            audio = np.concatenate(list(tensa_audio(text, ref)))
            stream = extractor.create_stream()
            stream.accept_waveform(16000, audio.reshape(-1, 3).mean(axis=1))
            stream.input_finished()
            vectors.append(unit(np.array(extractor.compute(stream))))
            clips.extend([audio, np.zeros(12000, np.float32)])
        scores = [a @ b for a, b in combinations(vectors, 2)]
        sf.write(R / f"voice-{name}.wav", np.concatenate(clips), TENSA_RATE)
        print(
            name,
            "mean",
            round(float(np.mean(scores)), 3),
            "min",
            round(float(min(scores)), 3),
            flush=True,
        )


if __name__ == "__main__":
    compare()
