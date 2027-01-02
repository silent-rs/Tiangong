//! The device callbacks only move PCM. AEC and inference run on separate threads.
use crate::Control;
use aec3::{nodes::audio::AudioFormat, pipelines::linear};
use anyhow::{Context, Result, bail};
use cpal::{
    Device, FromSample, Sample, SampleFormat, SizedSample, Stream, StreamConfig,
    traits::{DeviceTrait, HostTrait, StreamTrait},
};
use std::{
    collections::VecDeque,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{self, SyncSender, TrySendError},
    },
    time::{Duration, Instant},
};

const MIX_RATE: u32 = 48_000;
pub type Block = [f32; 480];

// 设备时钟与 48 kHz 管线之间的整数相位。跨回调保留余数，回调内不分配、不等待。
struct DeviceClock {
    rate: u32,
    phase: u32,
    prev: f32,
    next: f32,
}
impl DeviceClock {
    fn new(rate: u32) -> Self {
        Self {
            rate,
            phase: 0,
            prev: 0.,
            next: 0.,
        }
    }
    // 话筒和实际送到外放的参考信号都转成每 10 ms 恰好 480 个采样。
    fn push(&mut self, sample: f32, mut emit: impl FnMut(f32)) {
        if self.rate == MIX_RATE {
            emit(sample);
            return;
        }
        self.phase += MIX_RATE;
        while self.phase >= self.rate {
            self.phase -= self.rate;
            let weight = self.phase as f32 / MIX_RATE as f32;
            emit(sample + (self.prev - sample) * weight);
        }
        self.prev = sample;
    }
    // 每个设备帧只输出一个单声道采样，按比例消费内部 PCM，再复制到各声道。
    fn pull(&mut self, mut read: impl FnMut() -> f32) -> f32 {
        if self.rate == MIX_RATE {
            return read();
        }
        self.phase += MIX_RATE;
        while self.phase >= self.rate {
            self.phase -= self.rate;
            self.prev = self.next;
            self.next = read();
        }
        self.prev + (self.next - self.prev) * (self.phase as f32 / self.rate as f32)
    }
}
struct Packet {
    pcm: Block,
    delay: i32,
}
struct Framer {
    pcm: Block,
    filled: usize,
    tx: SyncSender<Packet>,
    failed: Arc<AtomicBool>,
    output_tick: Arc<AtomicBool>,
    ctrl: Arc<Control>,
}
impl Framer {
    fn push(&mut self, v: f32, delay: i32) {
        self.pcm[self.filled] = v;
        self.filled += 1;
        if self.filled == 480 {
            self.filled = 0;
            if self
                .tx
                .try_send(Packet {
                    pcm: self.pcm,
                    delay,
                })
                .is_err()
            {
                self.ctrl.lost.store(true, Ordering::Release)
            }
        }
    }
}
fn capture<T: SizedSample + Sample>(
    device: &Device,
    cfg: &StreamConfig,
    mut frames: Framer,
) -> Result<Stream>
where
    f32: FromSample<T>,
{
    let channels = cfg.channels as usize;
    let failed = frames.failed.clone();
    let mut clock = DeviceClock::new(cfg.sample_rate.0);
    Ok(device.build_input_stream(
        cfg,
        move |samples: &[T], info| {
            let ts = info.timestamp();
            let delay = ts
                .callback
                .duration_since(&ts.capture)
                .unwrap_or_default()
                .as_millis()
                .min(500) as i32;
            for frame in samples.chunks_exact(channels) {
                let v = if frames.ctrl.mic_muted.load(Ordering::Relaxed) {
                    0.
                } else {
                    f32::from_sample(frame[0])
                };
                clock.push(v, |sample| frames.push(sample, delay));
            }
        },
        move |_| failed.store(true, Ordering::Release),
        None,
    )?)
}
fn playback<T: SizedSample + FromSample<f32>>(
    device: &Device,
    cfg: &StreamConfig,
    mut frames: Framer,
) -> Result<Stream> {
    let channels = cfg.channels as usize;
    let failed = frames.failed.clone();
    let mut playback = DeviceClock::new(cfg.sample_rate.0);
    let mut reference = DeviceClock::new(cfg.sample_rate.0);
    let mut turn = 0;
    Ok(device.build_output_stream(
        cfg,
        move |samples: &mut [T], info| {
            frames.output_tick.store(true, Ordering::Release);
            let ts = info.timestamp();
            let delay = ts
                .playback
                .duration_since(&ts.callback)
                .unwrap_or_default()
                .as_millis()
                .min(500) as i32;
            let player = frames.ctrl.player.clone();
            let mut q = player.try_lock().ok();
            if let Some(p) = q.as_ref()
                && p.turn != turn
            {
                // 打断、静音或新轮次不能带出上一轮的插值样本。
                turn = p.turn;
                playback.prev = 0.;
                playback.next = 0.;
            }
            // 暂停时连插值相位也保持不动，回声参考只收到实际播放的静音。
            let held = q.as_ref().is_none_or(|p| p.held);
            let queued = q.as_ref().map_or(0, |p| p.pcm.len());
            let mut played = false;
            let mut peak = 0f32;
            for frame in samples.chunks_exact_mut(channels) {
                let v = if held {
                    0.
                } else {
                    playback.pull(|| q.as_mut().and_then(|p| p.next()).unwrap_or_default())
                };
                played |= v != 0.;
                peak = peak.max(v.abs());
                frame.fill(T::from_sample(v));
                reference.push(v, |sample| frames.push(sample, delay));
            }
            frames
                .ctrl
                .output_level
                .fetch_max((peak * 1000.) as u32, Ordering::Relaxed);
            if let Some(p) = q.as_mut() {
                let now = Instant::now();
                if p.pcm.len() < queued {
                    p.last_progress = Some(now);
                }
                if played {
                    p.tail = now + Duration::from_millis(delay as u64 + 600);
                }
            }
        },
        move |_| failed.store(true, Ordering::Release),
        None,
    )?)
}
fn usable(c: &cpal::SupportedStreamConfig) -> bool {
    c.channels() > 0
        && (8000..=384000).contains(&c.sample_rate().0)
        && matches!(
            c.sample_format(),
            SampleFormat::F32 | SampleFormat::I16 | SampleFormat::U16 | SampleFormat::I32
        )
}
fn fallback_config(
    ranges: impl Iterator<Item = cpal::SupportedStreamConfigRange>,
) -> Option<cpal::SupportedStreamConfig> {
    ranges
        .filter_map(|range| {
            let lo = range.min_sample_rate().0;
            let hi = range.max_sample_rate().0;
            (lo <= hi).then(|| range.with_sample_rate(cpal::SampleRate(MIX_RATE.clamp(lo, hi))))
        })
        .filter(usable)
        .min_by_key(|c| {
            (
                c.sample_rate().0.abs_diff(MIX_RATE),
                c.channels(),
                c.sample_format() != SampleFormat::F32,
            )
        })
}
fn stream(device: Device, input: bool, frames: Framer) -> Result<Stream> {
    // 跟随系统当前格式，避免为了 AEC 强制修改设备采样率。只有默认格式不可用才枚举。
    let default = if input {
        device.default_input_config()
    } else {
        device.default_output_config()
    };
    let cfg =
        match default.ok().filter(usable) {
            Some(cfg) => cfg,
            None if input => fallback_config(device.supported_input_configs()?)
                .context("没有可用的麦克风格式")?,
            None => fallback_config(device.supported_output_configs()?)
                .context("没有可用的扬声器格式")?,
        };
    let config = cfg.config();
    match (input, cfg.sample_format()) {
        (true, SampleFormat::F32) => capture::<f32>(&device, &config, frames),
        (true, SampleFormat::I16) => capture::<i16>(&device, &config, frames),
        (true, SampleFormat::U16) => capture::<u16>(&device, &config, frames),
        (false, SampleFormat::F32) => playback::<f32>(&device, &config, frames),
        (false, SampleFormat::I16) => playback::<i16>(&device, &config, frames),
        (false, SampleFormat::U16) => playback::<u16>(&device, &config, frames),
        (true, SampleFormat::I32) => capture::<i32>(&device, &config, frames),
        (false, SampleFormat::I32) => playback::<i32>(&device, &config, frames),
        _ => bail!("音频格式不支持"),
    }
}

