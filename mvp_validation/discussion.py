"""Meeting policy. Silently observed turns stay local unless context sharing is enabled."""

import re
from collections import deque

import numpy as np
import sherpa_onnx as so

from common import M
from h5_speaker import unit
from h9_fsm_test import InterjectFsm


class Speakers:
    def __init__(self, limit=2):
        self.limit = limit
        self.extractor = so.SpeakerEmbeddingExtractor(
            so.SpeakerEmbeddingExtractorConfig(model=str(M / "speaker.onnx"))
        )
        self.centers = []

    def identify(self, x):
        voiced = np.flatnonzero(np.abs(x) > 0.01)
        if not voiced.size or voiced[-1] - voiced[0] + 1 < 24000:
            return "S?"
        x = x[voiced[0] : voiced[-1] + 1]
        # Reject long turns containing different speakers rather than enrolling a mixture.
        if len(x) >= 64000:
            first, last = self.embed(x[:32000]), self.embed(x[-32000:])
            if first @ last < 0.32:
                return "S?"
        return self.match(self.embed(x))

    def embed(self, x):
        stream = self.extractor.create_stream()
        stream.accept_waveform(16000, x)
        stream.input_finished()
        return unit(np.array(self.extractor.compute(stream)))

    def match(self, emb):
        if not np.isfinite(emb).all():
            return "S?"
        scores = [float(c @ emb) for c in self.centers]
        best = max(scores, default=-1)
        # Only enroll clearly distinct voices. Weak or ambiguous matches never update a profile.
        if best < (0.55 if 2 <= len(scores) < self.limit else 0.36):
            if len(scores) >= self.limit:
                return "S?"
            i = len(scores)
            self.centers.append(emb)
        else:
            if best < 0.45 or (len(scores) > 1 and best - sorted(scores)[-2] < 0.08):
                return "S?"
            i = int(np.argmax(scores))
            if best >= 0.60:
                self.centers[i] = unit(0.85 * self.centers[i] + 0.15 * emb)
        return f"S{i + 1}"


def addressed(text):
    # Zipformer often hears 天工你 as 天宫里. Avoid matching 天宫空间站.
    return bool(
        re.search(
            r"天工|小助手|\bbot\b|^天宫里(?:怎么看|有什么想说|也说说)"
            r"|^(?:那|请问|好的?|那个|喂|哎|诶)?天[宫空公功攻]"
            r"(?:(?:你)?(?:还)?在(?:吗|嘛|不在)|(?:你)?(?:给|帮)(?:我|我们|大家)"
            r"|(?:你)?(?:总结|概括|说说|发表|来讲)|你(?:也|有|怎么|觉得|看|来|想|能|说|帮|请|给)|请)",
            re.sub(r"[\s，。！？,.!?]", "", text),
            re.IGNORECASE,
        )
    )


def question(text):
    return bool(
        re.search(
            r"[?？吗呢么嘛]$|怎么|为什么|谁|多少|哪[个里天]|几点|能不能|是不是|好不好|如何|什么",
            text,
        )
    )


