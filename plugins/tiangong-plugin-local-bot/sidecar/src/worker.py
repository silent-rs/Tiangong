"""Embedded adapter for the local speech runtime. Stdout is JSONL, never chat logs."""

import json
import os
import queue
import sys
import threading
import time
from contextlib import contextmanager
from types import SimpleNamespace

wire = sys.stdout
sys.stdout = sys.stderr
import importlib.abc
import importlib.util

# The first frame comes only from the parent binary, before any UI input.
modules = json.loads(sys.stdin.buffer.readline())


class Bundled(importlib.abc.MetaPathFinder, importlib.abc.Loader):
    def find_spec(self, fullname, path=None, target=None):
        if fullname in modules:
            return importlib.util.spec_from_loader(fullname, self)
        return None

    def exec_module(self, module):
        module.__file__ = os.path.join(os.getcwd(), module.__name__ + ".py")
        exec(  # noqa: S102 - only compile-time bundled modules from parent initialization
            compile(modules[module.__name__], module.__file__, "exec"), module.__dict__
        )


sys.meta_path.insert(0, Bundled())


def emit(**event):
    wire.write(json.dumps(event, ensure_ascii=True) + "\n")
    wire.flush()


replies = queue.Queue(64)


def read_host():
    try:
        for line in sys.stdin.buffer:
            replies.put_nowait(json.loads(line))
    finally:
        # Do not leave a microphone process behind if the parent terminates.
        os._exit(0)


class Host:
    @contextmanager
    def request(self, messages, stream):
        turn = chat.player.generation
        emit(kind="input", text=messages[-1]["content"], turn=turn)
        yield self.response(turn)

    def response(self, turn):
        deadline = time.monotonic() + 120
        while turn == chat.player.generation:
            if time.monotonic() > deadline:
                emit(kind="notice", text="主会话回复超时")
                break
            try:
                event = replies.get(timeout=0.15)
            except queue.Empty:
                continue
            if event["turn"] != turn:
                continue
            if not event["text"]:
                break
            yield (
                b"data: "
                + json.dumps(
                    {"delta": {"type": "text_delta", "text": event["text"]}}
                ).encode()
            )
        yield b"data: [DONE]"


def run():
    global chat
    from live import Chat, devices

    options = json.loads(sys.argv[1])
    args = SimpleNamespace(input=None, output=None)

    class LocalChat(Chat):
        last_human = 0

        def push(self, frame, captured_at=None):
            super().push(frame, captured_at)
            if not self.discussion:
                return
            now = time.monotonic()
            if self.listener.vad.is_speech_detected():
                self.last_human = now
            if not self.last_human:
                self.last_human = now
            if (
                now - self.last_human >= 300
                and not self.listener.frames
                and not self.player.busy
            ):
                # Don't turn an open group microphone into automatic direct submission.
                emit(kind="idle", text="讨论已空闲 5 分钟，回到普通对话并关闭麦克风")
                raise SystemExit(0)

        def show_people(self, now):
            before = self.people_counts
            super().show_people(now)
            if self.people_counts != before:
                confirmed, active, candidates = self.people_counts
                emit(
                    kind="notice",
                    text=f"讨论中 · 已确认 {confirmed} 人 · 活跃 {active} · 候选 {candidates}",
                )

    chat = LocalChat(offline=True, backend=options["tts"])
    chat.client = Host()
    if options["discussion"]:
        chat.enable_discussion("auto", options["share"])
    emit(kind="ready")
    if options.get("wait_probe"):
        while True:
            time.sleep(10)
    if options.get("probe"):
        from common import A, wav

        chat.player.pending = True
        chat.jobs.put((0, wav(A / "s1_b.wav")))
        while chat.player.pending:
            time.sleep(0.01)
        emit(kind="probe", samples=sum(map(len, chat.player.chunks)))
        chat.close()
        return
    if options["aec"]:
        from echo import duplex

        duplex(args, chat)
    else:
        devices(args, chat)


threading.Thread(target=read_host, daemon=True).start()
try:
    run()
except (OSError, RuntimeError, ImportError, ValueError, SystemExit) as exc:
    if isinstance(exc, SystemExit) and exc.code == 0:
        raise
    emit(
        kind="error",
        text=f"语音引擎异常：{type(exc).__name__}，请检查本地环境、模型、Tensa 及麦克风权限",
    )
