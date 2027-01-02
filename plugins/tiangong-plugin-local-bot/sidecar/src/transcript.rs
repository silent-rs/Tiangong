//! Live captions are display-only. Only an opted-in private follow-up may read finalized text.
use super::*;
use serde::{Deserialize, Serialize};
use tiangong_types::{Message, MessageRole};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct Line {
    pub id: String,
    pub call_id: String,
    pub at: String,
    pub role: String,
    pub text: String,
    pub interrupted: bool,
}
impl Line {
    pub fn new(call_id: &str, role: &str, at: String) -> Self {
        Self {
            id: scru128::new_string(),
            call_id: call_id.to_owned(),
            role: role.to_owned(),
            at,
            text: String::new(),
            interrupted: false,
        }
    }
    pub fn message(&self) -> Message {
        let mut msg=Message::new(MessageRole::Notice,&self.text).with_render(Some(crate::scene::voice_render(json!({
            "live":true,"call_id":self.call_id,"speaker":self.role,"interrupted":self.interrupted
        }))));
        msg.id = self.id.clone();
        msg.created_at = self.at.clone();
        msg
    }
}

// The worker never waits on the Chat mutex, disk, or a WebView heartbeat. Only
// completed lines go to storage. A reconnect can also recover the current caption.
#[derive(Default)]
pub(crate) struct Timeline {
    pub pending: Vec<Line>,
    recent: VecDeque<(u64, Line)>,
    revision: u64,
    pub warning: Option<&'static str>,
    // Only the latest authorized call, in memory. A new call replaces the grant.
    grant: Option<(String, String, String, String)>,
    finalized: VecDeque<Line>,
}
impl Timeline {
    pub fn begin_call(
        &mut self,
        call_id: &str,
        model: Option<&tiangong_plugin_sidecar::host_model::HostModel>,
    ) {
        self.grant = model.map(|m| {
            (
                call_id.to_owned(),
                m.id.clone(),
                m.provider.clone(),
                m.model_id.clone(),
            )
        });
        self.finalized.clear();
        self.warning = None;
    }
    pub fn followup(&self, model: &tiangong_plugin_sidecar::host_model::HostModel) -> Vec<Value> {
        let Some((_, id, provider, name)) = &self.grant else {
            return vec![];
        };
        if id != &model.id || provider != &model.provider || name != &model.model_id {
            return vec![];
        }
        let mut rows: Vec<_> = self.finalized.iter().collect();
        rows.sort_by_key(|row| &row.at);
        rows.into_iter().map(|row|json!({"speaker":row.role,"text":row.text.chars().take(512).collect::<String>(),"interrupted":row.interrupted})).collect()
    }
    #[cfg(target_os = "macos")]
    pub fn caption(&self, call_id: &str, after: &mut u64) -> Option<String> {
        let (rev, row) = self.recent.back()?;
        if *rev <= *after || row.call_id != call_id {
            return None;
        }
        *after = *rev;
        (row.role == "user").then(|| row.text.clone())
    }
    pub fn publish(&mut self, line: Line, done: bool) {
        if line.text.trim().is_empty()
            && !line.interrupted
            && !(done && self.recent.iter().any(|(_, old)| old.id == line.id))
        {
            return;
        }
        self.revision += 1;
        self.recent.retain(|(_, old)| old.id != line.id);
        self.recent.push_back((self.revision, line.clone()));
        if self.recent.len() > 150 {
            self.recent.pop_front();
        }
        if done && !line.text.trim().is_empty() {
            if self.grant.as_ref().is_some_and(|g| g.0 == line.call_id) {
                self.finalized.retain(|old| old.id != line.id);
                self.finalized.push_back(line.clone());
                if self.finalized.len() > 12 {
                    self.finalized.pop_front();
                }
            }
            self.pending.push(line);
        }
    }
    pub fn changes(&self, after: u64) -> Value {
        let rows = self
            .recent
            .iter()
            .filter(|(rev, _)| *rev > after)
            .map(|(_, row)| row)
            .collect::<Vec<_>>();
        json!({"revision":self.revision,"rows":rows,"warning":self.warning})
    }
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
mod input {
    use super::*;
    pub(crate) struct Frame {
        pub samples: [f32; 512],
        pub at: String,
        pub reset: bool,
    }
    pub(crate) struct Recorder<'a> {
        tx: &'a mpsc::SyncSender<Frame>,
        muted: bool,
        lost: bool,
    }
    impl<'a> Recorder<'a> {
        pub(crate) fn new(tx: &'a mpsc::SyncSender<Frame>) -> Self {
            Self {
                tx,
                muted: false,
                lost: false,
            }
        }
        pub(crate) fn push(
            &mut self,
            c: &Control,
            samples: [f32; 512],
            at: Instant,
            revision: u32,
        ) {
            if !c.running() || !c.accepts_input(revision) {
                return;
            }
            let muted = c.mic_muted.load(Ordering::Acquire)
                || (!c.duplex() && {
                    let p = c.player.lock().unwrap();
                    p.busy() || at < p.tail
                });
            if muted && self.muted && !self.lost {
                return;
            }
            self.muted = muted;
            let reset = muted || self.lost;
            let packet = Frame {
                samples: if reset { [0.; 512] } else { samples },
                at: tiangong_types::now_text(),
                reset,
            };
            self.lost = self.tx.try_send(packet).is_err();
            if self.lost {
                c.timeline.lock().unwrap().warning = Some("本机转写未跟上，部分发言未记录");
            }
        }
    }
    impl Drop for Recorder<'_> {
        fn drop(&mut self) {
            // Device replacement must not splice two different inputs together.
            let _ = self.tx.try_send(Frame {
                samples: [0.; 512],
                at: String::new(),
                reset: true,
            });
        }
    }
    // A separate CPU thread receives the same echo-filtered mic frames as Live.
    // Timestamp at capture, not after the offline decoder finishes.
    pub(crate) fn transcribe(
        root: &Path,
        call_id: &str,
        history: &Lock<Timeline>,
        rx: mpsc::Receiver<Frame>,
    ) -> Result<()> {
        let mut asr = speech::Asr::new(root)?;
        let mut vad = speech::Listener::live(root)?;
        let mut start = None;
        let mut stream = None;
        let publish = |asr: &speech::Asr, audio: &[f32], line: &mut Option<Line>| {
            let Some(mut line) = line.take() else {
                return;
            };
            line.text = asr.text(audio);
            if !discussion::has_words(&line.text) {
                line.text.clear();
            }
            history.lock().unwrap().publish(line, true);
        };
        for frame in rx {
            if frame.reset {
                if vad.active() {
                    publish(&asr, vad.onset_audio(), &mut start);
                }
                start = None;
                stream = None;
                vad.reset();
                continue;
            }
            let d = vad.detect(&frame.samples, false, false)?;
            if d.start {
                start = Some(Line::new(call_id, "user", frame.at));
                stream = Some(asr.live_stream(vad.onset_audio().len()));
            }
            if let Some(audio) = d.audio {
                stream = None;
                publish(&asr, &audio, &mut start);
            } else if let (Some(turn), Some(line)) = (&mut stream, &mut start)
                && let Some(text) = asr.live_preview(turn, vad.onset_audio())
                && discussion::has_words(&text)
                && text != line.text
            {
                line.text = text;
                history.lock().unwrap().publish(line.clone(), false);
            }
        }
        // Hangup may arrive before the normal end-of-speech silence window.
        if vad.active() {
            publish(&asr, vad.onset_audio(), &mut start);
        }
        Ok(())
    }
}
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub(crate) use input::{Frame, Recorder, transcribe};