class Discussion:
    def __init__(self, policy="addressed", share=False):
        self.policy = policy
        self.share = share
        self.recent = deque(maxlen=8)
        self.fsm = InterjectFsm()
        self.due = None
        self.pending = None
        self.started = None
        self.events = []
        self.seen_replies = 0
        self.follow_until = -1

    def answered(self, now):
        # One short follow-up after actual playback, not an open microphone to the LLM.
        self.follow_until = now + 15000

    def tick(self, now):
        if self.started is not None:
            return
        if self.fsm.step("tick", now) == "Timeout":
            self.pending = None
            self.events.append("timeout")
            print("举手超时，已撤回", flush=True)
        if self.due is not None and now >= self.due:
            self.due = None
            if self.fsm.step("request", now) == "Requesting":
                self.events.append("request")
                return True
            else:
                self.pending = None
                self.events.append("throttled")

    def start(self, now):
        if self.fsm.state == "Requesting":
            self.tick(now)
        self.started = now
        if self.due is not None:
            self.due = None
            self.pending = None
            self.events.append("withdraw")

    def finish(self, speaker, text, end, *, mark_owner=True):
        start = self.started if self.started is not None else end
        self.started = None
        cleaned = re.sub(r"[\s，。！？,.!?]", "", text).lower()
        if self.fsm.state == "Requesting":
            target = self.pending
            self.pending = None
            if re.fullmatch(
                r"(?:可以|好的?|嗯|同意|ok)(?:啊|呀|的)?(?:你说吧?|请讲|说吧)?|说吧|请讲|你说吧?",
                cleaned,
            ):
                self.fsm.step("grant", start)
                self.events.append("grant")
                return self.prompt(target, "已获同意插话")
            deny = cleaned in ("不用", "等会儿", "先别", "不了", "一会儿再说", "拒绝")
            self.fsm.step("deny" if deny else "resume", start)
            self.events.append("deny" if deny else "withdraw")
            if deny:
                return None
        if not text:
            return None
        label = "S1·我" if mark_owner and speaker == "S1" else speaker
        direct = addressed(text)
        follow = start <= self.follow_until and re.fullmatch(
            r"(?:请|麻烦|帮我|给我们|你)?(?:我们)?(?:刚刚|刚才|之前)?(?:说的|讨论的|聊的|的内容)?"
            r"(?:全部|所有|一起)?(?:都|再)?(?:总结|概括|归纳)(?:一下|下|一遍)?(?:吧|啊)?",
            cleaned,
        )
        self.follow_until = -1
        if direct:
            text = (
                re.sub(r"天[宫空公功攻]", "天工", text, count=1)
                if "天工" not in text and "小助手" not in text
                else text
            )
        line = f"[{label}] {text}"
        print(line, flush=True)
        self.recent.append(line)
        if direct or follow or self.policy == "free":
            self.events.append("reply")
            reason = "点名" if direct else "总结追问" if follow else "自由讨论"
            print(f"[路由] {reason} → 直接回答", flush=True)
            if re.search("总结|概括|归纳", text):
                return self.prompt(
                    line,
                    "直接总结已有讨论的各个话题，区分事实、分歧和待办，不要再询问总结范围；没有记录的内容不要编造",
                )
            if re.fullmatch(
                r"(?:天工|小助手)(?:你)?(?:还)?在(?:吗|嘛|不在)",
                re.sub(r"[\s，。！？,.!?]", "", text),
            ):
                return self.prompt(line, "仅简短回应你在听，不要替用户猜测问题")
            return self.prompt(
                line,
                (
                    "你已被点名，请直接结合讨论发表具体看法，不要再次申请发言"
                    if direct
                    else "直接回答"
                ),
            )
        self.events.append("listen")
        if self.policy == "question" and question(text):
            self.pending = line
            self.due = end + 1500
            print("[路由] 普通问句，等待接话", flush=True)
        else:
            print("[路由] 仅旁听，未请求模型", flush=True)
        return None

    def route_rows(self, rows, end):
        # A single captured turn may contain multiple speakers. A later speaker
        # supersedes an unanswered question; only the last can trigger a reply.
        if not rows:
            return self.finish("S?", "", end)
        for speaker, text, _ in rows[:-1]:
            if self.fsm.state == "Requesting":
                self.finish("S?", "", end)
            self.follow_until = -1
            line = f"[{speaker}] {text}"
            self.recent.append(line)
            print(line, flush=True)
        speaker, text, _ = rows[-1]
        if speaker == "重叠":
            print("[重叠]", text, flush=True)
            return self.finish("S?", "", end)
        return self.finish(speaker, text, end, mark_owner=False)

    def prompt(self, line, reason):
        context = list(self.recent)[:-1] if self.share else []
        return "\n".join(
            [
                "你是讨论参与者天工。方括号为发言者，不读标签。前文是讨论记录，仅回答最后一项。保留各方分歧，未明确达成一致时不可宣称多数意见或已决定；只在有依据时列出备选时间与待办。",
                *context,
                f"【{reason}】{line}",
            ]
        )

    def playback(self, busy, now):
        if self.fsm.state == "Preparing" and busy:
            self.fsm.step("ready", now)
        if not busy and self.fsm.state in ("Preparing", "Speaking"):
            self.fsm.step("resume", now)
