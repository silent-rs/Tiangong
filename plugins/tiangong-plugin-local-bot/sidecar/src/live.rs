//! On-device full duplex. The call thread owns Metal and the decoder; no private
//! Core state or tools are exposed to the speech model.
use super::*;
use tensa_llada3_live::{
    DUPLEX_CHUNK_SAMPLES as CHUNK, DuplexState, DuplexTurnEvent as Event, FullDuplexConfig,
    FullDuplexSession, Llada3Error, Llada3LiveBundle, WeightPrecision,
};
use tensa_metal::MetalContext;

const PROMPT: &str = "你是天工·中枢，实时全双工语音助手。自然简短地回答，边说边听，区分附和与打断，被打断时停下来听。不要声称已执行未完成的操作。";

// Adaptive 50 ms gate, retaining two trailing chunks. Digital silence lets the
// decoder finish speaking while the mic is muted, then stop doing GPU work.
struct Capture {
    samples: VecDeque<f32>,
    floor: f32,
    hangover: u8,
}
impl Default for Capture {
    fn default() -> Self {
        Self {
            samples: VecDeque::with_capacity(CHUNK + 512),
            floor: 0.0025,
            hangover: 0,
        }
    }
}
fn rms(x: &[f32]) -> f32 {
    (x.iter().map(|s| s * s).sum::<f32>() / x.len() as f32).sqrt()
}
impl Capture {
    fn push(&mut self, input: &[f32]) -> Option<Vec<f32>> {
        self.samples.extend(input);
        if self.samples.len() < CHUNK {
            return None;
        }
        let mut pcm: Vec<_> = self.samples.drain(..CHUNK).collect();
        if pcm
            .as_chunks::<800>()
            .0
            .iter()
            .any(|x| rms(x) >= (self.floor * 3.).clamp(0.008, 0.035))
        {
            self.hangover = 2;
        } else {
            self.floor = (0.92 * self.floor + 0.08 * rms(&pcm)).clamp(0.0005, 0.012);
            if self.hangover > 0 {
                self.hangover -= 1;
            } else {
                pcm.fill(0.);
            }
        }
        Some(pcm)
    }
    fn frame(
        &mut self,
        c: &Control,
        (samples, _, rev, gap): audio::InputFrame,
    ) -> Option<Vec<f32>> {
        if c.reset.swap(false, Ordering::AcqRel) || gap || !c.accepts_input(rev) {
            *self = Self::default();
            return None;
        }
        let mute = c.mic_muted.load(Ordering::Acquire)
            || (!c.duplex() && {
                let p = c.player.lock().unwrap();
                p.busy() || Instant::now() < p.tail
            });
        c.activity
            .store(u32::from(!mute && rms(&samples) > 0.008), Ordering::Release);
        let chunk = self.push(if mute { &[0.; 512] } else { &samples })?;
        (c.running() && c.accepts_input(rev) && !c.reset.load(Ordering::Acquire)).then_some(chunk)
    }
}

