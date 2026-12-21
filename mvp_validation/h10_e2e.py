import argparse
import json
import os
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, ProxyHandler, Request, build_opener

import numpy as np
import soundfile as sf

import h7_tts as tts
import h8_asr as asr
from common import A, R, now, report, save, wav
from h1_vad import segments
from h3_endpoint_policy import policy


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


class Magpie:
    def __init__(self):
        config = json.loads(
            (
                Path(os.getenv("TIANGONG_ROOT", "/tmp/tiangong-root")) / "models.json"
            ).read_text(encoding="utf-8")
        )
        p = config["providers"]["magpie"]
        (self.model,) = [
            v["model"]
            for v in config["models"].values()
            if v["provider"] == "magpie" and "deepseek" in v["model"].lower()
        ]
        url = p["base_url"].rstrip("/")
        parsed = urlsplit(url)
        if (
            parsed.scheme not in ("http", "https")
            or parsed.hostname not in ("127.0.0.1", "localhost", "::1")
            or p["protocol"] != "anthropic"
            or not p["api_key"]
        ):
            raise ValueError("Expected local Anthropic Magpie")
        self.url = url + "/v1/messages"
        self.key = p["api_key"]
        self.messages = []

    def request(self, messages, stream=False):
        payload = {
            "model": self.model,
            "max_tokens": 512,
            "system": "你是语音助手，通常用一句不超过三十个汉字的中文口语回答；用户要求总结时可用三句，覆盖各个话题，不要使用格式符号，不知道的事实不要编造。",
            "messages": messages,
            "stream": stream,
        }
        req = Request(
            self.url,
            json.dumps(payload).encode(),
            {
                "Content-Type": "application/json",
                "anthropic-version": "2023-06-01",
                "x-api-key": self.key,
            },
        )
        try:
            return build_opener(ProxyHandler({}), NoRedirect()).open(
                req, timeout=20 if stream else 60
            )
        except HTTPError as e:
            raise RuntimeError(f"Magpie HTTP {e.code}") from None
        except (URLError, TimeoutError):
            raise RuntimeError("Magpie unavailable") from None

    def reply(self, text):
        messages = self.messages + [{"role": "user", "content": text}]
        with self.request(messages) as resp:
            body = json.load(resp)
        answer = "".join(
            b["text"] for b in body["content"] if b["type"] == "text"
        ).strip()
        if not answer or body.get("stop_reason") == "max_tokens":
            raise ValueError("Empty or truncated response")
        self.messages = messages + [{"role": "assistant", "content": answer}]
        return answer


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--offline", action="store_true")
    args = parser.parse_args()
    target = R / "offline" if args.offline else R
    target.mkdir(exist_ok=True)
    llm = None if args.offline else Magpie()
    model = llm.model if llm else "stub"
    events = []
    audio = []
    start = now()

    def step(event, fn, describe=lambda v: v):
        t = now()
        v = fn()
        events.append(
            {"t": t - start, "event": event, "detail": describe(v), "ms": now() - t}
        )
        return v

    x = wav(A / "dialog_single.wav")
    segs = step("vad", lambda: segments(x))
    rows = step("endpoint", lambda: policy(x, segs))
    recognizer = step("asr_setup", asr.load, lambda _: "zipformer")
    voice = step("tts_setup", tts.load, lambda _: "Piper")
    sr = voice.config.sample_rate
    for row in rows:
        if row["decision"] != "TurnEnd":
            continue
        chunk = x[row["start_ms"] * 16 : row["speech_end_ms"] * 16]
        text = step("asr", lambda chunk=chunk: asr.transcribe(recognizer, chunk))
        if not text:
            raise ValueError("Empty transcript")
        reply = step(
            model, lambda text=text: llm.reply(text) if llm else "好的，我听到：" + text
        )
        audio.append(
            step(
                "tts",
                lambda reply=reply: tts.synth(voice, reply),
                lambda v: len(v) / sr,
            )
        )
    labels = json.loads((A / "dialog_single.json").read_text(encoding="utf-8"))
    expected = [i for i, r in enumerate(labels) if r["end"]]
    if (
        not audio
        or [r["index"] for r in rows if r["decision"] == "TurnEnd"] != expected
    ):
        raise ValueError("Incomplete turn coverage")
    sf.write(target / "out.wav", np.concatenate(audio), sr)
    save(target / "timeline.json", events)
    report(
        "10_offline" if args.offline else 10,
        sf.info(target / "out.wav").frames > 0,
        model=model,
        turns=len(audio),
        duration_ms=now() - start,
    )


if __name__ == "__main__":
    main()
