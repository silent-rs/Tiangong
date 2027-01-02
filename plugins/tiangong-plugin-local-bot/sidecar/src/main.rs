//! Local Bot owns its conversation and audio workers independently.
mod address;
mod audio;
mod barge;
mod chat;
#[cfg(target_os = "macos")]
mod desktop_call;
mod discussion;
mod identity;
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
mod live;
mod models;
mod narration;
#[cfg(target_os = "macos")]
mod panel;
mod resources;
mod scene;
mod speech;
mod transcript;
mod tts;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as Lock, OnceLock,
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use tiangong_plugin_sidecar::{
    SidecarConfig, SidecarService,
    host_manager::{HostManager, ManagerAware},
    protocol::{ErrorCode, HANDSHAKE_OPERATION, PROTOCOL_VERSION, Request, Response},
};
use tokio::{sync::Mutex, time::timeout};

struct Player {
    // Position in the Live PCM stream actually consumed by the device. Cancel
    // discards queued samples without advancing this counter.
    played: u64,
    pcm: VecDeque<f32>,
    pending: bool,
    held: bool,
    chat_turn: Option<u64>,
    replaces: Option<u64>,
    turn: u64,
    tail: Instant,
    deadline: Option<Instant>,
    // 合成结束和播放完毕不是一回事，静音 PCM 同样占用播放器。
    last_progress: Option<Instant>,
    recent: String,
    interrupt: Arc<AtomicBool>,
}
impl Player {
    fn new() -> Self {
        Self {
            played: 0,
            pcm: VecDeque::new(),
            pending: false,
            held: false,
            chat_turn: None,
            replaces: None,
            turn: 0,
            tail: Instant::now(),
            deadline: None,
            last_progress: None,
            recent: String::new(),
            interrupt: Arc::default(),
        }
    }
    fn next(&mut self) -> Option<f32> {
        if self.held {
            return None;
        }
        let sample = self.pcm.pop_front()?;
        self.played += 1;
        Some(sample)
    }
    fn busy(&self) -> bool {
        self.pending || !self.pcm.is_empty()
    }
    fn finish_segment(&mut self, turn: u64, failed: bool) {
        if self.turn != turn {
            return;
        }
        self.pending = false;
        self.deadline = None;
        // 合成失败不是用户取消。先播放已生成的部分，不让失败轮次再写入。
        if failed {
            self.interrupt.store(true, Ordering::Release);
        }
    }
    fn stall_reason(&self, now: Instant, duplex: bool) -> Option<&'static str> {
        if self.held {
            return None;
        }
        let idle = now.saturating_duration_since(self.last_progress?);
        if !self.pcm.is_empty() && idle >= Duration::from_secs(3) {
            Some("播放队列未推进，已停止本轮播报")
        } else if !duplex
            && self.pending
            && self.pcm.is_empty()
            && now >= self.tail
            && idle >= Duration::from_secs(12)
        {
            // 只有播完一段后长时间没有续播且半双工仍占用收音时才释放。
            // 不取消文字任务、首包等待、正常长播报或支持插话的双工会话。
            Some("续播超时，已恢复收音，回答仍可在消息中查看")
        } else {
            None
        }
    }
    fn playback_status(&self, now: Instant, duplex: bool) -> Option<&'static str> {
        if self.held {
            Some("已暂停 · 正在听你说")
        } else if !self.pcm.is_empty() {
            Some("正在播报")
        } else if self.pending && self.last_progress.is_some() {
            Some("等待续播")
        } else if self.pending {
            Some("正在回答")
        } else if !duplex && now < self.tail {
            Some("等待回声消退")
        } else {
            None
        }
    }
    fn cancel(&mut self) {
        self.held = false;
        self.chat_turn = None;
        self.replaces = None;
        self.interrupt.store(true, Ordering::Release);
        self.turn += 1;
        self.pending = false;
        self.deadline = None;
        self.last_progress = None;
        self.pcm.clear();
    }
    fn begin(&mut self) -> u64 {
        self.cancel();
        self.interrupt = Arc::default();
        self.pending = true;
        self.deadline = Some(Instant::now() + Duration::from_secs(120));
        self.turn
    }
}
// 只有发起暂停的轮次可以续播。定稿被拒、分声失败、设备重置等提前返回
// 统一由 Drop 归还话权，不重新合成，也不复活被停止或替换的轮次。
struct SpeechHold {
    player: Arc<Lock<Player>>,
    turn: u64,
    since: Instant,
}
impl SpeechHold {
    fn cancel_current(&self) {
        let mut p = self.player.lock().unwrap();
        if p.turn == self.turn && p.held {
            p.cancel();
        }
    }
    fn current(&self) -> bool {
        let p = self.player.lock().unwrap();
        p.turn == self.turn && p.held && p.busy()
    }
    fn acquire(ctrl: &Control, turn: u64) -> Option<Self> {
        let mut player = ctrl.player.lock().unwrap();
        if player.turn != turn
            || !player.busy()
            || player.held
            || !ctrl.duplex()
            || !ctrl.can_play()
            || !ctrl.running()
            || ctrl.mic_muted.load(Ordering::Acquire)
            || ctrl.reset.load(Ordering::Acquire)
        {
            return None;
        }
        player.held = true;
        Some(Self {
            player: ctrl.player.clone(),
            turn,
            since: Instant::now(),
        })
    }
}
impl Drop for SpeechHold {
    fn drop(&mut self) {
        let Ok(mut p) = self.player.lock() else {
            return;
        };
        if p.turn == self.turn && p.held {
            p.held = false;
            if p.last_progress.is_some() {
                p.last_progress = Some(Instant::now());
            }
            if let Some(deadline) = p.deadline.as_mut() {
                *deadline += self.since.elapsed();
            }
        }
    }
}
struct Control {
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    record: OnceLock<mpsc::SyncSender<transcript::Frame>>,
    timeline: Arc<Lock<transcript::Timeline>>,
    live: bool,
    live_failure: OnceLock<&'static str>,
    #[cfg(target_os = "macos")]
    panel: OnceLock<Lock<desktop_call::Mirror>>,
    judge: Option<barge::Judge>,
    identity: Lock<identity::Call>,
    scene: Arc<Lock<scene::Scene>>,
    accepted: Lock<Option<(u64, u64, String, Value)>>,
    call_id: String,
    player: Arc<Lock<Player>>,
    events: tokio::sync::mpsc::Sender<Value>,
    stop: AtomicBool,
    aec: AtomicBool,
    lost: AtomicBool,
    resyncing: AtomicBool,
    reset: AtomicBool,
    mic_muted: AtomicBool,
    // 空名称跟随系统默认；代次隔离已排队的旧设备音频。
    input_device: Lock<String>,
    input_revision: AtomicU32,
    input_online: AtomicBool,
    speaker_muted: AtomicBool,
    speaker_online: AtomicBool,
    retry_output: AtomicBool,
    input_level: AtomicU32,
    output_level: AtomicU32,
    activity: AtomicU32,
    owner_audio: AtomicBool,
    // Latest local outcome only. No audio, transcript, similarity score or biometric data.
    owner_hint: Lock<Option<(u64, u32, Instant, &'static str)>>,
    // Latest hypothesis only; slow UI consumers cannot fill the final event queue.
    partial: Lock<Option<String>>,
    listen_only: AtomicBool,
    tts_disabled: AtomicBool,
    invitation: Lock<Vec<f32>>,
}
impl Control {
    fn new(events: tokio::sync::mpsc::Sender<Value>, aec: bool) -> Self {
        Self {
            live: false,
            live_failure: OnceLock::new(),
            #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
            record: OnceLock::new(),
            timeline: Arc::default(),
            #[cfg(target_os = "macos")]
            panel: OnceLock::new(),
            scene: Arc::default(),
            judge: None,
            identity: Lock::default(),
            accepted: Lock::default(),
            call_id: scru128::new_string(),
            player: Arc::new(Lock::new(Player::new())),
            events,
            stop: AtomicBool::new(false),
            aec: AtomicBool::new(aec),
            lost: AtomicBool::new(false),
            resyncing: AtomicBool::new(false),
            reset: AtomicBool::new(false),
            mic_muted: AtomicBool::new(false),
            input_device: Lock::new(String::new()),
            input_revision: AtomicU32::new(0),
            input_online: AtomicBool::new(false),
            speaker_muted: AtomicBool::new(false),
            speaker_online: AtomicBool::new(false),
            retry_output: AtomicBool::new(false),
            input_level: AtomicU32::new(0),
            output_level: AtomicU32::new(0),
            activity: AtomicU32::new(0),
            owner_audio: AtomicBool::new(false),
            owner_hint: Lock::default(),
            partial: Lock::new(None),
            listen_only: AtomicBool::new(false),
            tts_disabled: AtomicBool::new(false),
            invitation: Lock::default(),
        }
    }
    // 临时失步不改写 AEC 配置，也不能覆盖疑似回声或设备离线的硬保护。
    fn duplex(&self) -> bool {
        self.aec.load(Ordering::Acquire) && !self.resyncing.load(Ordering::Acquire)
    }
    fn can_play(&self) -> bool {
        !self.tts_disabled.load(Ordering::Acquire)
            && self.speaker_online.load(Ordering::Acquire)
            && !self.speaker_muted.load(Ordering::Acquire)
            && !self.listen_only.load(Ordering::Acquire)
    }
    fn consume_replacement(&self, args: &Value) -> bool {
        let mut p = self.player.lock().unwrap();
        if args["audio_turn"] != p.turn
            || p.replaces.is_none()
            || args["turn"].as_u64() != p.replaces
            || !self.running()
            || self.mic_muted.load(Ordering::Acquire)
            || self.reset.load(Ordering::Acquire)
            || !self
                .accepted
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|a| a.0 == p.turn && args["epoch"] == a.1)
        {
            return false;
        }
        p.replaces = None;
        true
    }
    fn invalidate_input(&self) {
        self.accepted.lock().unwrap().take();
        self.scene.lock().unwrap().discussion.clear_turn();
        self.input_online.store(false, Ordering::Release);
        self.input_revision.fetch_add(1, Ordering::AcqRel);
        self.reset.store(true, Ordering::Release);
        self.input_level.store(0, Ordering::Release);
        self.activity.store(0, Ordering::Release);
        self.preview(String::new());
    }
    fn accepts_input(&self, revision: u32) -> bool {
        self.input_online.load(Ordering::Acquire)
            && revision == self.input_revision.load(Ordering::Acquire)
    }
    fn owner_result(&self, epoch: u64, revision: u32, hint: &'static str) {
        *self.owner_hint.lock().unwrap() = Some((epoch, revision, Instant::now(), hint));
    }
    fn owner_status(&self, epoch: u64, revision: u32) -> Option<&'static str> {
        let (scene, device, time, hint) = (*self.owner_hint.lock().unwrap())?;
        (scene == epoch
            && device == revision
            && !self.mic_muted.load(Ordering::Acquire)
            && time.elapsed() < Duration::from_secs(3))
        .then_some(hint)
    }
    fn preview(&self, text: String) {
        let mut slot = self.partial.lock().unwrap();
        if self.mic_muted.load(Ordering::Acquire) || self.reset.load(Ordering::Acquire) {
            *slot = Some(String::new());
        } else {
            *slot = Some(text);
        }
    }
    fn running(&self) -> bool {
        !self.stop.load(Ordering::Acquire)
    }
    fn emit(&self, mut event: Value) {
        if matches!(
            event["kind"].as_str(),
            Some("transcript" | "input" | "people" | "command")
        ) {
            event["capture_revision"] = json!(self.input_revision.load(Ordering::Acquire));
        }
        if self.events.try_send(event).is_err() {
            if self.live {
                let _ = self.live_failure.set("queue");
            }
            self.stop.store(true, Ordering::Release)
        }
    }
    fn notice(&self, text: &str) {
        self.emit(json!({"kind":"notice","text":text}))
    }
    #[cfg(target_os = "macos")]
    fn fail_live(&self, code: &'static str) {
        let _ = self.live_failure.set(code);
        self.fail("本机 Live 已中断");
    }
    fn fail(&self, text: &str) {
        if !self.stop.swap(true, Ordering::AcqRel) {
            self.emit(json!({"kind":"error","text":text}))
        }
    }
    // 用输出回调的单调时钟判断，不能使用有识别积压的麦克风帧时间。
    fn check_output(&self, now: Instant) {
        let mut p = self.player.lock().unwrap();
        if let Some(reason) = p.stall_reason(now, self.duplex()) {
            p.cancel();
            drop(p);
            self.notice(reason);
        }
    }
    fn enqueue(&self, turn: u64, pcm: &[f32]) -> bool {
        let mut p = self.player.lock().unwrap();
        if !self.running() || turn != p.turn || p.interrupt.load(Ordering::Acquire) {
            return false;
        }
        if p.pcm.len() + pcm.len() > 48000 * 90 {
            p.cancel();
            self.notice("播报队列已满，本轮只保留文字");
            return false;
        }
        if p.pcm.is_empty() && !pcm.is_empty() {
            p.last_progress = Some(Instant::now());
        }
        p.pcm.extend(pcm);
        true
    }
}
struct Reply {
    turn: u64,
    text: String,
}
fn synth(ctrl: Arc<Control>, mut voice: tts::Voice, rx: mpsc::Receiver<Reply>) {
    let mut prepared = false;
    'replies: while ctrl.running() {
        let r = match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(v) => v,
            Err(mpsc::RecvTimeoutError::Timeout) => {
                // 多人点名可在通话中途开启。按需准备固定提示，失败不应关闭正常播报。
                if !prepared && ctrl.scene.lock().unwrap().can_offer() && ctrl.can_play() {
                    prepared = true;
                    let mut samples = Vec::new();
                    let result = ["我可以补充一句吗？", ""].into_iter().try_for_each(|text| {
                        voice.feed(text, &ctrl.stop, |s| {
                            samples.extend_from_slice(s);
                            ctrl.running()
                        })
                    });
                    if result.is_ok() {
                        *ctrl.invitation.lock().unwrap() = samples;
                    }
                }
                continue;
            }
            Err(_) => break,
        };
        let cancel = loop {
            let mut p = ctrl.player.lock().unwrap();
            if !ctrl.running() || p.turn != r.turn || !p.pending {
                continue 'replies;
            }
            // 合成比外放快时只暂停合成线程，不占用播放器锁或 IPC。
            if p.pcm.len() > 48000 * 8 {
                drop(p);
                thread::sleep(Duration::from_millis(40));
                continue;
            }
            // 长回答按片段刷新等待期限，避免从首字起固定两分钟截断。
            p.deadline = Some(Instant::now() + Duration::from_secs(120));
            p.recent.push_str(&r.text);
            if let Some((i, _)) = p.recent.char_indices().rev().nth(180) {
                p.recent.drain(..i);
            }
            break p.interrupt.clone();
        };
        if let Err(e) = voice.feed(&r.text, &cancel, |x| ctrl.enqueue(r.turn, x)) {
            let mut p = ctrl.player.lock().unwrap();
            if p.turn == r.turn {
                p.finish_segment(r.turn, true);
                ctrl.notice(&format!("语音合成失败：{e}"));
            }
        } else if r.text.is_empty() {
            ctrl.player.lock().unwrap().finish_segment(r.turn, false);
        }
    }
}
fn resembles(text: &str, recent: &str) -> bool {
    let normalize = |s: &str| {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .collect::<String>()
    };
    let heard = normalize(text);
    heard.chars().count() >= 4 && normalize(recent).contains(&heard)
}

