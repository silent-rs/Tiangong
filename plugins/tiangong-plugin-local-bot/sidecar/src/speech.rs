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

pub struct Asr(so::OnlineRecognizer);
impl Asr {
    pub fn new(root: &Path) -> Result<Self> {
        let mut cfg = so::OnlineRecognizerConfig::default();
        let m = &mut cfg.model_config;
        m.transducer.encoder = Some(file(root, "encoder.onnx")?);
        m.transducer.decoder = Some(file(root, "decoder-fp32.onnx")?);
        m.transducer.joiner = Some(file(root, "joiner.onnx")?);
        m.tokens = Some(file(root, "tokens.txt")?);
        m.num_threads = 2;
        cfg.decoding_method = Some("greedy_search".into());
        Ok(Self(
            so::OnlineRecognizer::create(&cfg).context("Zipformer 初始化失败")?,
        ))
    }
    pub fn stream(&self) -> so::OnlineStream {
        self.0.create_stream()
    }
    // Accept each capture block once. Only copy the hypothesis after a decoder step.
    pub fn push(&self, stream: &so::OnlineStream, x: &[f32]) -> Option<String> {
        stream.accept_waveform(16000, x);
        if !self.0.is_ready(stream) {
            return None;
        }
        Some(self.decode_ready(stream))
    }
    fn decode_ready(&self, stream: &so::OnlineStream) -> String {
        while self.0.is_ready(stream) {
            self.0.decode(stream);
        }
        self.0
            .get_result(stream)
            .map(|r| r.text.trim().to_owned())
            .unwrap_or_default()
    }
    pub fn finish(&self, stream: so::OnlineStream, silence_ms: usize) -> String {
        // The endpoint detector normally already supplied the right context.
        let padding = 9600usize.saturating_sub(silence_ms * 16);
        if padding > 0 {
            stream.accept_waveform(16000, &[0.; 9600][..padding]);
        }
        stream.input_finished();
        self.decode_ready(&stream)
    }
    // Only split speaker regions require independent decoding after segmentation.
    pub fn text(&self, x: &[f32]) -> String {
        let stream = self.stream();
        stream.accept_waveform(16000, x);
        self.finish(stream, 0)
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
