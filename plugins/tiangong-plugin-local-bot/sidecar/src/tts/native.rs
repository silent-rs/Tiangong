use crate::resources::{self, TTS, TTS_FILE};
use anyhow::{Context, Result, ensure};
use chotu_tts_core::ChotuStreamEngine;
use pinyin::ToPinyin;
use std::{
    collections::HashMap,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

#[derive(serde::Deserialize)]
struct Phones {
    base: HashMap<String, String>,
    exact: HashMap<String, String>,
}
pub struct Voice {
    model: ChotuStreamEngine,
    speaker: Vec<f32>,
    phones: Phones,
    vocab: HashMap<char, u32>,
    english: HashMap<String, String>,
}
// CLEX v1: prefix lengths, suffix lengths, suffix bytes, IPA lengths, IPA indices.
fn lexicon(mut data: &[u8]) -> Result<HashMap<String, String>> {
    fn take<'a>(b: &mut &'a [u8], n: usize) -> Result<&'a [u8]> {
        b.split_off(..n).context("词典长度异常")
    }
    ensure!(take(&mut data, 6)? == b"CLEX\x01\x00", "发音词典版本不符");
    let n = u32::from_le_bytes(take(&mut data, 4)?.try_into()?) as usize;
    let len = u16::from_le_bytes(take(&mut data, 2)?.try_into()?) as usize;
    let symbols: Vec<_> = std::str::from_utf8(take(&mut data, len)?)?
        .chars()
        .collect();
    let prefix = take(&mut data, n)?;
    let suffix = take(&mut data, n)?;
    let mut words = take(&mut data, suffix.iter().map(|&x| x as usize).sum())?;
    let counts = take(&mut data, n)?;
    let mut word = Vec::new();
    let mut lex = HashMap::with_capacity(n);
    for i in 0..n {
        ensure!(prefix[i] as usize <= word.len(), "词典前缀异常");
        word.truncate(prefix[i] as usize);
        word.extend_from_slice(take(&mut words, suffix[i] as usize)?);
        let mut ipa = String::new();
        for &idx in take(&mut data, counts[i] as usize)? {
            ipa.push(*symbols.get(idx as usize).context("未知音素")?);
        }
        lex.insert(String::from_utf8(word.clone())?, ipa);
    }
    ensure!(data.is_empty(), "词典数据超长");
    Ok(lex)
}
impl Voice {
    pub fn load(root: &Path) -> Result<Self> {
        Self::with_speaker(root, "zf_wenjing.bin")
    }
    fn with_speaker(root: &Path, speaker: &str) -> Result<Self> {
        ensure!(resources::ready(root, TTS), "请先准备 Chotu-TTS");
        let read = |name: &str| resources::read_asset(root, TTS, name);
        let speaker: Vec<_> = read(speaker)?
            .as_chunks::<4>()
            .0
            .iter()
            .map(|v| f32::from_le_bytes(*v))
            .collect();
        ensure!(
            speaker.len() == 224 && speaker.iter().all(|v| v.is_finite()),
            "音色无效"
        );
        Ok(Self {
            model: ChotuStreamEngine::from_bytes(&read(TTS_FILE)?).map_err(anyhow::Error::msg)?,
            speaker,
            phones: serde_json::from_slice(&read("zh_pinyin_ipa.json")?)?,
            vocab: serde_json::from_slice(&read("vocab.json")?)?,
            english: lexicon(&read("en_lexicon.clex")?)?,
        })
    }
    fn ids(&self, text: &str) -> Vec<u32> {
        let mut ipa = String::new();
        let mut chars = text.chars().peekable();
        while let Some(mut c) = chars.next() {
            if c.is_ascii_alphabetic() {
                let mut word = String::from(c);
                while let Some(x) = chars.next_if(|x| x.is_ascii_alphabetic() || *x == '\'') {
                    word.push(x);
                }
                let key = word.to_ascii_lowercase();
                ipa.push(' ');
                if let Some(value) = self.english.get(&key) {
                    ipa.push_str(value);
                } else {
                    for x in key.chars() {
                        if let Some(v) = self.english.get(&x.to_string()) {
                            ipa.push_str(v);
                        }
                    }
                }
                ipa.push(' ');
                continue;
            }
            if c.is_ascii_digit() {
                c = "零一二三四五六七八九"
                    .chars()
                    .nth((c as u8 - b'0') as usize)
                    .unwrap();
            }
            if let Some(p) = c.to_pinyin() {
                let mut py = p.with_tone_num_end().replace('ü', "v");
                let next = chars
                    .peek()
                    .and_then(|n| n.to_pinyin())
                    .map(|p| p.with_tone_num_end());
                if let Some(next) = next {
                    let tone = match c {
                        '不' if next.ends_with('4') => Some('2'),
                        '一' if next.ends_with('4') => Some('2'),
                        '一' if next.ends_with(['1', '2', '3']) => Some('4'),
                        _ if py.ends_with('3') && next.ends_with('3') => Some('2'),
                        _ => None,
                    };
                    if let Some(tone) = tone {
                        py.pop();
                        py.push(tone);
                    }
                }
                if let Some(s) = self.phones.exact.get(&py) {
                    ipa.push_str(s);
                } else if let Some(base) = self
                    .phones
                    .base
                    .get(py.trim_end_matches(|x: char| x.is_ascii_digit()))
                {
                    let tone = match py.as_bytes().last() {
                        Some(b'1') => "→",
                        Some(b'2') => "↗",
                        Some(b'3') => "↓",
                        Some(b'4') => "↘",
                        _ => "",
                    };
                    ipa.push_str(&base.replace("{T}", tone));
                }
            } else {
                match c {
                    '，' | '、' | ',' => ipa.push(','),
                    '。' | '.' | '\n' => ipa.push('.'),
                    '！' | '!' => ipa.push('!'),
                    '？' | '?' => ipa.push('?'),
                    '；' | ';' => ipa.push(';'),
                    '：' | ':' => ipa.push(':'),
                    _ => (),
                }
            }
        }
        let mut ids = vec![0];
        ids.extend(
            ipa.trim()
                .chars()
                .filter_map(|c| self.vocab.get(&c).copied()),
        );
        ids.push(0);
        ids
    }
    pub fn feed(
        &mut self,
        text: &str,
        stop: &AtomicBool,
        mut send: impl FnMut(&[f32]) -> bool,
    ) -> Result<()> {
        for sentence in super::sentences(text) {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let ids = self.ids(sentence);
            if ids.len() <= 2 {
                continue;
            }
            self.model.reset();
            let mut previous = None;
            for pos in (0..ids.len()).step_by(8) {
                if stop.load(Ordering::Acquire) {
                    return Ok(());
                }
                let window = &ids[pos..(pos + 16).min(ids.len())];
                let pcm = self
                    .model
                    .step(window, &self.speaker, window.len().min(8))
                    .map_err(anyhow::Error::msg)?;
                let mut out = Vec::with_capacity(pcm.len() * 2);
                for x in pcm {
                    ensure!(x.is_finite(), "语音数值异常");
                    let x = x.clamp(-1., 1.);
                    out.extend([(previous.unwrap_or(x) + x) * 0.5, x]);
                    previous = Some(x);
                }
                if !out.is_empty() && (stop.load(Ordering::Acquire) || !send(&out)) {
                    return Ok(());
                }
            }
        }
        Ok(())
    }
}

