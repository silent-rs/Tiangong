//! Private voice only: a verified voice identifies the speaker, not the listener.
use crate::{discussion, narration};

#[derive(Default, Clone)]
pub struct Focus {
    epoch: u64,
    until: u64,
    aside_until: u64,
    speaker: String,
    topic: String,
}

fn starts(s: &str, words: &[&str]) -> bool {
    words.iter().any(|w| s.starts_with(w))
}
fn contains(s: &str, words: &[&str]) -> bool {
    words.iter().any(|w| s.contains(w))
}
fn compact(text: &str) -> String {
    text.chars()
        .filter(|c| c.is_alphanumeric())
        .collect::<String>()
        .to_ascii_lowercase()
}

// Look for a separate addressee, even after a request in the same segment.
fn aside(raw: &str, s: &str) -> bool {
    if starts(s, &["大家", "各位", "咱们", "同事们", "你那边"])
        || contains(
            s,
            &[
                "你们",
                "不是跟你",
                "我跟你说",
                "他说",
                "她说",
                "过来一下",
                "递给我",
                "帮我拿",
                "帮我递",
                "把门",
                "吃饭",
                "下班",
                "你过来",
                "你等我",
                "你手上",
                "你发我",
            ],
        )
    {
        return true;
    }
    raw.split(['，', ',', '。', '！', '？', '、', ' '])
        .any(|part| {
            let clause = compact(part);
            let t = clause.trim_start_matches(['哎', '诶', '喂', '嗯']);
            if starts(t, &["天工", "小助手", "bot"]) {
                return false;
            }
            let tail = t.char_indices().nth(2).map_or("", |(i, _)| &t[i..]);
            let nickname = t.starts_with(['小', '老', '阿'])
                && t.chars().count() >= 2
                && (tail.is_empty()
                    || starts(
                        tail,
                        &["你", "帮", "请", "麻烦", "把", "来", "等", "今天", "明天"],
                    ));
            nickname
                || t.char_indices().skip(1).take(2).any(|(i, _)| {
                    let suffix = &t[i..];
                    starts(suffix, &["经理", "老师", "工你", "总你", "哥你", "姐你"])
                        || matches!(suffix, "总" | "哥" | "姐" | "工")
                })
        })
}

// Topic continuity is supporting evidence, never a grant to run a command.
fn linked(s: &str, topic: &str) -> bool {
    let mut chars = s.char_indices().peekable();
    while let Some((i, first)) = chars.next() {
        let Some(&(_, c)) = chars.peek() else { break };
        let pair = &s[i..i + first.len_utf8() + c.len_utf8()];
        if !matches!(
            pair,
            "这个"
                | "那个"
                | "一下"
                | "查一"
                | "分析"
                | "总结"
                | "帮我"
                | "我们"
                | "怎么"
                | "什么"
                | "可以"
                | "你说"
        ) && topic.contains(pair)
        {
            return true;
        }
    }
    false
}