// 只在播报期间使用，绝不改写实际提交的用户原话。
fn takes_floor(text: &str, asking: bool, sustained: bool) -> bool {
    let compact: String = text.chars().filter(|c| c.is_alphanumeric()).collect();
    let mut rest = compact.as_str();
    if asking && discussion::invitation_answer(rest).is_some() {
        return true;
    }
    // 只有整段都能消去才是附和，「嗯，不对」「好的，帮我改一下」仍然有效。
    loop {
        rest = rest.trim_start_matches([
            '嗯', '恩', '唔', '呃', '哦', '噢', '啊', '哈', '对', '呀', '哎', '哼', '诶', '嗷',
            '额', '唉', '喔', '哇', '啦',
        ]);
        let Some(tail) = [
            "好的",
            "好",
            "是的",
            "是是",
            "没错",
            "知道了",
            "明白了",
            "收到",
            "你继续说",
            "你继续",
        ]
        .iter()
        .find_map(|word| rest.strip_prefix(word)) else {
            break;
        };
        rest = tail;
    }
    if rest.is_empty()
        || matches!(
            rest.to_ascii_lowercase().as_str(),
            "okay" | "yeah" | "mhm" | "uhhuh" | "ok" | "是" | "吧" | "呢"
        )
    {
        return false;
    }
    // 持续说话已获话权；短声可能被误转成零碎词，明确的控制、纠正和询问例外。
    sustained
        || compact.chars().count() >= 4
        || discussion::direct(&compact)
        || narration::command(rest).is_some()
        || text.ends_with(['?', '？'])
        || [
            "停",
            "先停",
            "暂停",
            "等",
            "稍等",
            "先等",
            "不",
            "错了",
            "别",
            "重说",
            "取消",
            "为什么",
            "什么",
            "然后呢",
            "怎么",
            "哪",
            "多少",
            "几",
            "谁",
            "再说",
        ]
        .iter()
        .any(|word| rest.starts_with(word))
        || matches!(rest.to_ascii_lowercase().as_str(), "no" | "why" | "hey")
}
// UI 转写和模型输入分开。重叠段不展示不可靠文本，也不触发回答。
#[cfg(test)]
fn route_discussion(
    ctrl: &Control,
    meeting: &mut discussion::Meeting,
    mut rows: Vec<(String, String)>,
    at: u64,
) -> Option<String> {
    if rows.is_empty() {
        return None;
    }
    for (label, text) in &mut rows {
        if label == "重叠" {
            text.clear();
        }
    }
    let prompt = meeting.route(rows.clone(), at);
    ctrl.emit(json!({"kind":"transcript","rows":rows,"addressed":prompt.is_some(),"at":at}));
    prompt
}

