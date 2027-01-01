//! Consume Bot output in the sidecar. Never feed tool data or private context to TTS.
use super::{Control, Reply, Worker};
use serde_json::Value;
use std::{
    sync::{
        Weak,
        mpsc::{SyncSender, TrySendError},
    },
    time::{Duration, Instant},
};

pub struct Narrator {
    ctrl: Weak<Control>,
    tx: SyncSender<Reply>,
    turn: Option<u64>,
    initial_turn: u64,
    chat_turn: Option<u64>,
    sent: String,
    waiting: Option<Instant>,
    fenced: bool,
}
impl Narrator {
    pub fn attach(w: &Worker, args: &Value) -> Option<Self> {
        let c = &w.ctrl;
        if args["voice_owner"] != w.owner || !c.can_play() {
            return None;
        }
        let turn = args["audio_turn"].as_u64();
        let mut p = c.player.lock().unwrap();
        if let Some(id) = turn {
            if id != p.turn || !p.pending {
                return None;
            }
        } else {
            p.cancel();
        }
        let chat_turn = args["chat_turn"].as_u64();
        p.chat_turn = chat_turn;
        Some(Self {
            chat_turn,
            ctrl: std::sync::Arc::downgrade(c),
            tx: w.replies.clone(),
            turn,
            initial_turn: p.turn,
            sent: String::new(),
            waiting: None,
            fenced: false,
        })
    }
    // 若模型在调用工具前已说出开场白，换到同一通话的最终正文。
    // 只接管自己的播放器轮次，不复活已打断、静音或已切换的轮次。
    pub fn wait_for_final(&mut self) {
        if self.sent.is_empty() {
            return;
        }
        self.sent.clear();
        self.waiting = None;
        self.fenced = false;
        if let Some(c) = self.ctrl.upgrade() {
            let mut p = c.player.lock().unwrap();
            if self.turn == Some(p.turn) && p.pending && c.can_play() {
                self.turn = Some(p.begin());
            }
        }
    }
    pub fn cancel(&self) {
        if let Some(c) = self.ctrl.upgrade() {
            let mut p = c.player.lock().unwrap();
            if Some(p.turn) == self.turn {
                p.cancel()
            }
        }
    }
    pub fn update(&mut self, body: &str, done: bool, blocked: bool) -> bool {
        let Some(c) = self.ctrl.upgrade() else {
            return false;
        };
        if blocked || !c.running() || !c.can_play() || !body.starts_with(&self.sent) {
            self.cancel();
            return false;
        }
        loop {
            let tail = &body[self.sent.len()..];
            if tail.is_empty() && !done {
                return true;
            }
            let waited = self.waiting.get_or_insert_with(Instant::now).elapsed();
            let part = part(tail, done, waited);
            if !tail.is_empty() && part.is_empty() {
                return true;
            }
            let mut fenced = self.fenced;
            let text = spoken(part, &mut fenced);
            if !text.is_empty() || part.is_empty() {
                let mut p = c.player.lock().unwrap();
                if !c.can_play() || (self.turn.is_none() && p.turn != self.initial_turn) {
                    return false;
                }
                if self.turn.is_none() && text.is_empty() {
                    return false;
                }
                let id = *self.turn.get_or_insert_with(|| p.begin());
                if p.turn != id || !p.pending {
                    return false;
                }
                p.chat_turn = self.chat_turn;
                drop(p);
                match self.tx.try_send(Reply { turn: id, text }) {
                    Ok(()) => {}
                    Err(TrySendError::Full(_)) => return true,
                    Err(TrySendError::Disconnected(_)) => {
                        self.cancel();
                        return false;
                    }
                }
            }
            if part.is_empty() {
                return false;
            }
            self.sent.push_str(part);
            self.fenced = fenced;
            self.waiting = None;
        }
    }
}
fn part(s: &str, done: bool, wait: Duration) -> &str {
    // 相邻短句可以同批入队；Voice::feed 再逐句合成。长段仍在自然边界切开。
    let mut boundary = None;
    let mut long_boundary = None;
    for (n, (i, c)) in s.char_indices().enumerate() {
        let end = i + c.len_utf8();
        if "。！？!?；;\n".contains(c) || (n >= 15 && "，、：".contains(c)) {
            boundary = Some(end);
            if n >= 23 {
                long_boundary = boundary;
            }
        }
        if n >= 79 {
            return &s[..long_boundary.unwrap_or(end)];
        }
    }
    if done {
        return s;
    }
    if let Some(end) = boundary
        && wait >= Duration::from_millis(160)
    {
        return &s[..end];
    }
    if wait >= Duration::from_millis(420) {
        s
    } else {
        ""
    }
}
pub(super) fn spoken(part: &str, fenced: &mut bool) -> String {
    let mut out = String::new();
    for (index, raw) in part.split("```").enumerate() {
        if index > 0 {
            *fenced = !*fenced
        }
        if *fenced {
            continue;
        }
        for word in raw.split_whitespace() {
            if word.starts_with("https://")
                || word.starts_with("http://")
                || word.starts_with('/')
                || word.starts_with('|')
            {
                continue;
            }
            let clean = word
                .split("](")
                .next()
                .unwrap_or("")
                .trim_start_matches(['#', '>', '-']);
            if !out.is_empty() {
                out.push(' ')
            }
            out.extend(clean.chars().filter(|c| !"*_`[]|\0".contains(*c)));
        }
    }
    if out.chars().any(char::is_alphanumeric) {
        out
    } else {
        String::new()
    }
}

pub fn command(text: &str) -> Option<&'static str> {
    let phrase: String = text
        .chars()
        .filter(|c| !c.is_whitespace() && !"，。！？、,.!".contains(*c))
        .collect();
    let phrase = phrase.strip_prefix("天工").unwrap_or(&phrase);
    match phrase {
        "挂断电话" | "挂断电话吧" | "再见挂断电话" | "再见挂断电话吧" | "结束通话" | "挂断通话" => {
            Some("hangup")
        }
        "先别说了" | "停止播报" | "别说了" => Some("stop"),
        "关闭麦克风" | "麦克风静音" => Some("mute"),
        "暂停播报" | "扬声器静音" => Some("silent"),
        "恢复播报" => Some("resume"),
        _ => None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn literal_commands_only() {
        assert_eq!(command("天工，再见，挂断电话吧。"), Some("hangup"));
        assert_eq!(command("帮我实现挂断电话"), None);
        assert_eq!(command("不要挂断电话"), None);
    }
    #[test]
    fn nearby_sentences_share_one_request() {
        let text = "你好。欢迎回来。";
        assert_eq!(part("你好。", false, Duration::ZERO), "");
        assert_eq!(part(text, true, Duration::ZERO), text);
        assert_eq!(
            part("你好。欢迎", false, Duration::from_millis(180)),
            "你好。"
        );
        assert_eq!(
            part(&"天".repeat(100), true, Duration::ZERO)
                .chars()
                .count(),
            80
        );
    }
    #[test]
    fn filter_code() {
        let mut f = false;
        assert_eq!(spoken("**结论** ```rust", &mut f), "结论");
        assert!(spoken("示例代码", &mut f).is_empty());
        assert_eq!(spoken("``` 好的。", &mut f), "好的。");
        assert_eq!(part("一句，继续", false, Duration::ZERO), "");
    }
}