#[derive(Default)]
struct Output {
    epoch: u64,
    previous: Option<f32>,
    row: Option<(Arc<Lock<transcript::Timeline>>, transcript::Line)>,
    // Text can precede playback. On interruption retain only deltas whose
    // associated PCM has started playing; this is chunk, not word alignment.
    marks: Vec<(u64, usize)>,
    text: String,
    recent: VecDeque<String>,
    tokens: usize,
    emitted: bool,
    skip_audio: bool,
}
impl Output {
    fn interrupt(&mut self, c: &Control) {
        if !self.marks.is_empty() {
            let played = c.player.lock().unwrap().played;
            let end = self
                .marks
                .iter()
                .rev()
                .find(|(sample, _)| *sample < played)
                .map_or(0, |(_, len)| *len);
            self.text.truncate(end);
        }
        if let Some((_, row)) = &mut self.row {
            row.interrupted = true;
        }
        self.finish();
    }
    fn finish(&mut self) {
        self.skip_audio = false;
        self.marks.clear();
        if let Some((history, mut row)) = self.row.take() {
            row.text = self.text.clone();
            history.lock().unwrap().publish(row, true);
        }
        if !self.text.is_empty() {
            self.recent.push_back(std::mem::take(&mut self.text));
            while self.recent.len() > 4 || self.recent.iter().map(String::len).sum::<usize>() > 4096
            {
                self.recent.pop_front();
            }
        }
    }
    fn event(&mut self, c: &Control, ev: Event) -> Result<()> {
        if !c.running() {
            return Ok(());
        }
        match ev {
            Event::AudioFrame {
                utterance_epoch,
                pcm_24k,
                ..
            } => {
                self.emitted = true;
                if utterance_epoch < self.epoch || !c.can_play() {
                    self.previous = None;
                    return Ok(());
                }
                if self.epoch != utterance_epoch {
                    self.previous = None;
                    self.epoch = utterance_epoch;
                    self.skip_audio = false;
                }
                if self.skip_audio {
                    return Ok(());
                }
                let mut pcm = Vec::with_capacity(pcm_24k.len() * 2);
                for x in pcm_24k {
                    ensure!(x.is_finite(), "Live 音频数值无效");
                    let x = x.clamp(-1., 1.);
                    pcm.extend([(self.previous.unwrap_or(x) + x) * 0.5, x]);
                    self.previous = Some(x);
                }
                let mut player = c.player.lock().unwrap();
                if c.can_play() && c.running() && !pcm.is_empty() {
                    // Bound latency without making a stalled speaker fatal to the call.
                    if player.pcm.len() + pcm.len() > 48000 * 6 {
                        player.cancel();
                        drop(player);
                        self.skip_audio = true;
                        self.previous = None;
                        if let Some((_, row)) = &mut self.row {
                            row.interrupted = true;
                        }
                        c.notice("播放积压，已停止本轮播报，通话和文字记录继续");
                        return Ok(());
                    }
                    if player.pcm.is_empty() {
                        player.last_progress = Some(Instant::now());
                    }
                    if !self.text.is_empty()
                        && self
                            .marks
                            .last()
                            .is_none_or(|(_, len)| *len != self.text.len())
                    {
                        self.marks
                            .push((player.played + player.pcm.len() as u64, self.text.len()));
                    }
                    player.pcm.extend(pcm);
                }
            }
            Event::BargeInCancelled { new_epoch, .. } if new_epoch > self.epoch => {
                self.epoch = new_epoch;
                self.previous = None;
                self.interrupt(c);
                c.player.lock().unwrap().cancel();
            }
            Event::StateChanged {
                to: DuplexState::Silence,
                ..
            } => self.finish(),
            Event::StateChanged {
                to: DuplexState::Listen,
                ..
            } => self.interrupt(c),
            Event::TextDelta {
                thinker_token_ids,
                spoken_text,
                ..
            } => {
                self.tokens += thinker_token_ids.len();
                if !spoken_text.is_empty() {
                    if self.text.len() + spoken_text.len() > 4096 {
                        self.finish();
                    }
                    if self.row.is_none() {
                        self.row = Some((
                            c.timeline.clone(),
                            transcript::Line::new(&c.call_id, "bot", tiangong_types::now_text()),
                        ));
                    }
                    self.text.push_str(&spoken_text);
                    if let Some((history, row)) = &mut self.row {
                        row.text.clone_from(&self.text);
                        history.lock().unwrap().publish(row.clone(), false);
                        // Timeline is authoritative. Panel previews are expendable;
                        // keep room for device/control events even during a burst.
                        if c.events.capacity() > c.events.max_capacity() / 2 {
                            let _ = c.events.try_send(json!({"kind":"live_text","id":row.id,"at":row.at,"call_id":c.call_id,"text":self.text}));
                        }
                    }
                }
            }
            _ => (),
        }
        Ok(())
    }
}

