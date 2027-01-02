//! 通话归 Sidecar；页面只读镜像。面板只持有私有管道，不接触宿主令牌和模型配置。
use super::*;
use crate::panel::Frame;
use std::process::Stdio;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
};

pub(super) struct PendingDial {
    owner: String,
    cancel: tokio::sync::oneshot::Sender<()>,
}
struct Window {
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
    frame: Frame,
}
impl Window {
    async fn open(name: String) -> Result<Self> {
        let mut cmd = Command::new(std::env::current_exe()?);
        cmd.arg("--call-panel").env_clear();
        for key in ["HOME", "TMPDIR", "LANG", "LC_ALL", "USER", "PATH"] {
            if let Some(v) = std::env::var_os(key) {
                cmd.env(key, v);
            }
        }
        Self::connect(cmd, name).await
    }
    async fn connect(mut cmd: Command, name: String) -> Result<Self> {
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let lines = BufReader::new(child.stdout.take().context("通话窗口管道不可用")?).lines();
        let mut w = Self {
            child,
            lines,
            frame: Frame {
                name,
                status: "正在连接".into(),
                ..Frame::default()
            },
        };
        timeout(Duration::from_secs(10), async {
            loop {
                w.send().await?;
                match timeout(Duration::from_millis(120), w.lines.next_line()).await {
                    Ok(Ok(Some(line))) if line == "call:ready" => return Ok::<_, anyhow::Error>(()),
                    Ok(Ok(Some(line))) if line != "call:end" => (),
                    Err(_) => (),
                    _ => bail!("独立窗口已关闭，未启动麦克风"),
                }
            }
        })
        .await
        .context("独立窗口未就绪，未启动麦克风")??;
        Ok(w)
    }
    async fn send(&mut self) -> Result<()> {
        let mut data = serde_json::to_vec(&self.frame)?;
        data.push(b'\n');
        timeout(
            Duration::from_millis(750),
            self.child
                .stdin
                .as_mut()
                .context("通话窗口已关闭")?
                .write_all(&data),
        )
        .await??;
        Ok(())
    }
    async fn close(mut self) {
        self.child.stdin.take();
        if timeout(Duration::from_millis(400), self.child.wait())
            .await
            .is_err()
        {
            let _ = self.child.kill().await;
        }
    }
}

#[derive(Default)]
pub(super) struct Mirror {
    queue: VecDeque<Value>,
    audio: Value,
    partial: Option<String>,
    started: Option<Instant>,
    focus: u64,
    epoch: u64,
    revision: u32,
    identity: bool,
}
impl Mirror {
    fn push(&mut self, event: Value) {
        if self.queue.len() >= 48 {
            self.queue.pop_front();
        }
        self.queue.push_back(event);
    }
    pub(super) fn clear_input(&mut self) {
        self.partial = Some(String::new());
        self.queue
            .retain(|event| !matches!(event["kind"].as_str(), Some("people" | "transcript")));
    }
    fn clear_stale(&mut self, ctrl: &Control, epoch: u64) {
        let rev = ctrl.input_revision.load(Ordering::Acquire);
        if self.epoch != epoch {
            self.queue.clear();
            self.partial = Some(String::new());
            self.epoch = epoch;
        }
        if self.revision != rev {
            self.clear_input();
            self.revision = rev;
        }
    }
    pub(super) fn snapshot(&mut self, w: &Worker, drain: bool) -> Value {
        let c = &w.ctrl;
        let scene = c.scene.lock().unwrap();
        self.clear_stale(c, scene.epoch);
        let mut result = if drain {
            self.queue.pop_front().unwrap_or_else(|| json!({}))
        } else {
            json!({})
        };
        result["scene"] = scene.view();
        result["owner"] = json!(w.owner);
        result["call_id"] = json!(c.call_id);
        result["zoo"] = json!(c.zoo);
        result["native_panel"] = json!(true);
        result["identity"] = json!(self.identity);
        result["listen_only"] = json!(c.listen_only.load(Ordering::Acquire));
        result["audio"] = self.audio.clone();
        result["elapsed_ms"] = json!(self.started.map(|at| at.elapsed().as_millis()));
        result["mic_muted"] = json!(c.mic_muted.load(Ordering::Acquire));
        result["speaker_muted"] = json!(c.speaker_muted.load(Ordering::Acquire));
        if drain && let Some(text) = self.partial.take() {
            result["partial"] = json!(text);
        }
        result
    }
}