impl Focus {
    // 只有已接受的同一私人轮次实际播报，才续上短追问。旁聊一旦开始
    // 即解除这条关联，不能用后续播报反复延长追问许可。
    pub fn playing_reply(&mut self, epoch: u64, now: u64) {
        if self.epoch == epoch && !self.speaker.is_empty() && !self.paused(now) {
            self.until = now + 20_000;
        }
    }
    pub fn paused(&self, now: u64) -> bool {
        now < self.aside_until
    }
    fn enter(&mut self, epoch: u64, now: u64) {
        if self.epoch != epoch {
            *self = Self {
                epoch,
                ..Self::default()
            };
        }
        if now >= self.until {
            self.topic.clear();
            self.speaker.clear();
        }
    }
    pub fn divert(&mut self, epoch: u64, now: u64) {
        self.enter(epoch, now);
        self.aside_until = now + 15_000;
    }
    #[cfg(test)]
    pub fn accept(
        &mut self,
        epoch: u64,
        now: u64,
        speaker: &str,
        raw: &str,
        playing: bool,
        reply: &str,
    ) -> bool {
        self.accept_turn(epoch, now, speaker, raw, (playing, reply), false)
    }
    pub fn accept_turn(
        &mut self,
        epoch: u64,
        now: u64,
        speaker: &str,
        raw: &str,
        (playing, reply): (bool, &str),
        verified_owner: bool,
    ) -> bool {
        self.enter(epoch, now);
        let text = compact(raw);
        let s = text.trim_start_matches(['嗯', '呃', '哦', '啊', '诶', '哎']);
        if s.is_empty() || matches!(s, "天工" | "小助手" | "bot") {
            return false;
        }
        if aside(raw, s) {
            self.divert(epoch, now);
            return false;
        }
        let paused = self.paused(now);
        let same = self.speaker == speaker && speaker != "S?";
        let following = same && now < self.until;
        let interrogative = s.ends_with(['吗', '呢', '么']) || raw.ends_with(['?', '？']);
        let back = starts(
            s,
            &[
                "回到刚才",
                "接着刚才",
                "继续刚才",
                "刚才你说",
                "你刚才说",
                "接着说",
                "继续讲",
                "再说一遍",
                "换个说法",
            ],
        );
        let prompt = s
            .trim_start_matches("请问")
            .trim_start_matches("请")
            .trim_start_matches("你")
            .trim_start_matches("能不能")
            .trim_start_matches("可以")
            .trim_start_matches("帮我");
        let task = starts(
            prompt,
            &[
                "查一下",
                "查下",
                "查询",
                "查看",
                "搜索",
                "算一下",
                "计算",
                "解释",
                "介绍",
                "分析",
                "总结",
                "翻译",
                "生成",
                "写一",
                "写个",
                "对比",
                "提醒我",
                "朗读",
                "重新算",
                "whatis",
                "explain",
                "summarize",
                "translate",
            ],
        );
        let correction = playing
            && starts(
                s.trim_start_matches('对'),
                &[
                    "不对",
                    "等一下",
                    "等等",
                    "先停",
                    "停一下",
                    "先别说",
                    "稍等",
                    "别说",
                    "改成",
                    "重新",
                ],
            );
        let question = !starts(
            s,
            &[
                "我不知道",
                "我也不知道",
                "我跟他",
                "他说",
                "他说的",
                "我刚才问",
                "你问他",
                "你问她",
            ],
        ) && contains(
            s,
            &[
                "为什么",
                "怎么",
                "如何",
                "是什么",
                "多少",
                "几点",
                "哪种",
                "哪里",
                "有什么",
                "有哪些",
                "什么是",
                "区别",
            ],
        ) || starts(
            s,
            &[
                "谁是",
                "请问",
                "你觉得",
                "你认为",
                "howdo",
                "whatis",
                "你能不能",
                "能帮忙",
                "我想了解",
            ],
        );
        let follow = (following || playing && (same || self.speaker.is_empty()))
            && (matches!(
                s,
                "为什么"
                    | "然后呢"
                    | "继续"
                    | "还有呢"
                    | "再详细一点"
                    | "详细点"
                    | "展开说说"
                    | "第二个"
                    | "第一个"
                    | "why"
            ) || starts(
                s,
                &[
                    "那如果",
                    "那换成",
                    "能详细",
                    "换成",
                    "改成",
                    "改到",
                    "不对",
                    "再举",
                    "刚才的",
                ],
            ) || (s.starts_with('那') && s.ends_with('呢'))
                || interrogative && (linked(s, &self.topic) || linked(s, &compact(reply))));
        // 第二人称疑问句不一定带“怎么/为什么”。不把单独问号、附和或人称不明的陈述放行。
        let direct_question = s.starts_with(['你', '您'])
            && s.chars().count() >= 4
            && (s.ends_with(['吗', '么']) || s.contains("能不能") || s.contains("有没有"));
        let request = starts(
            s,
            &[
                "请帮我",
                "帮我",
                "帮忙",
                "麻烦你",
                "我想知道",
                "我想问",
                "我需要你",
                "能帮我",
                "你能帮我",
                "请把",
                "给我讲",
                "请你",
                "帮我们",
                "canyou",
                "please",
            ],
        ) || matches!(s, "你好" | "在吗" | "听得到吗" | "hello" | "hi");
        // A task-shaped phrase alone is also common in side conversations.
        // During a diversion require a return cue or a reference to the previous exchange.
        // A concrete topic from the last accepted turn can reconnect an otherwise
        // interrupted conversation. Never learn a topic from the rejected speech.
        let related = following && !self.topic.is_empty() && linked(prompt, &self.topic);
        let resume = related && (question || interrogative || task);
        // 本人正常叙述和补充不是命令，也不一定是问题。只在空闲的私人轮次
        // 接受本人自述或同一话题的补充，不能凭 me 标签放行、抢话或退出旁聊。
        let statement = verified_owner
            && !playing
            && !paused
            && !interrogative
            && (s.starts_with('我') && !s.starts_with("我们") || related)
            && !contains(
                s,
                &[
                    "你先",
                    "你去",
                    "跟他",
                    "跟她",
                    "我跟你",
                    "你帮",
                    "等你",
                    "问你",
                    "告诉你",
                ],
            )
            && crate::takes_floor(raw, false, false);
        let accept = statement
            || discussion::direct(s)
            || back
            || resume
            || (task && prompt.contains("刚才"))
            || (!paused
                && (task
                    || narration::command(raw).is_some()
                    || correction
                    || follow
                    || request
                    || direct_question
                    || (question && s.chars().count() > 3)));
        if accept {
            self.aside_until = 0;
            self.until = now + 20_000;
            self.speaker = speaker.to_owned();
            if !follow || self.topic.is_empty() {
                self.topic = prompt.chars().take(120).collect();
            }
        } else if paused {
            self.divert(epoch, now);
        }
        accept
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_lookup_is_a_request_not_an_instruction_to_listen() {
        for text in [
            "查看默认工作空间的地址。",
            "请查看一下默认工作区的路径",
            "帮我查看默认工作空间地址",
            "Bot，查看默认工作空间的地址",
            "查看当前任务状态",
        ] {
            for owner in [false, true] {
                assert!(
                    Focus::default().accept_turn(1, 1, "S1", text, (false, ""), owner),
                    "{text}"
                );
            }
        }
        let mut f = Focus::default();
        assert!(!f.accept(1, 1, "S1", "小王，你查看默认工作空间的地址", false, ""));
        assert!(!f.accept(1, 2, "S1", "查看一下工作区地址", false, ""));
        assert!(!Focus::default().accept(1, 1, "S1", "他说查看默认工作空间的地址", false, ""));
    }
    #[test]
    fn statements_require_owner_and_must_not_take_the_floor() {
        let mut f = Focus::default();
        let s = "我希望下个星期能够完成";
        assert!(!f.accept_turn(1, 1, "me", s, (false, ""), false));
        assert!(!f.accept_turn(1, 2, "me", s, (true, ""), true));
        assert!(f.accept_turn(1, 3, "me", s, (false, ""), true));
        assert!(f.accept_turn(1, 4, "me", "下个星期的时间比较紧", (false, ""), true));
        assert!(!f.accept_turn(1, 5, "me", "小王，等我一下", (false, ""), true));
        assert!(!f.accept_turn(1, 6, "me", s, (false, ""), true));
    }
    #[test]
    fn natural_private_questions_do_not_need_a_trigger_phrase() {
        let mut f = Focus::default();
        assert!(f.accept(1, 1, "me", "你能听见我说话吗？", false, ""));
        assert!(f.accept(1, 2, "me", "你还记得刚才的内容吗？", false, ""));
        assert!(!f.accept(1, 3, "me", "老王，你能听见我吗？", false, ""));
        assert!(!f.accept(1, 4, "me", "你看完了吗？", false, ""));
    }
    #[test]
    fn same_voice_changes_listener_without_wake_words() {
        let mut focus = Focus::default();
        let mut at = 0;
        for (raw, playing, expected) in [
            ("明天北京天气怎么样？", false, true),
            ("那上海呢？", false, true),
            ("小王，帮我查下这个问题", true, false),
            ("你觉得怎么改？", true, false),
            ("挂断电话", true, false),
            ("帮我查一下工单", true, false),
            ("帮我发给财务", false, false),
            ("回到刚才的天气预报", false, true),
            ("为什么？", true, true),
            ("大家还有什么意见？", true, false),
            ("然后呢？", false, false),
            ("帮我总结一下刚才的回答", false, true),
            ("再详细一点", false, true),
            ("刚才他说天工帮我分析一下", false, false),
        ] {
            at += 2_000;
            assert_eq!(
                focus.accept(1, at, "me", raw, playing, ""),
                expected,
                "{raw}"
            );
        }
    }
    #[test]
    fn followups_need_conversation_evidence() {
        let mut focus = Focus::default();
        assert!(!focus.accept(1, 1, "S1", "然后呢", false, ""));
        assert!(focus.accept(1, 2, "S1", "帮我看看这个项目", false, ""));
        assert!(!focus.accept(1, 3, "S2", "那明天呢", false, ""));
        assert!(focus.accept(1, 4, "S1", "这次是依赖的问题吗？", false, "缺少依赖"));
        assert!(!focus.accept(1, 25_000, "S1", "然后呢", false, ""));
        assert!(focus.accept(1, 25_001, "S1", "解释一下缓存", false, ""));
        assert!(!focus.accept(2, 25_002, "S1", "然后呢", false, ""));
    }
    #[test]
    fn returns_by_topic_but_not_by_repeating_the_aside() {
        let mut f = Focus::default();
        assert!(f.accept(1, 0, "me", "帮我查一下北京天气", false, ""));
        assert!(!f.accept(1, 2_000, "me", "小王，测试报告发了吗？", true, ""));
        assert!(!f.accept(1, 4_000, "me", "测试报告怎么样了？", false, ""));
        assert!(!f.accept(1, 5_000, "me", "帮我查一下工单", false, ""));
        assert!(f.accept(1, 7_000, "me", "那北京明天会下雨吗？", false, ""));
        f.divert(1, 25_000);
        assert!(!f.accept(1, 28_000, "me", "那北京会下雨吗？", false, ""));
    }
    #[test]
    fn physical_handoff_or_quoted_command_is_not_a_request() {
        for raw in [
            "帮我把门关上",
            "老李你查一下",
            "请帮我查一下，小张你先走",
            "王经理，你怎么看？",
            "他说，帮我派个任务",
            "你下午几点下班？",
            "我不知道他为什么没来",
            "你那边进展怎么样？",
            "天工。",
            "bot",
            "把这个文件给我",
            "咱们什么时候走？",
        ] {
            for busy in [true, false] {
                assert!(!Focus::default().accept(1, 0, "me", raw, busy, ""), "{raw}");
            }
        }
    }
}
