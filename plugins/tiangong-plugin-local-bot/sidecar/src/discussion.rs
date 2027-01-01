use crate::speech::{Asr, file, session};
use anyhow::{Context, Result};
use ort::{session::Session, value::Tensor};
use sherpa_onnx::{SpeakerEmbeddingExtractor, SpeakerEmbeddingExtractorConfig};
use std::{collections::VecDeque, path::Path};

pub(crate) fn has_words(text: &str) -> bool {
    text.chars().any(char::is_alphanumeric)
}
struct Profile {
    center: Vec<f32>,
    first: u64,
    confirmed_at: Option<u64>,
    last: u64,
    hits: u32,
    required: u32,
    last_turn: u64,
    ms: u64,
    id: usize,
}
fn unit(mut v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|a| a * a).sum::<f32>().sqrt().max(1e-8);
    for x in &mut v {
        *x /= norm
    }
    v
}
pub(crate) fn cosine(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}
#[derive(Default)]
pub struct People {
    profiles: Vec<Profile>,
    known: usize,
    active_since: u64,
}
impl People {
    pub fn confirmed(&self, label: &str) -> Option<&[f32]> {
        let id = label.strip_prefix('S')?.parse::<usize>().ok()?;
        self.profiles
            .iter()
            .find(|p| id > 0 && p.id == id)
            .map(|p| p.center.as_slice())
    }
    // 手动纠正只重启场景观察窗口，不复用编号或清除已确认的发言人资料。
    pub fn restart_activity(&mut self, now: u64) {
        self.profiles.retain(|p| p.id != 0);
        self.active_since = now;
    }
    // 只有在疑似新声源出现前就已稳定的发言人，才能继续原来的普通对话。
    // 后出现的声源即使先获得编号，也不能靠确认次序成为原发言人。
    pub fn established_before_candidates(&self, label: &str) -> bool {
        let Some(id) = label
            .strip_prefix('S')
            .and_then(|s| s.parse::<usize>().ok())
        else {
            return false;
        };
        let Some(since) = self
            .profiles
            .iter()
            .find(|p| p.id == id)
            .and_then(|p| p.confirmed_at)
        else {
            return false;
        };
        self.profiles
            .iter()
            .filter(|p| p.id == 0)
            .all(|p| since < p.first)
    }
    pub fn counts(&mut self, now: u64) -> (usize, usize, usize) {
        self.profiles
            .retain(|p| p.id != 0 || now.saturating_sub(p.last) < 30000);
        (
            self.known,
            self.profiles
                .iter()
                .filter(|p| {
                    p.id != 0 && p.last >= self.active_since && now.saturating_sub(p.last) < 60000
                })
                .count(),
            self.profiles.len() - self.known,
        )
    }
    fn observe(&mut self, v: Vec<f32>, start: u64, end: u64, turn: u64) -> usize {
        // 匹配、更新和新建分开判断。宁可暂不归属，也不因一次远场变声重复编号。
        const STRONG: f32 = 0.68;
        const WEAK: f32 = 0.66;
        const NEW: f32 = 0.63;
        if end.saturating_sub(start) < 1200
            || !v.iter().all(|x| x.is_finite())
            || cosine(&v, &v) < 0.99
        {
            return 0;
        }
        self.counts(start);
        let mut scores: Vec<_> = self
            .profiles
            .iter()
            .enumerate()
            .map(|(i, p)| (cosine(&v, &p.center), i))
            .collect();
        scores.sort_by(|a, b| b.0.total_cmp(&a.0));
        if let Some(&(best, i)) = scores.first()
            && best >= NEW
        {
            if scores.get(1).is_some_and(|s| best - s.0 < 0.08) {
                return 0;
            }
            let p = &mut self.profiles[i];
            if start < p.last || best < WEAK {
                return 0;
            }
            // 一次端点检测可能被切成多个区间，不能用同一次发言反复确认。
            if p.last_turn == turn {
                return p.id;
            }
            if best < STRONG {
                // 弱匹配只能延续已确认编号，不能训练中心或增加确认次数。
                if p.id != 0 && start.saturating_sub(p.last) < 60000 {
                    p.last = end;
                    return p.id;
                }
                return 0;
            }
            p.center = unit(
                p.center
                    .iter()
                    .zip(v)
                    .map(|(a, b)| 0.8 * a + 0.2 * b)
                    .collect(),
            );
            p.last = end;
            p.last_turn = turn;
            p.ms += end - start;
            p.hits += 1;
            if p.id == 0 && p.hits >= p.required && p.ms >= 3000 {
                self.known += 1;
                p.id = self.known;
                p.confirmed_at = Some(end);
            }
            return p.id;
        }
        // 与已有声音仍有相似之处时，需要三段独立发言再确认；明显不同的声音沿用两段。
        let required = if scores.first().is_some_and(|(score, _)| *score >= 0.36) {
            3
        } else {
            2
        };
        self.profiles.push(Profile {
            first: start,
            confirmed_at: None,
            required,
            last_turn: turn,
            center: v,
            last: end,
            hits: 1,
            ms: end - start,
            id: 0,
        });
        0
    }
}