pub struct Echo {
    pipeline: linear::LinearPipeline,
    owner_frame: Option<[f32; 160]>,
    tail: i32,
    warmup: usize,
    started: bool,
    power: f32,
    delay: i32,
}
impl Echo {
    pub fn new() -> Result<Self> {
        let fmt = AudioFormat::ten_ms(48000, 1);
        Ok(Self {
            owner_frame: None,
            pipeline: linear::builder(fmt, fmt)
                .enable_gain_controller2(false)
                .enable_noise_suppression(true)
                .export_linear_output(true)
                .build()?,
            tail: 0,
            warmup: 0,
            started: false,
            power: 0.,
            delay: -1,
        })
    }
    pub fn process(
        &mut self,
        render: &Block,
        mic: &Block,
        delay: i32,
        owner: bool,
    ) -> Result<Block> {
        let delay = delay.clamp(0, 500);
        if self.delay.abs_diff(delay) > 5 || self.delay < 0 {
            self.pipeline.set_delay_ms(delay)?;
            self.delay = delay;
        }
        self.pipeline.handle_render_frame(render)?;
        let mut out = [0.; 480];
        self.pipeline.process_capture_frame(mic, &mut out)?;
        // AEC3 的线性消回声输出保留更多音色信息。仅已登记本人的私人通话使用，
        // 其余场景仍走原降噪输出。两种模式都必须消费旁路，避免阻塞图。
        let linear = self.pipeline.try_pull_linear_output()?;
        self.owner_frame = linear
            .as_ref()
            .filter(|_| owner)
            .and_then(|packet| packet.payload().samples().try_into().ok());
        if render.iter().any(|v| *v != 0.) {
            self.tail = 30 + delay / 10;
            if !self.started {
                self.started = true;
                self.warmup = 30;
            }
        }
        if self.tail > 0 {
            self.tail -= 1;
            let power = |x: &[f32]| x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32;
            self.power = power(mic).max(self.power * 0.9);
            let threshold = (self.power * 0.055).max(1e-6);
            if power(&out) < threshold {
                out.fill(0.);
            }
            if let Some(frame) = self.owner_frame.as_mut()
                && power(frame) < threshold
            {
                frame.fill(0.);
            }
        }
        if self.warmup > 0 {
            out.fill(0.);
            if let Some(frame) = self.owner_frame.as_mut() {
                frame.fill(0.);
            }
            self.warmup -= 1
        }
        Ok(out)
    }
    // 直接消费 AEC 的 16 kHz 帧，避免声纹在 16→48→16 kHz 往返时失真。
    pub fn take_owner_frame(&mut self) -> Option<[f32; 160]> {
        self.owner_frame.take()
    }
}
/// 仅展示能唯一定位的名称；同名设备可通过系统默认路由选中，避免误开其他麦克风。
pub fn input_devices() -> Result<Vec<String>> {
    let mut names: Vec<_> = cpal::default_host()
        .input_devices()?
        .filter_map(|device| device.name().ok())
        .filter(|s| !s.is_empty())
        .collect();
    names.sort();
    Ok(names
        .chunk_by(|a, b| a == b)
        .filter(|group| group.len() == 1)
        .map(|group| group[0].clone())
        .collect())
}

