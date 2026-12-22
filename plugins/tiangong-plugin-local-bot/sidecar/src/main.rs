//! Local Bot owns its conversation and audio workers independently.
mod audio;
mod chat;
mod context_tools;
mod discussion;
mod models;
mod project;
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
    // Latest hypothesis only; slow UI consumers cannot fill the final event queue.
    partial: Lock<Option<String>>,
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
            input_device: Lock::new(String::new()),
            input_revision: AtomicU32::new(0),
            input_online: AtomicBool::new(false),
            speaker_muted: AtomicBool::new(false),
            speaker_online: AtomicBool::new(false),
            retry_output: AtomicBool::new(false),
            input_level: AtomicU32::new(0),
            output_level: AtomicU32::new(0),
            activity: AtomicU32::new(0),
            partial: Lock::new(None),
            listen_only: AtomicBool::new(false),
        }
    }
    fn can_play(&self) -> bool {
        self.speaker_online.load(Ordering::Acquire)
            && !self.speaker_muted.load(Ordering::Acquire)
            && !self.listen_only.load(Ordering::Acquire)
    }
    fn invalidate_input(&self) {
        self.input_online.store(false, Ordering::Release);
        self.input_revision.fetch_add(1, Ordering::AcqRel);
        self.reset.store(true, Ordering::Release);
        self.input_level.store(0, Ordering::Release);
        self.activity.store(0, Ordering::Release);
        self.preview(String::new());
        // 打断判定可能正在等待更多麦克风样本；不能让正在播放的回复永久暂停。
        self.player.lock().unwrap().paused = false;
    }
    fn accepts_input(&self, revision: u32) -> bool {
        self.input_online.load(Ordering::Acquire)
            && revision == self.input_revision.load(Ordering::Acquire)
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
            Some("transcript" | "input" | "people")
        ) {
            event["capture_revision"] = json!(self.input_revision.load(Ordering::Acquire));
        }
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
    'replies: while ctrl.running() {
        let r = match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(v) => v,
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => break,
        };
        loop {
            let mut p = ctrl.player.lock().unwrap();
            if !ctrl.running() || p.turn != r.turn || !p.pending {
                continue 'replies;
            }
            if r.text.is_empty() {
                p.pending = false;
                p.deadline = None;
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
            break;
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
    stream: Option<sherpa_onnx::OnlineStream>,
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
    fn new(root: &Path, args: &Value, voice: Option<&tts::Voice>) -> Result<Self> {
        let mut invitation = vec![];
        let discussion = if args["discussion"] == true {
            if let Some(voice) = voice {
                voice.stream("我可以补充一句吗？", |v| {
                    invitation.extend(v);
                    true
                })?;
            }
            let mut m = discussion::Meeting::default();
            m.share = args["share"] == true;
            Some((m, discussion::Diarizer::new(root)?))
        } else {
            None
        };
        Ok(Self {
            vad: speech::Listener::new(root)?,
            stream: None,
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
    fn discard_stream(&mut self, ctrl: &Control) {
        if self.stream.take().is_some() {
            ctrl.preview(String::new());
        }
    }
    fn feed(&mut self, ctrl: &Control, x: &[f32], at: Instant, revision: u32) -> Result<()> {
        let now = at.saturating_duration_since(self.origin).as_millis() as u64;
        // 切换与 reset 的消费互斥，防止上一代帧清掉新设备的重置标记。
        let selection = ctrl.input_device.lock().unwrap();
        if revision != ctrl.input_revision.load(Ordering::Acquire) {
            return Ok(());
        }
        ctrl.activity.store(0, Ordering::Release);
        if ctrl.mic_muted.load(Ordering::Acquire) {
            self.discard_stream(ctrl);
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
                self.last_human = at;
                self.muted = true;
            }
            (p.busy(), p.tail, p.recent.clone())
        };
        drop(selection);
        let aec = ctrl.aec.load(Ordering::Acquire);
        if !aec && (busy || at < tail) {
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
        let asking = self.discussion.as_ref().is_some_and(|(m, _)| m.asking);
        let d = self.vad.feed(x, busy && !asking)?;
        let selection = ctrl.input_device.lock().unwrap();
        if revision != ctrl.input_revision.load(Ordering::Acquire) {
            return Ok(());
        }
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
            self.discard_stream(ctrl);
            ctrl.player.lock().unwrap().paused = false;
        }
        if d.interrupt {
            ctrl.player.lock().unwrap().cancel();
            ctrl.notice("已打断播放");
        }
        drop(selection);
        let echo = |s: &str| {
            aec && at.saturating_duration_since(tail) < Duration::from_secs(4)
                && resembles(s, &recent)
        };
        if d.start && self.vad.active() {
            self.stream = Some(self.asr.stream());
        }
        if let Some(stream) = self.stream.as_ref() {
            let samples = if d.start { self.vad.onset_audio() } else { x };
            if let Some(text) = self.asr.push(stream, samples)
                && d.audio.is_none()
                && !busy
                && !echo(&text)
            {
                ctrl.preview(text);
            }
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
                if ctrl.can_play() && m.tick(now) {
                    let mut p = ctrl.player.lock().unwrap();
                    p.recent = "我可以补充一句吗？".into();
                    p.pcm.extend(&self.invitation);
                    ctrl.notice("天工：我可以补充一句吗？");
                }
            }
        }
        let Some(audio) = d.audio else { return Ok(()) };
        ctrl.activity.store(2, Ordering::Release);
        ctrl.preview(String::new());
        let Some(stream) = self.stream.take() else {
            return Ok(());
        };
        let full_text = self.asr.finish(stream, d.gap);
        if ctrl.mic_muted.load(Ordering::Acquire) || ctrl.reset.load(Ordering::Acquire) {
            return Ok(());
        }
        let text = if let Some((m, diarizer)) = &mut self.discussion {
            let end = now.saturating_sub(d.gap as u64);
            match diarizer.decode(&self.asr, &full_text, &audio, end, echo)? {
                Some(rows) => {
                    let _selection = ctrl.input_device.lock().unwrap();
                    if ctrl.mic_muted.load(Ordering::Acquire) || ctrl.reset.load(Ordering::Acquire)
                    {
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
            let text = full_text;
            if echo(&text) {
                ctrl.aec.store(false, Ordering::Release);
                ctrl.notice("疑似回声，已退回半双工");
                None
            } else {
                Some(text)
            }
        };
        if let Some(text) = text.filter(|t| !t.trim().is_empty()) {
            let _selection = ctrl.input_device.lock().unwrap();
            if ctrl.mic_muted.load(Ordering::Acquire) || ctrl.reset.load(Ordering::Acquire) {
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
            if !ctrl.can_play() {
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
    // 仅转写时不需要合成器，也不应访问外部语音服务。
    let voice = (!c.listen_only.load(Ordering::Acquire))
        .then(|| tts::Voice::new(root, args["tts"] == "tensa"))
        .transpose()?;
    let mut pipeline = Pipeline::new(root, args, voice.as_ref())?;
    if !c.running() {
        return Ok(());
    }
    let (tx, rx) = mpsc::sync_channel(64);
    thread::scope(|scope| {
        let has_voice = voice.is_some();
        if let Some(voice) = voice {
            let ctrl = c.clone();
            scope.spawn(move || synth(ctrl, voice, replies));
        }
        let ctrl = c.clone();
        scope.spawn(move || audio::run(ctrl, tx, has_voice));
        while c.running() {
            match rx.recv_timeout(Duration::from_millis(100)) {
                Ok((x, t, revision)) => {
                    if !c.accepts_input(revision) {
                        continue;
                    }
                    if let Err(e) = pipeline.feed(&c, &x, t, revision) {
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
            return self.1.lock().await.handle(op, &args).await;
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
                    event = json!({});
                }
                if let Some(text) = c.partial.lock().unwrap().take() {
                    event["partial"] = Value::String(text);
                }
                // 电平只随心跳读取，绝不挤占转写与控制事件队列。
                event["audio"] = json!({
                    "mic_online": c.input_online.load(Ordering::Acquire),
                    "speaker_online": c.speaker_online.load(Ordering::Acquire),
                    "mic_revision": revision,
                    "input": c.input_level.swap(0, Ordering::Relaxed),
                    "output": c.output_level.swap(0, Ordering::Relaxed),
                    "phase": c.activity.load(Ordering::Acquire),
                    "aec": c.aec.load(Ordering::Acquire),
                });
                return Ok(event);
            }
            "controls" => {
                let c = &w.ctrl;
                if args["retry_output"] == true && !c.speaker_online.load(Ordering::Acquire) {
                    c.retry_output.store(true, Ordering::Release);
                }
                if let Some(mute) = args["mic_muted"].as_bool() {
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
                let voice_active = bot.0.lock().await.is_some();
                if let Ok(mut chat) = bot.1.try_lock() {
                    chat.tick(voice_active).await;
                }
            }
        });
        Ok(bot)
    })
    .await
}

#[cfg(test)]
mod tests;
