//! Apple Silicon: model objects never leave their synthesis thread.
use anyhow::{Context, Result, ensure};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use tensa_voxcpm::{SynthesisRequest, VoicePrompt, VoxCpm2Model};
const VOICE_SEED: u64 = 42;
const GREETING: &str = "你好，我是天工，很高兴和你聊天。今天想聊些什么呢？";
pub struct Voice {
    model: Box<VoxCpm2Model>,
    prompt: Box<VoicePrompt>,
}
impl Voice {
    pub fn load(root: &Path) -> Result<Self> {
        let id = crate::resources::TTS;
        ensure!(crate::resources::ready(root, id), "请先准备 VoxCPM2 4bit");
        let dir = root.join("models").join(id);
        let model = VoxCpm2Model::from_pretrained(dir.to_str().context("模型目录编码无效")?)?;
        let assets = root.join("assets");
        let path = assets.join("tensa-voice.wav");
        if !path.exists() {
            let request = SynthesisRequest::builder()
                .text(GREETING)
                .seed(VOICE_SEED)
                .build()
                .with_preset("customer-assistant")?;
            let samples = model.synthesize(&request)?.0;
            std::fs::create_dir_all(&assets)?;
            let mut tmp = tempfile::NamedTempFile::new_in(&assets)?;
            use std::io::Write;
            tmp.write_all(&tensa_voxcpm::audio::encode_wav_pcm16_bytes(
                &samples, 48000,
            )?)?;
            validate(tmp.path())?;
            tmp.persist_noclobber(&path)?;
        }
        validate(&path)?;
        Ok(Self {
            model: Box::new(model),
            prompt: Box::new(VoicePrompt::from_ref_wav(path, false)?),
        })
    }
    pub fn feed(
        &mut self,
        text: &str,
        stop: &AtomicBool,
        mut push: impl FnMut(&[f32]) -> bool,
    ) -> Result<()> {
        for sentence in super::sentences(text) {
            if stop.load(Ordering::Acquire) {
                break;
            }
            let request = SynthesisRequest::builder()
                .text(sentence)
                .seed(VOICE_SEED)
                .temperature(0.65)
                .auto_chunk(sentence.chars().count() > 80)
                .voice_prompt((*self.prompt).clone())
                .build();
            let mut accepted = true;
            self.model.synthesize_streaming(&request, |chunk| {
                accepted = !stop.load(Ordering::Acquire) && push(&chunk.samples);
                accepted
            })?;
            // 回调拒绝后模型也可以正常返回；不再尝试本段剩余句子。
            if !accepted {
                break;
            }
        }
        Ok(())
    }
}
fn validate(path: &Path) -> Result<()> {
    let wav = hound::WavReader::open(path)?;
    let spec = wav.spec();
    ensure!(
        spec.channels == 1
            && spec.sample_rate > 0
            && (2..=15).contains(&(wav.duration() / spec.sample_rate)),
        "参考音色必须为 2–15 秒单声道 WAV"
    );
    Ok(())
}
