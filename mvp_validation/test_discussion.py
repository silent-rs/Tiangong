import unittest

from common import A, wav
from discussion import Discussion, Speakers, addressed
from h1_vad import segments


def request():
    d = Discussion("question")
    d.finish("S2", "大家怎么看", 0)
    d.tick(1500)
    return d


class DiscussionTests(unittest.TestCase):
    def test_audio(self):
        s = Speakers()
        x = wav(A / "dialog_multi.wav")
        self.assertEqual(
            [s.identify(x[r["start_ms"] * 16 : r["end_ms"] * 16]) for r in segments(x)],
            ["S1", "S2", "S1", "S1", "S2", "S1", "S2"],
        )
        self.assertEqual(s.identify(x[:12000]), "S?")
        self.assertEqual(len(s.centers), 2)

    def test_addressed(self):
        d = Discussion()
        self.assertIsNone(d.finish("S2", "你们觉得呢", 0))
        msg = d.finish("S1", "天工你怎么看", 100)
        self.assertIn("S1·我", msg)
        self.assertNotIn("你们觉得呢", msg)
        self.assertFalse(addressed("天宫空间站"))
        self.assertTrue(addressed("天宫里怎么看"))

    def test_two_people_with_room_noise(self):
        import numpy as np

        s = Speakers()
        rng = np.random.default_rng(2)
        xs = [wav(A / f"s{i}_{c}.wav") for c in "abcde" for i in (1, 2)]
        labels = [
            s.identify(
                (
                    x * 0.35 + rng.normal(0, 0.002, len(x)) + 0.08 * np.roll(x, 800)
                ).astype(np.float32)
            )
            for x in xs
        ]
        self.assertEqual(labels, ["S1", "S2"] * 5)
        self.assertEqual(s.identify(np.concatenate(xs[:2])), "S?")
        self.assertEqual(s.match(np.zeros_like(s.centers[0])), "S?")
        self.assertEqual(len(s.centers), 2)

    def test_invited_by_name(self):
        for name in ("天空你", "天宫里", "天工你"):
            d = Discussion("question", True)
            d.finish("S1", "我们在玩卡比", 0)
            msg = d.finish("S2", name + "有什么想说的吗说一下", 2000)
            self.assertIn("卡比", msg)
            self.assertIn("你已被点名", msg)
            d.tick(5000)
            self.assertEqual(d.events, ["listen", "reply"])
        for text in ["天空有什么颜色", "天空很蓝", "天宫空间站", "今天空气怎么样"]:
            self.assertFalse(addressed(text))
        d = request()
        self.assertIsNone(d.finish("S2", "可以什么我在跟他", 2100))
        self.assertNotIn("grant", d.events)
        self.assertIsNotNone(request().finish("S2", "可以，你说吧", 2100))

    def test_timeout_after_voice(self):
        from unittest.mock import Mock

        import numpy as np

        from live import Chat, Playback

        c = Chat.__new__(Chat)
        c.discussion = request()
        c.completed = 0
        c.player = Playback()
        c.invitation = np.ones(960, np.float32)
        c.voice = None
        c.muted = False
        c.barge = True
        c.listener = Mock()
        c.listener.frames = []
        c.listener.feed.return_value = (None, None)
        c.ask_permission()
        self.assertTrue(c.player.busy)
        c.discussion.tick(6500)
        self.assertEqual(c.discussion.fsm.state, "Requesting")
        out = np.zeros((960, 1))
        c.player.render(out, 960, None, None)
        self.assertTrue(out.all())
        c.player.tail = 7
        for t in (6.9, 7, 10.99):
            c.push(np.zeros(512), t)
        self.assertEqual(c.discussion.fsm.state, "Requesting")
        c.push(np.zeros(512), 11)
        self.assertEqual(c.discussion.fsm.state, "Listening")

    def test_sky_summary_and_follow_up(self):
        d = Discussion("question", True)
        d.finish("S1", "一起买咖啡", 0)
        self.assertIn("一起买咖啡", d.finish("S2", "天空给我们呢总结一下", 2000))
        self.assertIn("简短回应", d.finish("S?", "天空你在吗", 6000))
        d.tick(8000)
        self.assertNotIn("request", d.events)
        d.answered(9000)
        follow = "我们刚刚说的全部都总结一下"
        self.assertIn("直接总结", d.finish("S1", follow, 12000))
        self.assertIsNone(d.finish("S1", follow, 13000))
        d.answered(14000)
        self.assertIsNone(d.finish("S1", follow, 30001))
        d.answered(31000)
        self.assertIsNone(d.finish("S2", "我去泡杯咖啡", 32000))
        self.assertIsNone(d.finish("S1", follow, 33000))
        for text in ["天空在下雨", "天空有什么颜色", "天空很蓝"]:
            self.assertFalse(addressed(text))

    def test_free(self):
        self.assertIn("S2", Discussion("free").finish("S2", "继续讨论", 0))

    def test_early(self):
        d = Discussion("question")
        d.finish("S1", "几点开会", 0)
        d.tick(1499)
        self.assertEqual(d.events, ["listen"])
        d.start(1499)
        d.finish("S2", "上午", 4000)
        d.tick(5000)
        self.assertNotIn("request", d.events)

    def test_grant(self):
        d = request()
        d.start(5499)
        text = d.finish("S?", "可以", 6200)
        self.assertIn("大家怎么看", text)
        self.assertNotIn("可以", text)
        self.assertEqual(len(d.recent), 1)
        d.playback(True, 6300)
        self.assertEqual(d.fsm.state, "Speaking")
        d.playback(False, 6500)
        self.assertEqual(d.fsm.state, "Listening")

    def test_timeout(self):
        d = request()
        d.tick(5500)
        self.assertIsNone(d.finish("S1", "好", 5800))
        self.assertIn("timeout", d.events)

    def test_withdraw(self):
        for phrase in ["不用", "等会儿", "可以先等等", "我有新建议", ""]:
            d = request()
            d.start(1700)
            self.assertIsNone(d.finish("S3", phrase, 1900))
            self.assertEqual(d.fsm.state, "Listening")
            self.assertIsNone(d.pending)

    def test_limits(self):
        d = request()
        d.finish("S1", "不用", 2000)
        for t in [3000, 60000, 120000, 180000]:
            d.finish("S2", "这样好吗", t)
            d.tick(t + 1500)
            d.finish("S1", "不用", t + 1700)
        self.assertEqual(d.events.count("request"), 3)
        self.assertEqual(d.events.count("throttled"), 2)