pub struct Diarizer {
    model: Session,
    extractor: SpeakerEmbeddingExtractor,
    pub people: People,
}
impl Diarizer {
    pub fn new(root: &Path) -> Result<Self> {
        let cfg = SpeakerEmbeddingExtractorConfig {
            model: Some(file(root, "speaker.onnx")?),
            ..Default::default()
        };
        Ok(Self {
            model: session(root, "segmentation.onnx")?,
            extractor: SpeakerEmbeddingExtractor::create(&cfg).context("CAM++ 初始化失败")?,
            people: People::default(),
        })
    }
    fn embed(&self, x: &[f32]) -> Result<Vec<f32>> {
        let s = self.extractor.create_stream().context("声纹流失败")?;
        s.accept_waveform(16000, x);
        s.input_finished();
        Ok(unit(self.extractor.compute(&s).context("无有效声纹")?))
    }
    // 不使用整通电话累计的说话人编号判断当前这句话。先分段再逐段核对，
    // 对重叠、低置信度和过短的片段不作猜测，也不将相邻旁人的语音交给 ASR。
    pub fn owner_segments(
        &mut self,
        x: &[f32],
        identity: &std::sync::Mutex<crate::identity::Call>,
        require_all: bool,
    ) -> Result<Vec<(usize, usize)>> {
        // 实时 VAD 在句末裁掉了静音。仅给分声模型补一小段右侧上下文，
        // 让尾音不落在模型边界；核验与 ASR 仍只接受原始帧。
        let spans = if require_all && x.len() < 160000 {
            let mut padded = x.to_vec();
            padded.resize((x.len() + 16000).min(160000), 0.);
            let mut spans = self.regions(&padded)?;
            spans.retain(|(a, _, _)| *a < x.len());
            for (_, b, _) in &mut spans {
                *b = (*b).min(x.len());
            }
            spans
        } else {
            self.regions(x)?
        };
        if spans.iter().any(|(_, _, overlap)| *overlap) {
            return Ok(vec![]);
        }
        let count = spans.len();
        let mut verified = Vec::new();
        for (a, b, _) in spans {
            if b - a < 12800 {
                continue;
            }
            let audio = &x[a..b];
            let mut matches = true;
            // 长句也分窗验证，不能凭一个平均向量接受夹在其中的其他声音。
            for start in (0..audio.len()).step_by(48000) {
                let end = (start + 48000).min(audio.len());
                let v = zeroize::Zeroizing::new(
                    self.embed(&audio[start.min(end.saturating_sub(19200))..end])?,
                );
                if !identity.lock().unwrap().is_owner(&v) {
                    matches = false;
                    break;
                }
            }
            if matches {
                verified.push((a, b));
            }
        }
        // 私人定稿只能合并每一段均通过本人核验的停顿，不能跨过访客或未知片段。
        if require_all && verified.len() != count {
            verified.clear();
        }
        Ok(verified)
    }
    pub fn regions(&mut self, x: &[f32]) -> Result<Vec<(usize, usize, bool)>> {
        if x.len() < 8000 {
            return Ok(vec![(0, x.len(), false)]);
        }
        let mut spans: Vec<(usize, usize, bool)> = vec![];
        for (i, block) in x.chunks(160000).enumerate() {
            let n = block.len().max(16000);
            let mut data = block.to_vec();
            data.resize(n, 0.);
            let input = Tensor::from_array(([1, 1, n], data))?;
            let out = self.model.run(ort::inputs![input])?;
            let (_, values) = out[0].try_extract_tensor::<f32>()?;
            let labels: Vec<_> = values
                .as_chunks::<7>()
                .0
                .iter()
                .map(|row| {
                    row.iter()
                        .enumerate()
                        .max_by(|a, b| a.1.total_cmp(b.1))
                        .unwrap()
                        .0
                        .min(4)
                })
                .collect();
            let mut last = 0;
            let mut a = 0;
            while a < labels.len() {
                let k = labels[a];
                let mut b = a + 1;
                while b < labels.len() && labels[b] == k {
                    b += 1
                }
                let start = a * n / labels.len();
                let end = (b * n / labels.len()).min(block.len());
                a = b;
                if k == 0 || end < start + 1600 {
                    continue;
                }
                let start = start + i * 160000;
                let end = end + i * 160000;
                if last == k
                    && let Some(prev) = spans.last_mut()
                    && start - prev.1 < 6400
                {
                    prev.1 = end;
                } else {
                    spans.push((start, end, k == 4));
                }
                last = k;
            }
        }
        spans.retain(|(a, b, _)| b - a >= 4800);
        // 无有效人声不是多人重叠。只有分声模型明确给出的重叠段才能触发旁听。
        Ok(spans)
    }
    pub fn decode(
        &mut self,
        asr: &Asr,
        x: &[f32],
        end: u64,
        echo: impl Fn(&str) -> bool,
    ) -> Result<Option<Vec<(String, String)>>> {
        let spans = self.regions(x)?;
        let mut parts = vec![];
        for &(a, b, overlap) in &spans {
            // 先分段再转写，避免完整解码后又为每个说话人重复推理。
            let text = if overlap {
                String::new()
            } else if spans.len() == 1 {
                asr.text(x)
            } else {
                asr.text(&x[a..b])
            };
            if !overlap && !has_words(&text) {
                continue;
            }
            if echo(&text) {
                return Ok(None);
            }
            parts.push((a, b, overlap, text));
        }
        let start = end.saturating_sub(x.len() as u64 / 16);
        let mut rows = vec![];
        for (a, b, overlap, text) in parts {
            let audio = &x[a..b];
            let mut label = "S?".to_string();
            if overlap {
                label = "重叠".into()
            } else if audio.len() >= 19200
                && (audio.len() < 64000
                    || cosine(
                        &self.embed(&audio[..32000])?,
                        &self.embed(&audio[audio.len() - 32000..])?,
                    ) >= 0.32)
            {
                let v = self.embed(audio)?;
                let id = self
                    .people
                    .observe(v, start + a as u64 / 16, start + b as u64 / 16, end);
                if id > 0 {
                    label = format!("S{id}");
                }
            }
            rows.push((label, text));
        }
        Ok(Some(rows))
    }
}

