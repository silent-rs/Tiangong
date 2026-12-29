use anyhow::{Context, Result, ensure};
use ort::{session::Session, value::Tensor};
use rustfft::{FftPlanner, num_complex::Complex32};
use sherpa_onnx as so;
use std::path::Path;

pub fn file(root: &Path, name: &str) -> Result<String> {
    let path = root.join("models").join(name);
    ensure!(path.is_file(), "缺少 {name}，请先准备语音模型");
    Ok(path.to_string_lossy().into_owned())
}
pub fn session(root: &Path, name: &str) -> Result<Session> {
    Ok(Session::builder()?
        .with_intra_threads(2)
        .map_err(|e| anyhow::anyhow!(e.to_string()))?
        .commit_from_file(file(root, name)?)?)
}

use std::sync::{Arc, Mutex, mpsc};

// Qwen3-ASR uses one offline recognizer per call. A bounded, best-effort preview
// shares that instance with final decoding, never blocking the capture loop.
pub struct Asr {
    model: Arc<Mutex<so::OfflineRecognizer>>,
    previews: mpsc::SyncSender<(u64, Vec<f32>)>,
    results: mpsc::Receiver<(u64, String)>,
    generation: u64,
}
pub struct Utterance {
    generation: u64,
    next: usize,
}
fn recognize(model: &so::OfflineRecognizer, x: &[f32]) -> String {
    if x.is_empty() {
        return String::new();
    }
    let stream = model.create_stream();
    let mut padded = Vec::with_capacity(x.len() + 5600);
    padded.resize(2400, 0.);
    padded.extend_from_slice(x);
    padded.resize(x.len() + 5600, 0.);
    stream.accept_waveform(16000, &padded);
    model.decode(&stream);
    stream
        .get_result()
        .map(|r| crate::discussion::normalize_call(r.text.trim()))
        .unwrap_or_default()
}
impl Asr {
    pub fn new(root: &Path) -> Result<Self> {
        ensure!(
            crate::resources::ready(root, "asr"),
            "请先准备 Qwen3-ASR 1.7B"
        );
        let mut cfg = so::OfflineRecognizerConfig::default();
        cfg.feat_config.feature_dim = 128;
        cfg.model_config.num_threads = 4;
        cfg.model_config.provider = Some("cpu".into());
        cfg.decoding_method = Some("greedy_search".into());
        cfg.model_config.qwen3_asr = so::OfflineQwen3ASRModelConfig {
            conv_frontend: Some(file(root, "qwen3-asr/conv_frontend.onnx")?),
            encoder: Some(file(root, "qwen3-asr/encoder.int8.onnx")?),
            decoder: Some(file(root, "qwen3-asr/decoder.int8.onnx")?),
            tokenizer: Some(
                root.join("models/qwen3-asr/tokenizer")
                    .to_str()
                    .context("分词目录编码无效")?
                    .into(),
            ),
            max_total_len: 1024,
            max_new_tokens: 320,
            hotwords: Some("天工".into()),
            ..Default::default()
        };
        let model = Arc::new(Mutex::new(
            so::OfflineRecognizer::create(&cfg).context("Qwen3-ASR 初始化失败")?,
        ));
        let (previews, rx) = mpsc::sync_channel::<(u64, Vec<f32>)>(0);
        let (tx, results) = mpsc::sync_channel(1);
        let shared = model.clone();
        std::thread::Builder::new()
            .name("local-bot-asr-preview".into())
            .spawn(move || {
                while let Ok((id, x)) = rx.recv() {
                    if let Ok(m) = shared.try_lock() {
                        let _ = tx.try_send((id, recognize(&m, &x)));
                    }
                }
            })?;
        Ok(Self {
            model,
            previews,
            results,
            generation: 0,
        })
    }
    pub fn stream(&mut self) -> Utterance {
        self.generation += 1;
        Utterance {
            generation: self.generation,
            next: 16000,
        }
    }
    pub fn preview(&self, turn: &mut Utterance, audio: &[f32]) -> Option<String> {
        // Do not repeatedly decode a long speech or queue obsolete partials.
        if audio.len() >= turn.next && audio.len() <= 16000 * 8 {
            turn.next = audio.len() + 19200;
            let _ = self.previews.try_send((turn.generation, audio.to_vec()));
        }
        self.results
            .try_recv()
            .ok()
            .filter(|(id, _)| *id == turn.generation)
            .map(|(_, text)| text)
    }
    pub fn text(&self, x: &[f32]) -> String {
        recognize(&self.model.lock().unwrap(), x)
    }
}
// Whisper 80-bin Slaney log-mel, normalized last 8 seconds, left padded.
fn mel(x: &[f32]) -> Vec<f32> {
    let mut audio = vec![0f32; 128000];
    let x = &x[x.len().saturating_sub(128000)..];
    audio[128000 - x.len()..].copy_from_slice(x);
    let mean = audio.iter().sum::<f32>() / 128000.;
    let scale = (audio.iter().map(|v| (v - mean).powi(2)).sum::<f32>() / 128000. + 1e-7).sqrt();
    let fft = FftPlanner::new().plan_fft_forward(400);
    let mut buf = [Complex32::default(); 400];
    let hz = |i: usize| {
        let m = i as f32 * (15. + 6.4_f32.ln().recip() * 27. * 8f32.ln()) / 81.;
        if m < 15. {
            m * 1000. / 15.
        } else {
            1000. * ((m - 15.) * 6.4_f32.ln() / 27.).exp()
        }
    };
    let mut weights = Vec::new();
    for k in 0..80 {
        let (a, b, c) = (hz(k), hz(k + 1), hz(k + 2));
        for bin in 0..=200 {
            let f = bin as f32 * 40.;
            let w = ((f - a) / (b - a)).min((c - f) / (c - b));
            if w > 0. {
                weights.push((k, bin, w * 2. / (c - a)))
            }
        }
    }
    let window: Vec<_> = (0..400)
        .map(|i| 0.5 - 0.5 * (std::f32::consts::TAU * i as f32 / 400.).cos())
        .collect();
    let mut out = vec![0f32; 800 * 80];
    for t in 0..800 {
        for (i, v) in buf.iter_mut().enumerate() {
            let j = (t * 160 + i).abs_diff(200);
            let j = if j >= 128000 { 255998 - j } else { j };
            *v = Complex32::new((audio[j] - mean) / scale * window[i], 0.);
        }
        fft.process(&mut buf);
        for &(k, i, w) in &weights {
            out[k * 800 + t] += w * buf[i].norm_sqr();
        }
    }
    let top = out.iter().copied().fold(1e-10f32, f32::max).log10();
    for v in &mut out {
        *v = (v.max(1e-10).log10().max(top - 8.) + 4.) / 4.;
    }
    out
}
pub fn completion(model: &mut Session, x: &[f32]) -> Result<f32> {
    let input = Tensor::from_array(([1, 80, 800], mel(x)))?;
    let output = model.run(ort::inputs![input])?;
    Ok(output[0].try_extract_tensor::<f32>()?.1[0])
}

