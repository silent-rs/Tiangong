from common import report


class TurnFsm:
    def __init__(self):
        self.state = "Idle"
        self.speaker = None

    def speech(self, who="s1", playing=False, duration=0):
        if playing:
            if duration < 250:
                return "Backchannel"
            event = "BargeIn"
        elif self.state == "Idle":
            event = "SpeechStart"
        elif self.speaker != who:
            event = "TurnTaken"
        elif self.state == "Eager":
            event = "Resume"
        else:
            event = "Continue"
        self.state = "Active"
        self.speaker = who
        return event

    def silence(self, ms, p):
        if self.state == "Idle" or ms < 700:
            return "Wait"
        if p >= 0.9 or ms >= 1100:
            self.state = "Idle"
            self.speaker = None
            return "TurnEnd"
        if p >= 0.5:
            self.state = "Eager"
            return "Eager"
        return "Wait"


class InterjectFsm:
    def __init__(self):
        self.state = "Listening"
        self.requests = []
        self.deadline = None

    def step(self, event, t):
        self.requests = [i for i in self.requests if t - i < 600000]
        if self.state == "Requesting" and (
            self.deadline is not None and t >= self.deadline
        ):
            self.state = "Listening"
            return "Timeout"
        if event == "request" and self.state == "Listening":
            if len(self.requests) >= 3 or (
                self.requests and t - self.requests[-1] < 60000
            ):
                return "Throttled"
            self.requests.append(t)
            self.deadline = t + 4000
            self.state = "Requesting"
        elif event in ("resume", "barge") and self.state != "Listening":
            self.state = "Listening"
        else:
            self.state = {
                ("Requesting", "deny"): "Listening",
                ("Requesting", "grant"): "Preparing",
                ("Preparing", "ready"): "Speaking",
                ("Speaking", "done"): "Listening",
            }.get((self.state, event), self.state)
        return self.state


if __name__ == "__main__":
    cases = []

    def check(name, actual, expected):
        cases.append({"name": name, "actual": actual, "expected": expected})

    f = TurnFsm()
    check("idle", f.silence(90000, 1), "Wait")
    check("start", f.speech(), "SpeechStart")
    check("continuous", f.speech(), "Continue")
    check("switch", f.speech("s2"), "TurnTaken")
    check("switch back", f.speech(), "TurnTaken")
    check("early", f.silence(699, 1), "Wait")
    check("low", f.silence(700, 0.499), "Wait")
    check("eager", f.silence(700, 0.5), "Eager")
    check("resume", f.speech(), "Resume")
    check("almost", f.silence(1099, 0.899), "Eager")
    check("end", f.silence(700, 0.9), "TurnEnd")
    check("short", f.speech(playing=True, duration=249), "Backchannel")
    check("still idle", f.state, "Idle")
    check("interrupt", f.speech(playing=True, duration=250), "BargeIn")
    check("long", f.silence(60000, 0), "TurnEnd")
    f.speech()
    check("fallback", f.silence(1100, 0), "TurnEnd")
    g = InterjectFsm()
    for event, t, expected in [
        ("grant", 0, "Listening"),
        ("request", 0, "Requesting"),
        ("ready", 1, "Requesting"),
        ("grant", 3999, "Preparing"),
        ("ready", 4010, "Speaking"),
        ("done", 4100, "Listening"),
        ("request", 59999, "Throttled"),
        ("request", 60000, "Requesting"),
        ("deny", 61000, "Listening"),
        ("request", 120000, "Requesting"),
        ("grant", 124000, "Timeout"),
        ("request", 180000, "Throttled"),
        ("request", 599999, "Throttled"),
        ("request", 600000, "Requesting"),
        ("resume", 600001, "Listening"),
        ("request", 660000, "Requesting"),
        ("grant", 660001, "Preparing"),
        ("barge", 660002, "Listening"),
        ("ready", 660003, "Listening"),
        ("request", 720000, "Requesting"),
        ("grant", 720001, "Preparing"),
        ("ready", 720002, "Speaking"),
        ("barge", 720003, "Listening"),
    ]:
        check(f"{event}@{t}", g.step(event, t), expected)
    errors = [c for c in cases if c["actual"] != c["expected"]]
    report(
        9, len(cases) >= 25 and not errors, count=len(cases), errors=errors, cases=cases
    )