struct Pipeline {
    vad: speech::Listener,
    stream: Option<speech::Utterance>,
    asr: speech::Asr,
    diarizer: Option<discussion::Diarizer>,
    commands: bool,
    interrupted: bool,
    hold: Option<SpeechHold>,
    decision: Option<barge::Pending>,
    origin: Instant,
    muted: bool,
    counts: (usize, usize, usize),
    was_busy: bool,
    active_epoch: u64,
    correction_epoch: u64,
    playback_at_onset: Option<u64>,
    next_owner_check: usize,
    focus: address::Focus,
    reply_turn: Option<(u64, u64)>,
}
impl Pipeline {
    fn new(root: &Path, args: &Value) -> Result<Self> {
        let diarizer = if args["sense"] == true || args["discussion"] == true {
            Some(discussion::Diarizer::new(root)?)
        } else {
            None
        };
        Ok(Self {
            vad: speech::Listener::new(root)?,
            stream: None,
            asr: speech::Asr::new(root)?,
            diarizer,
            active_epoch: 0,
            correction_epoch: 0,
            playback_at_onset: None,
            next_owner_check: 19200,
            focus: address::Focus::default(),
            reply_turn: None,
            commands: args["commands"] == true,
            interrupted: false,
            hold: None,
            decision: None,
            origin: Instant::now(),
            muted: false,
            counts: (0, 0, 0),
            was_busy: false,
        })
    }
    fn discard_stream(&mut self, ctrl: &Control) {
        self.hold.take();
        self.decision.take();
        if self.stream.take().is_some() {
            ctrl.preview(String::new());
        }
    }
    // 持有 input_device。只在消费结果时取锁，任何等待都不占用采集或控制线程。
    fn settle(&mut self, c: &Control) {
        let Some(mut job) = self.decision.take() else {
            return;
        };
        let s = c.scene.lock().unwrap();
        if !job.valid(c, &s) {
            if s.public() || !s.in_call {
                job.hold.cancel_current();
            }
            return;
        }
        match job.result.try_recv() {
            Err(tokio::sync::oneshot::error::TryRecvError::Empty) => self.decision = Some(job),
            Ok(true) => {
                let now = s.now();
                let input = (
                    std::mem::take(&mut job.text),
                    std::mem::take(&mut job.speaker),
                    job.recognized.take(),
                );
                if self.submit(c, &s, now, input, Some(&job.hold)) {
                    self.focus = std::mem::take(&mut job.focus);
                }
            }
            _ => {}
        }
    }
    fn submit(
        &mut self,
        ctrl: &Control,
        state: &scene::Scene,
        now: u64,
        (text, speaker, recognized): (String, String, Value),
        approved: Option<&SpeechHold>,
    ) -> bool {
        let mut player = ctrl.player.lock().unwrap();
        if let Some(h) = approved
            && (player.turn != h.turn
                || !player.held
                || !ctrl.can_play()
                || !ctrl.running()
                || ctrl.mic_muted.load(Ordering::Acquire)
                || ctrl.reset.load(Ordering::Acquire))
        {
            return false;
        }
        let replaces = approved.and(player.chat_turn);
        let turn = player.begin();
        player.replaces = replaces;
        if !ctrl.can_play() {
            player.pending = false;
            player.deadline = None;
        }
        drop(player);
        self.reply_turn = (!state.public()).then_some((turn, state.epoch));
        *ctrl.accepted.lock().unwrap() = Some((
            turn,
            state.epoch,
            text.clone(),
            json!({"call_id":ctrl.call_id,"speaker":speaker,"name":recognized.get(&speaker),"ms":now}),
        ));
        if approved.is_some() {
            ctrl.emit(json!({"kind":"transcript","rows":[[speaker,text]],"recognized":recognized,"recorded":[],"addressed":true,"at":now,"epoch":state.epoch}));
        }
        ctrl.emit(json!({"kind":"input","text":text,"turn":turn,"epoch":state.epoch,"at":now,"interrupted":self.interrupted||approved.is_some(),"replaces":replaces,"isolated":state.public()}));
        true
    }
    // 调用者持有 input_device，已核验设备代次。短句解码期间也可能切换轮次。
    fn interrupt(&mut self, ctrl: &Control, owner_only: bool) -> bool {
        let state = ctrl.scene.lock().unwrap();
        if !state.public()
            || !owner_only && !state.meeting() && ctrl.identity.lock().unwrap().owner_only()
        {
            return false;
        }
        let mut p = ctrl.player.lock().unwrap();
        if self.playback_at_onset != Some(p.turn)
            || self.active_epoch != state.epoch
            || !ctrl.duplex()
            || !ctrl.running()
            || ctrl.mic_muted.load(Ordering::Acquire)
            || ctrl.reset.load(Ordering::Acquire)
        {
            return false;
        }
        if !p.busy() {
            return true;
        }
        self.interrupted = true;
        p.cancel();
        drop(p);
        if !state.discussion.asking {
            ctrl.notice("已打断播放");
        }
        true
    }
    fn feed(&mut self, ctrl: &Arc<Control>, x: &[f32], at: Instant, revision: u32) -> Result<()> {
        let now = at.saturating_duration_since(self.origin).as_millis() as u64;
        // 切换与 reset 的消费互斥，防止上一代帧清掉新设备的重置标记。
        let selection = ctrl.input_device.lock().unwrap();
        if revision != ctrl.input_revision.load(Ordering::Acquire) {
            return Ok(());
        }
        self.settle(ctrl);
        ctrl.activity.store(0, Ordering::Release);
        if ctrl.mic_muted.load(Ordering::Acquire) {
            ctrl.scene.lock().unwrap().speaking = false;
            self.discard_stream(ctrl);
            self.muted = true;
            self.reply_turn = None;
            self.focus = address::Focus::default();
            self.interrupted = false;
            return Ok(());
        }
        let (busy, tail, recent, turn) = {
            let mut p = ctrl.player.lock().unwrap();
            if !p.held && p.deadline.is_some_and(|v| at >= v) {
                p.cancel();
                ctrl.notice("Bot 回复超时");
            }
            if ctrl.reset.swap(false, Ordering::AcqRel) {
                self.reply_turn = None;
                self.focus = address::Focus::default();
                self.interrupted = false;
                self.muted = true;
            }
            if let Some((turn, epoch)) = self.reply_turn {
                if turn != p.turn || !p.busy() && at >= p.tail {
                    self.reply_turn = None;
                } else if p.last_progress.is_some() && (!p.pcm.is_empty() || at < p.tail) {
                    self.focus.playing_reply(epoch, now);
                }
            }
            (p.busy(), p.tail, p.recent.clone(), p.turn)
        };
        drop(selection);
        let aec = ctrl.duplex();
        if !aec && (busy || at < tail) {
            ctrl.scene.lock().unwrap().speaking = false;
            self.discard_stream(ctrl);
            self.was_busy |= busy;
            self.muted = true;
            return Ok(());
        }
        if self.muted {
            self.discard_stream(ctrl);
            self.vad.reset();
            self.muted = false;
        }
        // 文字回复或新播报可在旧 VAD 候选未结束时开始。跨轮候选不能
        // 绕过插话确认，尤其不能在首段合成期间用迟到的 ASR 抢走播放器。
        if busy && self.vad.active() && self.playback_at_onset != Some(turn) {
            self.discard_stream(ctrl);
            self.vad.clear_segment();
        }
        let (asking, owner_only, single, correction_epoch) = {
            let scene = ctrl.scene.lock().unwrap();
            (
                scene.discussion.asking,
                !scene.meeting() && ctrl.identity.lock().unwrap().owner_only(),
                !scene.public(),
                scene.correction_epoch,
            )
        };
        if self.correction_epoch != correction_epoch {
            self.correction_epoch = correction_epoch;
            if let Some(d) = &mut self.diarizer {
                d.people.restart_activity(now);
            }
            // 公开场景采集的旧片段不可跨过手动纠正进入私人对话。
            self.discard_stream(ctrl);
            self.vad.reset();
            self.reply_turn = None;
            self.interrupted = false;
        }
        let personal = single && !ctrl.listen_only.load(Ordering::Acquire);
        ctrl.owner_audio
            .store(personal && owner_only, Ordering::Release);
        let d = self.vad.detect(x, busy, single)?;
        // VAD 起点、响度或单个音节都不足以让出话权。个人模式只暂停，不取消。
        let mut sustained = d.sustained && !self.interrupted && self.hold.is_none();
        if d.start {
            // 新话段不能沿用上一段的核验结果或裁决。
            self.decision.take();
            self.next_owner_check = 19200;
        }
        if sustained && owner_only {
            let audio = self.vad.onset_audio();
            let mut matched = false;
            if audio.len() >= self.next_owner_check {
                self.next_owner_check = audio.len() + 7680;
                let probe = &audio[audio.len().saturating_sub(38400)..];
                // 只接受仍在说话的本人，避免上一句的尾音给当前访客放行。
                matched = self.diarizer.as_mut().is_some_and(|diarizer| {
                    diarizer
                        .owner_segments(probe, &ctrl.identity, false)
                        .is_ok_and(|spans| {
                            spans.last().is_some_and(|(_, b)| probe.len() - b <= 3200)
                        })
                });
            }
            sustained = matched;
        }
        let selection = ctrl.input_device.lock().unwrap();
        if revision != ctrl.input_revision.load(Ordering::Acquire) {
            return Ok(());
        }
        let speaking = if single {
            self.vad.confirmed()
        } else {
            self.vad.active()
        };
        ctrl.activity.store(u32::from(speaking), Ordering::Release);
        {
            let mut state = ctrl.scene.lock().unwrap();
            if personal
                && sustained
                && state.epoch == self.active_epoch
                && !state.public()
                && self.playback_at_onset == Some(turn)
                && (owner_only || !ctrl.identity.lock().unwrap().owner_only())
            {
                self.hold = SpeechHold::acquire(ctrl, turn);
            }
            state.speaking =
                speaking && (!owner_only || self.hold.is_some() || (self.interrupted && !d.start));
            if d.start {
                self.interrupted = false;
                self.active_epoch = state.epoch;
                self.playback_at_onset = busy.then_some(turn);
            }
        }
        if d.discarded {
            self.discard_stream(ctrl);
            self.playback_at_onset = None;
        }
        if sustained && !personal && !self.interrupt(ctrl, owner_only) {
            self.discard_stream(ctrl);
            self.vad.reset();
            return Ok(());
        }
        drop(selection);
        let echo = |s: &str| {
            aec && at.saturating_duration_since(tail) < Duration::from_secs(4)
                && resembles(s, &recent)
        };
        if d.start && self.vad.active() {
            self.stream = Some(self.asr.stream());
        }
        if d.audio.is_none()
            && !busy
            && (self.playback_at_onset.is_none() || self.interrupted)
            && !owner_only
            && !personal
            && (!single || speaking)
            && let Some(stream) = self.stream.as_mut()
            && let Some(text) = self.asr.preview(stream, self.vad.onset_audio())
            && !echo(&text)
            && !ctrl.mic_muted.load(Ordering::Acquire)
            && !ctrl.reset.load(Ordering::Acquire)
        {
            ctrl.preview(text);
        }
        {
            let mut state = ctrl.scene.lock().unwrap();
            let now = state.now();
            if let Some(diarizer) = &mut self.diarizer {
                let counts = diarizer
                    .people
                    .counts(at.saturating_duration_since(self.origin).as_millis() as u64);
                if counts != self.counts {
                    self.counts = counts;
                    ctrl.emit(json!({"kind":"people","confirmed":counts.0,"active":counts.1,"candidates":counts.2,"text":format!("近一分钟活跃 {} 人 · 本次累计 {} 个声纹",counts.1,counts.0)}));
                }
            }
            if self.was_busy && !busy && !asking {
                state.discussion.follow_until = now + 15000;
            }
            self.was_busy = busy;
            if state.can_offer() {
                let state_epoch = state.epoch;
                let m = &mut state.discussion;
                if asking && !busy && at >= tail && m.deadline.is_none() {
                    m.deadline = Some(now + 4000);
                    ctrl.emit(json!({"kind":"notice","epoch":state_epoch,"text":"请在 4 秒内说「可以」或「不用」"}));
                }
                if !busy
                    && !self.vad.active()
                    && d.audio.is_none()
                    && ctrl.can_play()
                    && ctrl.duplex()
                    && !ctrl.invitation.lock().unwrap().is_empty()
                    && m.tick(now)
                {
                    let mut p = ctrl.player.lock().unwrap();
                    p.recent = "我可以补充一句吗？".into();
                    p.pcm
                        .extend(ctrl.invitation.lock().unwrap().iter().copied());
                    ctrl.emit(json!({"kind":"notice","epoch":state_epoch,"text":"天工：我可以补充一句吗？"}));
                }
            }
        }
        let Some(audio) = d.audio else { return Ok(()) };
        let mut hold = self.hold.take();
        ctrl.activity.store(2, Ordering::Release);
        ctrl.preview(String::new());
        let Some(_) = self.stream.take() else {
            return Ok(());
        };
        if ctrl.mic_muted.load(Ordering::Acquire) || ctrl.reset.load(Ordering::Acquire) {
            return Ok(());
        }
        let end = now.saturating_sub(d.gap as u64);
        let (rows, distinct) = if owner_only {
            let hint = |s| {
                if personal {
                    ctrl.owner_result(self.active_epoch, revision, s);
                }
            };
            let Some(diarizer) = &mut self.diarizer else {
                hint("本人核验不可用");
                return Ok(());
            };
            let Ok(spans) = diarizer.owner_segments(&audio, &ctrl.identity, personal) else {
                hint("声纹核验失败");
                return Ok(());
            };
            if spans.is_empty() {
                // 未匹配不等于本人正在与同事交谈，不能触发后续 15 秒的旁聊保护。
                hint("未确认本人声音");
                return Ok(());
            }
            // 短句不能借上一位已核验本人的尾音替访客抢话。
            if self.playback_at_onset.is_some()
                && !self.interrupted
                && spans.last().is_none_or(|(_, b)| audio.len() - b > 3200)
            {
                hint("末段未确认本人");
                return Ok(());
            }
            // 短句可能早于首次在线核验结束。最终声纹已通过，先暂停再做 ASR。
            if personal && hold.is_none() && self.playback_at_onset == Some(turn) {
                let _selection = ctrl.input_device.lock().unwrap();
                let s = ctrl.scene.lock().unwrap();
                if s.public()
                    || s.epoch != self.active_epoch
                    || ctrl.input_revision.load(Ordering::Acquire) != revision
                {
                    return Ok(());
                }
                hold = SpeechHold::acquire(ctrl, turn);
            }
            let mut parts = Vec::new();
            for (a, b) in spans {
                let part = self.asr.text(&audio[a..b]);
                if discussion::has_words(&part) && !echo(&part) {
                    parts.push(part);
                } else if personal {
                    hint("本人已确认 · 未听清");
                    return Ok(());
                }
            }
            if parts.is_empty() {
                return Ok(());
            }
            (Some(vec![("me".to_owned(), parts.join(" "))]), 1)
        } else if let Some(diarizer) = &mut self.diarizer {
            let rows = match diarizer.decode(&self.asr, &audio, end, echo) {
                Ok(rows) => rows,
                Err(_) => {
                    if personal {
                        // 分声失败不转写、不取消任务；若切入公开保护，不恢复冻结的私人声音。
                        let _selection = ctrl.input_device.lock().unwrap();
                        let mut state = ctrl.scene.lock().unwrap();
                        if state.epoch == self.active_epoch
                            && revision == ctrl.input_revision.load(Ordering::Acquire)
                            && !ctrl.reset.load(Ordering::Acquire)
                            && !ctrl.mic_muted.load(Ordering::Acquire)
                            && ctrl.running()
                        {
                            let at = state.now();
                            state.uncertain(at);
                            if let Some(hold) = &hold {
                                hold.cancel_current();
                            }
                        }
                        return Ok(());
                    }
                    let full_text = self.asr.text(&audio);
                    if ctrl.mic_muted.load(Ordering::Acquire)
                        || ctrl.reset.load(Ordering::Acquire)
                        || !ctrl.running()
                    {
                        return Ok(());
                    }
                    if !discussion::has_words(&full_text) {
                        return Ok(());
                    }
                    // A failed speaker classification must not turn a bystander into a private request.
                    let mut state = ctrl.scene.lock().unwrap();
                    let now = state.now();
                    state.uncertain(now);
                    ctrl.player.lock().unwrap().cancel();
                    ctrl.notice("分声失败，本段只作本地转写，不发送模型");
                    ctrl.emit(json!({"kind":"transcript","rows":[["S?",full_text]],"addressed":false,"epoch":state.epoch}));
                    return Ok(());
                }
            };
            let (_, active, candidates) = diarizer.people.counts(now);
            // 候选是尚未确认的声音，不等于第二个发言人。可疑单段不提交，
            // 也不让它把下一次明确归属的发言锁进旁听。多人、重叠仍走场景保护。
            if personal
                && active < 2
                && active + candidates >= 2
                && let Some(parts) = &rows
                && let [(id, _)] = parts.as_slice()
                && id != "重叠"
                && !diarizer.people.established_before_candidates(id)
            {
                return Ok(());
            }
            (
                rows,
                if personal {
                    active
                } else {
                    active + candidates
                },
            )
        } else {
            let full_text = self.asr.text(&audio);
            (
                (!echo(&full_text)).then(|| vec![("me".into(), full_text)]),
                1,
            )
        };
        let Some(mut rows) = rows else {
            ctrl.aec.store(false, Ordering::Release);
            ctrl.notice("疑似回声，已退回半双工");
            return Ok(());
        };
        let _selection = ctrl.input_device.lock().unwrap();
        if ctrl.mic_muted.load(Ordering::Acquire)
            || ctrl.reset.load(Ordering::Acquire)
            || revision != ctrl.input_revision.load(Ordering::Acquire)
            || !ctrl.running()
        {
            return Ok(());
        }
        // 中途首次确认本人后丢弃仍在解码的未核对片段。
        if !owner_only
            && !ctrl.scene.lock().unwrap().meeting()
            && ctrl.identity.lock().unwrap().owner_only()
        {
            return Ok(());
        }
        // 解码期间也可能启动新播报；只接受与当前播放器同一轮的识别。
        let player = ctrl.player.lock().unwrap();
        if (personal || player.busy()) && player.turn != turn {
            return Ok(());
        }
        drop(player);
        let mut focus = self.focus.clone();
        if personal {
            let mut state = ctrl.scene.lock().unwrap();
            if state.epoch != self.active_epoch || state.public() {
                return Ok(());
            }
            // 同一个已确认发言人在句中停顿可能产生多行；绝不合并未知或不同发言人。
            if distinct == 1
                && rows.len() > 1
                && !matches!(rows[0].0.as_str(), "重叠" | "S?")
                && rows.iter().all(|(id, _)| *id == rows[0].0)
            {
                let joined = rows
                    .iter()
                    .map(|(_, text)| text.as_str())
                    .collect::<Vec<_>>()
                    .join(" ");
                rows.truncate(1);
                rows[0].1 = joined;
            }
            let eligible = match rows.as_slice() {
                [(id, text)] if id != "重叠" && distinct < 2 => {
                    focus.accept_turn(
                        state.epoch,
                        now,
                        id,
                        text,
                        (self.playback_at_onset.is_some(), recent.as_str()),
                        owner_only,
                    ) || state.private_instruction(text) && !focus.paused(now)
                }
                _ => false,
            };
            if owner_only {
                ctrl.owner_result(
                    state.epoch,
                    revision,
                    if eligible {
                        "已确认本人"
                    } else {
                        "本人已确认 · 未判为对话"
                    },
                );
            }
            if !eligible {
                self.focus = focus;
                if self.focus.paused(now) {
                    self.reply_turn = None;
                }
                // 仍保留分声对公开场景的保护，但不把旁聊内容交给 hear、历史或 UI。
                if self.diarizer.is_some() {
                    let at = state.now();
                    state.observe(&rows, distinct, at);
                    // 已切为公开场景时，不把刚才冻结的私有回答播给其他人。
                    if state.public()
                        && let Some(hold) = &hold
                    {
                        hold.cancel_current();
                    }
                }
                return Ok(());
            }
        }
        if self.playback_at_onset.is_some() {
            // 仅附和不能进入 route，否则 player.begin() 会绕过播放保护。
            // 重叠按原逻辑走场景保护，不把它当作主动抢话。
            let overlap = rows.iter().any(|(id, _)| id == "重叠");
            if !overlap
                && !rows
                    .last()
                    .is_some_and(|(_, text)| takes_floor(text, asking, self.interrupted))
            {
                return Ok(());
            }
            if personal && hold.is_none() && busy && self.playback_at_onset == Some(turn) {
                hold = SpeechHold::acquire(ctrl, turn);
            }
            if personal && busy && hold.is_none() {
                return Ok(());
            }
            if !personal && !overlap && !self.interrupted && !self.interrupt(ctrl, owner_only) {
                return Ok(());
            }
        }
        if personal && self.playback_at_onset.is_some_and(|t| t != turn) {
            return Ok(());
        }
        let paused = if let Some(hold) = hold {
            Some((hold, focus))
        } else {
            if personal {
                self.focus = focus;
            }
            None
        };
        self.route(ctrl, rows, distinct, paused)
    }
    fn route(
        &mut self,
        ctrl: &Arc<Control>,
        mut rows: Vec<(String, String)>,
        distinct: usize,
        paused: Option<(SpeechHold, address::Focus)>,
    ) -> Result<()> {
        let mut state = ctrl.scene.lock().unwrap();
        let now = state.now();
        let epoch = state.epoch;
        state.speaking = false;
        if self.active_epoch != 0 && self.active_epoch != epoch {
            return Ok(());
        }
        rows.retain(|(id, text)| id == "重叠" || discussion::has_words(text));
        if rows.is_empty() {
            return Ok(());
        }
        if paused.as_ref().is_some_and(|(h, _)| {
            !h.current()
                || state.public()
                || ctrl.reset.load(Ordering::Acquire)
                || ctrl.mic_muted.load(Ordering::Acquire)
        }) {
            return Ok(());
        }
        state.human(now);
        for (id, text) in &mut rows {
            if id == "重叠" {
                text.clear()
            }
        }
        let Some((speaker, raw)) = rows.last().cloned() else {
            return Ok(());
        };
        let overlap = rows.iter().any(|(id, _)| id == "重叠");
        if self.diarizer.is_some() {
            state.observe(&rows, distinct, now);
            if let Some((hold, _)) = &paused
                && state.epoch != epoch
            {
                hold.cancel_current();
                return Ok(());
            }
        }
        let listen = ctrl.listen_only.load(Ordering::Acquire);
        if overlap {
            state.discussion.clear_turn();
        }
        let mut recognized = json!({});
        if !overlap && let Some(d) = &self.diarizer {
            let mut call = ctrl.identity.lock().unwrap();
            for (id, _) in &rows {
                if let Some(center) = d.people.confirmed(id)
                    && let Some(name) = call.observe(id, center)
                {
                    state.suggest_name(id, &name);
                    recognized[id] = json!(name);
                }
            }
        }
        let protected = state.public();
        let mut candidate = None;
        let mut command = None;
        let mut retain = true;
        if !listen && !overlap && !raw.trim().is_empty() {
            if self.commands
                && !protected
                && let Some(name) = narration::command(&raw)
            {
                command = Some(name);
            } else {
                let action = state.hear(&raw, false, now);
                retain = !matches!(action, scene::Action::Local(_));
                match action {
                    scene::Action::Local(msg) => {
                        ctrl.emit(json!({"kind":"notice","text":msg,"epoch":state.epoch}))
                    }
                    action if state.group() && state.can_send() && !state.recording_only() => {
                        let same = state.epoch == epoch;
                        if same && !state.can_offer() {
                            state.discussion.start();
                        }
                        if same || matches!(action, scene::Action::Reply(_)) {
                            candidate = state.discussion.route(rows.clone(), now);
                        }
                    }
                    // 未开启短追问时不经过 Meeting 的问题缓存，也不附带其他人的转写。
                    scene::Action::Reply(text) => candidate = Some(text),
                    _ => {}
                }
            }
        }
        let private_input = candidate.is_some() && !state.public();
        // 只有经本人/对象/回声过滤，且场景实际允许提交的普通插话才可申请改答。
        // 本地命令、记录、会议和仅转写不走模型。未授权时保持原回答。
        if let Some((hold, focus)) = paused
            && let Some(text) = candidate.take()
        {
            if private_input && state.epoch == epoch {
                self.decision =
                    barge::Pending::start(ctrl, &state, hold, focus, speaker, text, recognized);
            }
            return Ok(());
        }
        let keep = rows.len() - usize::from(private_input);
        let recorded = if retain && command.is_none() {
            state.record(&rows[..keep], now)
        } else {
            Vec::new()
        };
        if epoch != state.epoch || command.is_some() {
            ctrl.accepted.lock().unwrap().take();
            ctrl.player.lock().unwrap().cancel();
        }
        if !state.group() && self.diarizer.is_none() && rows.len() == 1 {
            rows[0].0 = "me".into();
        }
        ctrl.emit(json!({"kind":"transcript","rows":rows,"recognized":recognized,"recorded":recorded,"addressed":candidate.is_some(),"at":now,"epoch":state.epoch}));
        if let Some(action) = command {
            ctrl.emit(json!({"kind":"command","action":action,"epoch":state.epoch}));
        }
        if let Some(text) = candidate {
            self.submit(ctrl, &state, now, (text, speaker, recognized), None);
        }
        self.interrupted = false;
        Ok(())
    }
}