impl Bot {
    pub(super) async fn dial(&self, args: Value) -> Result<Value> {
        let owner = args["owner"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 80)
            .context("缺少语音实例标识")?
            .to_owned();
        let mut gate = self.dial_gate.lock().await;
        ensure!(
            gate.as_ref().is_none_or(|d| d.cancel.is_closed()),
            "正在拨号"
        );
        if let Some(w) = self.voice.lock().await.as_ref() {
            let mut mirror = w.ctrl.panel.get().context("已有语音实例")?.lock().unwrap();
            mirror.focus += 1;
            return Ok(mirror.snapshot(w, false));
        }
        let root = models::root()?;
        if !resources::ready(&root, "asr")
            || (args["discussion"] == true && !resources::ready(&root, "discussion"))
        {
            return Ok(json!({"missing":true}));
        }
        let name = args["name"]
            .as_str()
            .map(str::trim)
            .filter(|n| {
                !n.is_empty() && n.chars().count() <= 32 && !n.chars().any(char::is_control)
            })
            .unwrap_or("天工·中枢");
        let weak = self.this.get().context("通话服务未就绪")?.clone();
        // 等待窗口时允许用户挂断；检查取消和启动工作线程必须串行。
        let (cancel, stopped) = tokio::sync::oneshot::channel();
        *gate = Some(PendingDial {
            owner: owner.clone(),
            cancel,
        });
        drop(gate);
        let window = tokio::select! {
            win = Window::open(name.to_owned()) => win,
            _ = stopped => bail!("拨号已取消"),
        };
        let mut gate = self.dial_gate.lock().await;
        ensure!(
            gate.as_ref().is_some_and(|d| d.owner == owner),
            "拨号已取消"
        );
        gate.take();
        let window = window?;
        let mut result = self.handle("start", args.clone()).await?;
        if result["missing"] == true {
            return Ok(result);
        }
        let c = {
            let slot = self.voice.lock().await;
            let w = slot
                .as_ref()
                .filter(|w| args["owner"] == w.owner)
                .context("拨号已取消")?;
            w.ctrl
                .panel
                .set(Lock::new(Mirror {
                    identity: result["identity"] == true,
                    ..Mirror::default()
                }))
                .map_err(|_| anyhow::anyhow!("重复通话"))?;
            w.ctrl.clone()
        };
        result["native_panel"] = json!(true);
        result["owner"] = args["owner"].clone();
        tokio::spawn(serve(weak, c, window, args));
        Ok(result)
    }
    pub(super) async fn desktop(&self, op: &str, args: Value) -> Result<Value> {
        if op == "dial" {
            return self.dial(args).await;
        }
        if op == "stop" {
            let mut gate = self.dial_gate.lock().await;
            if gate.as_ref().is_some_and(|d| args["owner"] == d.owner)
                && let Some(dial) = gate.take()
            {
                let _ = dial.cancel.send(());
                return Ok(json!({"scene":self.scene.lock().unwrap().view()}));
            }
        }
        if matches!(op, "poll" | "call_show" | "call_snapshot") {
            let slot = self.voice.lock().await;
            if op == "poll"
                && args["native_panel"] == true
                && !slot
                    .as_ref()
                    .is_some_and(|w| w.owner == args["owner"] && w.ctrl.panel.get().is_some())
            {
                return Ok(json!({"kind":"ended","scene":self.scene.lock().unwrap().view()}));
            }
            if let Some(w) = slot.as_ref()
                && let Some(panel) = w.ctrl.panel.get()
            {
                ensure!(
                    op == "call_snapshot" || args["owner"] == w.owner,
                    "通话已变更"
                );
                let mut mirror = panel.lock().unwrap();
                if op == "call_show" {
                    mirror.focus += 1;
                }
                return Ok(mirror.snapshot(w, op == "poll"));
            }
            if op == "call_snapshot" {
                return Ok(json!({}));
            }
        }
        let mut result = self.handle(op, args).await?;
        if op == "chat_open" {
            result["desktop_call"] = json!(true);
            if let Some(w) = self.voice.lock().await.as_ref()
                && let Some(panel) = w.ctrl.panel.get()
            {
                result["call"] = panel.lock().unwrap().snapshot(w, false);
            }
        }
        Ok(result)
    }
}

fn selected_input<'a>(frame: &'a Frame, action: &str) -> Option<&'a str> {
    let (generation, index) = action.strip_prefix("select:")?.split_once(':')?;
    if generation.parse::<u64>().ok()? != frame.device_generation {
        return None;
    }
    frame
        .device_options
        .get(index.parse::<usize>().ok()?)
        .map(String::as_str)
}
fn control(action: &str) -> Option<Value> {
    Some(match action {
        "mute" => json!({"mic_muted":true}),
        "unmute" => json!({"mic_muted":false}),
        "silent" => json!({"speaker_muted":true}),
        "audio" | "resume" => json!({"speaker_muted":false}),
        "retry" => json!({"retry_output":true}),
        _ => return None,
    })
}

