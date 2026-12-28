use crate::{models::PIPER, speech::file};
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::blocking::Client;
use serde_json::json;
use sherpa_onnx as so;
use std::{
    io::{Read, Write},
    path::Path,
    time::Duration,
};

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
mod native;
pub enum Voice {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    Native(Box<native::Engine>),
    Piper(so::OfflineTts),
    Tensa(Client, String),
}
impl Voice {
    pub fn load(root: &Path, mode: &str) -> Result<Self> {
        match mode {
            "piper" => Self::new(root, false),
            "external" => Self::new(root, true),
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            "voxcpm4" | "voxcpm" | "cosy" => {
                Ok(Self::Native(Box::new(native::Engine::load(root, mode)?)))
            }
            _ => anyhow::bail!("该播报引擎不可用"),
        }
    }
    pub fn feed(
        &mut self,
        _turn: u64,
        text: &str,
        _stop: &std::sync::atomic::AtomicBool,
        push: impl FnMut(&[f32]) -> bool,
    ) -> Result<()> {
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        if let Self::Native(engine) = self {
            return engine.feed(_turn, text, _stop, push);
        }
        if text.is_empty() {
            return Ok(());
        }
        self.stream(text, push)
    }
    pub fn new(root: &Path, tensa: bool) -> Result<Self> {
        if tensa {
            let client = Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(2))
                .timeout(Duration::from_secs(30))
                .build()?;
            let path = root.join("assets/tensa-voice.wav");
            if !path.exists() {
                let response = client
                    .post("http://127.0.0.1:8420/v1/audio/speech")
                    .json(&json!({
                        "model":"voxcpm2-8bit",
                        "input":"你好，我是天工，很高兴和你聊天。今天想聊些什么呢？",
                        "voice":"customer-assistant", "responseFormat":"wav", "stream":false
                    }))
                    .send()?
                    .error_for_status()?;
                let dir = root.join("assets");
                std::fs::create_dir_all(&dir)?;
                let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
                let limit = 8 * 1024 * 1024;
                let size = std::io::copy(&mut response.take(limit + 1), &mut tmp)?;
                ensure!(size <= limit, "Tensa 参考音频过大");
                tmp.flush()?;
                validate(tmp.path())?;
                tmp.persist_noclobber(&path)?;
            }
            validate(&path)?;
            return Ok(Self::Tensa(client, STANDARD.encode(std::fs::read(path)?)));
        }
        let mut cfg = so::OfflineTtsConfig::default();
        cfg.model.num_threads = 2;
        let data = root.join("models").join(PIPER).join("espeak-ng-data");
        ensure!(data.join("phondata").is_file(), "请先准备 Piper 中文语音包");
        let v = &mut cfg.model.vits;
        v.model = Some(file(root, &format!("{PIPER}/zh_CN-huayan-medium.onnx"))?);
        v.tokens = Some(file(root, &format!("{PIPER}/tokens.txt"))?);
        v.data_dir = Some(data.to_string_lossy().into_owned());
        Ok(Self::Piper(
            so::OfflineTts::create(&cfg).context("Piper 初始化失败")?,
        ))
    }
    pub fn stream(&self, text: &str, mut push: impl FnMut(&[f32]) -> bool) -> Result<()> {
        ensure!(!text.contains('\0'), "语音文本包含非法字符");
        match self {
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            Self::Native(_) => anyhow::bail!("原生引擎需使用流式接口"),
            Self::Piper(tts) => {
                let audio = tts
                    .generate_with_config(
                        text,
                        &so::GenerationConfig::default(),
                        None::<fn(&[f32], f32) -> bool>,
                    )
                    .context("Piper 合成失败")?;
                ensure!(!audio.samples().is_empty(), "Piper 音频为空");
                let pcm = so::LinearResampler::create(audio.sample_rate(), 48000)
                    .context("重采样失败")?
                    .resample(audio.samples(), true);
                push(&pcm);
            }
            Self::Tensa(client, reference) => {
                let mut resp = client
                    .post("http://127.0.0.1:8420/v1/audio/speech")
                    .json(&json!({
                        "model":"voxcpm2-8bit", "input":text, "stream":true,
                        "responseFormat":"pcm", "refAudioBase64":reference
                    }))
                    .send()?
                    .error_for_status()?;
                let headers = resp.headers();
                let mime = headers
                    .get("content-type")
                    .and_then(|h| h.to_str().ok())
                    .unwrap_or("");
                ensure!(
                    mime.starts_with("audio/pcm")
                        && (mime.contains("rate=48000")
                            || headers
                                .get("x-audio-sample-rate")
                                .is_some_and(|v| v == "48000"))
                        && mime
                            .split(';')
                            .filter_map(|s| s.trim().strip_prefix("channels="))
                            .all(|n| n == "1"),
                    "Tensa 未返回 48 kHz 单声道 PCM"
                );
                let mut bytes = [0u8; 1920];
                let mut offset = 0;
                let mut total = 0;
                loop {
                    let n = resp.read(&mut bytes[offset..])?;
                    if n == 0 {
                        break;
                    }
                    total += n;
                    let len = n + offset;
                    let pcm: Vec<_> = bytes[..len]
                        .as_chunks::<2>()
                        .0
                        .iter()
                        .map(|b| i16::from_le_bytes([b[0], b[1]]) as f32 / 32768.)
                        .collect();
                    if !pcm.is_empty() && !push(&pcm) {
                        return Ok(());
                    }
                    offset = len % 2;
                    bytes[0] = bytes[len - 1];
                }
                ensure!(total > 0 && offset == 0, "Tensa PCM 不完整");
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