#[derive(Default)]
pub struct Meeting {
    question: Option<String>,
    requests: VecDeque<u64>,
    due: Option<u64>,
    pub asking: bool,
    pub deadline: Option<u64>,
    pub follow_until: u64,
    last_addressed: Option<String>,
}
// 仅在句首呼叫 + 明确请求时校正同音字。不对整段转写做字符串替换。
fn request(t: &str) -> Option<(&str, &str)> {
    let name = t
        .trim_start_matches(['嗯', '喂', '诶', '哎', '啊'])
        .trim_start_matches("那个")
        .trim_start_matches("那")
        .trim_start_matches("好的")
        .trim_start_matches("请问")
        .trim_start_matches("请");
    let prefix = [
        "天工",
        "小助手",
        "bot",
        "BOT",
        "天空",
        "天宫",
        "天公",
        "天功",
        "天攻",
    ]
    .into_iter()
    .find(|prefix| name.starts_with(prefix))?;
    let rest = &name[prefix.len()..];
    let exact = matches!(prefix, "天工" | "小助手" | "bot" | "BOT");
    let strong = [
        "你",
        "您",
        "在吗",
        "在不在",
        "还在吗",
        "请",
        "给我",
        "给大家",
        "帮我",
        "帮忙",
        "总结",
        "概括",
        "发表",
        "发言",
        "说说",
        "说一下",
        "讲一下",
        "谈谈",
        "谈一下",
        "来讲",
        "来谈",
        "来评价",
        "来说",
        "来分析",
        "来总结",
        "补充",
        "分析一下",
        "评价一下",
        "回答一下",
        "也说",
        "也来",
        "里怎么看",
        "里有什么想说",
        "里也说说",
    ];
    let other = [
        "给",
        "帮",
        "说",
        "讲",
        "能",
        "来",
        "怎么",
        "为什么",
        "是否",
        "如何",
        "我想",
        "查",
        "分析",
        "解释",
        "介绍",
        "有什么",
        "回答",
        "提醒",
        "继续",
        "这个",
        "那个",
        "几点",
        "看",
        "等一下",
        "先",
        "接下来",
        "开始",
        "停止",
        "暂停",
        "今天",
        "现在",
        "我们",
        "还有",
        "把",
        "这次",
        "接着",
        "主持",
    ];
    (strong.iter().any(|p| rest.starts_with(p))
        || (exact && (rest.is_empty() || other.iter().any(|p| rest.starts_with(p)))))
    .then_some((prefix, rest))
}
pub fn direct(t: &str) -> bool {
    request(t).is_some()
}
pub fn normalize_call(raw: &str) -> String {
    let compact: String = raw.chars().filter(|c| c.is_alphanumeric()).collect();
    let Some((prefix, rest)) = request(&compact) else {
        return raw.to_owned();
    };
    if matches!(prefix, "小助手" | "bot" | "BOT") {
        return raw.to_owned();
    }
    // 只修正呼叫部分，保留提问中的标点和空格。
    let skip = compact.chars().count() - rest.chars().count();
    let offset = raw
        .char_indices()
        .filter(|(_, c)| c.is_alphanumeric())
        .nth(skip - 1)
        .map_or(raw.len(), |(i, c)| i + c.len_utf8());
    let body = &raw[offset..];
    if rest.starts_with("里") && body.starts_with('里') {
        return format!("天工你{}", &body['里'.len_utf8()..]);
    }
    format!("天工{body}")
}
pub(crate) fn invitation_answer(t: &str) -> Option<bool> {
    match t {
        "可以" | "说吧" | "好的" | "好" | "你说" | "可以你说吧" | "请讲" | "同意" | "可以啊"
        | "OK" => Some(true),
        "不用" | "拒绝" | "不了" | "等会儿" | "先别" => Some(false),
        _ => None,
    }
}
impl Meeting {
    pub fn tick(&mut self, now: u64) -> bool {
        if self.deadline.is_some_and(|v| now >= v) {
            self.asking = false;
            self.deadline = None;
        }
        if !self.due.is_some_and(|d| now >= d) {
            return false;
        }
        self.due = None;
        self.requests.retain(|t| now - *t < 600000);
        if self.requests.len() >= 3 || self.requests.back().is_some_and(|t| now - *t < 60000) {
            return false;
        }
        self.requests.push_back(now);
        self.asking = true;
        true
    }
    pub fn start(&mut self) {
        self.due = None;
    }
    fn prompt(&mut self, reason: &str) -> Option<String> {
        let question = self.question.take()?;
        Some(format!(
            "你是天工，以下是讨论转写。只回应最后一项，不读标签，保留分歧，不虚构决定。{reason}\n{question}"
        ))
    }
    pub fn clear_turn(&mut self) {
        self.question = None;
        self.last_addressed = None;
        self.follow_until = 0;
        self.due = None;
        self.deadline = None;
        self.asking = false;
    }
    pub fn route(&mut self, rows: Vec<(String, String)>, end: u64) -> Option<String> {
        let mut rows = rows;
        let last = rows.pop();
        let asking =
            std::mem::take(&mut self.asking) && self.deadline.is_none_or(|deadline| end < deadline);
        self.deadline = None;
        self.due = None;
        let (speaker, text) = last?;
        let t: String = text.chars().filter(|c| c.is_alphanumeric()).collect();
        if asking
            && rows.is_empty()
            && let Some(granted) = invitation_answer(&t)
        {
            return if granted {
                self.prompt("已获同意，请补充一句。")
            } else {
                None
            };
        }
        let follow = self.follow_until > 0
            && end <= self.follow_until
            && rows.is_empty()
            && self.last_addressed.as_deref() == Some(&speaker)
            && speaker
                .strip_prefix('S')
                .is_some_and(|id| id.parse::<usize>().is_ok_and(|n| n > 0))
            && matches!(
                t.as_str(),
                "总结一下" | "为什么" | "然后呢" | "能详细说说吗" | "继续说"
            );
        self.clear_turn();
        if speaker == "重叠" || t.is_empty() {
            return None;
        }
        // 仅持有当次问题，不附带其他发言人的转写。
        self.question = Some(format!("[{speaker}] {text}"));
        if direct(&t) || follow {
            self.last_addressed = Some(speaker);
            return self.prompt("你已被点名，请直接回应。");
        }
        self.last_addressed = None;
        if text.ends_with(['?', '？', '吗', '呢', '嘛'])
            || [
                "怎么",
                "为什么",
                "什么",
                "几点",
                "如何",
                "多少",
                "是不是",
                "能不能",
                "谁",
                "哪个",
            ]
            .iter()
            .any(|s| t.contains(s))
        {
            self.due = Some(end + 1500)
        }
        None
    }
}