// 唯一音频事件消费者。模型调用在另一个任务，不能堵住静音、挂断或窗口看门狗。
async fn serve(weak: std::sync::Weak<Bot>, c: Arc<Control>, mut window: Window, args: Value) {
    let owner = args["owner"].as_str().unwrap().to_owned();
    let (tx, rx) = tokio::sync::watch::channel(Value::Null);
    let speech = tokio::spawn(converse(weak.clone(), c.clone(), args, rx));
    // 设备枚举可能阻塞 CoreAudio；读设备时仍须能挂断，子进程只允许选已列出的序号。
    let (devices_tx, mut devices_rx) = tokio::sync::mpsc::channel(1);
    let mut listing = false;
    let mut heartbeat = Instant::now();
    let mut caption_time = Instant::now();
    let mut epoch = 0;
    let mut interval = tokio::time::interval(Duration::from_millis(50));
    interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    while c.running() && heartbeat.elapsed() < Duration::from_secs(5) {
        let Some(bot) = weak.upgrade() else { break };
        let event = tokio::select! {
            line=window.lines.next_line()=>{
                let Ok(Some(line))=line else{break};
                let Some(action)=line.strip_prefix("call:") else{continue};
                if matches!(action,"alive"|"ready"){heartbeat=Instant::now();continue;}
                if action=="end" {break;}
                if action == "devices" && !listing {
                    listing = true;
                    window.frame.device_generation += 1;
                    window.frame.device_error = false;
                    window.frame.device_options.clear();
                    let tx = devices_tx.clone();
                    tokio::task::spawn_blocking(move || { let _ = tx.blocking_send(audio::input_devices()); });
                } else if action=="retry_mic" {
                    let device=c.input_device.lock().unwrap().clone();
                    let _=bot.handle("select_input",json!({"owner":owner,"device":device})).await;
                    window.frame.caption.clear();
                } else if let Some(device) = selected_input(&window.frame,action) {
                    let _ = bot.handle("select_input",json!({"owner":owner,"device":device})).await;
                    window.frame.device_options.clear();
                    window.frame.caption.clear();
                } else if let Some(mut cmd)=control(action){
                    cmd["owner"]=json!(owner);
                    if bot.handle("controls",cmd).await.is_err(){break;}
                }
                continue;
            }
            Some(result) = devices_rx.recv() => {
                listing=false;
                if let Ok(mut names) = result {
                    names.retain(|name| name.len()<=1024 && !name.chars().any(char::is_control));
                    names.truncate(32);
                    names.insert(0,String::new());
                    let selected=c.input_device.lock().unwrap();
                    window.frame.device_index=names.iter().position(|n| n==&*selected);
                    window.frame.device_options=names;
                } else { window.frame.device_error=true; }
                continue;
            }
            _=interval.tick()=>bot.handle("poll",json!({"owner":owner})).await,
        };
        let Ok(mut ev) = event else { break };
        let kind = ev["kind"].as_str().unwrap_or("").to_owned();
        if matches!(kind.as_str(), "error" | "idle") {
            break;
        }
        let current = ev["scene"]["epoch"].as_u64().unwrap_or(0);
        let f = &mut window.frame;
        if current != epoch {
            f.caption.clear();
            epoch = current;
        }
        if kind == "command" {
            let action = ev["action"].as_str().unwrap_or("");
            if action == "hangup" {
                break;
            }
            if let Some(mut cmd) = control(action) {
                cmd["owner"] = json!(owner);
                let _ = bot.handle("controls", cmd).await;
            }
        }
        let audio = ev["audio"].take();
        f.listen_only = c.listen_only.load(Ordering::Acquire);
        f.voice_scope = if ev["scene"]["meeting"] == true {
            "会议 · 多人发言"
        } else {
            c.identity.lock().unwrap().scope_label()
        }
        .into();
        f.mic_muted = c.mic_muted.load(Ordering::Acquire);
        f.speaker_muted = c.speaker_muted.load(Ordering::Acquire);
        f.tts_disabled = audio["tts_disabled"] == true;
        f.retry = audio["speaker_online"] == false && !f.tts_disabled;
        f.mode = if f.listen_only {
            "仅本地转写"
        } else {
            ev["scene"]["label"].as_str().unwrap_or("语音通话")
        }
        .into();
        let speaking = !f.speaker_muted && audio["output"].as_u64().unwrap_or(0) > 0;
        let level = if speaking {
            &audio["output"]
        } else {
            &audio["input"]
        };
        f.level = if f.mic_muted && !speaking {
            0
        } else {
            ((level.as_u64().unwrap_or(0) as f64 / 180.).sqrt() * 6.)
                .round()
                .min(6.) as u8
        };
        let caption = ev["partial"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| ev["rows"].as_array()?.last()?[1].as_str());
        if let Some(text) = caption {
            f.caption = if c.zoo && text.chars().count() > 17 {
                let head: String = text.chars().take(6).collect();
                let tail: String = text
                    .chars()
                    .rev()
                    .take(10)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
                format!("{head}…{tail}")
            } else {
                text.chars()
                    .rev()
                    .take(100)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect()
            };
            caption_time = Instant::now();
        }
        if f.mic_muted
            || caption_time.elapsed() > Duration::from_secs(4)
            || audio["mic_online"] == false
        {
            f.caption.clear();
        }
        ev["scene"] = Value::Null;
        {
            let mut mirror = c.panel.get().unwrap().lock().unwrap();
            mirror.clear_stale(&c, current);
            if kind == "ready" && mirror.started.is_none() {
                mirror.started = Some(Instant::now());
            }
            if !f.mic_muted
                && let Some(text) = ev["partial"].as_str()
            {
                mirror.partial = Some(text.into());
            }
            f.elapsed = mirror.started.map_or(0, |at| at.elapsed().as_secs());
            f.focus = mirror.focus;
            f.status = if mirror.started.is_none() {
                "正在连接"
            } else if audio["paused"] == true && !f.mic_muted && !f.speaker_muted {
                "已暂停 · 正在听你说"
            } else if speaking {
                "正在播报"
            } else if f.mic_muted {
                "已静音"
            } else if audio["mic_online"] == false {
                "等待麦克风 · 可切换"
            } else if audio["phase"] == 2 {
                "正在识别"
            } else if audio["phase"] == 1 {
                "听到讲话"
            } else if audio["resyncing"] == true {
                "正在同步"
            } else if let Some(status) = audio["playback_status"].as_str() {
                status
            } else {
                audio["owner_status"].as_str().unwrap_or("等待发言")
            }
            .into();
            mirror.audio = audio;
            match kind.as_str() {
                "input" if !f.listen_only && !f.mic_muted => {
                    tx.send_replace(ev);
                }
                "ready" | "notice" => mirror.push(ev),
                "people" | "transcript" if !f.mic_muted => mirror.push(ev),
                _ => {}
            }
        }
        if window.send().await.is_err() {
            break;
        }
    }
    c.stop.store(true, Ordering::Release);
    speech.abort();
    if let Some(bot) = weak.upgrade() {
        let _ = bot.handle("stop", json!({"owner":owner})).await;
    }
    window.close().await;
}

