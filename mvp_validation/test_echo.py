import unittest

import numpy as np

from common import A, wav
from echo import Echo, upsample
from live import Listener, resembles_echo


class EchoTests(unittest.TestCase):
    def test_echo_and_double_talk(self):
        far = upsample(wav(A / "dialog_single.wav"), 16000)[: 48000 * 9]
        near = upsample(wav(A / "interrupt.wav"), 16000)
        for delay in (40, 120):
            mic = np.zeros_like(far)
            for lag, gain in ((delay, 0.4), (delay + 13, 0.12)):
                mic[lag * 48 :] += gain * far[: -lag * 48]
            mic[6 * 48000 : 6 * 48000 + len(near)] += near * 0.75
            e = Echo()
            clean = np.concatenate(
                [
                    e.process(far[i : i + 480], mic[i : i + 480], delay)
                    for i in range(0, len(far), 480)
                ]
            )
            region = slice(16000, 5 * 16000)
            erle = 10 * np.log10(
                np.mean(mic[::3][region] ** 2) / max(1e-12, np.mean(clean[region] ** 2))
            )
            listener = Listener()
            events = []
            for i in range(0, len(clean) - 512, 512):
                event, _ = listener.feed(clean[i : i + 512], True)
                if event:
                    events.append((i / 16000, event))
            print(delay, "ms, attenuation dB", round(float(erle), 1), events)
            self.assertGreater(erle, 10)
            self.assertFalse(
                any(
                    t < 5.95 and event in ("pause", "cancel", "end")
                    for t, event in events
                )
            )
            self.assertTrue(
                any(6 <= t < 7.5 and event == "cancel" for t, event in events)
            )

    def test_duplex_callback(self):
        from types import SimpleNamespace
        from unittest.mock import Mock, patch

        from echo import duplex
        from live import Playback

        chat = SimpleNamespace(
            player=Playback(), push=Mock(side_effect=KeyboardInterrupt)
        )
        chat.player.chunks.append(np.full(1920, 0.1, np.float32))
        timing = SimpleNamespace(
            currentTime=1, outputBufferDacTime=1.02, inputBufferAdcTime=0.98
        )

        def stream(**kw):
            for _ in range(4):
                out = np.empty((480, 1), np.float32)
                kw["callback"](np.zeros_like(out), out, 480, timing, None)
                self.assertTrue(np.allclose(out, 0.1))
            from contextlib import nullcontext

            return nullcontext(SimpleNamespace(latency=(0.02, 0.02)))

        with (
            patch("echo.sd.Stream", side_effect=stream),
            self.assertRaises(KeyboardInterrupt),
        ):
            duplex(SimpleNamespace(input=None, output=None), chat)
        self.assertEqual(chat.push.call_args.args[0].shape, (512,))
        self.assertTrue(chat.barge)

    def test_guard(self):
        self.assertTrue(resembles_echo("明天记得带伞", "你好，明天记得带伞。"))
        self.assertFalse(resembles_echo("等一下，我有问题", "你好，明天记得带伞。"))
        self.assertEqual(len(upsample(np.zeros(22050), 22050)), 48000)