#[test]
fn invalid_dictionary_is_rejected() {
    assert!(lexicon(b"CLEX\x01\x00").is_err());
    assert!(lexicon(&[0; 16]).is_err());
}
#[test]
#[ignore = "real Chotu weights and two fixed synthetic voices, no device"]
fn zoo_samples() -> Result<()> {
    let root = std::path::PathBuf::from(std::env::var("LOCAL_BOT_TEST_VOICE")?);
    let dir = std::path::PathBuf::from(std::env::var("ZOO_SAMPLES")?);
    std::fs::create_dir_all(&dir)?;
    let asr = crate::speech::Asr::new(&root)?;
    for id in ["zf_wenjing", "zm_zheyuan"] {
        let load = std::time::Instant::now();
        let mut voice = Voice::with_speaker(&root, &format!("{id}.bin"))?;
        let init = load.elapsed();
        let mut audio = Vec::new();
        let mut first = None;
        let clock = std::time::Instant::now();
        let stop = AtomicBool::new(false);
        voice.feed(
            "你好，我是天工。今天上海的天气怎么样？如果下午有雨，出门记得带上雨伞。",
            &stop,
            |x| {
                first.get_or_insert(clock.elapsed());
                audio.extend_from_slice(x);
                true
            },
        )?;
        let elapsed = clock.elapsed();
        assert!(audio.len() > 48000 && audio.iter().any(|x| x.abs() > 0.02));
        let mut out = hound::WavWriter::create(
            dir.join(format!("{id}.wav")),
            hound::WavSpec {
                channels: 1,
                sample_rate: 48000,
                bits_per_sample: 16,
                sample_format: hound::SampleFormat::Int,
            },
        )?;
        for x in &audio {
            out.write_sample((x * 32767.) as i16)?;
        }
        out.finalize()?;
        let heard = asr.text(
            &audio
                .as_chunks::<3>()
                .0
                .iter()
                .map(|a| a.iter().sum::<f32>() / 3.)
                .collect::<Vec<_>>(),
        );
        println!(
            "{id} init={init:?} first={first:?} synth={elapsed:?} audio={}ms roundtrip={heard}",
            audio.len() / 48
        );
        let mut callbacks = 0;
        voice.feed(
            "测试中途打断，不应继续合成后面的句子。再见。",
            &stop,
            |_| {
                callbacks += 1;
                stop.store(true, Ordering::Release);
                true
            },
        )?;
        assert_eq!(callbacks, 1);
    }
    Ok(())
}