struct Worker {
    owner: String,
    last: Instant,
    ctrl: Arc<Control>,
    events: tokio::sync::mpsc::Receiver<Value>,
    replies: mpsc::SyncSender<Reply>,
    thread: Option<thread::JoinHandle<()>>,
}
impl Drop for Worker {
    fn drop(&mut self) {
        self.ctrl.stop.store(true, Ordering::Release);
    }
}
impl Worker {
    // 只在输入和回声参考正常、真人让出发言权时播报。私人回报不打断正在生成的回答。
    fn speak_notice(&self, state: &mut scene::Scene, now: u64, chat_idle: bool) {
        if self.ctrl.live {
            return;
        }
        let c = &self.ctrl;
        if !c.input_online.load(Ordering::Acquire) {
            state.speaking = false;
            return;
        }
        if !c.running() || !c.duplex() || !c.can_play() || c.mic_muted.load(Ordering::Acquire) {
            return;
        }
        let mut p = c.player.lock().unwrap();
        if p.busy() || Instant::now() < p.tail {
            return;
        }
        let text = state.take_cue(now).map(str::to_owned).or_else(|| {
            if chat_idle {
                state.take_feedback(now)
            } else {
                None
            }
        });
        let Some(text) = text else { return };
        let turn = p.begin();
        if self.replies.try_send(Reply { turn, text }).is_err()
            || self
                .replies
                .try_send(Reply {
                    turn,
                    text: String::new(),
                })
                .is_err()
        {
            p.cancel();
        }
    }
    fn launch(
        root: PathBuf,
        owner: String,
        args: Value,
        scene: Arc<Lock<scene::Scene>>,
        judge: Option<barge::Judge>,
        timeline: Arc<Lock<transcript::Timeline>>,
    ) -> Result<Self> {
        let (tx, events) = tokio::sync::mpsc::channel(64);
        let (replies, rx) = mpsc::sync_channel(128);
        let mut ctrl = Control::new(tx, args["aec"] == true);
        ctrl.scene = scene;
        ctrl.live = args["live"] == true;
        ctrl.timeline = timeline;
        ctrl.judge = judge;
        let ctrl = Arc::new(ctrl);
        ctrl.listen_only
            .store(args["listen_only"] == true, Ordering::Release);
        ctrl.speaker_muted
            .store(args["speaker_muted"] == true, Ordering::Release);
        let c = ctrl.clone();
        let thread = thread::Builder::new()
            .name("local-bot-voice".into())
            .spawn(move || {
                if let Err(e) = run(c.clone(), &root, &args, rx) {
                    c.fail(&format!("语音引擎：{e}"));
                }
            })?;
        Ok(Self {
            owner,
            last: Instant::now(),
            ctrl,
            events,
            replies,
            thread: Some(thread),
        })
    }
    async fn stop(mut self) {
        self.ctrl.stop.store(true, Ordering::Release);
        if let Some(t) = self.thread.take() {
            self.ctrl.player.lock().unwrap().cancel();
            let _ = timeout(
                Duration::from_secs(2),
                tokio::task::spawn_blocking(move || t.join()),
            )
            .await;
        }
    }
}
fn run(c: Arc<Control>, root: &Path, args: &Value, replies: mpsc::Receiver<Reply>) -> Result<()> {
    if c.live {
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        return live::run(c, root);
        #[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
        bail!("Live 需要 Apple Silicon");
    }
    // 仅转写时不需要合成器，也不应访问外部语音服务。
    let mut pipeline = Pipeline::new(root, args)?;
    if cfg!(target_os = "macos") {
        match identity::Call::load(root) {
            Ok(mut call) => {
                if call.owner_only() && pipeline.diarizer.is_none() {
                    call.unavailable();
                    c.notice("本人识别需要分声资源，已暂停非会议语音，请启用分声后重新通话");
                } else if pipeline.diarizer.is_some() && !call.owner_only() {
                    c.notice("尚未确认本人声音，可在发言人中选择「这是我 · 记住」");
                }
                *c.identity.lock().unwrap() = call;
            }
            Err(_) => {
                c.identity.lock().unwrap().unavailable();
                c.notice("声音档案不可用，非会议语音已暂停，请检查钥匙串或改用文字");
            }
        }
    }
    let requested = !c.listen_only.load(Ordering::Acquire) && args["tts"] == resources::TTS;
    let has_voice = requested && resources::ready(root, resources::TTS);
    c.tts_disabled.store(!has_voice, Ordering::Release);
    if requested && !has_voice {
        c.notice("VoxCPM2 4bit 未就绪，保留转写和文字回复。请在中枢设置中下载");
    }
    if !c.running() {
        return Ok(());
    }
    // 给句末及多人分段解码留出有界缓冲（256 × 32ms），不阻塞设备回调。
    let (tx, rx) = mpsc::sync_channel(256);
    thread::scope(|scope| {
        if has_voice {
            let ctrl = c.clone();
            scope.spawn(move || {
                let result =
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| -> Result<()> {
                        let voice = tts::Voice::load(root)?;
                        synth(ctrl.clone(), voice, replies);
                        Ok(())
                    }))
                    .unwrap_or_else(|_| Err(anyhow::anyhow!("推理线程异常")));
                if let Err(e) = result {
                    ctrl.tts_disabled.store(true, Ordering::Release);
                    ctrl.player.lock().unwrap().cancel();
                    ctrl.notice(&format!("播报不可用：{e}。保留转写和文字回复"));
                }
            });
        }
        let ctrl = c.clone();
        scope.spawn(move || audio::run(ctrl, tx, has_voice));
        while c.running() {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok((x, t, revision, gap)) => {
                    if !c.accepts_input(revision) {
                        continue;
                    }
                    if gap {
                        c.reset.store(true, Ordering::Release);
                    }
                    if let Err(e) = pipeline.feed(&c, &x, t, revision) {
                        c.fail(&format!("语音推理：{e}"));
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    // 无后续麦克风帧时也要释放暂停，否则看门狗会永远等待。
                    if pipeline.hold.is_some() || pipeline.decision.is_some() {
                        pipeline.discard_stream(&c);
                        pipeline.vad.reset();
                        c.scene.lock().unwrap().speaking = false;
                    }
                    continue;
                }
                Err(_) => {
                    c.fail("音频流已关闭");
                    break;
                }
            }
        }
    });
    Ok(())
}
// Dropping an in-flight stdio request must also stop the audition. The blocking
// worker holds the sole strong reference until it has released the output device.
struct PreviewGuard(Arc<AtomicBool>);
impl Drop for PreviewGuard {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Release);
    }
}
#[derive(Default)]
struct Bot {
    #[cfg(target_os = "macos")]
    this: OnceLock<std::sync::Weak<Bot>>,
    #[cfg(target_os = "macos")]
    dial_gate: Mutex<Option<desktop_call::PendingDial>>,
    #[cfg(target_os = "macos")]
    failed_live_owner: Lock<Option<(String, &'static str)>>,
    scene: Arc<Lock<scene::Scene>>,
    rules_loaded: OnceLock<()>,
    resources: Lock<resources::Manager>,
    preview: Lock<std::sync::Weak<AtomicBool>>,
    voice: Mutex<Option<Worker>>,
    chat: Mutex<chat::Chat>,
    manager: OnceLock<HostManager>,
}
impl ManagerAware for Bot {
    fn inject_manager(&self, manager: HostManager) {
        // stdio 读线程只交付句柄，不等待对话锁或执行宿主调用。
        let _ = self.manager.set(manager);
    }
}
impl Bot {
    fn load_rules(&self) -> Result<()> {
        let mut state = self.scene.lock().unwrap();
        if self.rules_loaded.get().is_none() {
            state.rules(&models::root()?, "load", &Value::Null)?;
            let _ = self.rules_loaded.set(());
        }
        Ok(())
    }
    async fn scene_operation(&self, args: &Value) -> Result<Value> {
        self.load_rules()?;
        let op = args["action"].as_str().unwrap_or("view");
        // Serialize file access with private turn startup. Always take chat before voice.
        let storage = if matches!(op, "notes_save" | "stored_preview") {
            Some(self.chat.lock().await)
        } else {
            None
        };
        let w = self.voice.lock().await;
        let mut state = self.scene.lock().unwrap();
        let before = state.epoch;
        let now = state.now();
        let mut saved = None;
        let mut page = None;
        if op != "view" {
            ensure!(args["epoch"] == before, "状态已切换，请重试");
            if let Some(w) = w.as_ref() {
                ensure!(args["owner"] == w.owner, "语音实例已变更");
                ensure!(!w.ctrl.live, "单人通话不切换场景");
            }
            match op {
                "notes_preview" | "notes_edit" | "notes_name" => {
                    page = Some(state.meeting_rows(args, now)?);
                }
                "stored_preview" => {
                    page = Some(
                        state
                            .stored_page(storage.as_ref().context("缺少会话")?.storage()?, args)?,
                    );
                }
                "notes_save" => {
                    saved = state.note_action(
                        storage.as_ref().context("缺少会话")?.storage()?,
                        op,
                        args,
                        now,
                    )?;
                }
                "notes_start" | "notes_stop" | "notes_clear" => {
                    saved = state.note_action(&models::root()?, op, args, now)?;
                }
                "propose" | "save" | "forget" | "toggle" | "apply" | "dismiss" => {
                    state.rules(&models::root()?, op, args)?
                }
                _ => state.control(op, now)?,
            }
        }
        if state.epoch != before
            && let Some(w) = w.as_ref()
        {
            w.ctrl.player.lock().unwrap().cancel();
        }
        let mut v = state.view();
        v["saved"] = json!(saved);
        if let Some(page) = page {
            v["page"] = page;
        }
        Ok(v)
    }
    async fn reap_expired(&self) {
        let mut slot = self.voice.lock().await;
        if slot
            .as_ref()
            .is_some_and(|w| w.last.elapsed() > Duration::from_secs(5))
            && let Some(w) = slot.take()
        {
            w.stop().await;
            self.scene.lock().unwrap().end();
        }
    }

