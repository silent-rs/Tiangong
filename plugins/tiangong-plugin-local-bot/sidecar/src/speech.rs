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
        // 留出采集、回声消除与播报的调度余量，避免大核机器仍固定四线程。
        let threads = std::thread::available_parallelism()
            .map_or(4, |n| n.get().saturating_sub(2).clamp(4, 8).min(n.get()));
        Self::with_threads(root, threads as i32)
    }
    pub fn with_threads(root: &Path, threads: i32) -> Result<Self> {
        ensure!(
            crate::resources::ready(root, "asr"),
            "请先准备 Qwen3-ASR 1.7B"
        );
        let mut cfg = so::OfflineRecognizerConfig::default();
        cfg.feat_config.feature_dim = 128;
        cfg.model_config.num_threads = threads;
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
        self.preview_at(turn, audio, 19200, 16000 * 8)
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    pub fn live_stream(&mut self, onset: usize) -> Utterance {
        let mut turn = self.stream();
        turn.next = onset + 8192;
        turn
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    pub fn live_preview(&self, turn: &mut Utterance, audio: &[f32]) -> Option<String> {
        // Count from VAD onset, not from the start of the pre-roll. Keep the
        // whole prefix for decoding. Bound speculative work ahead of finals.
        self.preview_at(turn, audio, 24000, 16000 * 5)
    }
    fn preview_at(
        &self,
        turn: &mut Utterance,
        audio: &[f32],
        step: usize,
        max: usize,
    ) -> Option<String> {
        if audio.len() >= turn.next && audio.len() <= max {
            turn.next = audio.len() + step;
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

// Silero 连续触发后复核。16kHz 下逐帧检查近似基音周期
// (约 75–400 Hz)，同时要求非平稳包络，不按音量大小单独判断人声。
fn voiced_syllables(samples: &[f32], floor: f32) -> bool {
    // 要求几个带基音的音节明显高于近期底噪；单个响声不算。
    let threshold = (floor * 3.).clamp(0.008, 0.025);
    let mut strong = 0;
    let mut voiced = 0;
    let mut low = f32::MAX;
    let mut high = 0f32;
    for frame in samples.as_chunks::<512>().0 {
        let energy = frame.iter().map(|v| v * v).sum::<f32>();
        if energy < 512. * 0.002f32.powi(2) {
            continue;
        }
        let periodic = (40..=212).step_by(2).any(|lag| {
            let (mut xy, mut xx, mut yy) = (0., 0., 0.);
            for (&x, &y) in frame.iter().zip(&frame[lag..]).step_by(2) {
                xy += x * y;
                xx += x * x;
                yy += y * y;
            }
            xy > 0. && xy * xy > 0.45f32.powi(2) * xx * yy
        });
        if periodic {
            voiced += 1;
            strong += usize::from(energy >= 512. * threshold.powi(2));
            low = low.min(energy);
            high = high.max(energy);
        }
    }
    strong >= 3 && voiced >= 5 && high > low * 2.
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
    last_voiced: Option<usize>,
    probing: bool,
    noise_floor: f32,
    live: bool,
}
#[derive(Default)]
pub struct Detection {
    pub start: bool,
    pub discarded: bool,
    // 达到声学门槛不等于请求打断。
    pub sustained: bool,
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
                // 过滤键击等单帧突发。保留前滚，避免裁掉开头的音节。
                threshold: 0.6,
                min_speech_duration: 0.096,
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
            last_voiced: None,
            probing: false,
            noise_floor: 0.,
            live: false,
        })
    }
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    pub fn live(root: &Path) -> Result<Self> {
        let mut listener = Self::new(root)?;
        listener.live = true;
        Ok(listener)
    }
    // Includes the bounded pre-roll and the frame that activated VAD.
    pub fn onset_audio(&self) -> &[f32] {
        &self.buf
    }
    // 句末等待保留整句，但不能拿上一音节的结论维持讲话状态。
    pub fn confirmed(&self) -> bool {
        self.active
            && self.end.is_none()
            && self
                .last_voiced
                .is_some_and(|at| self.pos.saturating_sub(at) <= 5120)
    }
    pub fn active(&self) -> bool {
        self.active
    }
    pub fn reset(&mut self) {
        self.noise_floor = 0.;
        self.clear_segment();
    }
    pub fn clear_segment(&mut self) {
        self.vad.reset();
        self.buf.clear();
        self.active = false;
        self.confirmed = false;
        self.last_voiced = None;
        self.probing = false;
        self.run = 0;
        self.pos = 0;
        self.end = None;
        self.checked = false;
    }
    #[cfg(test)]
    pub fn feed(&mut self, x: &[f32], playing: bool) -> Result<Detection> {
        self.detect(x, playing, false)
    }
    pub fn detect(&mut self, x: &[f32], playing: bool, personal: bool) -> Result<Detection> {
        let mut d = Detection::default();
        self.vad.accept_waveform(x);
        self.pos += x.len();
        self.buf.extend_from_slice(x);
        let speech = self.vad.detected();
        // 底噪只在非发言帧更新，慢升快降，不让敲击或人声抬高后续门槛。
        if !speech && !self.active && !x.is_empty() {
            let rms = (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32)
                .sqrt()
                .min(0.03);
            let rate = if rms > self.noise_floor { 0.015 } else { 0.08 };
            self.noise_floor += rate * (rms - self.noise_floor);
        }
        if speech {
            d.start = !self.active;
            if d.start {
                // 空闲时的候选同样不是有效输入；不要把短响声送去 ASR 猜词。
                self.probing = playing || personal;
            }
            self.active = true;
            self.checked = false;
            self.end = None;
            self.run += x.len();
            // VAD 起点只建候选，不操作播放器。每 ~160ms 复核最近 352ms 的人声，
            // 避免把一次敲击、连续底噪或恒定电机声当成插话。
            let sustained = playing && self.run >= 13_312; // 832ms（26 帧）
            if self.probing
                && (personal || !self.confirmed || sustained)
                && self.run >= 5632
                && (self.run - 5632) % 2560 < x.len()
                && voiced_syllables(&self.buf[self.buf.len() - 5632..], self.noise_floor)
            {
                // 352ms 只保留短句供最终 ASR 判断，连续 832ms 仍有人声才可抢话。
                // 跨静音间隔不能累计时长，持续发言需复核最近窗口而非沿用旧证据。
                d.sustained = sustained;
                self.confirmed = true;
                self.last_voiced = Some(self.pos);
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
            let pre_roll = if self.live { 16384 } else { 6144 };
            if self.buf.len() > pre_roll {
                self.buf.drain(..self.buf.len() - pre_roll);
            }
            return Ok(d);
        }
        // 持续水声可能让 Silero 长时间不报句末。只在没有自然端点、
        // 且连续 1.1s 没有新的音节证据时按原兜底时长收尾。
        if personal
            && self.end.is_none()
            && let Some(at) = self.last_voiced
            && self.pos.saturating_sub(at) >= 17600
        {
            self.end = Some(at);
        }
        if self.probing && !self.confirmed && (self.end.is_some() || self.buf.len() >= 480000) {
            self.clear_segment();
            d.discarded = true;
            return Ok(d);
        }
        let gap = self.pos.saturating_sub(self.end.unwrap_or(self.pos));
        let len = self.buf.len().saturating_sub(gap);
        // 保留 Smart Turn 句末确认，避免「不对，重新算一下」被切成两次抢话。
        let (probe, limit) = if self.live {
            (6144, 10240)
        } else {
            (11200, 17600)
        };
        let mut done = self.buf.len() >= 480000 || gap >= limit;
        if !done && gap >= probe && !self.checked {
            self.checked = true;
            done = completion(&mut self.turn, &self.buf[..len])? >= 0.9;
        }
        if done {
            d.audio = Some(self.buf[..len].to_vec());
            d.gap = gap / 16;
            // Speech starting during the end-of-turn grace period may not have
            // triggered Silero yet. Preserve only the uncommitted tail, never
            // carry it across a mute, a device reset, or an explicit discard.
            if self.live && gap > 0 {
                let tail = self.buf.split_off(len);
                self.clear_segment();
                self.buf = tail;
            } else {
                self.clear_segment();
            }
        }
        Ok(d)
    }
}

#[test]
fn barge_gate_rejects_steady_hum_clicks_and_wideband_noise() {
    let mut seed = 7u32;
    for kind in 0..4 {
        let samples = (0..5632)
            .map(|i| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                let noise = seed as f32 / u32::MAX as f32 - 0.5;
                let phase = std::f32::consts::TAU * 150. * i as f32 / 16000.;
                match kind {
                    0 => 0.04 * phase.sin(),
                    1 => noise * 0.2,
                    2 => {
                        if i % 800 < 32 {
                            noise
                        } else {
                            0.
                        }
                    }
                    _ => (0.03 + 0.02 * (phase / 40.).sin()) * phase.sin(),
                }
            })
            .collect::<Vec<_>>();
        assert_eq!(voiced_syllables(&samples, 0.), kind == 3);
        if kind == 3 {
            let faint = samples.iter().map(|v| v * 0.15).collect::<Vec<_>>();
            assert!(!voiced_syllables(&faint, 0.));
            let distant = samples.iter().map(|v| v * 0.45).collect::<Vec<_>>();
            assert!(voiced_syllables(&distant, 0.001));
            assert!(!voiced_syllables(&distant, 0.007));
        }
    }
}
