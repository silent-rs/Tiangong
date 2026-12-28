use crate::speech::{Asr, file, session};
use anyhow::{Context, Result};
use ort::{session::Session, value::Tensor};
use sherpa_onnx::{SpeakerEmbeddingExtractor, SpeakerEmbeddingExtractorConfig};
use std::{collections::VecDeque, path::Path};

struct Profile {
    center: Vec<f32>,
    last: u64,
    hits: u32,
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
fn cosine(a: &[f32], b: &[f32]) -> f32 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}
#[derive(Default)]
pub struct People {
    profiles: Vec<Profile>,
    known: usize,
}
impl People {
    pub fn counts(&mut self, now: u64) -> (usize, usize, usize) {
        self.profiles
            .retain(|p| p.id != 0 || now.saturating_sub(p.last) < 30000);
        (
            self.known,
            self.profiles
                .iter()
                .filter(|p| p.id != 0 && now.saturating_sub(p.last) < 60000)
                .count(),
            self.profiles.len() - self.known,
        )
    }
    fn observe(&mut self, v: Vec<f32>, start: u64, end: u64) -> usize {
        self.counts(start);
        let mut scores: Vec<_> = self
            .profiles
            .iter()
            .enumerate()
            .map(|(i, p)| (cosine(&v, &p.center), i))
            .collect();
        scores.sort_by(|a, b| b.0.total_cmp(&a.0));
        if let Some(&(best, i)) = scores.first()
            && best >= 0.68
        {
            if scores.get(1).is_some_and(|s| best - s.0 < 0.045) {
                return 0;
            }
            let p = &mut self.profiles[i];
            if start < p.last {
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
            p.ms += end - start;
            p.hits += 1;
            if p.id == 0 && p.hits >= 2 && p.ms >= 3000 {
                self.known += 1;
                p.id = self.known;
            }
            return p.id;
        }
        self.profiles.push(Profile {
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
        if spans.is_empty() {
            spans.push((0, x.len(), true));
        }
        Ok(spans)
    }
    pub fn decode(
        &mut self,
        asr: &Asr,
        full_text: &str,
        x: &[f32],
        end: u64,
        echo: impl Fn(&str) -> bool,
    ) -> Result<Option<Vec<(String, String)>>> {
        let spans = self.regions(x)?;
        let mut parts = vec![];
        for &(a, b, overlap) in &spans {
            let text = if spans.len() == 1 {
                full_text.to_owned()
            } else {
                asr.text(&[&[0.; 3200], &x[a..b]].concat())
            };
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
                    .observe(v, start + a as u64 / 16, start + b as u64 / 16);
                if id > 0 {
                    label = format!("S{id}");
                }
            }
            if !text.is_empty() {
                rows.push((label, text));
            }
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
pub fn direct(t: &str) -> bool {
    let t = t.trim_start_matches("请问");
    if ["天工", "小助手", "bot", "BOT"].iter().any(|prefix| {
        t.strip_prefix(prefix).is_some_and(|r| {
            r.is_empty()
                || [
                    "你",
                    "在吗",
                    "你好",
                    "请",
                    "给",
                    "帮",
                    "说",
                    "讲",
                    "总结",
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
                ]
                .iter()
                .any(|verb| r.starts_with(verb))
        })
    }) {
        return true;
    }
    let name = t
        .trim_start_matches(['那', '个', '喂', '诶', '哎'])
        .trim_start_matches("请问");
    ["天空", "天宫", "天公", "天功", "天攻"].iter().any(|s| {
        name.strip_prefix(s).is_some_and(|r| {
            [
                "你",
                "在吗",
                "请",
                "给我",
                "给大家",
                "帮我",
                "总结",
                "发表",
                "说说",
                "里怎么看",
                "里有什么想说",
            ]
            .iter()
            .any(|p| r.starts_with(p))
        })
    })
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
        if asking && rows.is_empty() {
            if matches!(
                t.as_str(),
                "可以"
                    | "说吧"
                    | "好的"
                    | "好"
                    | "你说"
                    | "可以你说吧"
                    | "请讲"
                    | "同意"
                    | "可以啊"
                    | "OK"
            ) {
                return self.prompt("已获同意，请补充一句。");
            }
            if matches!(t.as_str(), "不用" | "拒绝" | "不了" | "等会儿" | "先别") {
                return None;
            }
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