async fn converse(
    weak: std::sync::Weak<Bot>,
    c: Arc<Control>,
    args: Value,
    mut rx: tokio::sync::watch::Receiver<Value>,
) {
    while rx.changed().await.is_ok() && c.running() {
        let event = rx.borrow_and_update().clone();
        let Some(bot) = weak.upgrade() else { break };
        let owner = &args["owner"];
        let epoch = &event["epoch"];
        if event["capture_revision"] != c.input_revision.load(Ordering::Acquire)
            || c.mic_muted.load(Ordering::Acquire)
            || *epoch != c.scene.lock().unwrap().epoch
        {
            continue;
        }
        if event["kind"] != "input" {
            continue;
        }
        if let Some(turn) = event["replaces"].as_u64() {
            let cancel = json!({"turn":turn,"owner":owner,"epoch":epoch,"barge":true,"audio_turn":event["turn"]});
            if let Ok(view) = bot.handle("chat_cancel", cancel).await
                && view["busy"] == true
            {
                for _ in 0..40 {
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    if bot
                        .handle("chat_poll", json!({"turn":turn}))
                        .await
                        .is_ok_and(|v| v["busy"] != true)
                    {
                        break;
                    }
                }
            }
        }
        if !c.running() || rx.has_changed().unwrap_or(true) {
            continue;
        }
        let audio_turn = &event["turn"];
        let send = json!({"text":event["text"],"epoch":epoch,"spoken":true,"voice_owner":owner,"audio_turn":audio_turn,"native_speech":true,"model":args["model"],"effort":args["effort"]});
        match bot.handle("chat_send", send).await {
            Ok(result) => {
                let mut mirror = c.panel.get().unwrap().lock().unwrap();
                if mirror.epoch == *epoch {
                    let mut receipt = json!({"kind":"voice_turn","turn":result["turn"],"epoch":epoch,"isolated":result["isolated"]==true});
                    // The transcript can be evicted before the workspace reconnects. Only
                    // attach a private, accepted message, never the surrounding audio rows.
                    if result["isolated"] != true && event["isolated"] == false {
                        receipt["at"] = event["at"].clone();
                        receipt["text"] = event["text"].clone();
                    }
                    mirror.push(receipt);
                }
            }
            Err(_) => {
                {
                    let mut p = c.player.lock().unwrap();
                    if *audio_turn != p.turn {
                        continue;
                    }
                    p.cancel();
                }
                if let Some(panel) = c.panel.get() {
                    let mut mirror = panel.lock().unwrap();
                    if mirror.epoch == *epoch && event["isolated"] == false {
                        mirror.push(json!({"kind":"voice_unsent","epoch":epoch,"at":event["at"]}));
                    }
                }
                c.notice("本次语音未提交，请检查模型或等待当前任务结束");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn devices_require_current_list_and_valid_index() {
        let f = Frame {
            device_generation: 4,
            device_options: vec![String::new(), "USB".into()],
            ..Default::default()
        };
        assert_eq!(selected_input(&f, "select:4:0"), Some(""));
        assert_eq!(selected_input(&f, "select:4:1"), Some("USB"));
        assert_eq!(selected_input(&f, "select:3:1"), None);
        assert_eq!(selected_input(&f, "select:4:2"), None);
    }
    fn fixture() -> (Arc<Bot>, Arc<Control>) {
        fixture_for(false)
    }
    fn fixture_for(zoo: bool) -> (Arc<Bot>, Arc<Control>) {
        let bot = Arc::new(Bot::default());
        let (tx, events) = tokio::sync::mpsc::channel(16);
        let mut ctrl = Control::new(tx, true);
        ctrl.zoo = zoo;
        ctrl.scene = bot.scene.clone();
        ctrl.panel.get_or_init(Default::default);
        ctrl.input_online.store(true, Ordering::Release);
        let ctrl = Arc::new(ctrl);
        let (replies, _) = mpsc::sync_channel(1);
        *bot.voice.try_lock().unwrap() = Some(Worker {
            owner: "demo".into(),
            last: Instant::now(),
            ctrl: ctrl.clone(),
            events,
            replies,
            thread: None,
        });
        (bot, ctrl)
    }
    #[tokio::test]
    #[ignore = "offline speech models, synthetic voice, wiremock, temporary private session"]
    async fn zoo_core_roundtrip() -> Result<()> {
        // Real local ASR and synthesizer, isolated Core storage and a loopback-only provider.
        let _guard = crate::PRIMARY_TEST.lock().await;
        let dir = tempfile::tempdir()?;
        let root = PathBuf::from(std::env::var("LOCAL_BOT_TEST_VOICE")?);
        let server = wiremock::MockServer::start().await;
        wiremock::Mock::given(wiremock::matchers::method("POST")).respond_with(wiremock::ResponseTemplate::new(200).set_body_json(json!({"choices":[{"message":{"role":"assistant","content":"出门记得带伞。"},"finish_reason":"stop"}]}))).mount(&server).await;
        let (bot, c) = fixture_for(true);
        bot.chat
            .lock()
            .await
            .replay_model(dir.path().into(), server.uri())?;
        let args = json!({"owner":"demo","model":"test","effort":"low","tts":resources::TTS});
        c.scene.lock().unwrap().begin(&args);
        let epoch = c.scene.lock().unwrap().epoch;
        let local = bot
            .handle(
                "chat_send",
                json!({"epoch":epoch,"model":"test","text":"开始会议"}),
            )
            .await?;
        assert!(local["local"].is_string());
        assert!(!c.scene.lock().unwrap().public());
        c.panel
            .get()
            .unwrap()
            .lock()
            .unwrap()
            .clear_stale(&c, epoch);
        c.speaker_online.store(true, Ordering::Release);
        let (replies, rx) = mpsc::sync_channel(8);
        bot.voice.lock().await.as_mut().unwrap().replies = replies;
        let mut pipeline = Pipeline::new(&root, &args)?;
        let mut wav =
            hound::WavReader::open(PathBuf::from(std::env::var("ZOO_FIXTURES")?).join("head.wav"))?;
        let mut x = wav
            .samples::<i16>()
            .map(|v| v.unwrap() as f32 / 32768.)
            .collect::<Vec<_>>();
        x.extend([0.; 32000]);
        let mut at = pipeline.origin;
        for frame in x.as_chunks::<512>().0 {
            at += Duration::from_millis(32);
            pipeline.feed(&c, frame, at, 0)?;
        }
        let mut inputs = Vec::new();
        while let Ok(e) = bot.voice.lock().await.as_mut().unwrap().events.try_recv() {
            if e["kind"] == "input" {
                inputs.push(e);
            }
        }
        assert_eq!(inputs.len(), 1);
        assert!(server.received_requests().await.unwrap().is_empty());
        let text = inputs[0]["text"].clone();
        assert!(text.as_str().unwrap().contains("上海"));
        let (send, recv) = tokio::sync::watch::channel(Value::Null);
        let worker = tokio::spawn(converse(Arc::downgrade(&bot), c.clone(), args, recv));
        send.send_replace(inputs.pop().unwrap());
        timeout(Duration::from_secs(10), async {
            loop {
                tokio::time::sleep(Duration::from_millis(20)).await;
                if let Ok(view) = bot.handle("chat_poll", json!({"turn":1})).await
                    && view["busy"] == false
                    && view["text"] == "出门记得带伞。"
                {
                    break;
                }
            }
        })
        .await?;
        drop(send);
        worker.await?;
        let requests = server.received_requests().await.unwrap();
        assert_eq!(requests.len(), 1);
        assert!(String::from_utf8_lossy(&requests[0].body).contains("上海"));
        let mut voice = tts::Voice::load(&root)?;
        let mut spoken = String::new();
        for r in rx.try_iter() {
            spoken.push_str(&r.text);
            voice.feed(&r.text, &c.stop, |pcm| c.enqueue(r.turn, pcm))?;
        }
        assert_eq!(spoken, "出门记得带伞。");
        let playback: Vec<_> = c.player.lock().unwrap().pcm.drain(..).collect();
        let count = playback.len();
        assert!(count > 4800);
        let echo = audio::replay_zoo_echo(&c, &playback)?;
        assert!(!echo.is_empty());
        for (samples, _, revision, _) in &echo {
            at += Duration::from_millis(32);
            pipeline.feed(&c, samples, at, *revision)?;
        }
        let mut slot = bot.voice.lock().await;
        while let Ok(ev) = slot.as_mut().unwrap().events.try_recv() {
            assert_ne!(ev["kind"], "input", "echo must not submit a second turn");
        }
        drop(slot);
        println!("speaker echo: {} frames, no new input", echo.len());
        bot.handle("stop", json!({"owner":"demo"})).await?;
        drop(bot);
        let reopened = Bot::default();
        reopened.rules_loaded.set(()).unwrap();
        reopened
            .chat
            .lock()
            .await
            .replay_model(dir.path().into(), server.uri())?;
        let history = reopened.desktop("chat_open", json!({})).await?["history"].clone();
        assert_eq!(history.as_array().unwrap().len(), 2);
        assert_eq!(history[0]["text"], text);
        assert_eq!(history[1]["text"], spoken);
        println!("Core: 1 request, 2 restored messages, {count} samples at 48 kHz");
        Ok(())
    }
    #[tokio::test]
    #[ignore = "offline speech models, synthetic voice, wiremock, temporary private session"]
    async fn native_voice_message_reopen() -> Result<()> {
        use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
        let _guard = crate::PRIMARY_TEST.lock().await;
        let dir = tempfile::tempdir()?;
        let server = MockServer::start().await;
        Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"choices":[{"message":{"role":"assistant","content":"收到。"},"finish_reason":"stop"}]}))).mount(&server).await;
        let (bot, c) = fixture();
        let args = json!({"sense":true,"owner":"demo","model":"test","effort":"low"});
        bot.chat
            .lock()
            .await
            .replay_model(dir.path().into(), server.uri())
            .unwrap();
        c.scene.lock().unwrap().begin(&args);
        let epoch = c.scene.lock().unwrap().epoch;
        c.panel
            .get()
            .unwrap()
            .lock()
            .unwrap()
            .clear_stale(&c, epoch);
        let root = std::env::var_os("LOCAL_BOT_TEST_VOICE").context("models")?;
        let mut pipeline = Pipeline::new(Path::new(&root), &args)?;
        let voices = PathBuf::from(std::env::var_os("LOCAL_BOT_VARIATIONS").context("voices")?);
        let clip = |n| -> Result<Vec<f32>> {
            let mut f = hound::WavReader::open(voices.join(format!("0-{n}.wav")))?;
            Ok(f.samples::<i16>()
                .map(|s| s.unwrap() as f32 / 32768.)
                .collect())
        };
        let d = pipeline.diarizer.as_mut().unwrap();
        for n in 0..4 {
            d.decode(&pipeline.asr, &clip(n)?, 5000 * (n + 1), |_| false)?;
        }
        c.identity.lock().unwrap().saved(
            &json!({"confirmed":true,"mine":true}),
            d.people.confirmed("S1").context("owner")?,
        )?;
        let mut x = vec![0.; 6400];
        // 已核验本人普通陈述「我希望下个星期能够完成」，没有唤醒词或问句。
        x.extend(clip(5)?);
        x.extend([0.; 25600]);
        let mut at = pipeline.origin;
        for frame in x.as_chunks::<512>().0 {
            at += Duration::from_millis(32);
            pipeline.feed(&c, frame, at, 0)?;
        }
        let mut input = None;
        while let Ok(e) = bot.voice.lock().await.as_mut().unwrap().events.try_recv() {
            if e["kind"] == "input" {
                assert!(input.replace(e).is_none());
            }
        }
        let event =
            input.with_context(|| format!("未生成输入，阶段：{:?}", c.owner_status(epoch, 0)))?;
        let text = event["text"].clone();
        let (tx, rx) = tokio::sync::watch::channel(Value::Null);
        let worker = tokio::spawn(converse(Arc::downgrade(&bot), c.clone(), args, rx));
        tx.send_replace(event);
        timeout(Duration::from_secs(10), async {
            loop {
                tokio::time::sleep(Duration::from_millis(25)).await;
                let view = bot.handle("chat_poll", json!({"turn":1})).await;
                if let Ok(view) = view
                    && view["busy"] == false
                {
                    assert_eq!(view["text"], "收到。");
                    break;
                }
            }
        })
        .await?;
        drop(tx);
        worker.await?;
        bot.handle("stop", json!({"owner":"demo"})).await?;
        drop(bot);
        let session = tiangong_core::session::Session::load_from_storage(dir.path(), "primary")
            .map_err(anyhow::Error::msg)?;
        let users = session
            .messages
            .iter()
            .filter(|m| m.is_user_input())
            .collect::<Vec<_>>();
        assert_eq!(users.len(), 1);
        assert_eq!(
            crate::scene::voice_data(users[0]).unwrap()["call_id"],
            c.call_id
        );
        assert!(users[0].final_reply().is_some());
        let reopened = Bot::default();
        reopened.rules_loaded.set(()).unwrap();
        reopened
            .chat
            .lock()
            .await
            .replay_model(dir.path().into(), server.uri())?;
        let history = reopened.desktop("chat_open", json!({})).await?["history"].clone();
        assert_eq!(history.as_array().unwrap().len(), 2);
        assert_eq!(history[0]["role"], "user");
        assert_eq!(history[0]["text"], text);
        assert_eq!(server.received_requests().await.unwrap().len(), 1);
        assert_eq!(history[1]["role"], "bot");
        assert_eq!(history[1]["text"], "收到。");
        Ok(())
    }
    fn pipe(script: &str) -> Command {
        let mut cmd = Command::new("/bin/sh");
        cmd.env_clear().args(["-c", script]);
        cmd
    }
    #[tokio::test]
    async fn cancel_dial_before_ready_and_reject_eof() {
        let bot = Bot::default();
        let (cancel, stopped) = tokio::sync::oneshot::channel();
        *bot.dial_gate.lock().await = Some(PendingDial {
            owner: "demo".into(),
            cancel,
        });
        assert!(bot.desktop("stop", json!({"owner":"other"})).await.is_err());
        bot.desktop("stop", json!({"owner":"demo"})).await.unwrap();
        stopped.await.unwrap();
        assert!(
            Window::connect(pipe("read -r line; echo call:alive; exit 0"), "test".into())
                .await
                .is_err()
        );
        assert!(bot.voice.lock().await.is_none());
    }
    #[tokio::test]
    async fn snapshot_is_not_a_worker_lease_or_audio_consumer() {
        let (bot, ctrl) = fixture();
        ctrl.emit(json!({"kind":"input","text":"local"}));
        let last = bot.voice.lock().await.as_ref().unwrap().last;
        let attached = bot
            .desktop("dial", json!({"owner":"second"}))
            .await
            .unwrap();
        assert_eq!(attached["owner"], "demo");
        let owner = json!({"owner":"demo","native_panel":true});
        assert!(bot.desktop("poll", owner.clone()).await.unwrap()["kind"].is_null());
        assert_eq!(bot.voice.lock().await.as_ref().unwrap().last, last);
        assert_eq!(
            bot.handle("poll", owner.clone()).await.unwrap()["kind"],
            "input"
        );
        {
            let mut m = ctrl.panel.get().unwrap().lock().unwrap();
            assert_eq!(m.focus, 1);
            m.partial = Some("old".into());
            m.push(json!({"kind":"transcript","rows":[["me","old"]]}));
        }
        bot.desktop("controls", json!({"owner":"demo","mic_muted":true}))
            .await
            .unwrap();
        let muted = bot.desktop("poll", owner.clone()).await.unwrap();
        assert_eq!(muted["mic_muted"], true);
        assert_eq!(muted["partial"], "");
        assert!(muted["kind"].is_null());
        assert!(bot.desktop("stop", json!({"owner":"other"})).await.is_err());
        bot.desktop("stop", owner.clone()).await.unwrap();
        assert_eq!(bot.desktop("poll", owner).await.unwrap()["kind"], "ended");
    }
    #[tokio::test]
    async fn pipe_controls_hangup_and_crash_release_worker() {
        for script in [
            "read -r frame; echo call:ready; echo call:mute; echo call:silent; echo call:end; read -r frame",
            "read -r frame; echo call:ready; echo call:mute; echo call:silent; exit 1",
        ] {
            let (bot, c) = fixture();
            let window = Window::connect(pipe(script), "test".into()).await.unwrap();
            timeout(
                Duration::from_secs(3),
                serve(
                    Arc::downgrade(&bot),
                    c.clone(),
                    window,
                    json!({"owner":"demo"}),
                ),
            )
            .await
            .unwrap();
            assert!(!c.running());
            assert!(c.mic_muted.load(Ordering::Acquire));
            assert!(c.speaker_muted.load(Ordering::Acquire));
            assert!(bot.voice.lock().await.is_none());
            assert_eq!(
                bot.desktop("call_snapshot", json!({})).await.unwrap(),
                json!({})
            );
        }
    }
    #[tokio::test]
    async fn blocked_panel_write_times_out_and_reaps_child() {
        // 在面板进程内阻塞，不依赖音频设备或桌面会话。
        let mut window = Window::connect(
            pipe("read -r frame; echo call:ready; exec /bin/sleep 30"),
            "test".into(),
        )
        .await
        .unwrap();
        let pid = window.child.id().unwrap();
        window.frame.caption = "x".repeat(2 * 1024 * 1024);
        timeout(Duration::from_secs(4), async {
            assert!(window.send().await.is_err());
            window.close().await;
        })
        .await
        .unwrap();
        assert!(
            !Command::new("/bin/kill")
                .args(["-0", &pid.to_string()])
                .stderr(Stdio::null())
                .status()
                .await
                .unwrap()
                .success()
        );
    }
    #[tokio::test]
    async fn transcription_only_never_claims_or_forwards_input() {
        let (bot, c) = fixture();
        c.listen_only.store(true, Ordering::Release);
        let epoch = c.scene.lock().unwrap().epoch;
        let turn = c.player.lock().unwrap().begin();
        *c.accepted.lock().unwrap() = Some((turn, epoch, "private".into(), Value::Null));
        c.emit(json!({"kind":"input","epoch":epoch,"turn":turn,"text":"private"}));
        // 子进程等消费了至少两帧之后才挂断；不能以未处理事件得到假通过。
        let window = Window::connect(pipe("read -r first; echo call:ready; read -r a; read -r b; echo call:end; while read -r frame; do :; done"),"test".into()).await.unwrap();
        timeout(
            Duration::from_secs(3),
            serve(
                Arc::downgrade(&bot),
                c.clone(),
                window,
                json!({"owner":"demo"}),
            ),
        )
        .await
        .unwrap();
        assert!(c.accepted.lock().unwrap().is_some());
        let mirror = c.panel.get().unwrap().lock().unwrap();
        assert!(!mirror.audio.is_null());
        assert!(mirror.queue.is_empty());
    }
    #[tokio::test]
    async fn missing_heartbeat_ends_even_when_pipe_keeps_reading() {
        let (bot, c) = fixture();
        let window = Window::connect(
            pipe("read -r frame; echo call:ready; while read -r frame; do :; done"),
            "test".into(),
        )
        .await
        .unwrap();
        let id = window.child.id().unwrap();
        let now = Instant::now();
        timeout(
            Duration::from_secs(8),
            serve(
                Arc::downgrade(&bot),
                c.clone(),
                window,
                json!({"owner":"demo"}),
            ),
        )
        .await
        .unwrap();
        assert!(now.elapsed() >= Duration::from_secs(5));
        assert!(!c.running());
        assert!(bot.voice.lock().await.is_none());
        assert!(
            !Command::new("/bin/kill")
                .args(["-0", &id.to_string()])
                .stderr(Stdio::null())
                .status()
                .await
                .unwrap()
                .success()
        );
    }
}
