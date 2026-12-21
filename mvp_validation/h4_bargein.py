import soundfile as sf

from common import A, R, now, report, wav
from h1_vad import detector, segments
from h9_fsm_test import TurnFsm


def simulate(duration):
    audio, sr = sf.read(R / "tts.wav")
    interrupt = wav(A / "interrupt.wav")
    vad = detector(duration / 1000)
    inject = 2300
    start = now()
    cursor = 0
    for i in range(0, len(interrupt) - 511, 512):
        elapsed = (i + 512) // 16
        limit = int((inject + elapsed) * sr / 1000)
        if limit > len(audio):
            break
        cursor = limit
        vad.accept_waveform(interrupt[i : i + 512])
        if vad.is_speech_detected():
            stop = now()
            speech = segments(interrupt)[0]
            action = TurnFsm().speech(
                playing=True, duration=speech["end_ms"] - speech["start_ms"]
            )
            sf.write(
                R / f"stopped-{duration}.wav",
                audio[:cursor] if action == "BargeIn" else audio,
                sr,
            )
            return {
                "action": action,
                "inject_ms": inject,
                "detect_ms": inject + elapsed,
                "delay_ms": elapsed,
                "compute_ms": stop - start,
                "min_voice_ms": duration,
            }
    raise ValueError("interrupt not detected during playback")


if __name__ == "__main__":
    baseline = simulate(150)
    fast = simulate(32)
    report(
        4,
        fast["action"] == "BargeIn" and fast["delay_ms"] + fast["compute_ms"] <= 150,
        fast=fast,
        baseline=baseline,
    )