struct LiveRuntime {
    bundle: Llada3LiveBundle<MetalContext>,
    session: FullDuplexSession<MetalContext>,
    output: Output,
    zeros: usize,
    stalled: usize,
    quiet: usize,
}
impl LiveRuntime {
    fn session(
        bundle: &Llada3LiveBundle<MetalContext>,
        out: &mut Output,
    ) -> Result<FullDuplexSession<MetalContext>> {
        out.finish();
        let mut prompt = PROMPT.to_owned();
        if !out.recent.is_empty() {
            prompt.push_str("\n以下是本次通话中助手最近说过的话，仅作上下文：");
            for line in &out.recent {
                prompt.push('\n');
                prompt.push_str(line);
            }
        }
        out.tokens = bundle.encode_thinker_text(&prompt)?.len();
        out.epoch = 0;
        out.previous = None;
        let mut config = FullDuplexConfig::default();
        config.max_thinker_seq = 32768;
        config.system_prompt = Some(prompt);
        Ok(bundle.create_session(config)?)
    }
    fn load(root: &Path, c: &Control) -> Result<Self> {
        if !resources::ready(root, resources::LIVE) {
            c.fail_live("model");
            bail!("请先准备 Live 模型");
        }
        let dir = root.join("models").join(resources::LIVE);
        let dev = Arc::new(MetalContext::new().inspect_err(|_| c.fail_live("metal"))?);
        let bundle = Llada3LiveBundle::load_from_dir(dev, &dir, WeightPrecision::MixedQ4Q8)
            .inspect_err(|_| c.fail_live("model"))?;
        ensure!(c.running(), "通话已取消");
        let mut output = Output::default();
        let session =
            Self::session(&bundle, &mut output).inspect_err(|_| c.fail_live("session"))?;
        Ok(Self {
            bundle,
            session,
            output,
            quiet: 0,
            zeros: 0,
            stalled: 0,
        })
    }
    fn rollover(&mut self) -> Result<()> {
        self.session = Self::session(&self.bundle, &mut self.output)?;
        self.quiet = 0;
        self.zeros = 0;
        self.stalled = 0;
        Ok(())
    }
    fn step(&mut self, c: &Control, pcm: &[f32]) -> Result<()> {
        let zero = pcm.iter().all(|&x| x == 0.);
        if zero && self.zeros >= 8 {
            return Ok(());
        }
        for retry in [false, true] {
            let out = &mut self.output;
            let before = out.tokens;
            out.emitted = false;
            let mut status = Ok(());
            let mut spoke = false;
            let result = self.session.step_audio_chunk_400ms_stream(pcm, |ev| {
                spoke |= matches!(&ev, Event::TextDelta {spoken_text,..} if !spoken_text.trim().is_empty());
                if status.is_ok() {
                    status = out.event(c, ev);
                }
            });
            status?;
            if matches!(result, Err(Llada3Error::ContextExhausted { .. }))
                && !retry
                && !out.emitted
                && out.tokens == before
            {
                self.rollover()?;
                continue;
            }
            result?;
            // Framing, five audio tokens, state, im_end and optional text boundary.
            out.tokens += 18 + usize::from(out.tokens > before);
            let drained = !out.emitted
                && !matches!(
                    self.session.state(),
                    DuplexState::Response | DuplexState::Backchannel
                );
            // Talker 可能在最后一个字后仍无限吐帧，导致依赖 drained 的休眠永不触发。
            // 给正常尾音 4 秒，超时只重建语音会话，等新的麦克风输入再唤醒。
            if zero && !drained && !spoke {
                self.stalled += 1;
                if self.stalled >= 10 {
                    self.rollover()?;
                    self.zeros = 8;
                    return Ok(());
                }
            } else {
                self.stalled = 0;
            }
            self.zeros = if zero && drained { self.zeros + 1 } else { 0 };
            self.quiet = if drained && rms(pcm) < 0.006 {
                self.quiet + 1
            } else {
                0
            };
            if out.tokens >= 6500 && self.quiet >= 4 && c.running() {
                self.rollover()?;
            }
            break;
        }
        Ok(())
    }
}