#[cfg(test)]
mod speaker_tests {
    use super::*;
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    #[test]
    #[ignore = "requires local VoxCPM2 and CAM++ packs; no audio device"]
    fn native_sentence_identity() -> Result<()> {
        let root = std::path::PathBuf::from(std::env::var_os("LOCAL_BOT_TEST_VOICE").unwrap());
        let d = Diarizer::new(&root)?;
        let mut voice = crate::tts::Voice::load(&root)?;
        let stop = std::sync::atomic::AtomicBool::new(false);
        let mut embeddings = Vec::new();
        for text in [
            "今天的任务已经处理完了。",
            "我再帮你看看其他项目。",
            "接下来我们可以继续讨论。",
            "今天的任务已经处理完了。",
        ] {
            let mut pcm = Vec::new();
            voice.feed(text, &stop, |chunk| {
                pcm.extend_from_slice(chunk);
                true
            })?;
            let x: Vec<f32> = pcm
                .as_chunks::<3>()
                .0
                .iter()
                .map(|c| c.iter().sum::<f32>() / 3.)
                .collect();
            anyhow::ensure!(x.len() >= 16000, "合成片段过短");
            embeddings.push(d.embed(&x)?);
        }
        let scores: Vec<_> = embeddings
            .windows(2)
            .map(|v| cosine(&v[0], &v[1]))
            .collect();
        let repeat = cosine(&embeddings[0], &embeddings[3]);
        println!("adjacent={scores:?}, repeat={repeat}");
        assert!(scores.iter().all(|s| *s >= 0.68));
        assert!(repeat >= 0.97);
        Ok(())
    }
    #[test]
    fn ambiguous_and_split_audio_cannot_inflate_speaker_count() {
        let mut people = People::default();
        let a = vec![1., 0., 0.];
        let b = vec![0., 1., 0.];
        assert_eq!(people.observe(a.clone(), 0, 1600, 3300), 0);
        assert_eq!(people.observe(a.clone(), 1600, 3300, 3300), 0);
        assert_eq!(people.observe(a, 3500, 5200, 5200), 1);
        assert_eq!(people.observe(b.clone(), 5300, 7000, 7000), 0);
        assert_eq!(people.observe(b, 7100, 8700, 8700), 2);
        for (v, id) in [
            (unit(vec![0.67, 0., 0.74]), 1),
            (unit(vec![0.64, 0., 0.77]), 0),
            (unit(vec![1., 1., 0.]), 0),
            (vec![0.; 3], 0),
            (vec![f32::NAN; 3], 0),
        ] {
            assert_eq!(people.observe(v, 9000, 11000, 11000), id);
        }
        assert_eq!(people.counts(12000), (2, 2, 0));
        assert_eq!(people.counts(80000), (2, 0, 0));
    }
    #[test]
    fn candidate_order_does_not_grant_private_access() {
        let mut people = People::default();
        let a = vec![1., 0., 0.];
        let b = vec![0., 1., 0.];
        assert_eq!(people.observe(a.clone(), 0, 1600, 1600), 0);
        assert_eq!(people.observe(b.clone(), 2000, 3600, 3600), 0);
        assert_eq!(people.observe(b.clone(), 4000, 5600, 5600), 1);
        assert_eq!(people.counts(5600), (1, 1, 1));
        assert!(!people.established_before_candidates("S1"));
        assert!(!people.established_before_candidates("S?"));
        assert_eq!(people.observe(a.clone(), 6000, 7600, 7600), 2);
        assert_eq!(people.counts(7600), (2, 2, 0));
        people.restart_activity(8000);
        assert_eq!(people.counts(8000), (2, 0, 0));
        assert_eq!(people.observe(a, 8500, 10100, 10100), 2);
        assert_eq!(people.counts(10100), (2, 1, 0));
        assert_eq!(people.observe(b, 10500, 12100, 12100), 1);
        assert_eq!(people.counts(12100), (2, 2, 0));
    }
    #[test]
    fn normalize_only_when_addressed() {
        for raw in [
            "天工，发表一下意见",
            "天宫，你怎么看",
            "天空帮我们总结一下",
            "那个，天宫里怎么看",
            "请天工发言",
            "天公请谈谈你的看法",
        ] {
            let corrected = normalize_call(raw);
            assert!(corrected.starts_with("天工"), "{raw}");
            assert!(direct(
                &corrected
                    .chars()
                    .filter(|c| c.is_alphanumeric())
                    .collect::<String>()
            ));
        }
        for raw in [
            "今天天空很蓝",
            "天空有什么颜色",
            "天空在下雨",
            "天宫空间站",
            "天宫里有谁",
            "天哥你怎么看",
            "他说天工请发言",
            "天工空间站今天过境",
            "你觉得天工怎么样",
        ] {
            assert_eq!(normalize_call(raw), raw);
            assert!(!direct(raw), "{raw}");
        }
        assert_eq!(
            normalize_call("天宫，请解释天空为什么是蓝色的"),
            "天工，请解释天空为什么是蓝色的"
        );
    }
    #[test]
    #[ignore = "requires local ASR models and 16k mono multi-voice fixtures"]
    fn native_speaker_variations() -> Result<()> {
        let root = std::path::PathBuf::from(std::env::var_os("LOCAL_BOT_TEST_VOICE").unwrap());
        let base = std::path::PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").unwrap());
        let mut d = Diarizer::new(&root)?;
        let asr = Asr::new(&root)?;
        let mut confirmed = 0;
        let mut end = 0;
        for (voice, n) in (0..12)
            .flat_map(|n| [(0, n), (1, n)])
            .chain((0..4).map(|n| (2, n)))
        {
            let mut reader = hound::WavReader::open(base.join(format!("{voice}-{n}.wav")))?;
            let x: Vec<_> = reader
                .samples::<i16>()
                .map(|v| v.unwrap() as f32 / 32768.)
                .collect();
            end += 4500;
            let rows = d.decode(&asr, &x, end, |_| false)?.unwrap();
            let counts = d.people.counts(end);
            // 第一轮各产生一个候选；第二轮按发言次序逐个确认。
            if n == 1 && voice == 0 {
                assert_eq!(counts, (1, 1, 1));
            } else if voice < 2 && n > 0 {
                assert_eq!(counts, (2, 2, 0));
            }
            for (id, _) in rows {
                if id.starts_with('S') && id != "S?" {
                    assert_eq!(id, format!("S{}", voice + 1), "voice {voice}, phrase {n}");
                    confirmed += 1;
                }
            }
        }
        assert_eq!(d.people.counts(end), (3, 3, 0));
        assert!(confirmed >= 22);
        println!("stable two voices, third joined: {confirmed} labeled segments");
        Ok(())
    }
}