pub struct Listener {
    vad: so::VoiceActivityDetector,
    turn: Session,
    buf: Vec<f32>,
    pos: usize,
    end: Option<usize>,
    active: bool,
    checked: bool,
    run: usize,
    confirmed: bool,
}
#[derive(Default)]
pub struct Detection {
    pub start: bool,
    pub resume: bool,
    pub interrupt: bool,
    pub audio: Option<Vec<f32>>,
    pub gap: usize,
}
impl Listener {
    pub fn new(root: &Path) -> Result<Self> {
        let cfg = so::VadModelConfig {
            sample_rate: 16000,
            num_threads: 1,
            silero_vad: so::SileroVadModelConfig {
                model: Some(file(root, "vad.onnx")?),
                threshold: 0.5,
                min_speech_duration: 0.032,
                min_silence_duration: 0.064,
                max_speech_duration: 30.,
                window_size: 512,
            },
            ..Default::default()
        };
        Ok(Self {
            vad: so::VoiceActivityDetector::create(&cfg, 60.).context("Silero 初始化失败")?,
            turn: session(root, "turn.onnx")?,
            buf: vec![],
            pos: 0,
            end: None,
            active: false,
            checked: false,
            run: 0,
            confirmed: false,
        })
    }
    // Includes the bounded pre-roll and the frame that activated VAD.
    pub fn onset_audio(&self) -> &[f32] {
        &self.buf
    }
    pub fn active(&self) -> bool {
        self.active
    }
    pub fn reset(&mut self) {
        self.vad.reset();
        self.buf.clear();
        self.active = false;
        self.confirmed = false;
        self.run = 0;
        self.pos = 0;
        self.end = None;
        self.checked = false;
    }
    pub fn feed(&mut self, x: &[f32], playing: bool) -> Result<Detection> {
        let mut d = Detection::default();
        self.vad.accept_waveform(x);
        self.pos += x.len();
        self.buf.extend_from_slice(x);
        let speech = self.vad.detected();
        if speech {
            d.start = !self.active;
            self.active = true;
            self.checked = false;
            self.end = None;
            self.run += x.len();
            if !self.confirmed && self.run >= 5600 {
                self.confirmed = true;
                d.interrupt = playing;
            }
        }
        while !self.vad.is_empty() {
            let seg = self.vad.front().context("VAD 分段失败")?;
            if !speech {
                self.end = Some((seg.start() + seg.n()) as usize);
                self.run = 0;
            }
            self.vad.pop();
        }
        if !self.active {
            if self.buf.len() > 6144 {
                self.buf.drain(..self.buf.len() - 6144);
            }
            return Ok(d);
        }
        if playing && !self.confirmed && self.end.is_some() {
            self.reset();
            d.resume = true;
            return Ok(d);
        }
        let gap = self.pos.saturating_sub(self.end.unwrap_or(self.pos));
        let len = self.buf.len().saturating_sub(gap);
        let mut done = self.buf.len() >= 480000 || gap >= 17600;
        if !done && gap >= 11200 && !self.checked {
            self.checked = true;
            done = completion(&mut self.turn, &self.buf[..len])? >= 0.9;
        }
        if done {
            d.audio = Some(self.buf[..len].to_vec());
            d.gap = gap / 16;
            self.reset();
        }
        Ok(d)
    }
}