pub(super) fn run(c: Arc<Control>, root: &Path) -> Result<()> {
    // A cancelled load may outlive the two-second UI join deadline. Never
    // allocate two sets of GPU weights when the user immediately redials.
    static DEVICE: Lock<()> = Lock::new(());
    let Some(_lease) = acquire_device(&DEVICE, &c)? else {
        return Ok(());
    };
    run_locked(c, root)
}
fn acquire_device<'a>(
    device: &'a Lock<()>,
    c: &Control,
) -> Result<Option<std::sync::MutexGuard<'a, ()>>> {
    let started = Instant::now();
    while c.running() {
        match device.try_lock() {
            Ok(guard) => return Ok(Some(guard)),
            Err(std::sync::TryLockError::WouldBlock)
                if started.elapsed() < Duration::from_secs(15) =>
            {
                thread::sleep(Duration::from_millis(50));
            }
            Err(_) => {
                c.fail_live("busy");
                bail!("上次 Live 正在释放，请稍后重试");
            }
        }
    }
    Ok(None)
}
fn run_locked(c: Arc<Control>, root: &Path) -> Result<()> {
    let (tx, rx) = mpsc::sync_channel(32);
    // The capture thread, not the Metal decoder, timestamps and fans out PCM.
    // No Control reference is retained by the recognizer: dropping the last
    // call handle closes its channel and finalizes the last utterance.
    let (record, frames) = mpsc::sync_channel(512);
    let history = c.timeline.clone();
    let call = c.call_id.clone();
    let path = root.to_owned();
    thread::Builder::new()
        .name("local-bot-live-asr".into())
        .spawn(move || {
            if transcript::transcribe(&path, &call, &history, frames).is_err() {
                history.lock().unwrap().warning =
                    Some("本机转写失败，部分发言未记录，请检查语音识别资源");
            }
        })?;
    let mut engine = LiveRuntime::load(root, &c)?;
    if !c.running() {
        return Ok(());
    }
    c.record
        .set(record)
        .map_err(|_| anyhow::anyhow!("转写已启动"))?;
    thread::scope(|scope| {
        let ctrl = c.clone();
        scope.spawn(move || audio::run(ctrl, tx, true));
        let mut capture = Capture::default();
        while c.running() {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok(packet) => {
                    if let Some(chunk) = capture.frame(&c, packet)
                        && let Err(e) = engine.step(&c, &chunk)
                    {
                        c.fail_live(match e.downcast_ref::<Llada3Error>() {
                            Some(Llada3Error::ContextExhausted { .. }) => "context",
                            Some(Llada3Error::Backend(_)) => "metal_runtime",
                            _ => "inference",
                        });
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => {
                    if c.running() {
                        c.fail_live("input");
                    }
                    break;
                }
            }
        }
        engine.output.interrupt(&c);
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> (Control, tokio::sync::mpsc::Receiver<Value>) {
        let (tx, rx) = tokio::sync::mpsc::channel(64);
        let mut c = Control::new(tx, true);
        c.live = true;
        c.input_online.store(true, Ordering::Release);
        c.speaker_online.store(true, Ordering::Release);
        (c, rx)
    }
    #[test]
    fn gate_mute_and_device_switch_discard_partial_input() {
        let (c, _rx) = fixture();
        let mut cap = Capture::default();
        for _ in 0..12 {
            assert!(
                cap.frame(&c, ([0.1; 512], Instant::now(), 0, false))
                    .is_none()
            );
        }
        c.mic_muted.store(true, Ordering::Release);
        c.reset.store(true, Ordering::Release);
        for _ in 0..13 {
            assert!(
                cap.frame(&c, ([0.1; 512], Instant::now(), 0, false))
                    .is_none()
            );
        }
        let muted = cap
            .frame(&c, ([0.1; 512], Instant::now(), 0, false))
            .unwrap();
        assert_eq!(muted, vec![0.; CHUNK]);
        c.invalidate_input();
        assert!(
            cap.frame(&c, ([0.1; 512], Instant::now(), 0, false))
                .is_none()
        );
        assert!(cap.samples.is_empty());
        assert_eq!(cap.push(&[0.001; CHUNK]).unwrap(), vec![0.; CHUNK]);
    }
    #[test]
    fn interruption_commits_only_started_audio_once() -> Result<()> {
        let (c, _rx) = fixture();
        let mut out = Output::default();
        for (index, text) in ["已经播出", "还在队列"].into_iter().enumerate() {
            out.event(
                &c,
                Event::TextDelta {
                    thinker_token_ids: vec![1],
                    talker_token_ids: vec![],
                    spoken_text: text.into(),
                },
            )?;
            out.event(
                &c,
                Event::AudioFrame {
                    utterance_epoch: 1,
                    frame_index: index,
                    pcm_24k: vec![0.1; 512],
                },
            )?;
        }
        assert!(c.player.lock().unwrap().next().is_some());
        out.event(
            &c,
            Event::StateChanged {
                from: DuplexState::Response,
                to: DuplexState::Listen,
            },
        )?;
        out.event(
            &c,
            Event::BargeInCancelled {
                cancelled_epoch: 1,
                new_epoch: 2,
            },
        )?;
        out.interrupt(&c);
        let history = c.timeline.lock().unwrap();
        assert_eq!(history.pending.len(), 1);
        assert_eq!(history.pending[0].text, "已经播出");
        assert!(history.pending[0].interrupted);
        let changes = history.changes(0);
        assert_eq!(changes["rows"].as_array().unwrap().len(), 1);
        assert_eq!(changes["rows"][0]["id"], history.pending[0].id);
        Ok(())
    }
    #[test]
    fn redial_waits_for_previous_device_and_respects_cancel() {
        let device = Lock::new(());
        let (c, _rx) = fixture();
        thread::scope(|s| {
            let held = device.lock().unwrap();
            let waiter = s.spawn(|| acquire_device(&device, &c).unwrap().is_some());
            thread::sleep(Duration::from_millis(70));
            assert!(!waiter.is_finished());
            drop(held);
            assert!(waiter.join().unwrap());
            let _held = device.lock().unwrap();
            let waiter = s.spawn(|| acquire_device(&device, &c).unwrap().is_none());
            c.stop.store(true, Ordering::Release);
            assert!(waiter.join().unwrap());
        });
        assert!(c.live_failure.get().is_none());
    }
    #[test]
    fn live_playback_backlog_does_not_hang_up() -> Result<()> {
        let (c, mut rx) = fixture();
        let mut out = Output::default();
        let frame = |utterance_epoch| Event::AudioFrame {
            utterance_epoch,
            frame_index: 0,
            pcm_24k: vec![0.2; 240],
        };
        c.player.lock().unwrap().pcm.resize(48000 * 6, 0.1);
        out.event(&c, frame(1))?;
        out.event(&c, frame(1))?;
        assert!(c.running() && !c.player.lock().unwrap().busy());
        assert_eq!(rx.try_recv().unwrap()["kind"], "notice");
        assert!(rx.try_recv().is_err());
        out.event(
            &c,
            Event::StateChanged {
                from: DuplexState::Response,
                to: DuplexState::Silence,
            },
        )?;
        out.event(&c, frame(1))?;
        assert_eq!(c.player.lock().unwrap().pcm.len(), 480);
        Ok(())
    }
    #[test]
    fn live_caption_burst_reserves_control_capacity() -> Result<()> {
        let (c, mut rx) = fixture();
        let mut out = Output::default();
        for _ in 0..100 {
            out.event(
                &c,
                Event::TextDelta {
                    thinker_token_ids: vec![1],
                    talker_token_ids: vec![],
                    spoken_text: "字".into(),
                },
            )?;
        }
        c.notice("控制消息");
        assert!(c.running());
        assert_eq!(out.text.chars().count(), 100);
        assert!(std::iter::from_fn(|| rx.try_recv().ok()).any(|ev| ev["kind"] == "notice"));
        Ok(())
    }
    #[test]
    fn native_interrupt_and_delegation_do_not_start_or_cancel_core() -> Result<()> {
        let (c, mut rx) = fixture();
        let mut out = Output::default();
        let frame = |utterance_epoch| Event::AudioFrame {
            utterance_epoch,
            frame_index: 0,
            pcm_24k: vec![0.25],
        };
        out.event(&c, frame(1))?;
        assert_eq!(c.player.lock().unwrap().pcm, vec![0.25; 2]);
        out.event(
            &c,
            Event::BargeInCancelled {
                cancelled_epoch: 1,
                new_epoch: 2,
            },
        )?;
        out.event(&c, frame(1))?;
        assert!(!c.player.lock().unwrap().busy());
        out.event(
            &c,
            Event::DelegationCall {
                payload: "写一篇文章".into(),
            },
        )?;
        assert!(rx.try_recv().is_err());
        Ok(())
    }
    #[test]
    #[ignore = "requires ModelScope checkpoint, Apple Silicon and LIVE_TEST_WAV (16 kHz mono PCM16)"]
    fn native_checkpoint_replay() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let start = Instant::now();
        resources::import_live_fixture(dir.path())?;
        println!("verified local pack: {:?}", start.elapsed());
        let (mut c, mut rx) = fixture();
        let start = Instant::now();
        let mut engine = LiveRuntime::load(dir.path(), &c)?;
        println!(
            "native Metal load: {:?}, weights: {}",
            start.elapsed(),
            engine.bundle.memory_bytes()
        );
        let mut wav = hound::WavReader::open(std::env::var("LIVE_TEST_WAV")?)?;
        assert_eq!((wav.spec().sample_rate, wav.spec().channels), (16000, 1));
        let mut data = wav
            .samples::<i16>()
            .map(|s| s.unwrap() as f32 / 32768.)
            .collect::<Vec<_>>();
        data.resize(data.len() + CHUNK * 55, 0.);
        let mut capture = Capture::default();
        let mut playback = Vec::new();
        let mut captions = 0;
        let mut cycles = Vec::new();
        let asr = std::env::var_os("LOCAL_BOT_TEST_VOICE").map(|root| {
            let (tx, frames) = mpsc::sync_channel(2048);
            c.record.set(tx).unwrap();
            let history = c.timeline.clone();
            let call = c.call_id.clone();
            thread::spawn(move || transcript::transcribe(Path::new(&root), &call, &history, frames))
        });
        let mut recorder = c.record.get().map(transcript::Recorder::new);
        for x in data.as_chunks::<512>().0 {
            if let Some(recorder) = &mut recorder {
                recorder.push(&c, *x, Instant::now(), 0);
            }
            if let Some(chunk) = capture.frame(&c, (*x, Instant::now(), 0, false)) {
                let start = Instant::now();
                engine.step(&c, &chunk)?;
                cycles.push(start.elapsed().as_millis());
                playback.extend(c.player.lock().unwrap().pcm.drain(..));
                while let Ok(msg) = rx.try_recv() {
                    if msg["kind"] == "live_text" {
                        captions += 1;
                    }
                }
            }
        }
        let audio = playback.iter().filter(|v| v.abs() > 0.001).count();
        println!(
            "initial output: samples={audio}, captions={captions}, idle={}, state={:?}",
            engine.zeros,
            engine.session.state()
        );
        drop(recorder);
        let mut loopback = Capture::default();
        let chunks: Vec<_> = audio::replay_live_echo(&c, &playback)?
            .into_iter()
            .filter_map(|frame| loopback.frame(&c, frame))
            .collect();
        if let Some(worker) = asr {
            drop(c.record.take());
            worker.join().unwrap()?;
            let history = c.timeline.lock().unwrap();
            let users = history
                .pending
                .iter()
                .filter(|row| row.role == "user")
                .count();
            let replies = history
                .pending
                .iter()
                .filter(|row| row.role == "bot")
                .count();
            println!("joint recording: users={users}, replies={replies}");
            assert_eq!(users, 1, "回声不能记为用户新发言");
            assert!(replies > 0 && replies <= captions);
        }
        let leaks = chunks
            .iter()
            .filter(|chunk| chunk.iter().any(|v| *v != 0.))
            .count();
        println!(
            "speaker loopback: {leaks}/{} non-silent chunks",
            chunks.len()
        );
        assert!(chunks.len() > 2 && leaks == 0);
        for chunk in chunks {
            engine.step(&c, &chunk)?;
        }
        assert!(rx.try_recv().is_err() && !c.player.lock().unwrap().busy());
        assert_eq!(engine.zeros, 8, "静音后应暂停推理");
        let before = engine.output.tokens;
        let next = data
            .as_chunks::<CHUNK>()
            .0
            .iter()
            .find(|x| rms(*x) > 0.008)
            .expect("语音输入");
        engine.step(&c, next)?;
        assert_eq!(engine.zeros, 0);
        assert!(engine.output.tokens > before, "人声应唤醒模型");
        cycles.sort_unstable();
        println!(
            "nonzero samples={audio}, captions={captions}, median step={}ms",
            cycles[cycles.len() / 2]
        );
        assert!(audio > 0 && captions > 0);
        engine.rollover()?;
        assert!(!engine.output.recent.is_empty());
        for _ in 0..12 {
            engine.step(&c, &[0.; CHUNK])?;
        }
        assert_eq!(engine.zeros, 8);
        Ok(())
    }
}
