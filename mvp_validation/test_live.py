import unittest
from unittest.mock import patch

import numpy as np

from live import FRAME, A, Chat, Listener, Playback, sentences, wav


class LiveTests(unittest.TestCase):
    def events(self, ms):
        x = np.concatenate(
            (wav(A / "interrupt.wav")[: ms * 16], np.zeros(8192, np.float32))
        )
        listener = Listener()
        events = []
        for i in range(0, len(x) - FRAME + 1, FRAME):
            name, _ = listener.feed(x[i : i + FRAME], True)
            if name:
                events.append((name, (i + FRAME) // 16))
        return events

    def test_speaker_echo(self):
        from types import SimpleNamespace

        from live import configure_output

        chat = Chat.__new__(Chat)
        chat.discussion = None
        chat.player = Playback()
        chat.barge = True
        chat.muted = False
        args = SimpleNamespace(output=None)
        with patch(
            "live.sd.query_devices",
            return_value={"name": "MacBook Pro扬声器", "index": 1},
        ):
            configure_output(args, chat)
        self.assertFalse(chat.barge)
        self.assertEqual(args.output, 1)
        p = chat.player
        x = wav(A / "interrupt.wav")[:FRAME]
        p.chunks.append(x)
        chat.push(x, 10)
        self.assertFalse(p.paused)
        with patch("live.time.monotonic", return_value=10):
            p.render(
                np.empty((FRAME, 1)),
                FRAME,
                SimpleNamespace(currentTime=1, outputBufferDacTime=1.2),
                None,
            )
        self.assertAlmostEqual(p.tail, 10.8)
        # Frames captured during the tail must stay muted even if dequeued late.
        with patch("live.Listener") as listener:
            listener.return_value.feed.return_value = (None, None)
            chat.push(x, 10.75)
            listener.assert_not_called()
            chat.push(x, 10.9)
            listener.return_value.feed.assert_called_once()

    def test_headphone_device(self):
        from types import SimpleNamespace

        from live import configure_output

        chat = SimpleNamespace(barge=True)
        with patch(
            "live.sd.query_devices", return_value={"name": "AirPods Pro", "index": 2}
        ):
            configure_output(SimpleNamespace(output=2), chat)
        self.assertTrue(chat.barge)

    def test_interrupt(self):
        events = self.events(400)
        self.assertEqual([v for v, _ in events], ["pause", "cancel"])
        self.assertLessEqual(events[0][1], 150)

    def test_backchannel(self):
        for ms in (128, 192):
            self.assertEqual([v for v, _ in self.events(ms)], ["pause", "resume"])

    def test_playback(self):
        p = Playback()
        p.chunks.append(np.ones(30))
        out = np.empty((20, 1))
        p.paused = True
        p.render(out, 20, None, None)
        self.assertFalse(out.any())
        self.assertTrue(p.busy)
        p.paused = False
        p.render(out, 20, None, None)
        self.assertTrue(out.all())
        p.cancel()
        p.render(out, 20, None, None)
        self.assertFalse(out.any())
        self.assertFalse(p.busy)

    def test_voice_persists(self):
        from pathlib import Path
        from tempfile import TemporaryDirectory

        from live import fixed_voice

        with (
            TemporaryDirectory() as tmp,
            patch("live.tensa_audio", return_value=[np.full(144000, 0.1)]) as generate,
        ):
            path = Path(tmp) / "voice.wav"
            first = fixed_voice(path)
            self.assertTrue(first)
            self.assertEqual(first, fixed_voice(path))
            generate.assert_called_once()

    def test_voice_sent_per_sentence(self):
        import json
        from email.message import Message
        from io import BytesIO

        c = Chat.__new__(Chat)
        c.player = Playback()
        c.voice = None
        c.reference = "d2F2"
        with patch("urllib.request.build_opener") as opener:
            for text in ["你好", "再见"]:
                response = BytesIO(bytes(1920))
                response.headers = Message()
                response.headers["Content-Type"] = "audio/pcm; rate=48000"
                opener.return_value.open.return_value = response
                self.assertTrue(c.speak(0, text))
                req = opener.return_value.open.call_args.args[0]
                self.assertEqual(json.loads(req.data)["refAudioBase64"], c.reference)

    def test_tensa_stream(self):
        from email.message import Message
        from io import BytesIO

        from live import TensaError, tensa_audio

        with patch("urllib.request.build_opener") as opener:
            for size, rate in [(1922, 48000), (0, 48000), (1, 48000), (2, 22050)]:
                response = BytesIO(bytes(size))
                response.headers = Message()
                response.headers["Content-Type"] = (
                    f"audio/pcm; rate={rate}; channels=1; format=s16le"
                )
                opener.return_value.open.return_value = response
                if size == 1922:
                    self.assertEqual([len(x) for x in tensa_audio("你好")], [960, 1])
                else:
                    with self.assertRaises(TensaError):
                        list(tensa_audio("你好"))
                self.assertTrue(response.closed)

    def test_tensa_interrupt(self):
        c = Chat.__new__(Chat)
        c.player = Playback()
        c.voice = None
        c.reference = "fixture"

        def stream():
            yield np.ones(960)
            self.assertTrue(c.player.busy)
            c.player.cancel()
            yield np.ones(960)

        with patch("live.tensa_audio", return_value=stream()):
            self.assertFalse(c.speak(0, "打断"))
        self.assertFalse(c.player.busy)

    def test_old_reply(self):
        c = Chat.__new__(Chat)
        c.player = Playback()
        c.voice = object()
        c.sample_rate = 22050
        with patch("live.tts.synth", side_effect=lambda *_: c.player.cancel()):
            self.assertFalse(c.speak(0, "旧回复"))
        self.assertFalse(c.player.busy)

    def test_sse(self):
        lines = [
            b"event: content_block_delta",
            b'data: {"delta":{"type":"thinking_delta","thinking":"hidden"}}',
            'data: {"delta":{"type":"text_delta","text":"第一句。第二句"}}'.encode(),
            b'data: {"type":"message_stop"}',
        ]
        self.assertEqual(list(sentences(lines)), ["第一句。", "第二句"])
        for bad in (lines[:-1], [b'data: {"type":"error"}']):
            with self.assertRaises(RuntimeError):
                list(sentences(bad))


if __name__ == "__main__":
    unittest.main()