#[cfg(all(test, target_os = "macos", target_arch = "aarch64"))]
mod tests {
    use super::*;
    #[test]
    fn only_current_authorized_final_lines_are_available_to_bot() -> Result<()> {
        let mut h = Timeline::default();
        let mut model: tiangong_plugin_sidecar::host_model::HostModel = serde_json::from_value(
            json!({"id":"a","name":"local","is_default":true,"provider":"p","model_id":"1"}),
        )?;
        let mut row = Line::new("call", "user", "10:00:01".into());
        row.text = "开头".into();
        h.begin_call("call", Some(&model));
        h.publish(row.clone(), false);
        assert!(h.pending.is_empty() && h.followup(&model).is_empty());
        row.text.push_str("定稿");
        h.publish(row.clone(), true);
        assert_eq!(h.followup(&model)[0]["text"], "开头定稿");
        assert_eq!(h.recent.len(), 1);
        model.model_id = "other".into();
        assert!(h.followup(&model).is_empty());
        h.begin_call("new", Some(&model));
        h.publish(row.clone(), true);
        assert!(h.followup(&model).is_empty());
        h.begin_call("call", None);
        h.publish(row, true);
        assert!(h.followup(&model).is_empty());
        Ok(())
    }
    #[test]
    #[ignore = "requires LOCAL_BOT_TEST_VOICE and LIVE_HEAD_WAV (synthetic Mandarin)"]
    fn live_paced_onset() -> Result<()> {
        let root = PathBuf::from(std::env::var("LOCAL_BOT_TEST_VOICE")?);
        let mut wav = hound::WavReader::open(std::env::var("LIVE_HEAD_WAV")?)?;
        let mut samples = wav
            .samples::<i16>()
            .map(|s| s.unwrap() as f32 / 32768.)
            .collect::<Vec<_>>();
        let onset = samples.iter().position(|s| s.abs() > 0.01).unwrap();
        let end = samples.iter().rposition(|s| s.abs() > 0.01).unwrap();
        samples.truncate(end + 1);
        samples.drain(..onset);
        let speech_ms = samples.len() / 16;
        // Also exercise a quiet first two syllables after a long idle period.
        if std::env::var_os("LIVE_WEAK_ONSET").is_some() {
            for s in samples.iter_mut().take(9600) {
                *s *= 0.10;
            }
            samples.splice(..0, std::iter::repeat_n(0., 24000));
        }
        let lead_ms = samples.len() / 16 - speech_ms;
        samples.resize(samples.len() + 32000, 0.);
        let history = Arc::new(Lock::new(Timeline::default()));
        let (tx, rx) = mpsc::sync_channel(512);
        let h = history.clone();
        let job = thread::spawn(move || transcribe(&root, "paced", &h, rx));
        let start = Instant::now();
        let mut first = None;
        for (index, frame) in samples.as_chunks::<512>().0.iter().enumerate() {
            tx.send(Frame {
                samples: *frame,
                at: "2027-01-01 10:00:00".into(),
                reset: false,
            })
            .unwrap();
            thread::sleep(
                Duration::from_millis((index as u64 + 1) * 32).saturating_sub(start.elapsed()),
            );
            let h = history.lock().unwrap();
            if first.is_none() && !h.recent.is_empty() {
                first = Some(start.elapsed().as_millis().saturating_sub(lead_ms as u128));
            }
            if !h.pending.is_empty() {
                break;
            }
        }
        drop(tx);
        job.join().unwrap()?;
        let h = history.lock().unwrap();
        println!(
            "speech={speech_ms}ms first={first:?} final_lag={}ms rows={}",
            start
                .elapsed()
                .as_millis()
                .saturating_sub((speech_ms + lead_ms) as u128),
            h.pending.len()
        );
        assert_eq!(h.pending.len(), 1);
        let text = &h.pending[0].text;
        println!(
            "synthetic prefix: {}",
            text.chars().take(10).collect::<String>()
        );
        assert!(text.starts_with("天工") && text.contains("上海"));
        assert!(first.is_some_and(|ms| ms < speech_ms as u128));
        Ok(())
    }
    #[test]
    #[ignore = "requires LOCAL_BOT_TEST_VOICE and LIVE_TEST_WAV"]
    fn offline_single_call_asr() -> Result<()> {
        let root = PathBuf::from(std::env::var("LOCAL_BOT_TEST_VOICE")?);
        let mut wav = hound::WavReader::open(std::env::var("LIVE_TEST_WAV")?)?;
        let mut data = wav
            .samples::<i16>()
            .map(|s| s.unwrap() as f32 / 32768.)
            .collect::<Vec<_>>();
        while data.last().is_some_and(|x| x.abs() < 0.001) {
            data.pop();
        }
        let (tx, rx) = mpsc::sync_channel(1024);
        for pass in 0..2 {
            for samples in data.as_chunks::<512>().0 {
                tx.send(Frame {
                    samples: *samples,
                    at: format!("2027-01-01 10:00:0{pass}"),
                    reset: false,
                })
                .unwrap();
            }
            if pass == 0 {
                for _ in 0..50 {
                    tx.send(Frame {
                        samples: [0.; 512],
                        at: String::new(),
                        reset: false,
                    })
                    .unwrap();
                }
            }
        }
        drop(tx);
        let history = Lock::new(Timeline::default());
        transcribe(&root, "call", &history, rx)?;
        let history = history.into_inner().unwrap();
        println!("ASR rows: {}", history.pending.len());
        assert_eq!(history.pending.len(), 2);
        for (i, row) in history.pending.iter().enumerate() {
            assert_eq!(row.at, format!("2027-01-01 10:00:0{i}"));
            assert_eq!(row.role, "user");
            assert!(row.text.contains("春游"));
        }
        Ok(())
    }
}
