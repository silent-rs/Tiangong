//! Apple Silicon: model objects never leave their synthesis thread.
use super::Voice;
use anyhow::{Context, Result, ensure};
use std::{
    ops::ControlFlow,
    path::Path,
    sync::{Arc, atomic::AtomicBool},
};
use tensa_cosyvoice3::{BiStreamSession, CloseReason, CosyVoice3Engine, VoiceProfile};
use tensa_voxcpm::{SynthesisRequest, VoicePrompt, VoxCpm2Model};

pub enum Engine {
    Vox(Box<VoxCpm2Model>, Box<VoicePrompt>),
    Cosy(
        Box<CosyVoice3Engine>,
        Box<VoiceProfile>,
        Option<(u64, BiStreamSession)>,
    ),
}
const GREETING: &str = "你好，我是天工，很高兴和你聊天。今天想聊些什么呢？";
fn reference(
    root: &Path,
    for_cosy: bool,
    generate: impl FnOnce() -> Result<Vec<f32>>,
) -> Result<std::path::PathBuf> {
    let dir = root.join("assets");
    let mut path = dir.join("tensa-voice.wav");
    // A fallback reference must never replace VoxCPM2's native voice.
    if for_cosy && (!path.exists() || dir.join("cosy-piper.wav").is_file()) {
        path = dir.join("cosy-piper.wav");
    }
    if !path.exists() {
        let samples = generate()?;
        std::fs::create_dir_all(&dir)?;
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        use std::io::Write;
        tmp.write_all(&tensa_voxcpm::audio::encode_wav_pcm16_bytes(
            &samples, 48000,
        )?)?;
        super::validate(tmp.path())?;
        tmp.persist_noclobber(&path)?;
    }
    super::validate(&path)?;
    Ok(path)
}
impl Engine {
    pub fn load(root: &Path, mode: &str) -> Result<Self> {
        let d = root.join("models").join(mode);
        ensure!(
            crate::resources::ready(root, mode),
            "模型未就绪，请在语音设置准备资源"
        );
        if matches!(mode, "voxcpm4" | "voxcpm") {
            let model = VoxCpm2Model::from_pretrained(d.to_str().context("模型目录编码无效")?)?;
            let path = reference(root, false, || {
                let request = SynthesisRequest::builder()
                    .text(GREETING)
                    .seed(42)
                    .build()
                    .with_preset("customer-assistant")?;
                Ok(model.synthesize(&request)?.0)
            })?;
            Ok(Self::Vox(
                Box::new(model),
                Box::new(VoicePrompt::from_ref_wav(path, false)?),
            ))
        } else {
            let path = reference(root, true, || {
                let piper = Voice::new(root, false)
                    .context("首次使用双流需要参考音色，请先准备 Piper 或使用一次 VoxCPM2")?;
                let mut pcm = Vec::new();
                piper.stream(GREETING, |s| {
                    pcm.extend_from_slice(s);
                    true
                })?;
                Ok(pcm)
            })?;
            let engine = CosyVoice3Engine::from_pretrained_metal(
                Arc::new(tensa_metal::MetalContext::new()?),
                d,
                None,
            )?;
            let profile = engine.encode_voice_profile("tiangong", &std::fs::read(path)?, None)?;
            Ok(Self::Cosy(Box::new(engine), Box::new(profile), None))
        }
    }
    pub fn feed(
        &mut self,
        turn: u64,
        text: &str,
        stop: &AtomicBool,
        mut push: impl FnMut(&[f32]) -> bool,
    ) -> Result<()> {
        match self {
            Self::Vox(model, voice) => {
                if !text.is_empty() {
                    let request = SynthesisRequest::builder()
                        .text(text)
                        .voice_prompt((**voice).clone())
                        .build();
                    model.synthesize_streaming(&request, |chunk| push(&chunk.samples))?;
                }
            }
            Self::Cosy(engine, profile, slot) => {
                if slot.as_ref().is_some_and(|(id, _)| *id != turn) {
                    slot.take();
                }
                if slot.is_none() {
                    if text.is_empty() {
                        return Ok(());
                    }
                    *slot = Some((
                        turn,
                        BiStreamSession::open(engine, (**profile).clone(), None, None, None, turn)?,
                    ));
                }
                let (id, mut session) = slot.take().context("语音合成会话已关闭")?;
                let output = |chunk: tensa_cosyvoice3::AudioChunk| {
                    let mut samples = Vec::with_capacity(chunk.samples.len() * 2);
                    for (i, &s) in chunk.samples.iter().enumerate() {
                        samples.push(s);
                        samples.push((s + chunk.samples.get(i + 1).copied().unwrap_or(s)) * 0.5);
                    }
                    if push(&samples) {
                        ControlFlow::Continue(())
                    } else {
                        ControlFlow::Break(CloseReason::Cancelled)
                    }
                };
                if text.is_empty() {
                    session.finish_with(engine, stop, output)?;
                } else {
                    session.push_text_with(engine, text, stop, output)?;
                    *slot = Some((id, session));
                }
            }
        }
        Ok(())
    }
}