fn selected_input(host: &cpal::Host, name: &str) -> Result<Device> {
    if name.is_empty() {
        return host.default_input_device().context("没有默认麦克风");
    }
    let mut matches = host
        .input_devices()?
        .filter(|device| device.name().is_ok_and(|label| label == name));
    let device = matches.next().context("所选麦克风不可用")?;
    if matches.next().is_some() {
        bail!("存在同名麦克风，请使用系统默认输入");
    }
    Ok(device)
}

// gap 标记紧跟缺口之后的第一帧，不能被 ASR 尚未取走的旧帧提前消费。
pub(super) type InputFrame = ([f32; 512], Instant, u32, bool);

impl Framer {
    fn new(ctrl: &Arc<Control>, tx: SyncSender<Packet>) -> Self {
        Self {
            tx,
            pcm: [0.; 480],
            filled: 0,
            ctrl: ctrl.clone(),
            failed: Arc::new(AtomicBool::new(false)),
            output_tick: Arc::new(AtomicBool::new(false)),
        }
    }
}

// 输出流单独持有。失败时保留采集和模型回答，显式重试才重新连接默认设备，避免意外外放。
fn monitor_output<S>(
    ctrl: &Arc<Control>,
    far: SyncSender<Packet>,
    mut open: impl FnMut(Framer) -> Result<S>,
) {
    let mut ready = false;
    while ctrl.running() {
        let frames = Framer::new(ctrl, far.clone());
        let failed = frames.failed.clone();
        let tick = frames.output_tick.clone();
        if let Ok(_stream) = open(frames) {
            let mut last = Instant::now();
            while ctrl.running() && !failed.load(Ordering::Acquire) {
                if tick.swap(false, Ordering::AcqRel) {
                    last = Instant::now();
                    ctrl.check_output(last);
                    if !ctrl.speaker_online.swap(true, Ordering::AcqRel) {
                        if !ready {
                            if !ctrl.live {
                                ctrl.emit(serde_json::json!({"kind":"ready"}));
                            }
                            ready = true;
                        } else {
                            ctrl.notice("扬声器已恢复，下一轮回复可播报");
                        }
                    }
                } else if last.elapsed() >= Duration::from_secs(2) {
                    break;
                }
                std::thread::sleep(Duration::from_millis(40));
            }
        }
        if !ctrl.running() {
            return;
        }
        ctrl.speaker_online.store(false, Ordering::Release);
        ctrl.player.lock().unwrap().cancel();
        ctrl.output_level.store(0, Ordering::Release);
        ctrl.aec.store(false, Ordering::Release);
        if !ready {
            if !ctrl.live {
                ctrl.emit(serde_json::json!({"kind":"ready"}));
            }
            ready = true;
        }
        ctrl.notice("扬声器不可用，已保留转写和文字回复。检查系统输出后点击扬声器重试");
        while ctrl.running() && !ctrl.retry_output.swap(false, Ordering::AcqRel) {
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

pub fn run(ctrl: Arc<Control>, output: SyncSender<InputFrame>, has_voice: bool) {
    let host = cpal::default_host();
    let (far, reference) = mpsc::sync_channel(60);
    std::thread::scope(|scope| {
        if has_voice {
            let speaker = ctrl.clone();
            scope.spawn(move || {
                monitor_output(&speaker, far, |frames| {
                    let device = cpal::default_host()
                        .default_output_device()
                        .context("没有扬声器")?;
                    let stream = stream(device, false, frames)?;
                    stream.play()?;
                    Ok(stream)
                })
            });
        } else {
            ctrl.aec.store(false, Ordering::Release);
            ctrl.emit(serde_json::json!({"kind":"ready"}));
        }
        monitor_input(
            &ctrl,
            &reference,
            &output,
            |name, frames| {
                let device = selected_input(&host, name)?;
                let label = device.name().ok();
                let input = stream(device, true, frames)?;
                input.play()?;
                Ok((input, label))
            },
            || {
                host.default_input_device()
                    .and_then(|device| device.name().ok())
            },
        );
    });
}

// 采集失败只销毁该代输入流。等待期间继续排空扬声器参考帧，避免恢复时混用旧音频。
fn monitor_input<S>(
    ctrl: &Arc<Control>,
    reference: &mpsc::Receiver<Packet>,
    output: &SyncSender<InputFrame>,
    mut open: impl FnMut(&str, Framer) -> Result<(S, Option<String>)>,
    mut default_name: impl FnMut() -> Option<String>,
) {
    while ctrl.running() {
        let (selected, revision) = {
            let name = ctrl.input_device.lock().unwrap();
            (name.clone(), ctrl.input_revision.load(Ordering::Acquire))
        };
        let (tx, mic) = mpsc::sync_channel(60);
        let frames = Framer::new(ctrl, tx);
        let failed = frames.failed.clone();
        if let Ok((_stream, name)) = open(&selected, frames) {
            while reference.try_recv().is_ok() {}
            ctrl.lost.store(false, Ordering::Release);
            let mut check_at = Instant::now() + Duration::from_secs(2);
            let result = capture_session(ctrl, reference, output, &mic, revision, || {
                if failed.load(Ordering::Acquire) {
                    return true;
                }
                if selected.is_empty() && Instant::now() >= check_at {
                    check_at = Instant::now() + Duration::from_secs(2);
                    if let Some(next) = default_name()
                        && name.as_ref() != Some(&next)
                    {
                        return true;
                    }
                }
                false
            });
            if result.is_err() {
                ctrl.aec.store(false, Ordering::Release);
            }
        }
        if !ctrl.running() {
            break;
        }
        if revision != ctrl.input_revision.load(Ordering::Acquire) {
            continue;
        }
        if ctrl.input_online.load(Ordering::Acquire) {
            let _selection = ctrl.input_device.lock().unwrap();
            if revision == ctrl.input_revision.load(Ordering::Acquire) {
                ctrl.invalidate_input();
            }
            continue;
        }
        // 无设备、拒绝授权或格式不支持：限频重试，手动切换/挂断无需等待整个退避期。
        for _ in 0..20 {
            if !ctrl.running() || revision != ctrl.input_revision.load(Ordering::Acquire) {
                break;
            }
            while reference.try_recv().is_ok() {}
            std::thread::sleep(Duration::from_millis(100));
        }
    }
}

// Live 没有用户转写，不能用旧管线的文字相似度检查。用麦克风原声和
// 设备实际播放的参考做归一化互相关；检测到泄漏时丢弃 AEC3 的残留输出。
const GUARD_FRAME: usize = 40; // 降至 4 kHz 后的 10 ms 帧
const GUARD_WINDOW: usize = GUARD_FRAME * 4;
const GUARD_TAIL: usize = 60; // 与播放器的 600 ms 尾音保护一致
struct LiveEchoGuard {
    render: Vec<f32>,
    mic: [f32; GUARD_WINDOW],
    tail: usize,
    near: usize,
}
impl LiveEchoGuard {
    fn new() -> Self {
        Self {
            render: vec![0.; GUARD_WINDOW + GUARD_TAIL * GUARD_FRAME],
            mic: [0.; GUARD_WINDOW],
            tail: 0,
            near: 0,
        }
    }
    fn append(history: &mut [f32], frame: &Block) {
        history.copy_within(GUARD_FRAME.., 0);
        let start = history.len() - GUARD_FRAME;
        for (dst, group) in history[start..].iter_mut().zip(frame.as_chunks::<12>().0) {
            *dst = group.iter().sum::<f32>() / 12.;
        }
    }
    fn correlated(&self) -> bool {
        // Normalized correlation handles speaker volume and polarity. Skip
        // silence, and slide the energy sum rather than recomputing each lag.
        let energy = |x: &[f32]| x.iter().map(|s| s * s).sum::<f32>();
        let input = energy(&self.mic);
        if input < GUARD_WINDOW as f32 * 1e-6 {
            return false;
        }
        let mut power = energy(&self.render[..GUARD_WINDOW]);
        for (i, reference) in self.render.windows(GUARD_WINDOW).enumerate() {
            if i > 0 {
                power += reference[GUARD_WINDOW - 1].powi(2) - self.render[i - 1].powi(2);
            }
            if power < GUARD_WINDOW as f32 * 1e-6 {
                continue;
            }
            let dot = self
                .mic
                .iter()
                .zip(reference)
                .map(|(x, y)| x * y)
                .sum::<f32>();
            if dot * dot > 0.25 * input * power {
                return true;
            }
        }
        false
    }
    fn filter(&mut self, render: &Block, mic: &Block, clean: &mut Block, protected: bool) {
        Self::append(&mut self.render, render);
        Self::append(&mut self.mic, mic);
        if render.iter().any(|s| s.abs() > 0.001) {
            self.tail = GUARD_TAIL;
        } else if self.tail > 0 {
            self.tail -= 1;
        }
        if !protected && self.tail == 0 {
            self.near = 0;
            return;
        }
        // Admit sustained independent speech, not isolated residual peaks.
        // Keep streaming zero frames so the model can finish its current turn.
        let power = clean.iter().map(|v| v * v).sum::<f32>() / 480.;
        if power > 0.008 * 0.008 && !self.correlated() {
            self.near += 1;
        } else {
            self.near = 0;
        }
        if self.near < 5 {
            clean.fill(0.);
        }
    }
}

// 每包 10ms。失步期间仍接收麦克风，但不允许外放音频进入识别。
// 约 1 秒的持续异常才提示；稳定 200ms 后自动恢复，不重开设备。
#[derive(Default)]
struct ReferenceSync {
    recovering: bool,
    stable: u32,
    missed: u32,
}
impl ReferenceSync {
    fn update(&mut self, ctrl: &Control, paired: bool) {
        if !paired {
            self.stable = 0;
            self.missed = self.missed.saturating_add(1);
            if !self.recovering {
                self.recovering = true;
                ctrl.resyncing.store(true, Ordering::Release);
            }
            if self.missed == 100 && ctrl.speaker_online.load(Ordering::Acquire) {
                ctrl.notice("扬声器参考持续失步，暂用半双工，正在自动恢复");
            }
        } else if self.recovering {
            self.stable += 1;
            if self.stable >= 20 {
                *self = Self::default();
                ctrl.resyncing.store(false, Ordering::Release);
            }
        }
    }
}
fn capture_session(
    ctrl: &Control,
    reference: &mpsc::Receiver<Packet>,
    output: &SyncSender<InputFrame>,
    mic: &mpsc::Receiver<Packet>,
    revision: u32,
    mut disconnected: impl FnMut() -> bool,
) -> Result<()> {
    let mut echo = if ctrl.aec.load(Ordering::Acquire) {
        Some(Echo::new()?)
    } else {
        None
    };
    let resample =
        sherpa_onnx::LinearResampler::create(48000, 16000).context("音频重采样初始化失败")?;
    let mut pending = VecDeque::new();
    let mut sync = ReferenceSync::default();
    let mut live_guard = ctrl.live.then(LiveEchoGuard::new);
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    let mut recorder = ctrl.record.get().map(crate::transcript::Recorder::new);
    ctrl.resyncing.store(false, Ordering::Release);
    let mut gap = false;
    let mut last_packet = Instant::now();
    let mut first = true;
    while ctrl.running()
        && revision == ctrl.input_revision.load(Ordering::Acquire)
        && !disconnected()
    {
        let m = match mic.recv_timeout(Duration::from_millis(100)) {
            Ok(m) => m,
            Err(mpsc::RecvTimeoutError::Timeout)
                if last_packet.elapsed() < Duration::from_secs(2) =>
            {
                continue;
            }
            Err(_) => break,
        };
        last_packet = Instant::now();
        // play() 成功不等于设备有回调；只有收到真实帧才报告上线。静音帧也是有效心跳。
        if first {
            let _selection = ctrl.input_device.lock().unwrap();
            if !ctrl.running() || revision != ctrl.input_revision.load(Ordering::Acquire) {
                break;
            }
            let was_online = ctrl.input_online.swap(true, Ordering::AcqRel);
            if ctrl.live && !was_online {
                ctrl.emit(serde_json::json!({"kind":"ready"}));
            }
            first = false;
        }
        let at = Instant::now() - Duration::from_millis(m.delay.max(10) as u64);
        if !ctrl.aec.load(Ordering::Acquire) {
            echo = None;
        }
        let lost = ctrl.lost.swap(false, Ordering::AcqRel);
        if lost {
            // 设备队列溢出后不能继续按原偏移配对。两路都丢弃过期积压。
            while reference.try_recv().is_ok() {}
            while mic.try_recv().is_ok() {}
            pending.clear();
            gap = true;
            if let Some(e) = &mut echo {
                sync.update(ctrl, false);
                e.pipeline.reset_aec3()?;
                e.started = false;
            }
            continue;
        }
        let mut owner_frame = None;
        let block = if let Some(e) = &mut echo {
            // 首次失配给异步设备一定宽限，恢复期最多等一帧，避免反压麦克风队列。
            let wait = if sync.recovering { 10 } else { 40 };
            let r = reference.recv_timeout(Duration::from_millis(wait)).ok();
            if r.is_none() && !sync.recovering {
                pending.clear();
                gap = true;
                e.pipeline.reset_aec3()?;
                e.started = false;
            }
            sync.update(ctrl, r.is_some());
            // 仍投递静音心跳，使识别线程能推进播放超时、清理草稿和响应控制。
            let suppress = sync.recovering && {
                let player = ctrl.player.lock().unwrap();
                player.busy() || at < player.tail
            };
            let owner = ctrl.owner_audio.load(Ordering::Acquire);
            let render = r.as_ref().map_or(&[0.; 480], |r| &r.pcm);
            let delay = m.delay + r.as_ref().map_or(0, |r| r.delay);
            let mut clean = e.process(render, &m.pcm, delay, owner)?;
            if let Some(guard) = &mut live_guard {
                let protected = at < ctrl.player.lock().unwrap().tail;
                guard.filter(render, &m.pcm, &mut clean, protected);
            }
            owner_frame = e.take_owner_frame();
            if suppress {
                owner_frame = Some([0.; 160]);
                [0.; 480]
            } else {
                clean
            }
        } else {
            while reference.try_recv().is_ok() {}
            m.pcm
        };
        let peak = owner_frame
            .as_ref()
            .map_or(block.as_slice(), |frame| frame.as_slice())
            .iter()
            .fold(0f32, |a, v| a.max(v.abs()));
        ctrl.input_level
            .fetch_max((peak * 1000.) as u32, Ordering::Relaxed);
        // 常规重采样器连续推进，切换场景时不会带出切换前的缓存。
        let regular = resample.resample(&block, false);
        if let Some(frame) = owner_frame {
            pending.extend(frame);
        } else {
            pending.extend(regular);
        }
        while pending.len() >= 512 {
            let mut frame = [0.; 512];
            for v in &mut frame {
                *v = pending.pop_front().unwrap();
            }
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            if let Some(recorder) = &mut recorder {
                recorder.push(ctrl, frame, at, revision);
            }
            // ASR 消费慢不代表设备失步；只重置缺口后的识别流，不扰动 AEC。
            match output.try_send((frame, at, revision, gap)) {
                Ok(()) => gap = false,
                Err(TrySendError::Full(_)) => gap = true,
                Err(TrySendError::Disconnected(_)) => return Ok(()),
            }
        }
    }
    Ok(())
}

/// A fixed preview never opens a capture device or reads conversation history.
pub fn preview(root: &std::path::Path, stop: Arc<AtomicBool>) -> Result<()> {
    let mut voice = crate::tts::Voice::load(root)?;
    let mut pcm = VecDeque::new();
    for text in ["你好，我是天工。今天想先聊哪一件事？", ""] {
        if stop.load(Ordering::Acquire) {
            return Ok(());
        }
        voice.feed(text, &stop, |samples| {
            if pcm.len() + samples.len() > MIX_RATE as usize * 20 {
                return false;
            }
            pcm.extend(samples);
            !stop.load(Ordering::Acquire)
        })?;
    }
    if stop.load(Ordering::Acquire) {
        return Ok(());
    }
    anyhow::ensure!(!pcm.is_empty(), "未生成试听音频");
    let (events, _rx) = tokio::sync::mpsc::channel(1);
    let ctrl = Arc::new(Control::new(events, false));
    ctrl.player.lock().unwrap().pcm = pcm;
    let (far, _) = mpsc::sync_channel(1);
    let device = cpal::default_host()
        .default_output_device()
        .context("没有扬声器")?;
    let output = stream(device, false, Framer::new(&ctrl, far))?;
    output.play()?;
    let start = Instant::now();
    while !stop.load(Ordering::Acquire) {
        let p = ctrl.player.lock().unwrap();
        if p.pcm.is_empty() && Instant::now() >= p.tail {
            break;
        }
        drop(p);
        anyhow::ensure!(start.elapsed() < Duration::from_secs(22), "试听超时");
        std::thread::sleep(Duration::from_millis(30));
    }
    Ok(())
}
#[cfg(all(test, target_os = "macos", target_arch = "aarch64"))]
pub(super) fn replay_live_echo(ctrl: &Control, playback: &[f32]) -> Result<Vec<InputFrame>> {
    let (far, reference) = mpsc::sync_channel(4);
    let (tx, mic) = mpsc::sync_channel(4);
    let (output, rx) = mpsc::sync_channel(playback.len() / 1536 + 64);
    let mut start = 0;
    capture_session(ctrl, &reference, &output, &mic, 0, || {
        if start >= playback.len() + 48000 {
            return true;
        }
        let sample = |i| playback.get(i).copied().unwrap_or_default();
        let render = std::array::from_fn(|j| sample(start + j));
        let captured = std::array::from_fn(|j| {
            let t = (start + j).wrapping_sub(183 * 48);
            (sample(t) * 0.65 + sample(t.wrapping_sub(891)) * 0.19).clamp(-0.15, 0.15)
        });
        far.try_send(Packet {
            pcm: render,
            delay: 20,
        })
        .unwrap();
        tx.try_send(Packet {
            pcm: captured,
            delay: 10,
        })
        .unwrap();
        start += 480;
        false
    })?;
    Ok(rx.try_iter().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::thread;

    #[test]
    #[ignore = "requires a default audio output device; plays silence only"]
    fn native_output_silence() -> Result<()> {
        let device = cpal::default_host()
            .default_output_device()
            .context("测试环境没有默认输出设备")?;
        if let Ok(config) = device.default_output_config() {
            println!(
                "default output: {} Hz, {} channels, {}",
                config.sample_rate().0,
                config.channels(),
                config.sample_format()
            );
        }
        let (events, _ui) = tokio::sync::mpsc::channel(16);
        let ctrl = Arc::new(Control::new(events, false));
        let (far, reference) = mpsc::sync_channel(60);
        let speaker = stream(device, false, Framer::new(&ctrl, far))?;
        speaker.play()?;
        for _ in 0..10 {
            let block = reference.recv_timeout(Duration::from_secs(2))?;
            assert_eq!(block.pcm, [0.; 480]);
        }
        Ok(())
    }

    #[test]
    fn temporary_loss_recovers_without_overriding_echo_protection() {
        let (events, mut ui) = tokio::sync::mpsc::channel(8);
        let ctrl = Control::new(events, true);
        ctrl.speaker_online.store(true, Ordering::Release);
        let mut sync = ReferenceSync::default();
        for misses in [1, 4, 120] {
            for _ in 0..misses {
                sync.update(&ctrl, false);
            }
            assert!(!ctrl.duplex());
            if misses >= 100 {
                assert!(
                    ui.try_recv().unwrap()["text"]
                        .as_str()
                        .unwrap()
                        .contains("半双工")
                );
            }
            assert!(ui.try_recv().is_err());
            for _ in 0..19 {
                sync.update(&ctrl, true);
            }
            assert!(!ctrl.duplex());
            sync.update(&ctrl, true);
            assert!(ctrl.duplex());
        }
        sync.update(&ctrl, false);
        ctrl.aec.store(false, Ordering::Release);
        for _ in 0..30 {
            sync.update(&ctrl, true);
        }
        assert!(!ctrl.duplex());
    }
    #[test]
    fn live_speaker_echo_does_not_reopen_mic() -> Result<()> {
        // Simulate an external speaker whose real delay differs from CoreAudio's
        // reported delay. Include clipping, reflections and a mid-call path change.
        let (events, _ui) = tokio::sync::mpsc::channel(8);
        let mut ctrl = Control::new(events, true);
        ctrl.live = true;
        ctrl.speaker_online.store(true, Ordering::Release);
        let (far, reference) = mpsc::sync_channel(4);
        let (tx, mic) = mpsc::sync_channel(4);
        let (output, rx) = mpsc::sync_channel(256);
        let voice = |i: usize| {
            if i >= 480 * 320 {
                return 0.;
            }
            let t = i as f32 / 48000.;
            let phase = t * 1080. + (t * 21.).sin() * 9.;
            (0.23 * phase.sin() + 0.11 * (phase * 2.1).sin() + 0.07 * (phase * 3.8).sin())
                * (0.7 + 0.3 * (t * 33.).sin())
        };
        let mut n = 0;
        capture_session(&ctrl, &reference, &output, &mic, 0, || {
            if n == 490 {
                return true;
            }
            let render = std::array::from_fn(|j| voice(n * 480 + j));
            let samples = std::array::from_fn(|j| {
                let t: usize = n * 480 + j;
                let delay = if n < 140 { 97 * 48 } else { 263 * 48 };
                let echo =
                    0.75 * voice(t.wrapping_sub(delay)) + 0.24 * voice(t.wrapping_sub(delay + 703));
                let near = if (220..300).contains(&n) || n >= 405 {
                    0.32 * (t as f32 * 0.0603).sin()
                } else {
                    0.
                };
                echo.clamp(-0.12, 0.12) + near
            });
            far.try_send(Packet {
                pcm: render,
                delay: 20,
            })
            .unwrap();
            tx.try_send(Packet {
                pcm: samples,
                delay: 10,
            })
            .unwrap();
            n += 1;
            false
        })?;
        let pcm: Vec<_> = rx.try_iter().flat_map(|(samples, ..)| samples).collect();
        let count = |from: usize, to: usize| {
            pcm[from * 160..to * 160]
                .as_chunks::<800>()
                .0
                .iter()
                .filter(|x| x.iter().map(|v| v * v).sum::<f32>() > 800. * 0.008f32.powi(2))
                .count()
        };
        let counts = [
            count(0, 220),
            count(230, 300),
            count(316, 395),
            count(420, 480),
        ];
        println!("50ms active windows [echo, near, tail, resumed]: {counts:?}");
        assert_eq!(counts[0], 0, "speaker reached Live");
        assert_eq!(counts[2], 0, "echo tail reached Live");
        assert!(counts[1] >= 5 && counts[3] >= 5, "near speech suppressed");
        Ok(())
    }
    #[test]
    fn playback_during_reference_gap_only_forwards_silent_heartbeats() -> Result<()> {
        let (events, mut ui) = tokio::sync::mpsc::channel(8);
        let ctrl = Control::new(events, true);
        ctrl.speaker_online.store(true, Ordering::Release);
        ctrl.player.lock().unwrap().begin();
        let (far, reference) = mpsc::sync_channel(60);
        let (tx, mic) = mpsc::sync_channel(60);
        let (output, rx) = mpsc::sync_channel(32);
        let mut step = 0;
        capture_session(&ctrl, &reference, &output, &mic, 0, || {
            step += 1;
            if step == 21 {
                return true;
            }
            tx.try_send(Packet {
                pcm: [0.25; 480],
                delay: 0,
            })
            .unwrap();
            if step > 2 {
                far.try_send(Packet {
                    pcm: [0.25; 480],
                    delay: 0,
                })
                .unwrap();
            }
            false
        })?;
        let frames: Vec<_> = rx.try_iter().collect();
        assert!(frames.len() >= 5 && frames[0].3);
        assert!(frames.iter().all(|(pcm, ..)| pcm.iter().all(|v| *v == 0.)));
        assert!(!ctrl.duplex() && ui.try_recv().is_err());
        Ok(())
    }
    #[test]
    fn delayed_reference_device_overflow_and_slow_recognizer_keep_aec() -> Result<()> {
        let (events, mut ui) = tokio::sync::mpsc::channel(8);
        let ctrl = Control::new(events, true);
        let (far, reference) = mpsc::sync_channel(60);
        let (tx, mic) = mpsc::sync_channel(60);
        let (output, rx) = mpsc::sync_channel(1);
        let mut step = 0;
        let packet = || Packet {
            pcm: [0.; 480],
            delay: 0,
        };
        capture_session(&ctrl, &reference, &output, &mic, 0, || {
            step += 1;
            if step == 25 {
                assert!(ctrl.duplex());
                ctrl.lost.store(true, Ordering::Release);
            }
            if step == 50 {
                assert!(ctrl.duplex());
                rx.try_recv().unwrap();
            }
            if step == 60 {
                return true;
            }
            tx.try_send(packet()).unwrap();
            if step != 1 {
                far.try_send(packet()).unwrap();
            }
            false
        })?;
        assert!(rx.try_recv().unwrap().3, "积压后首帧必须重置识别");
        assert!(ctrl.duplex() && ui.try_recv().is_err());
        Ok(())
    }
    #[test]
    fn device_rates_preserve_duration_and_reference_clock() {
        for rate in [
            8_000, 16_000, 22_050, 24_000, 32_000, 44_100, 48_000, 88_200, 96_000, 192_000,
        ] {
            let range = cpal::SupportedStreamConfigRange::new(
                2,
                cpal::SampleRate(rate),
                cpal::SampleRate(rate),
                cpal::SupportedBufferSize::Unknown,
                SampleFormat::F32,
            );
            assert_eq!(
                fallback_config([range].into_iter())
                    .unwrap()
                    .sample_rate()
                    .0,
                rate
            );
            let mut output = DeviceClock::new(rate);
            let mut reference = DeviceClock::new(rate);
            let mut consumed = 0;
            let mut samples = Vec::new();
            for _ in 0..rate {
                let value = output.pull(|| {
                    let v =
                        (std::f32::consts::TAU * 440. * consumed as f32 / MIX_RATE as f32).sin();
                    consumed += 1;
                    v
                });
                reference.push(value, |sample| samples.push(sample));
            }
            assert_eq!(consumed, MIX_RATE);
            assert_eq!(samples.len(), 48_000);
            let crossings = samples
                .windows(2)
                .filter(|s| s[0] <= 0. && s[1] > 0.)
                .count();
            assert!(crossings.abs_diff(440) <= 1, "{rate} Hz: {crossings}");
            assert!(samples.iter().all(|v| v.abs() <= 1.));
        }
    }

    #[test]
    fn output_failure_keeps_call_and_retry_does_not_replay_old_pcm() {
        let (events, mut ui) = tokio::sync::mpsc::channel(16);
        let ctrl = Arc::new(Control::new(events, true));
        let (far, _reference) = mpsc::sync_channel(60);
        let (opened, attempts) = mpsc::channel();
        let worker = ctrl.clone();
        let handle = thread::spawn(move || {
            let mut first = true;
            monitor_output(&worker, far, |frames| {
                if std::mem::take(&mut first) {
                    bail!("模拟无输出设备");
                }
                frames.output_tick.store(true, Ordering::Release);
                opened.send(frames.failed.clone()).unwrap();
                Ok(frames)
            });
        });
        let mut wait = || {
            let deadline = Instant::now() + Duration::from_secs(3);
            loop {
                if let Ok(event) = ui.try_recv() {
                    return event;
                }
                assert!(Instant::now() < deadline);
                thread::sleep(Duration::from_millis(10));
            }
        };
        assert_eq!(wait()["kind"], "ready");
        assert_eq!(wait()["kind"], "notice");
        assert!(ctrl.running() && !ctrl.can_play() && !ctrl.aec.load(Ordering::Acquire));
        ctrl.retry_output.store(true, Ordering::Release);
        let failed = attempts.recv_timeout(Duration::from_secs(3)).unwrap();
        assert_eq!(wait()["kind"], "notice");
        assert!(ctrl.can_play());
        let turn = ctrl.player.lock().unwrap().begin();
        assert!(ctrl.enqueue(turn, &[0.5; 480]));
        failed.store(true, Ordering::Release);
        assert_eq!(wait()["kind"], "notice");
        assert!(ctrl.running() && !ctrl.can_play());
        assert!(!ctrl.player.lock().unwrap().busy());
        assert!(!ctrl.enqueue(turn, &[0.5]));
        ctrl.stop.store(true, Ordering::Release);
        handle.join().unwrap();
    }

    #[test]
    fn missing_input_then_switch_disconnect_and_recover_without_stopping_playback() {
        let (events, mut ui) = tokio::sync::mpsc::channel(16);
        let ctrl = Arc::new(Control::new(events, false));
        let (_far, reference) = mpsc::sync_channel(60);
        let (output, audio) = mpsc::sync_channel(64);
        let (opened, attempts) = mpsc::channel();
        let worker = ctrl.clone();
        let handle = thread::spawn(move || {
            monitor_input(
                &worker,
                &reference,
                &output,
                |name, frames| {
                    opened
                        .send((name.to_owned(), frames.failed.clone()))
                        .unwrap();
                    if name.is_empty() {
                        bail!("模拟无默认输入设备");
                    }
                    for _ in 0..6 {
                        frames
                            .tx
                            .try_send(Packet {
                                pcm: [0.1; 480],
                                delay: 0,
                            })
                            .unwrap();
                    }
                    Ok((frames, Some(name.to_owned())))
                },
                || None,
            );
        });
        let wait = Duration::from_secs(3);
        assert_eq!(attempts.recv_timeout(wait).unwrap().0, "");
        assert!(ctrl.running() && !ctrl.input_online.load(Ordering::Acquire));
        let turn = ctrl.player.lock().unwrap().begin();
        assert!(ctrl.enqueue(turn, &[0.1, 0.2, 0.3]));
        assert_eq!(ctrl.player.lock().unwrap().next(), Some(0.1));
        {
            let mut device = ctrl.input_device.lock().unwrap();
            *device = "USB".into();
            ctrl.invalidate_input();
        }
        let (name, failed) = attempts.recv_timeout(wait).unwrap();
        assert_eq!(name, "USB");
        let (_, _, first, _) = audio.recv_timeout(wait).unwrap();
        assert!(ctrl.accepts_input(first));
        failed.store(true, Ordering::Release);
        let (name, _) = attempts.recv_timeout(wait).unwrap();
        assert_eq!(name, "USB");
        let mut revision = first;
        while revision == first {
            revision = audio.recv_timeout(wait).unwrap().2;
        }
        assert!(!ctrl.accepts_input(first));
        assert!(ctrl.accepts_input(revision));
        assert_eq!(ctrl.player.lock().unwrap().next(), Some(0.2));
        assert!(ctrl.running() && ui.try_recv().is_err());
        ctrl.stop.store(true, Ordering::Release);
        handle.join().unwrap();
    }
}
