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
        atomic::Ordering,
        mpsc::{self, SyncSender, TrySendError},
    },
    time::{Duration, Instant},
};

pub type Block = [f32; 480];
struct Packet {
    pcm: Block,
    delay: i32,
}
struct Framer {
    pcm: Block,
    filled: usize,
    tx: SyncSender<Packet>,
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
    let ctrl = frames.ctrl.clone();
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
                frames.push(v, delay);
            }
        },
        move |_| ctrl.fail("麦克风设备断开"),
        None,
    )?)
}
fn playback<T: SizedSample + FromSample<f32>>(
    device: &Device,
    cfg: &StreamConfig,
    mut frames: Framer,
) -> Result<Stream> {
    let channels = cfg.channels as usize;
    let ctrl = frames.ctrl.clone();
    Ok(device.build_output_stream(
        cfg,
        move |samples: &mut [T], info| {
            let ts = info.timestamp();
            let delay = ts
                .playback
                .duration_since(&ts.callback)
                .unwrap_or_default()
                .as_millis()
                .min(500) as i32;
            let player = frames.ctrl.player.clone();
            let mut q = player.try_lock().ok();
            let mut played = false;
            let mut peak = 0f32;
            for frame in samples.chunks_exact_mut(channels) {
                let v = q.as_mut().and_then(|p| p.next()).unwrap_or_default();
                played |= v != 0.;
                peak = peak.max(v.abs());
                frame.fill(T::from_sample(v));
                frames.push(v, delay);
            }
            frames
                .ctrl
                .output_level
                .fetch_max((peak * 1000.) as u32, Ordering::Relaxed);
            if played && let Some(p) = q.as_mut() {
                p.tail = Instant::now() + Duration::from_millis(delay as u64 + 600)
            }
        },
        move |_| ctrl.fail("扬声器设备断开"),
        None,
    )?)
}
fn stream(device: Device, input: bool, frames: Framer) -> Result<Stream> {
    let ranges: Vec<_> = if input {
        device.supported_input_configs()?.collect()
    } else {
        device.supported_output_configs()?.collect()
    };
    let cfg = ranges
        .into_iter()
        .filter(|c| {
            c.min_sample_rate().0 <= 48000
                && c.max_sample_rate().0 >= 48000
                && matches!(
                    c.sample_format(),
                    SampleFormat::F32 | SampleFormat::I16 | SampleFormat::U16
                )
        })
        .min_by_key(|c| (c.channels(), c.sample_format() != SampleFormat::F32))
        .context("设备不支持 48kHz 音频，请调整系统音频设置")?
        .with_sample_rate(cpal::SampleRate(48000));
    let config = cfg.config();
    match (input, cfg.sample_format()) {
        (true, SampleFormat::F32) => capture::<f32>(&device, &config, frames),
        (true, SampleFormat::I16) => capture::<i16>(&device, &config, frames),
        (true, SampleFormat::U16) => capture::<u16>(&device, &config, frames),
        (false, SampleFormat::F32) => playback::<f32>(&device, &config, frames),
        (false, SampleFormat::I16) => playback::<i16>(&device, &config, frames),
        (false, SampleFormat::U16) => playback::<u16>(&device, &config, frames),
        _ => bail!("音频格式不支持"),
    }
}

pub struct Echo {
    pipeline: linear::LinearPipeline,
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
            pipeline: linear::builder(fmt, fmt)
                .enable_gain_controller2(false)
                .enable_noise_suppression(false)
                .build()?,
            tail: 0,
            warmup: 0,
            started: false,
            power: 0.,
            delay: -1,
        })
    }
    pub fn process(&mut self, render: &Block, mic: &Block, delay: i32) -> Result<Block> {
        let delay = delay.clamp(0, 500);
        if self.delay.abs_diff(delay) > 5 || self.delay < 0 {
            self.pipeline.set_delay_ms(delay)?;
            self.delay = delay;
        }
        self.pipeline.handle_render_frame(render)?;
        let mut out = [0.; 480];
        self.pipeline.process_capture_frame(mic, &mut out)?;
        if render.iter().any(|v| *v != 0.) {
            self.tail = 30 + delay / 10;
            if !self.started {
                self.started = true;
                self.warmup = 30;
            }
        }
        if self.tail > 0 {
            self.tail -= 1;
            let power = |x: &Block| x.iter().map(|v| v * v).sum::<f32>() / 480.;
            self.power = power(mic).max(self.power * 0.9);
            if power(&out) < (self.power * 0.055).max(1e-6) {
                out.fill(0.)
            }
        }
        if self.warmup > 0 {
            out.fill(0.);
            self.warmup -= 1
        }
        Ok(out)
    }
}

pub fn run(ctrl: Arc<Control>, output: SyncSender<([f32; 512], Instant)>) -> Result<()> {
    let host = cpal::default_host();
    let (tx, mic) = mpsc::sync_channel(60);
    let (far, reference) = mpsc::sync_channel(60);
    let frames = |tx| Framer {
        tx,
        pcm: [0.; 480],
        filled: 0,
        ctrl: ctrl.clone(),
    };
    let speaker = stream(
        host.default_output_device().context("没有扬声器")?,
        false,
        frames(far),
    )?;
    let input = stream(
        host.default_input_device().context("没有麦克风")?,
        true,
        frames(tx),
    )?;
    let mut echo = if ctrl.aec.load(Ordering::Acquire) {
        Some(Echo::new()?)
    } else {
        None
    };
    let resample =
        sherpa_onnx::LinearResampler::create(48000, 16000).context("音频重采样初始化失败")?;
    let mut pending = VecDeque::new();
    speaker.play()?;
    input.play()?;
    ctrl.emit(serde_json::json!({"kind":"ready"}));
    while ctrl.running() {
        let m = match mic.recv_timeout(Duration::from_millis(200)) {
            Ok(m) => m,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => break,
        };
        let at = Instant::now() - Duration::from_millis(m.delay.max(10) as u64);
        if !ctrl.aec.load(Ordering::Acquire) {
            echo = None;
        }
        let r = if echo.is_some() {
            reference.recv_timeout(Duration::from_millis(40)).ok()
        } else {
            while reference.try_recv().is_ok() {}
            None
        };
        if ctrl.lost.swap(false, Ordering::AcqRel) {
            pending.clear();
            ctrl.reset.store(true, Ordering::Release);
            if echo.take().is_some() {
                ctrl.aec.store(false, Ordering::Release);
                ctrl.notice("音频失步，已退回半双工");
            }
        }
        let block = match (&mut echo, r) {
            (Some(e), Some(r)) => e.process(&r.pcm, &m.pcm, r.delay + m.delay)?,
            (Some(_), None) => {
                ctrl.lost.store(true, Ordering::Release);
                continue;
            }
            _ => m.pcm,
        };
        let peak = block.iter().fold(0f32, |a, v| a.max(v.abs()));
        ctrl.input_level
            .fetch_max((peak * 1000.) as u32, Ordering::Relaxed);
        pending.extend(resample.resample(&block, false));
        while pending.len() >= 512 {
            let mut frame = [0.; 512];
            for v in &mut frame {
                *v = pending.pop_front().unwrap();
            }
            match output.try_send((frame, at)) {
                Ok(()) => {}
                Err(TrySendError::Full(_)) => ctrl.lost.store(true, Ordering::Release),
                Err(TrySendError::Disconnected(_)) => return Ok(()),
            }
        }
    }
    Ok(())
}