    async fn handle(&self, op: &str, args: Value) -> Result<Value> {
        if op == HANDSHAKE_OPERATION {
            return Ok(json!({
                "plugin_id": "local-bot",
                "plugin_version": env!("CARGO_PKG_VERSION"),
                "sidecar_version": env!("CARGO_PKG_VERSION"),
                "protocol_version": PROTOCOL_VERSION,
                "business_protocol": 1,
                "capabilities": ["tool:report"],
                "instance_id": format!("local-bot-{}",std::process::id()),
                "status": "ready"
            }));
        }
        if op == "identity" {
            ensure!(cfg!(target_os = "macos"), "此平台未启用安全存储");
            let sample = {
                let slot = self.voice.lock().await;
                if args["action"] == "remember" {
                    let w = slot.as_ref().context("通话已结束")?;
                    let state = w.ctrl.scene.lock().unwrap();
                    ensure!(
                        args["owner"] == w.owner
                            && args["epoch"] == state.epoch
                            && state.in_call
                            && w.ctrl.running()
                            && state.sensing,
                        "通话已变更"
                    );
                    Some((
                        w.ctrl.clone(),
                        w.ctrl.identity.lock().unwrap().sample(&args)?,
                    ))
                } else {
                    ensure!(slot.is_none(), "请在通话结束后管理已记住的声音");
                    None
                }
            };
            let root = models::root()?;
            return tokio::task::spawn_blocking(move || {
                let result =
                    identity::manage(&root, &args, sample.as_ref().map(|(_, s)| s.as_slice()))?;
                if result["remembered"] == true
                    && let Some((ctrl, v)) = sample
                {
                    let _selection = ctrl.input_device.lock().unwrap();
                    ctrl.identity.lock().unwrap().saved(&args, &v)?;
                    if args["mine"] == true {
                        ctrl.accepted.lock().unwrap().take();
                        ctrl.reset.store(true, Ordering::Release);
                        ctrl.preview(String::new());
                    }
                }
                Ok(result)
            })
            .await?;
        }
        if op == "scene" {
            return self.scene_operation(&args).await;
        }
        if op == "manager_list" {
            // 只读，不能通过面板构造任意宿主调用。异步等待前后均核对私人场景。
            let check = || -> Result<()> {
                let state = self.scene.lock().unwrap();
                ensure!(
                    !state.public() && args["epoch"] == state.epoch,
                    "当前不能查看任务"
                );
                Ok(())
            };
            check()?;
            let manager = self.manager.get().context("宿主未提供 Core Manager")?;
            let data = manager.list(args["workspaces"] == true).await?;
            check()?;
            return Ok(data);
        }
        if op == "report" {
            let mut chat = self.chat.lock().await;
            chat.scene = self.scene.clone();
            let notice = chat.report(&args)?;
            if let Some(session) = notice.as_ref() {
                let slot = self.voice.lock().await;
                let audio = slot
                    .as_ref()
                    .filter(|w| {
                        !w.ctrl.live
                            && w.ctrl.can_play()
                            && !w.ctrl.mic_muted.load(Ordering::Acquire)
                    })
                    .map(|_| self.scene.lock().unwrap().feedback_generation());
                chat.enqueue_briefing(session.clone(), audio);
            }
            let summary = if notice.is_some() {
                "中枢已接收任务回报"
            } else {
                "该回报已接收"
            };
            return Ok(
                json!({"ok":true,"summary":summary,"stdout":summary,"stderr":"","exit_code":0}),
            );
        }
        if op.starts_with("chat_") {
            let mut chat = self.chat.lock().await;
            chat.scene = self.scene.clone();
            chat.reset_expired(self.scene.lock().unwrap().epoch);
            if op == "chat_open" {
                self.load_rules()?;
            }
            let mut args = args;
            let mut spoken_guard = None;
            if op == "chat_send" {
                let w = self.voice.lock().await;
                let live = w.as_ref().is_some_and(|w| w.ctrl.live);
                if live {
                    args["native_speech"] = json!(false);
                }
                let mut state = self.scene.lock().unwrap();
                let now = state.now();
                let before = state.epoch;
                let spoken = args["spoken"] == true;
                if !spoken && let Some(epoch) = args["epoch"].as_u64() {
                    ensure!(epoch == state.epoch, "状态已改变，请检查后再发");
                }
                if args["share_notes"] == true {
                    ensure!(
                        w.as_ref().is_none_or(|w| args["voice_owner"] == w.owner),
                        "语音实例已变更"
                    );
                    ensure!(
                        resources::load(&models::root()?)?["transcribe_only"] != true,
                        "仅本机转写"
                    );
                    args["text"] = json!(if args.get("batch").is_some() {
                        state.stored_material(chat.storage()?, &args)?
                    } else {
                        state.meeting_material(&args)?
                    });
                    args["isolated"] = json!(true);
                    args["native_speech"] = json!(false);
                } else if spoken {
                    let w = w.as_ref().context("通话已结束")?;
                    ensure!(
                        args["voice_owner"] == w.owner
                            && args["epoch"] == state.epoch
                            && !state.transcribe
                            && (!state.public() || state.can_send() || state.accepts_call()),
                        "语音状态已改变"
                    );
                    ensure!(
                        args["audio_turn"] == w.ctrl.player.lock().unwrap().turn,
                        "语音轮次已过期"
                    );
                    let mut accepted = w.ctrl.accepted.lock().unwrap();
                    ensure!(
                        !w.ctrl.mic_muted.load(Ordering::Acquire)
                            && accepted.as_ref().is_some_and(
                                |(turn, epoch, text, _)| args["audio_turn"] == *turn
                                    && *epoch == state.epoch
                                    && args["text"].as_str() == Some(text)
                            ),
                        "语音定稿无效或已经处理"
                    );
                    spoken_guard = Some((
                        w.ctrl.clone(),
                        w.ctrl.input_revision.load(Ordering::Acquire),
                    ));
                    args["voice_source"] = accepted.take().context("无效语音")?.3;
                } else if args["share_review"] == true {
                    ensure!(args["epoch"] == state.epoch, "评审已过期");
                    args["text"] = json!(state.take_review()?);
                    args["isolated"] = json!(true);
                } else if let Some(text) = args["text"].as_str() {
                    ensure!(
                        !state.public() || !text.contains("【资料："),
                        "请先恢复私人对话"
                    );
                    ensure!(text.len() <= 65536, "消息过长");
                    let action = if live
                        || (resources::NATIVE && args["single_live"] == true && !state.public())
                        || text.contains("【资料：")
                    {
                        scene::Action::Reply(text.to_owned())
                    } else {
                        state.hear(text, true, now)
                    };
                    if state.epoch != before
                        && let Some(w) = w.as_ref()
                    {
                        w.ctrl.player.lock().unwrap().cancel();
                    }
                    if !matches!(action, scene::Action::Reply(_)) {
                        let local = match action {
                            scene::Action::Local(t) => t,
                            _ => "已在本机暂存，未发送模型。".into(),
                        };
                        return Ok(
                            json!({"local":local,"scene":state.view(),"native_speech":true}),
                        );
                    }
                }
                if state.public() || args["isolated"] == true {
                    ensure!(
                        !args["text"].as_str().unwrap_or("").contains("【资料："),
                        "请恢复私人对话后再发送附件"
                    );
                    args["isolated"] = json!(true);
                }
                args["epoch"] = json!(state.epoch);
            }
            if op == "chat_cancel" && args["barge"] == true {
                chat.advance_speech();
                let slot = self.voice.lock().await;
                let Some(w) = slot.as_ref() else {
                    return Ok(json!({"protected":true}));
                };
                let _selection = w.ctrl.input_device.lock().unwrap();
                let state = self.scene.lock().unwrap();
                if w.owner != args["owner"]
                    || args["epoch"] != state.epoch
                    || !chat.interruptible()
                    || state.public()
                    || !w.ctrl.consume_replacement(&args)
                {
                    return Ok(json!({"protected":true}));
                }
            }
            if op == "chat_compact" {
                ensure!(
                    !self.scene.lock().unwrap().public(),
                    "当前场景不访问私人历史"
                );
            }
            let response = chat
                .handle(op, &args, self.manager.get(), spoken_guard.clone())
                .await;
            if response.is_err()
                && let Some((ctrl, revision)) = spoken_guard
            {
                chat.retain_unsent(&args, &ctrl, revision);
            }
            let mut result = response?;
            if op == "chat_open" {
                result["live_available"] = json!(
                    resources::NATIVE
                        && resources::load(&models::root()?)
                            .is_ok_and(|cfg| cfg["transcribe_only"] == false)
                );
            }
            if matches!(op, "chat_open" | "chat_poll") {
                result["manager_available"] = json!(self.manager.get().is_some());
            }
            if op == "chat_send" && args["native_speech"] == true {
                let w = self.voice.lock().await;
                let state = self.scene.lock().unwrap();
                if args["epoch"] == state.epoch
                    && !state.recording_only()
                    && args["share_review"] != true
                {
                    args["chat_turn"] = result["turn"].clone();
                    chat.narrator = w
                        .as_ref()
                        .and_then(|w| narration::Narrator::attach(w, &args));
                }
                result["native_speech"] = json!(true);
            }
            result["scene"] = self.scene.lock().unwrap().view();
            return Ok(result);
        }
        if op == "voice_preview_stop" {
            if let Some(flag) = self.preview.lock().unwrap().upgrade() {
                flag.store(true, Ordering::Release);
            }
            return Ok(json!({}));
        }
        if op == "voice_preview" {
            let root = models::root()?;
            let stop = Arc::new(AtomicBool::new(false));
            {
                let slot = self.voice.lock().await;
                let cfg = resources::load(&root)?;
                let mut preview = self.preview.lock().unwrap();
                ensure!(
                    slot.is_none()
                        && preview.upgrade().is_none()
                        && !self.resources.lock().unwrap().busy(),
                    "通话、下载或试听进行中"
                );
                ensure!(
                    cfg["transcribe_only"] != true && cfg["tts"] != "off",
                    "播报未开启"
                );
                *preview = Arc::downgrade(&stop);
            }
            let _guard = PreviewGuard(stop.clone());
            let result = tokio::task::spawn_blocking(move || audio::preview(&root, stop)).await;
            result??;
            return Ok(json!({}));
        }
        if op.starts_with("voice_") {
            let slot = self.voice.lock().await;
            return self.resources.lock().unwrap().handle(
                &models::root()?,
                op,
                &args,
                slot.is_some() || self.preview.lock().unwrap().upgrade().is_some(),
            );
        }
        let owner = args["owner"]
            .as_str()
            .filter(|x| !x.is_empty() && x.len() <= 80)
            .context("缺少语音实例标识")?;
        let (timeline, share_model) = if op == "start" && args["live"] == true {
            let chat = self.chat.lock().await;
            chat.storage()?;
            let model = if args["share_live"] == true {
                Some(
                    chat.voice_model(&args)
                        .context("请确认本次通话关联的对话模型")?,
                )
            } else {
                None
            };
            (chat.timeline.clone(), model)
        } else {
            (Arc::default(), None)
        };
        let selected = if op == "start" && args["live"] != true {
            self.chat.lock().await.voice_model(&args)
        } else {
            None
        };
        let mut slot = self.voice.lock().await;
        if op == "start" {
            ensure!(slot.is_none(), "已有语音实例，请先停止");
            let root = models::root()?;
            ensure!(
                self.preview.lock().unwrap().upgrade().is_none(),
                "请先结束试听"
            );
            self.load_rules()?;
            let cfg = resources::load(&root)?;
            if args["live"] == true {
                let mut state = self.scene.lock().unwrap();
                ensure!(
                    resources::NATIVE
                        && !state.public()
                        && cfg["transcribe_only"] == false
                        && args["listen_only"] != true
                        && args["discussion"] != true
                        && args["epoch"] == state.epoch,
                    "当前场景不可用 Live，请重新确认"
                );
                let resources = self.resources.lock().unwrap();
                if resources.installing(resources::LIVE)
                    || resources.installing("asr")
                    || !resources::ready(&root, "asr")
                    || !resources::ready(&root, resources::LIVE)
                {
                    return Ok(json!({"missing":true,"live":true}));
                }
                let muted = args["speaker_muted"] == true
                    || (cfg!(all(target_os = "macos", target_arch = "aarch64"))
                        && cfg["tts"] == "off");
                let start = json!({"live":true, "aec":true, "speaker_muted":muted});
                *slot = Some(Worker::launch(
                    root,
                    owner.to_owned(),
                    start.clone(),
                    self.scene.clone(),
                    None,
                    timeline.clone(),
                )?);
                timeline
                    .lock()
                    .unwrap()
                    .begin_call(&slot.as_ref().unwrap().ctrl.call_id, share_model.as_ref());
                state.begin(&start);
                return Ok(
                    json!({"live":true,"call_id":slot.as_ref().unwrap().ctrl.call_id,"speaker_muted":start["speaker_muted"],"listen_only":false,"scene":state.view()}),
                );
            }
            let resources = self.resources.lock().unwrap();
            if resources.installing("asr")
                || resources.installing(resources::TTS)
                || (args["discussion"] == true && resources.installing("discussion"))
            {
                return Ok(json!({"missing":true}));
            }
            let mut start = args.clone();
            start["tts"] = cfg["tts"].clone();
            start["commands"] = cfg["commands"].clone();
            let discussion_ready =
                resources::ready(&root, "discussion") && !resources.installing("discussion");
            start["sense"] =
                json!(discussion_ready && (cfg["sense"] != false || args["discussion"] == true));
            start["listen_only"] =
                json!(cfg["transcribe_only"] == true || args["listen_only"] == true);
            start["aec"] = cfg["aec"].clone();
            if !resources::ready(&root, "asr") || (args["discussion"] == true && !discussion_ready)
            {
                return Ok(json!({"missing":true}));
            }
            let mut state = self.scene.lock().unwrap();
            *slot = Some(Worker::launch(
                root,
                owner.to_owned(),
                start.clone(),
                self.scene.clone(),
                selected
                    .filter(|_| cfg["judge_barge"] == true && start["listen_only"] != true)
                    .map(barge::Judge::new),
                timeline,
            )?);
            state.begin(&start);
            return Ok(
                json!({"listen_only":start["listen_only"],"identity":cfg!(target_os="macos") && start["sense"]==true,"scene":state.view()}),
            );
        }
        let w = slot.as_mut().context("语音未启动")?;
        ensure!(w.owner == owner, "语音实例已变更");
        match op {
            "stop" => {
                if let Some(worker) = slot.take() {
                    let was_live = worker.ctrl.live;
                    worker.stop().await;
                    let view = {
                        let mut state = self.scene.lock().unwrap();
                        state.end();
                        state.view()
                    };
                    drop(slot);
                    if was_live {
                        self.chat.lock().await.flush_voice();
                    }
                    return Ok(json!({"scene":view}));
                }
            }
            "input_devices" => {
                let selected = w.ctrl.input_device.lock().unwrap().clone();
                drop(slot);
                let devices = tokio::task::spawn_blocking(audio::input_devices).await??;
                return Ok(json!({"devices":devices,"selected":selected}));
            }
            "select_input" => {
                let name = args["device"].as_str().context("缺少输入设备")?;
                ensure!(name.len() <= 1024 && !name.contains('\0'), "无效输入设备");
                let mut selected = w.ctrl.input_device.lock().unwrap();
                *selected = name.to_owned();
                w.ctrl.invalidate_input();
                return Ok(json!({"revision":w.ctrl.input_revision.load(Ordering::Acquire)}));
            }
            "poll" => {
                w.last = Instant::now();
                let mut event = match timeout(Duration::from_millis(80), w.events.recv()).await {
                    Ok(Some(event)) => event,
                    _ if w.thread.as_ref().is_some_and(|t| t.is_finished()) => {
                        bail!("语音引擎已停止")
                    }
                    _ => json!({}),
                };
                let c = &w.ctrl;
                let state = c.scene.lock().unwrap();
                if event["epoch"].as_u64().is_some_and(|e| e != state.epoch) {
                    event = json!({});
                }
                let single = !state.public();
                let personal = single && !state.transcribe;
                let epoch = state.epoch;
                event["scene"] = state.view();
                drop(state);
                let revision = c.input_revision.load(Ordering::Acquire);
                if event["capture_revision"]
                    .as_u64()
                    .is_some_and(|r| r != u64::from(revision))
                {
                    // 过期的语音输入未送到界面，不应留下一直等待回复的半双工播放轮次。
                    if event["kind"] == "input" {
                        let mut player = c.player.lock().unwrap();
                        if event["turn"] == player.turn {
                            player.cancel();
                        }
                    }
                    event = json!({"scene":c.scene.lock().unwrap().view()});
                }
                if let Some(text) = c.partial.lock().unwrap().take() {
                    event["partial"] = Value::String(text);
                }
                // 电平只随心跳读取，绝不挤占转写与控制事件队列。
                let phase = c.activity.load(Ordering::Acquire);
                let (playback_status, paused) = {
                    let p = c.player.lock().unwrap();
                    (p.playback_status(Instant::now(), c.duplex()), p.held)
                };
                let input = c.input_level.swap(0, Ordering::Relaxed);
                event["audio"] = json!({
                    "mic_online": c.input_online.load(Ordering::Acquire),
                    "speaker_online": c.speaker_online.load(Ordering::Acquire),"tts_disabled":c.tts_disabled.load(Ordering::Acquire),
                    "mic_revision": revision,
                    "input": if single && phase != 1 { 0 } else { input },
                    "output": c.output_level.swap(0, Ordering::Relaxed),
                    "phase": phase,
                    "playback_status":playback_status,"paused":paused,
                    "owner_status": if personal {c.owner_status(epoch,revision)} else {None},
                    "aec": c.duplex(),
                    "resyncing": c.resyncing.load(Ordering::Acquire) && c.aec.load(Ordering::Acquire),
                });
                return Ok(event);
            }
            "controls" => {
                let c = &w.ctrl;
                if args["mic_muted"] == true || args["speaker_muted"] == true {
                    c.scene.lock().unwrap().clear_feedback();
                }
                if args["retry_output"] == true && !c.speaker_online.load(Ordering::Acquire) {
                    c.retry_output.store(true, Ordering::Release);
                }
                if let Some(mute) = args["mic_muted"].as_bool() {
                    let _selection = c.input_device.lock().unwrap();
                    c.accepted.lock().unwrap().take();
                    c.owner_hint.lock().unwrap().take();
                    c.scene.lock().unwrap().discussion.clear_turn();
                    #[cfg(target_os = "macos")]
                    if let Some(panel) = c.panel.get() {
                        panel.lock().unwrap().clear_input();
                    }
                    c.mic_muted.store(mute, Ordering::Release);
                    c.reset.store(true, Ordering::Release);
                    c.preview(String::new());
                }
                if let Some(mute) = args["speaker_muted"].as_bool() {
                    c.speaker_muted.store(mute, Ordering::Release);
                    if mute {
                        c.player.lock().unwrap().cancel();
                    }
                }
            }
            "begin_reply" => {
                ensure!(!w.ctrl.live, "Live 不朗读私人消息");
                let c = &w.ctrl;
                let mut p = c.player.lock().unwrap();
                if args["cancel"] == true && args["turn"].as_u64().is_some_and(|id| id != p.turn) {
                    return Ok(json!({}));
                }
                if args["cancel"] == true || !c.can_play() {
                    p.cancel();
                } else {
                    return Ok(json!({"turn":p.begin()}));
                }
            }
            "reply" => {
                ensure!(!w.ctrl.live, "Live 不朗读私人消息");
                let text = args["text"].as_str().context("缺少回复")?;
                ensure!(text.len() <= 16384, "语音回复过长");
                let turn = args["turn"].as_u64().context("缺少语音轮次")?;
                let player = w.ctrl.player.lock().unwrap();
                if turn != player.turn || !player.pending {
                    return Ok(json!({"stale":true}));
                }
                drop(player);
                match w.replies.try_send(Reply {
                    turn,
                    text: text.to_owned(),
                }) {
                    Ok(()) => {}
                    Err(mpsc::TrySendError::Full(_)) => {
                        return Ok(json!({"retry":true}));
                    }
                    Err(mpsc::TrySendError::Disconnected(_)) => bail!("语音队列不可用"),
                }
            }
            _ => bail!("未知操作"),
        }
        Ok(json!({}))
    }
}
#[async_trait::async_trait]
impl SidecarService for Bot {
    fn manager_receiver(&self) -> Option<&dyn ManagerAware> {
        Some(self)
    }

