//! Local Bot owns its conversation and audio workers independently.
mod audio;
mod chat;
mod discussion;
mod models;
mod speech;
mod tts;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::VecDeque,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as Lock,
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use tiangong_plugin_sidecar::{
    SidecarConfig, SidecarService,
    protocol::{ErrorCode, HANDSHAKE_OPERATION, PROTOCOL_VERSION, Request, Response},
};
use tokio::{sync::Mutex, time::timeout};

struct Player {
    pcm: VecDeque<f32>,
    paused: bool,
    pending: bool,
    turn: u64,
    tail: Instant,
    deadline: Option<Instant>,
    recent: String,
}
impl Player {
    fn new() -> Self {
        Self {
            pcm: VecDeque::new(),
            paused: false,
            pending: false,
            turn: 0,
            tail: Instant::now(),
            deadline: None,
            recent: String::new(),
        }
    }
    fn next(&mut self) -> Option<f32> {
        if self.paused {
            None
        } else {
            self.pcm.pop_front()
        }
    }
    fn busy(&self) -> bool {
        self.pending || !self.pcm.is_empty()
    }
    fn cancel(&mut self) {
        self.turn += 1;
        self.paused = false;
        self.pending = false;
        self.deadline = None;
        self.pcm.clear();
    }
    fn begin(&mut self) -> u64 {
        self.cancel();
        self.pending = true;
        self.deadline = Some(Instant::now() + Duration::from_secs(120));
        self.turn
    }
}
struct Control {
    player: Arc<Lock<Player>>,
    events: tokio::sync::mpsc::Sender<Value>,
    stop: AtomicBool,
    aec: AtomicBool,
    lost: AtomicBool,
    reset: AtomicBool,
    mic_muted: AtomicBool,
    speaker_muted: AtomicBool,
    input_level: AtomicU32,
    output_level: AtomicU32,
    activity: AtomicU32,
    listen_only: AtomicBool,
}
impl Control {
    fn new(events: tokio::sync::mpsc::Sender<Value>, aec: bool) -> Self {
        Self {
            player: Arc::new(Lock::new(Player::new())),
            events,
            stop: AtomicBool::new(false),
            aec: AtomicBool::new(aec),
            lost: AtomicBool::new(false),
            reset: AtomicBool::new(false),
            mic_muted: AtomicBool::new(false),
            speaker_muted: AtomicBool::new(false),
            input_level: AtomicU32::new(0),
            output_level: AtomicU32::new(0),
            activity: AtomicU32::new(0),
            listen_only: AtomicBool::new(false),
        }
    }
    fn running(&self) -> bool {
        !self.stop.load(Ordering::Acquire)
    }
    fn emit(&self, event: Value) {
        if self.events.try_send(event).is_err() {
            self.stop.store(true, Ordering::Release)
        }
    }
    fn notice(&self, text: &str) {
        self.emit(json!({"kind":"notice","text":text}))
    }
    fn fail(&self, text: &str) {
        if !self.stop.swap(true, Ordering::AcqRel) {
            self.emit(json!({"kind":"error","text":text}))
        }
    }
    fn enqueue(&self, turn: u64, pcm: &[f32]) -> bool {
        let mut p = self.player.lock().unwrap();
        if !self.running() || turn != p.turn {
            return false;
        }
        if p.pcm.len() + pcm.len() > 48000 * 90 {
            self.fail("播报队列已满");
            return false;
        }
        p.pcm.extend(pcm);
        true
    }
}
struct Reply {
    turn: u64,
    text: String,
}
fn synth(ctrl: Arc<Control>, voice: tts::Voice, rx: mpsc::Receiver<Reply>) {
    while ctrl.running() {
        let r = match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(v) => v,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => break,
        };
        {
            let mut p = ctrl.player.lock().unwrap();
            if p.turn != r.turn || !p.pending {
                continue;
            }
            if r.text.is_empty() {
                p.pending = false;
                p.deadline = None;
                continue;
            }
            p.recent.push_str(&r.text);
            if let Some((i, _)) = p.recent.char_indices().rev().nth(180) {
                p.recent.drain(..i);
            }
        }
        if let Err(e) = voice.stream(&r.text, |x| ctrl.enqueue(r.turn, x)) {
            let mut p = ctrl.player.lock().unwrap();
            if p.turn == r.turn {
                p.cancel();
                ctrl.notice(&format!("语音合成失败：{e}"));
            }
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

// UI 转写和模型输入分开。重叠段不展示不可靠文本，也不触发回答。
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
    asr: speech::Asr,
    discussion: Option<(discussion::Meeting, discussion::Diarizer)>,
    invitation: Vec<f32>,
    last_human: Instant,
    origin: Instant,
    muted: bool,
    counts: (usize, usize, usize),
    was_busy: bool,
}
impl Pipeline {
    fn new(root: &Path, args: &Value, voice: &tts::Voice) -> Result<Self> {
        let mut invitation = vec![];
        let discussion = if args["discussion"] == true {
            voice.stream("我可以补充一句吗？", |v| {
                invitation.extend(v);
                true
            })?;
            let mut m = discussion::Meeting::default();
            m.share = args["share"] == true;
            Some((m, discussion::Diarizer::new(root)?))
        } else {
            None
        };
        Ok(Self {
            vad: speech::Listener::new(root)?,
            asr: speech::Asr::new(root)?,
            discussion,
            invitation,
            last_human: Instant::now(),
            origin: Instant::now(),
            muted: false,
            counts: (0, 0, 0),
            was_busy: false,
        })
    }
    fn feed(&mut self, ctrl: &Control, x: &[f32], at: Instant) -> Result<()> {
        let now = at.saturating_duration_since(self.origin).as_millis() as u64;
        ctrl.activity.store(0, Ordering::Release);
        if ctrl.mic_muted.load(Ordering::Acquire) {
            self.muted = true;
            self.last_human = at;
            return Ok(());
        }
        let (busy, tail, recent) = {
            let mut p = ctrl.player.lock().unwrap();
            if p.deadline.is_some_and(|v| at >= v) {
                p.cancel();
                ctrl.notice("Bot 回复超时");
            }
            if ctrl.reset.swap(false, Ordering::AcqRel) {
                p.paused = false;
                self.muted = true;
            }
            (p.busy(), p.tail, p.recent.clone())
        };
        let aec = ctrl.aec.load(Ordering::Acquire);
        if !aec && (busy || at < tail) {
            self.was_busy |= busy;
            self.muted = true;
            return Ok(());
        }
        if self.muted {
            self.vad.reset();
            self.muted = false;
        }
        let asking = self.discussion.as_ref().is_some_and(|(m, _)| m.asking);
        let d = self.vad.feed(x, busy && !asking)?;
        ctrl.activity
            .store(u32::from(self.vad.active()), Ordering::Release);
        if d.start || self.vad.active() {
            self.last_human = at;
        }
        if d.start && busy {
            let mut p = ctrl.player.lock().unwrap();
            if asking { p.cancel() } else { p.paused = true }
        }
        if d.resume {
            ctrl.player.lock().unwrap().paused = false;
        }
        if d.interrupt {
            ctrl.player.lock().unwrap().cancel();
            ctrl.notice("已打断播放");
        }
        if let Some((m, diarizer)) = &mut self.discussion {
            if self.was_busy && !busy && !asking {
                m.follow_until = now + 15000;
            }
            self.was_busy = busy;
            if asking && !busy && at >= tail && m.deadline.is_none() {
                m.deadline = Some(now + 4000);
                ctrl.notice("请在 4 秒内说「可以」或「不用」");
            }
            if d.start {
                m.start()
            }
            let counts = diarizer.people.counts(now);
            if counts != self.counts {
                self.counts = counts;
                ctrl.emit(json!({"kind":"people", "confirmed":counts.0,"active":counts.1,"candidates":counts.2,"text":format!(
                    "讨论中 · 已确认 {} 人 · 活跃 {} · 候选 {}",
                    counts.0, counts.1, counts.2
                )}));
            }
            if !busy && !self.vad.active() && d.audio.is_none() {
                if at.saturating_duration_since(self.last_human) >= Duration::from_secs(300) {
                    ctrl.emit(json!({"kind":"idle","text":"讨论空闲 5 分钟，麦克风已关闭"}));
                    ctrl.stop.store(true, Ordering::Release);
                    return Ok(());
                }
                if !ctrl.listen_only.load(Ordering::Acquire)
                    && !ctrl.speaker_muted.load(Ordering::Acquire)
                    && m.tick(now)
                {
                    let mut p = ctrl.player.lock().unwrap();
                    p.recent = "我可以补充一句吗？".into();
                    p.pcm.extend(&self.invitation);
                    ctrl.notice("天工：我可以补充一句吗？");
                }
            }
        }
        let Some(audio) = d.audio else { return Ok(()) };
        ctrl.activity.store(2, Ordering::Release);
        let echo = |s: &str| {
            aec && at.saturating_duration_since(tail) < Duration::from_secs(4)
                && resembles(s, &recent)
        };
        let text = if let Some((m, diarizer)) = &mut self.discussion {
            let end = now.saturating_sub(d.gap as u64);
            match diarizer.decode(&self.asr, &audio, end, echo)? {
                Some(rows) => {
                    if ctrl.mic_muted.load(Ordering::Acquire) {
                        return Ok(());
                    }
                    route_discussion(ctrl, m, rows, end)
                }
                None => {
                    m.route(vec![], end);
                    ctrl.aec.store(false, Ordering::Release);
                    ctrl.notice("疑似回声，已退回半双工");
                    None
                }
            }
        } else {
            let text = self.asr.text(&audio);
            if echo(&text) {
                ctrl.aec.store(false, Ordering::Release);
                ctrl.notice("疑似回声，已退回半双工");
                None
            } else {
                Some(text)
            }
        };
        if let Some(text) = text.filter(|t| !t.trim().is_empty()) {
            if ctrl.mic_muted.load(Ordering::Acquire) {
                return Ok(());
            }
            if self.discussion.is_none() {
                ctrl.emit(
                    json!({"kind":"transcript","rows":[["me",text]],"addressed":true,"at":now}),
                );
            }
            if ctrl.listen_only.load(Ordering::Acquire) {
                return Ok(());
            }
            let mut player = ctrl.player.lock().unwrap();
            let turn = player.begin();
            if ctrl.speaker_muted.load(Ordering::Acquire) {
                player.pending = false;
                player.deadline = None;
            }
            drop(player);
            ctrl.emit(json!({"kind":"input","text":text,"turn":turn}));
        }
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
    fn launch(root: PathBuf, owner: String, args: Value) -> Result<Self> {
        let (tx, events) = tokio::sync::mpsc::channel(64);
        let (replies, rx) = mpsc::sync_channel(128);
        let ctrl = Arc::new(Control::new(tx, args["aec"] == true));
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
            let _ = tokio::task::spawn_blocking(move || t.join()).await;
        }
    }
}
fn run(c: Arc<Control>, root: &Path, args: &Value, replies: mpsc::Receiver<Reply>) -> Result<()> {
    let voice = tts::Voice::new(root, args["tts"] == "tensa")?;
    let mut pipeline = Pipeline::new(root, args, &voice)?;
    if !c.running() {
        return Ok(());
    }
    let (tx, rx) = mpsc::sync_channel(64);
    thread::scope(|scope| {
        let ctrl = c.clone();
        scope.spawn(move || synth(ctrl, voice, replies));
        let ctrl = c.clone();
        scope.spawn(move || {
            if let Err(e) = audio::run(ctrl.clone(), tx) {
                ctrl.fail(&format!("音频设备：{e}"));
            }
        });
        while c.running() {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok((x, t)) => {
                    if let Err(e) = pipeline.feed(&c, &x, t) {
                        c.fail(&format!("语音推理：{e}"));
                    }
                }
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(_) => {
                    c.fail("音频流已关闭");
                    break;
                }
            }
        }
    });
    Ok(())
}
#[derive(Default)]
struct Bot(Mutex<Option<Worker>>, Mutex<chat::Chat>);
impl Bot {
    async fn reap_expired(&self) {
        let mut slot = self.0.lock().await;
        if slot
            .as_ref()
            .is_some_and(|w| w.last.elapsed() > Duration::from_secs(5))
            && let Some(w) = slot.take()
        {
            w.stop().await;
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
                "capabilities": [],
                "instance_id": format!("local-bot-{}",std::process::id()),
                "status": "ready"
            }));
        }
        if op.starts_with("chat_") {
            return self.1.lock().await.handle(op, &args);
        }
        let owner = args["owner"]
            .as_str()
            .filter(|x| !x.is_empty() && x.len() <= 80)
            .context("缺少语音实例标识")?;
        let mut slot = self.0.lock().await;
        if op == "start" {
            ensure!(slot.is_none(), "已有语音实例，请先停止");
            *slot = Some(Worker::launch(
                models::root()?,
                owner.to_owned(),
                args.clone(),
            )?);
            return Ok(json!({}));
        }
        let w = slot.as_mut().context("语音未启动")?;
        ensure!(w.owner == owner, "语音实例已变更");
        match op {
            "stop" => {
                if let Some(worker) = slot.take() {
                    worker.stop().await;
                }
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
                // 电平只随心跳读取，绝不挤占转写与控制事件队列。
                event["audio"] = json!({
                    "input": c.input_level.swap(0, Ordering::Relaxed),
                    "output": c.output_level.swap(0, Ordering::Relaxed),
                    "phase": c.activity.load(Ordering::Acquire),
                    "aec": c.aec.load(Ordering::Acquire),
                });
                return Ok(event);
            }
            "controls" => {
                let c = &w.ctrl;
                if let Some(mute) = args["mic_muted"].as_bool() {
                    c.mic_muted.store(mute, Ordering::Release);
                    c.reset.store(true, Ordering::Release);
                }
                if let Some(mute) = args["speaker_muted"].as_bool() {
                    c.speaker_muted.store(mute, Ordering::Release);
                    if mute {
                        c.player.lock().unwrap().cancel();
                    }
                }
            }
            "begin_reply" => {
                let c = &w.ctrl;
                let mut p = c.player.lock().unwrap();
                if args["cancel"] == true
                    || c.speaker_muted.load(Ordering::Acquire)
                    || c.listen_only.load(Ordering::Acquire)
                {
                    p.cancel();
                } else {
                    return Ok(json!({"turn":p.begin()}));
                }
            }
            "reply" => {
                let text = args["text"].as_str().context("缺少回复")?;
                ensure!(text.len() <= 16384, "语音回复过长");
                w.replies
                    .try_send(Reply {
                        turn: args["turn"].as_u64().context("缺少语音轮次")?,
                        text: text.to_owned(),
                    })
                    .map_err(|_| anyhow::anyhow!("语音队列不可用"))?;
            }
            _ => bail!("未知操作"),
        }
        Ok(json!({}))
    }
}
#[async_trait::async_trait]
impl SidecarService for Bot {
    async fn dispatch(&self, r: Request) -> Response {
        if r.protocol_version != PROTOCOL_VERSION {
            return Response::error(r.request_id, ErrorCode::ProtocolMismatch, "协议不符", false);
        }
        match self.handle(&r.operation, r.payload).await {
            Ok(v) => Response::success(r.request_id, v),
            Err(e) => Response::error(r.request_id, ErrorCode::ServiceError, e.to_string(), false),
        }
    }
}
#[tokio::main]
async fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("--prepare-voice") {
        let root = std::env::args_os()
            .nth(2)
            .map(PathBuf::from)
            .context("请提供天工存储根目录")?
            .join("data/local-bot/voice");
        let cache = std::env::args_os().nth(3).map(PathBuf::from);
        return tokio::task::spawn_blocking(move || models::prepare(&root, cache.as_deref()))
            .await?;
    }
    tiangong_plugin_sidecar::run(SidecarConfig::new("local-bot"), || {
        let bot = Arc::new(Bot::default());
        let weak = Arc::downgrade(&bot);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(bot) = weak.upgrade() else { break };
                bot.reap_expired().await;
            }
        });
        Ok(bot)
    })
    .await
}

#[cfg(test)]
mod tests;
