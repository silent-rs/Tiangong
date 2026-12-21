import unittest

import numpy as np

from common import A, wav
from diarization import Diarizer, Participants
from discussion import Discussion
from h8_asr import load


class DiarizationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.d = Diarizer()
        cls.model = load()

    def setUp(self):
        self.d.people = Participants()

    def test_no_gap_switch_and_count(self):
        for j, letter in enumerate("abc"):
            x = np.concatenate([wav(A / f"s{i}_{letter}.wav") for i in range(1, 4)])
            result = self.d.decode(x, self.model)
            rows = self.d.align(x, result, 10000 * (j + 1))
            print(rows)
            self.assertTrue(all(y[1] for y in rows))
            self.assertEqual(
                [y[0] for y in rows], ["S?"] * 3 if j == 0 else ["S1", "S2", "S3"]
            )
        self.assertEqual(self.d.people.counts(30000), (3, 3, 0))
        self.assertEqual(self.d.people.counts(91000), (3, 0, 0))
        self.assertEqual(self.d.label(wav(A / "s1_d.wav"), False, 95000), "S1")
        self.assertEqual(self.d.people.counts(99000), (3, 1, 0))

    def test_overlap(self):
        x = wav(A / "s1_a.wav")
        y = wav(A / "s2_a.wav")
        x[5000 : 5000 + len(y)] += y
        rows = self.d.align(x, self.d.decode(x, self.model), 5000)
        self.assertIn("重叠", [y[0] for y in rows])
        self.assertEqual(self.d.people.counts(5000), (0, 0, 0))

    def test_one_then_two(self):
        for i in range(10):
            speaker = 1 + i // 5
            x = wav(A / f"s{speaker}_{'abcde'[i % 5]}.wav")
            self.d.align(x, self.d.decode(x, self.model), 5000 * (i + 1))
            if i in (4, 9):
                self.assertEqual(self.d.people.counts(5000 * (i + 1))[0], speaker)

    def test_candidates(self):
        p = Participants(1)
        x, y = np.eye(2)
        for start in (0, 500):
            self.assertEqual(p.observe(x, start, start + 1800), "S?")
        self.assertEqual(p.counts(32000), (0, 0, 0))
        for i, v in enumerate((x, x, y, y)):
            p.observe(v, 35000 + i * 2000, 37000 + i * 2000)
        self.assertEqual(p.counts(44000), (1, 1, 0))

    def test_live_auto(self):
        from common import R, save
        from live import FRAME, Chat

        chat = Chat(offline=True)
        try:
            chat.enable_discussion("addressed", False, diarize=True)
            counts = []
            t = 0
            for letter in "ab":
                samples = np.pad(
                    np.concatenate(
                        [wav(A / f"s{i}_{letter}.wav") for i in range(1, 4)]
                    ),
                    (3200, 32000),
                )
                for pos in range(0, len(samples) - FRAME + 1, FRAME):
                    chat.push(samples[pos : pos + FRAME], t)
                    t += 0.032
                counts.append(chat.people_counts)
            print(counts)
            self.assertEqual(counts, [(0, 0, 3), (3, 3, 0)])
            self.assertEqual(chat.completed, 0)
            self.assertEqual(len(chat.discussion.recent), 6)
            save(
                R / "diarization.json",
                {
                    "confirmed_active_candidates": counts,
                    "transcript": list(chat.discussion.recent),
                },
            )
        finally:
            chat.close()

    def test_policy(self):
        d = Discussion("question", True)
        prompt = d.route_rows(
            [("S1", "我想看书", 2000), ("S2", "天工你怎么看", 5000)], 5000
        )
        self.assertIn("S1", prompt)
        self.assertIn("S2", prompt)
        self.assertIsNone(d.route_rows([("重叠", "天工你怎么看", 8000)], 8000))