    async fn dispatch(&self, r: Request) -> Response {
        if r.protocol_version != PROTOCOL_VERSION {
            return Response::error(r.request_id, ErrorCode::ProtocolMismatch, "协议不符", false);
        }
        #[cfg(target_os = "macos")]
        let result = self.desktop(&r.operation, r.payload).await;
        #[cfg(not(target_os = "macos"))]
        let result = self.handle(&r.operation, r.payload).await;
        match result {
            Ok(v) => Response::success(r.request_id, v),
            Err(e) => Response::error(r.request_id, ErrorCode::ServiceError, e.to_string(), false),
        }
    }
}
fn main() -> Result<()> {
    #[cfg(target_os = "macos")]
    if std::env::args().nth(1).as_deref() == Some("--call-panel") {
        panel::run();
        return Ok(());
    }
    run_service()
}
#[tokio::main]
async fn run_service() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--prepare-voice") {
        let root = std::env::args_os()
            .nth(2)
            .map(PathBuf::from)
            .context("请提供天工存储根目录")?
            .join("data/local-bot/voice");
        let cache = std::env::args_os().nth(3).map(PathBuf::from);
        return tokio::task::spawn_blocking(move || resources::prepare(&root, cache.as_deref()))
            .await?;
    }
    tiangong_plugin_sidecar::run(SidecarConfig::new("local-bot"), || {
        let bot = Arc::new(Bot::default());
        let weak = Arc::downgrade(&bot);
        #[cfg(target_os = "macos")]
        let _ = bot.this.set(weak.clone());
        tokio::spawn(async move {
            let mut last = Instant::now();
            loop {
                tokio::time::sleep(Duration::from_millis(90)).await;
                let Some(bot) = weak.upgrade() else { break };
                if let Ok(mut chat) = bot.chat.try_lock()
                    && (chat.narrator.is_some() || chat.has_pending_reply())
                {
                    chat.advance_speech();
                }
                if last.elapsed() < Duration::from_secs(1) {
                    continue;
                }
                last = Instant::now();
                bot.reap_expired().await;
                let voice_active = {
                    let chat = bot.chat.try_lock().ok();
                    let slot = bot.voice.lock().await;
                    let mut state = bot.scene.lock().unwrap();
                    let before = state.epoch;
                    let now = state.now();
                    state.tick(now);
                    if let Some(w) = slot.as_ref() {
                        let idle = chat.as_ref().is_some_and(|c| c.idle_for_feedback());
                        w.speak_notice(&mut state, now, idle);
                    }
                    if state.epoch != before
                        && let Some(w) = slot.as_ref()
                    {
                        w.ctrl.player.lock().unwrap().cancel();
                    }
                    slot.is_some()
                };
                if let Ok(mut chat) = bot.chat.try_lock() {
                    chat.tick(voice_active).await;
                }
            }
        });
        Ok(bot)
    })
    .await
}

// Core 的运行中任务以会话 ID（不含临时目录）为键。仅串行化使用 primary 的测试。
#[cfg(test)]
static PRIMARY_TEST: Mutex<()> = Mutex::const_new(());

#[cfg(test)]
mod tests;
