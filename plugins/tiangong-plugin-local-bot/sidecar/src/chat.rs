//! 独立会话；只保存宿主模型引用，凭据与供应商请求均留在宿主。
mod attention;
mod briefing;
mod public;
mod report_reader;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs::{self, File},
    path::PathBuf,
    sync::{Arc, mpsc},
};
use tiangong_core::{
    agent_input::{AgentInput, AgentInputKind},
    session::Session,
};
use tiangong_llm::ReasoningEffort;
use tiangong_plugin_local_bot_core::{BOT_SESSION_ID, BotRuntime};
use tiangong_plugin_sidecar::host_manager::HostManager;
use tiangong_plugin_sidecar::host_model::{self, HostModel};
use tiangong_types::{ContentBlock, StreamEvent};

// 与宿主实时 TPS 的最短观测窗口一致。非流式响应可能在数十毫秒内批量交付，
// 此时首末增量间隔不足以估算生成速度；不更改持久化统计。
fn display_tps(message: &tiangong_types::Message) -> Option<f64> {
    message.text_elapsed_ms().filter(|&ms| ms >= 300)?;
    message
        .text_tps()
        .filter(|value| value.is_finite() && *value > 0.)
}

#[cfg(test)]
#[test]
fn ignore_batched_speed_without_altering_history() {
    let sample = |ms: u64, tps: f64| {
        serde_json::from_value::<tiangong_types::Message>(json!({
            "role":"assistant", "id":"example", "created_at":"2026-01-01 12:00:00",
            "content":[{"type":"text", "text":"测试"}], "text_elapsed_ms":ms,"text_tps":tps
        }))
        .unwrap()
    };
    let burst = sample(42, 5000.);
    assert_eq!(display_tps(&burst), None);
    assert_eq!(burst.text_tps(), Some(5000.));
    assert_eq!(display_tps(&sample(300, 60.6)), Some(60.6));
}

struct Running {
    bot: BotRuntime,
    events: mpsc::Receiver<StreamEvent>,
    model: String,
}
// 只传累计产量及单调时钟，不在侧车另算平均 TPS。相同批次由宿主 tracker 合并。
struct OutputSample {
    id: String,
    start: std::time::Instant,
    first: u64,
    last: u64,
    elapsed_ms: u64,
}
impl OutputSample {
    fn observe(slot: &mut Option<Self>, id: &str, tokens: u64, now: std::time::Instant) {
        if let Some(sample) = slot
            && sample.id == id
            && tokens >= sample.last
        {
            if tokens > sample.last {
                sample.last = tokens;
                sample.elapsed_ms = now.duration_since(sample.start).as_millis() as u64;
            }
        } else {
            *slot = Some(Self {
                id: id.into(),
                start: now,
                first: tokens,
                last: tokens,
                elapsed_ms: 0,
            });
        }
    }
}
#[test]
fn output_clock_ignores_duplicates_and_restarts_on_new_stream() {
    use std::time::{Duration, Instant};
    let start = Instant::now();
    let mut sample = None;
    OutputSample::observe(&mut sample, "a", 10, start);
    OutputSample::observe(&mut sample, "a", 25, start + Duration::from_millis(500));
    OutputSample::observe(&mut sample, "a", 25, start + Duration::from_secs(1));
    assert_eq!(sample.as_ref().unwrap().elapsed_ms, 500);
    OutputSample::observe(&mut sample, "b", 30, start + Duration::from_secs(2));
    assert_eq!(sample.as_ref().unwrap().elapsed_ms, 0);
    OutputSample::observe(&mut sample, "b", 1, start + Duration::from_secs(3));
    assert_eq!(sample.unwrap().first, 1);
}
#[derive(Default)]
pub(super) struct Chat {
    output_sample: Option<OutputSample>,
    pub(super) scene: Arc<std::sync::Mutex<crate::scene::Scene>>,
    public: Option<public::PublicReply>,
    public_epoch: Option<u64>,
    pub(super) narrator: Option<crate::narration::Narrator>,
    attention: attention::Attention,
    briefing: briefing::Briefing,
    feedback_ids: std::collections::VecDeque<(String, String)>,
    tool_failed: bool,
    root: Option<PathBuf>,
    lease: Option<File>,
    running: Option<Running>,
    models: Vec<HostModel>,
    selected_voice_model: Option<String>,
    #[cfg(test)]
    replay_endpoint: Option<tiangong_llm::ModelEndpoint>,
    turn: u64,
    usage: Value,
    preview_id: String,
    turn_epoch: Option<u64>,
    final_only: bool,
    pending_tools: usize,
    text: String,
    failed: bool,
    cancelled: bool,
    pending: bool,
    pub(super) timeline: Arc<std::sync::Mutex<crate::transcript::Timeline>>,
    live_context: Arc<std::sync::Mutex<Vec<Value>>>,
    live_waiting: Vec<crate::transcript::Line>,
    unsent_voice: Vec<tiangong_types::Message>,
    anchor: Option<String>,
}
impl Drop for Chat {
    fn drop(&mut self) {
        if let Some(r) = self.running.take() {
            let _ = r.bot.shutdown();
        }
    }
}
impl Chat {
    #[cfg(all(test, target_os = "macos"))]
    pub(super) fn replay_model(&mut self, root: PathBuf, uri: String) -> Result<()> {
        self.root = Some(root);
        self.acquire_storage()?;
        self.models.push(serde_json::from_value(
            json!({"id":"test","name":"test","is_default":true}),
        )?);
        self.replay_endpoint = Some(tiangong_llm::ModelEndpoint {
            base_url: uri,
            model: "test".into(),
            api_key: "test".into(),
            ..Default::default()
        });
        Ok(())
    }
    pub(super) fn storage(&self) -> Result<&std::path::Path> {
        ensure!(self.lease.is_some(), "请先打开中枢");
        self.root.as_deref().context("缺少私有会话目录")
    }
    fn history(s: &Session, before: Option<&str>) -> Result<Value> {
        let replies: std::collections::HashSet<_> =
            s.messages.iter().filter_map(|m| m.final_reply()).collect();
        let mut ordered: Vec<_> = s.messages.iter().collect();
        if ordered
            .iter()
            .any(|m| crate::scene::voice_data(m).is_some_and(|v| v["live"] == true))
        {
            ordered.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        }
        let end = match before {
            Some(id) => ordered
                .iter()
                .position(|m| m.id == id)
                .context("历史已变化，请重新打开")?,
            None => ordered.len(),
        };
        let mut rows = Vec::new();
        let mut bytes = 0;
        let mut more = false;
        for m in ordered[..end].iter().rev() {
            let voice = crate::scene::voice_data(m);
            let display = m.meta.render.as_ref().filter(|r| {
                m.role == tiangong_types::MessageRole::Notice && r.plugin == "local-bot"
            });
            let role = if let Some(render) = display
                && matches!(
                    render.view.as_str(),
                    "task-report" | "report-question" | "report-reply" | "briefing"
                ) {
                render.view.as_str()
            } else if m.is_user_input() {
                "user"
            } else if m.role == tiangong_types::MessageRole::Notice && voice.is_some() {
                match voice
                    .filter(|v| v["live"] == true)
                    .and_then(|v| v["speaker"].as_str())
                {
                    Some("user") => "user",
                    Some("bot") => "bot",
                    _ => "voice",
                }
            } else if replies.contains(m.id.as_str()) {
                "bot"
            } else {
                continue;
            };
            let text = m
                .content
                .iter()
                .filter_map(ContentBlock::as_text)
                .collect::<String>();
            bytes += text.len();
            if !rows.is_empty() && (rows.len() >= 150 || bytes > 512 * 1024) {
                more = true;
                break;
            }
            let mut row =
                json!({"id":m.id,"role":role,"text":text,"at":m.created_at,"voice":voice});
            if let Some(render) = display {
                match role {
                    "briefing" => row["reports"] = render.data["reports"].clone(),
                    "task-report" => row["report"] = render.data.clone(),
                    "report-question" => row["voice"] = render.data["voice"].clone(),
                    _ => (),
                }
            }
            rows.push(row);
        }
        rows.reverse();
        let cursor = if more {
            rows.first().map(|r| r["id"].clone())
        } else {
            None
        };
        Ok(json!({"history":rows,"before":cursor}))
    }
    // Only authenticated, private final turns rejected before Core delivery.
    // Notice rows are display-only; never retry them as agent input.
    pub(super) fn retain_unsent(&mut self, args: &Value, ctrl: &super::Control, revision: u32) {
        use std::sync::atomic::Ordering;
        let scene = self.scene.lock().unwrap();
        if self.lease.is_none()
            || scene.public()
            || !scene.in_call
            || scene.transcribe
            || args["isolated"] == true
            || args["epoch"] != scene.epoch
            || args["voice_source"]["call_id"] != ctrl.call_id
            || ctrl.listen_only.load(Ordering::Acquire)
            || ctrl.mic_muted.load(Ordering::Acquire)
            || !ctrl.running()
            || ctrl.input_revision.load(Ordering::Acquire) != revision
            || ctrl.player.lock().unwrap().turn != args["audio_turn"].as_u64().unwrap_or_default()
        {
            return;
        }
        let Some(text) = args["text"]
            .as_str()
            .filter(|t| !t.trim().is_empty() && t.len() <= 65536)
        else {
            return;
        };
        drop(scene);
        if self.unsent_voice.len() >= 32 {
            ctrl.notice("本机待保存语音已满，本句未保存");
            return;
        }
        let mut source = args["voice_source"].clone();
        source["unsent"] = json!(true);
        self.unsent_voice.push(
            tiangong_types::Message::new(tiangong_types::MessageRole::Notice, text)
                .with_render(Some(crate::scene::voice_render(source))),
        );
        self.flush_voice();
    }
    // Core owns a snapshot while writing. Journal completed voice lines until
    // that turn ends, then append display-only notices under the same Chat lock.
    fn flush_live(&mut self) -> Result<()> {
        let Some(root) = self.root.as_ref().filter(|_| self.lease.is_some()) else {
            return Ok(());
        };
        let journal = root.join("live-pending.json");
        let incoming = std::mem::take(&mut self.timeline.lock().unwrap().pending);
        if !incoming.is_empty() {
            self.live_waiting.extend(incoming);
            tiangong_core::session::atomic_replace_file(
                &journal,
                &serde_json::to_vec(&self.live_waiting)?,
            )?;
        }
        if self.live_waiting.is_empty()
            || self.pending
            || self.attention.maintenance
            || tiangong_core::shared_runtime::is_running(BOT_SESSION_ID)
        {
            return Ok(());
        }
        let mut seen = std::collections::HashSet::new();
        if root.join("sessions/primary.json").try_exists()? {
            let s = Session::load_from_storage(root, BOT_SESSION_ID).map_err(anyhow::Error::msg)?;
            seen.extend(s.messages.into_iter().map(|m| m.id));
        }
        self.live_waiting.sort_by(|a, b| a.at.cmp(&b.at));
        let messages = self
            .live_waiting
            .iter()
            .filter(|line| seen.insert(line.id.clone()))
            .map(|line| line.message())
            .collect();
        Session::append_display_messages(root, BOT_SESSION_ID, messages)
            .map_err(anyhow::Error::msg)?;
        tiangong_core::session::atomic_replace_file(&journal, b"[]")?;
        self.live_waiting.clear();
        Ok(())
    }
    pub(super) fn flush_voice(&mut self) {
        if self.flush_live().is_err() {
            self.timeline.lock().unwrap().warning = Some("通话记录保存失败，正在重试");
        }
        if self.unsent_voice.is_empty()
            || self.pending
            || self.attention.maintenance
            || tiangong_core::shared_runtime::is_running(BOT_SESSION_ID)
        {
            return;
        }
        if let Some(root) = &self.root
            && self.lease.is_some()
        {
            if Session::append_display_messages(root, BOT_SESSION_ID, self.unsent_voice.clone())
                .is_ok()
            {
                self.unsent_voice.clear();
            } else {
                self.attention.notice = "未发送语音写入失败，稍后重试".into();
            }
        }
    }
    fn completed(&mut self) {
        self.attention.idle_since = (!self.cancelled).then(std::time::Instant::now);
        if !self.cancelled
            && let Some(root) = &self.root
        {
            let message = if self.failed {
                "上次回答失败，请检查模型或重试。"
            } else if self.tool_failed {
                "后台工作请求未完成，请查看对话。"
            } else {
                "有新回复"
            };
            self.attention.notify(root, message);
        }
    }
    fn private_speech(&self) -> bool {
        self.final_only
            && self
                .turn_epoch
                .is_some_and(|epoch| self.scene.lock().unwrap().allow_attachment_speech(epoch))
    }
    fn defer_until_final(&mut self) {
        self.final_only = true;
        if let Some(n) = self.narrator.as_mut() {
            n.wait_for_final();
        }
    }
    pub(super) fn voice_model(&self, args: &Value) -> Option<HostModel> {
        let id = self.selected_voice_model.as_ref()?;
        self.models
            .iter()
            .find(|m| args["model"] == *id && m.id == *id)
            .cloned()
    }
    pub(super) fn interruptible(&self) -> bool {
        self.has_pending_reply()
            && !self.final_only
            && self.pending_tools == 0
            && !self.attention.maintenance
    }
    pub(super) fn has_pending_reply(&self) -> bool {
        self.pending || self.public.is_some()
    }
    pub(super) fn advance_speech(&mut self) {
        self.drain();
    }
    fn drain(&mut self) -> bool {
        let mut busy = self.poll_public();
        let mut manager_called = false;
        if self.public_epoch.is_none()
            && let Some(r) = &self.running
        {
            busy = r.bot.core().is_busy();
            for event in r.events.try_iter() {
                match &event {
                    StreamEvent::Delta {
                        message_id,
                        tokens: Some(tokens),
                        ..
                    }
                    | StreamEvent::ReactText {
                        message_id,
                        tokens: Some(tokens),
                        ..
                    }
                    | StreamEvent::SummaryText {
                        message_id,
                        tokens: Some(tokens),
                        ..
                    }
                    | StreamEvent::Reasoning {
                        message_id,
                        tokens: Some(tokens),
                        ..
                    } => OutputSample::observe(
                        &mut self.output_sample,
                        message_id,
                        *tokens,
                        std::time::Instant::now(),
                    ),
                    StreamEvent::ToolCalls { .. } => self.output_sample = None,
                    _ => {}
                }
                match event {
                    // 只累积界面可见的正文供显示和分段播报；不混入推理、工具参数或状态事件。
                    StreamEvent::Delta {
                        message_id,
                        content,
                        ..
                    }
                    | StreamEvent::ReactText {
                        message_id,
                        content,
                        ..
                    }
                    | StreamEvent::SummaryText {
                        message_id,
                        content,
                        ..
                    } => {
                        if self.preview_id != message_id {
                            self.text.clear();
                            self.preview_id = message_id;
                        }
                        self.text.push_str(&content);
                    }
                    StreamEvent::ToolCalls { names, .. } => {
                        self.pending_tools = names.len();
                        manager_called |= names.iter().any(|name| {
                            name.starts_with("core_manager__")
                                || name == "inbox__recent"
                                || name == "inbox__live"
                        });
                    }
                    StreamEvent::ContextCompressing { .. } => self.attention.compressing = true,
                    StreamEvent::ContextCompressed { action, .. } => {
                        self.attention.compressing = false;
                        self.attention.compression = Some(action);
                    }
                    StreamEvent::ToolResult { ok, .. } => {
                        self.tool_failed |= !ok;
                        self.pending_tools = self.pending_tools.saturating_sub(1)
                    }
                    StreamEvent::UserMessage { message_id, .. } => self.anchor = Some(message_id),
                    StreamEvent::Error { .. } => self.failed = true,
                    _ => {}
                }
            }
        }
        if manager_called {
            self.defer_until_final();
        }
        // Non-streaming providers may only produce a persisted final reply.
        let completed = !busy && std::mem::take(&mut self.pending);
        if completed {
            self.live_context.lock().unwrap().clear();
        }
        if completed && !self.cancelled && !self.failed {
            let reply = self
                .root
                .as_ref()
                .and_then(|root| Session::load_from_storage(root, BOT_SESSION_ID).ok())
                .and_then(|s| {
                    let id = s
                        .messages
                        .iter()
                        .find(|m| Some(&m.id) == self.anchor.as_ref())?
                        .final_reply()?;
                    let m = s.messages.iter().find(|m| m.id == id)?;
                    Some((
                        m.content
                            .iter()
                            .filter_map(ContentBlock::as_text)
                            .collect::<String>(),
                        json!({"total":s.token_usage.total_tokens,"tps":display_tps(m)}),
                    ))
                });
            if let Some((text, usage)) = reply {
                self.usage = usage;
                self.text = text;
            } else {
                self.failed = true;
            }
        }
        if completed {
            self.attention.compressing = false;
            self.completed();
        }
        if !busy && std::mem::take(&mut self.attention.maintenance) {
            self.attention.compressing = false;
            if let Some(root) = &self.root {
                let note = match self.attention.compression.as_ref() {
                    Some(tiangong_types::stream::ContextCompressAction::Compress) => {
                        "上下文已整理，可继续对话。"
                    }
                    Some(tiangong_types::stream::ContextCompressAction::Cancelled) => {
                        "已取消整理，原历史已保留。"
                    }
                    Some(tiangong_types::stream::ContextCompressAction::Noop) => {
                        "暂无可整理的历史。"
                    }
                    _ => "上下文整理未完成，原历史已保留。",
                };
                self.attention.notify(root, note);
            }
        }
        let epoch = self.scene.lock().unwrap().epoch;
        self.reset_expired(epoch);
        self.narrate(busy);
        if !busy {
            self.flush_reports();
        }
        busy
    }
    fn narrate(&mut self, busy: bool) {
        if self.narrator.is_none() {
            return;
        }
        let blocked = self.failed || self.cancelled || (self.final_only && !self.private_speech());
        // 资料和 Manager 调用只延迟到最终回答，不取消原生播报。
        if busy && self.final_only && !blocked {
            return;
        }
        if let Some(n) = self.narrator.as_mut()
            && !n.update(&self.text, !busy, blocked)
        {
            self.narrator = None;
        }
    }
    fn snapshot(&mut self) -> Value {
        let busy = self.drain();
        let mut usage = self.usage.clone();
        if self.public_epoch.is_none()
            && !self.failed
            && !self.cancelled
            && let Some(sample) = &self.output_sample
        {
            usage["sample"] = json!({"id": sample.id, "first":sample.first,
                "tokens":sample.last, "ms":sample.elapsed_ms});
        }
        json!({"usage":usage,"turn":self.turn,"isolated":self.public_epoch.is_some(),"busy":busy,"text":self.text,"failed":self.failed,"cancelled":self.cancelled,
            "attention":self.attention.view(), "tool_failed":self.tool_failed,
            "manager_attached":self.running.as_ref().is_some_and(|r| r.bot.manager_attached()),
            "manager_tools":self.running.as_ref().map(|r| r.bot.manager_tools()).unwrap_or_default(),
            "private_context":self.final_only,"attachment_speech":self.private_speech(),"using_tools":busy && self.pending_tools > 0})
    }
    fn acquire_storage(&mut self) -> Result<PathBuf> {
        let root = self
            .root
            .clone()
            .or_else(|| std::env::var_os("TIANGONG_PLUGIN_STORAGE_DATA_DIR").map(PathBuf::from))
            .filter(|p| p.is_absolute())
            .context("缺少插件私有目录")?;
        if self.lease.is_none() {
            let file = File::options()
                .create(true)
                .append(true)
                .open(root.join("bot.lock"))
                .context("无法打开 Bot 锁")?;
            file.try_lock().context("Bot 已在其他进程运行")?;
            let journal = root.join("live-pending.json");
            if journal.try_exists()? {
                self.live_waiting = serde_json::from_slice(&fs::read(journal)?)?;
            }
            self.attention = attention::Attention::load(&root);
            self.lease = Some(file);
            self.root = Some(root.clone());
            self.flush_reports();
        }
        Ok(root)
    }
    pub(super) fn idle_for_feedback(&self) -> bool {
        !self.pending
            && self.public.is_none()
            && self.narrator.is_none()
            && !self.attention.maintenance
    }
    // 上报只能来自宿主工具调用上下文；业务参数不接受来源或去重标识。
    pub(super) fn report(&mut self, args: &Value) -> Result<Option<String>> {
        let ctx = tiangong_plugin_sidecar::invocation_context()
            .filter(|c| !c.session_id.trim().is_empty() && !c.invocation_id.trim().is_empty())
            .context("缺少宿主工具调用上下文")?;
        ensure!(
            args.as_object().is_some_and(|m| m.len() == 2),
            "只允许状态与摘要"
        );
        let status = args["status"].as_str().context("缺少任务状态")?;
        let label = match status {
            "done" => "任务完成",
            "error" => "任务出错",
            "blocked" => "任务受阻",
            _ => anyhow::bail!("无效的任务状态"),
        };
        let summary = args["summary"]
            .as_str()
            .filter(|s| {
                !s.trim().is_empty() && s.chars().count() <= 120 && !s.chars().any(char::is_control)
            })
            .context("请提供 1 到 120 字的单行摘要")?;
        let root = self.acquire_storage()?;
        let key = (ctx.session_id, ctx.invocation_id);
        if self.feedback_ids.contains(&key) {
            return Ok(None);
        }
        let text = format!("{label}：{}", summary.trim());
        self.attention
            .report(&root, &text, label, status, &ctx.workspace)?;
        if self.feedback_ids.len() >= 128 {
            self.feedback_ids.pop_front();
        }
        self.feedback_ids.push_back(key);
        self.flush_reports();
        Ok(self.feedback_ids.back().map(|(session, _)| session.clone()))
    }
    async fn open(&mut self, settings_only: bool) -> Result<Value> {
        let root = self.acquire_storage()?;
        let mut view = if settings_only {
            let state = self.scene.lock().unwrap();
            json!({"auto":self.attention.auto,"locked":self.pending || self.public.is_some() || self.attention.maintenance || (state.in_call && !state.transcribe)})
        } else {
            let mut view = self.snapshot();
            if self.public_epoch.is_some() {
                view["text"] = json!("");
            }
            view
        };
        let entries = host_model::list().await;
        view["model_unavailable"] = json!(entries.is_err());
        // 保留宿主目录的供应商与组内顺序。跨供应商可重名，选择和持久化只使用 id。
        let entries = entries.unwrap_or_default();
        view["models"] = Value::Array(
            entries
                .iter()
                .map(|m| {
                    let label = if m.label.is_empty() {
                        &m.name
                    } else {
                        &m.label
                    };
                    json!({"key": m.id, "label": label, "provider": m.provider})
                })
                .collect(),
        );
        view["default_model"] = json!(entries.iter().find(|m| m.is_default).map(|m| &m.id));
        let saved = match fs::read(root.join("chat-preferences.json")) {
            Ok(bytes) => {
                let (model, effort): (String, ReasoningEffort) = serde_json::from_slice(&bytes)?;
                view["effort"] = json!(effort);
                Some(model)
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                fs::read_to_string(root.join("model-ref")).ok()
            }
            Err(e) => return Err(e.into()),
        };
        let selected = saved
            .as_ref()
            .filter(|id| entries.iter().any(|m| &m.id == *id));
        view["missing_model"] = json!(saved.is_some() && selected.is_none());
        view["selected_model"] = json!(selected);
        if settings_only {
            view["briefing"] = json!(self.attention.briefing.is_some());
            return Ok(view);
        }
        self.selected_voice_model = if view["missing_model"] == true {
            None
        } else {
            selected
                .cloned()
                .or_else(|| view["default_model"].as_str().map(str::to_owned))
        };
        self.models = entries;
        view["history"] = json!([]);
        view["reports_saved"] = json!(self.attention.reports_saved());
        if root.join("sessions/primary.json").exists() {
            let s = Session::load_from_storage(&root, BOT_SESSION_ID)
                .map_err(|_| anyhow::anyhow!("Bot 历史读取失败"))?;
            self.usage["total"] = json!(s.token_usage.total_tokens);
            view["usage"]["total"] = self.usage["total"].clone();
            if !self.pending && view["usage"]["tps"].is_null() {
                view["usage"]["tps"] = json!(
                    s.messages
                        .iter()
                        .rev()
                        .find(|m| s.is_final_reply(&m.id))
                        .and_then(display_tps)
                );
            }
            let mut page = Self::history(&s, None)?;
            view["history"] = page["history"].take();
            view["before"] = page["before"].take();
        }
        Ok(view)
    }
    pub(super) async fn handle(
        &mut self,
        op: &str,
        args: &Value,
        manager: Option<&HostManager>,
        spoken_guard: Option<(Arc<super::Control>, u32)>,
    ) -> Result<Value> {
        if matches!(op, "chat_open" | "chat_settings") {
            return self.open(op == "chat_settings").await;
        }
        if op == "chat_live" {
            let scene = self.scene.lock().unwrap();
            ensure!(
                !scene.public() && args["epoch"] == scene.epoch,
                "通话状态已变化"
            );
            drop(scene);
            self.storage()?;
            return Ok(self
                .timeline
                .lock()
                .unwrap()
                .changes(args["after"].as_u64().unwrap_or(0)));
        }
        if op == "chat_attention" {
            if self.root.is_none() {
                let root = std::env::var_os("TIANGONG_PLUGIN_STORAGE_DATA_DIR")
                    .map(PathBuf::from)
                    .filter(|p| p.is_absolute())
                    .context("缺少插件私有目录")?;
                return Ok(attention::Attention::load(&root).view());
            }
            self.drain();
            return Ok(self.attention.view());
        }
        let root = self.root.as_ref().context("请重新打开 Bot")?.clone();
        if op == "chat_reports" {
            let state = self.scene.lock().unwrap();
            ensure!(
                !state.public() && args["epoch"] == state.epoch,
                "当前不能访问任务回报"
            );
            let reports = self
                .attention
                .reports
                .iter()
                .map(|r| &r.text)
                .collect::<Vec<_>>();
            return Ok(
                json!({"reports":reports,"items":self.attention.reports,"briefings":self.attention.summaries,"epoch":state.epoch}),
            );
        }
        if op == "chat_history" {
            let state = self.scene.lock().unwrap();
            ensure!(
                !state.public() && !state.in_call && args["epoch"] == state.epoch,
                "当前不能访问历史"
            );
            let s =
                Session::load_from_storage(&root, BOT_SESSION_ID).map_err(anyhow::Error::msg)?;
            return Self::history(&s, args["before"].as_str());
        }
        if op == "chat_briefing" {
            let enabled = args["enabled"].as_bool().context("缺少开关状态")?;
            let binding = if enabled {
                let view = self.open(true).await?;
                ensure!(
                    view["missing_model"] != true && !self.scene.lock().unwrap().public(),
                    "请先返回私人对话并选择中枢模型"
                );
                let id = view["selected_model"]
                    .as_str()
                    .or_else(|| view["default_model"].as_str())
                    .context("缺少中枢模型")?;
                ensure!(args["model"] == id, "模型选择已变更，请重新确认");
                Some(briefing::Binding::from(
                    &host_model::resolve(Some(id)).await?,
                ))
            } else {
                None
            };
            self.attention.bind_briefing(&root, binding)?;
            self.briefing = Default::default();
            self.scene.lock().unwrap().clear_feedback();
            return Ok(json!({"briefing":enabled}));
        }
        if op == "chat_save_settings" {
            ensure!(!self.drain(), "请等待当前回答结束");
            let id = args["model"].as_str().context("请选择模型")?;
            let effort: ReasoningEffort = serde_json::from_value(args["effort"].clone())?;
            let entries = host_model::list().await?;
            ensure!(entries.iter().any(|m| m.id == id), "模型已不可用");
            let state = self.scene.lock().unwrap();
            ensure!(!state.in_call || state.transcribe, "请先挂断再切换模型");
            tiangong_core::session::atomic_replace_file(
                &root.join("chat-preferences.json"),
                &serde_json::to_vec(&(id, effort))?,
            )?;
            self.selected_voice_model = Some(id.to_owned());
            self.models = entries;
            if self.attention.briefing.is_some() {
                self.briefing = Default::default();
                let selected = self
                    .models
                    .iter()
                    .find(|m| m.id == id)
                    .context("模型已失效")?;
                self.attention
                    .bind_briefing(&root, Some(briefing::Binding::from(selected)))?;
            }
            return Ok(json!({"selected_model":id,"effort":effort}));
        }
        if op == "chat_read" {
            self.attention.read(&root, args["revision"].as_u64())?;
            return Ok(self.attention.view());
        }
        if op == "chat_auto" {
            self.attention
                .configure(&root, args["enabled"].as_bool().context("缺少开关状态")?)?;
            return Ok(self.attention.view());
        }
        if op == "chat_cancel_compact" {
            ensure!(
                self.attention.maintenance && args["revision"] == self.attention.revision,
                "整理任务已结束"
            );
            if let Some(r) = &self.running
                && r.bot.core().is_busy()
            {
                r.bot
                    .core()
                    .deliver(AgentInputKind::cancel())
                    .map_err(|_| anyhow::anyhow!("停止整理失败"))?;
            }
            self.drain();
            return Ok(self.attention.view());
        }
        if op == "chat_compact" {
            ensure!(!self.drain(), "Bot 正忙");
            let r = self
                .running
                .as_ref()
                .context("先发送一条消息以绑定当前模型")?;
            ensure!(args["model"] == r.model, "请先使用所选模型对话");
            r.bot
                .core()
                .deliver(AgentInputKind::compress_context())
                .map_err(|_| anyhow::anyhow!("未能启动整理"))?;
            self.attention.idle_since = None;
            self.attention.maintenance = true;
            self.attention.compression = None;
            return Ok(self.attention.view());
        }
        if op == "chat_send" {
            ensure!(self.snapshot()["busy"] == false, "Bot 正在回答");
            let minutes = args["share_notes"] == true && args["isolated"] == true;
            let limit = if minutes {
                crate::scene::MATERIAL_LIMIT
            } else {
                65536
            };
            let text = args["text"]
                .as_str()
                .map(str::trim)
                .filter(|t| !t.is_empty() && t.len() <= limit)
                .context("消息为空或过长")?;
            let model = args["model"].as_str().context("请选择模型")?;
            let selected = self
                .models
                .iter()
                .find(|m| m.id == model)
                .context("请重新选择天工模型")?;
            #[cfg(not(test))]
            let provider = host_model::resolve(Some(model)).await?;
            #[cfg(test)]
            let provider = if self.replay_endpoint.is_some() {
                selected.clone()
            } else {
                host_model::resolve(Some(model)).await?
            };
            if let Some((ctrl, revision)) = spoken_guard {
                use std::sync::atomic::Ordering;
                ensure!(
                    ctrl.running()
                        && !ctrl.mic_muted.load(Ordering::Acquire)
                        && ctrl.input_revision.load(Ordering::Acquire) == revision
                        && args["audio_turn"] == ctrl.player.lock().unwrap().turn,
                    "语音请求已过期"
                );
            }
            // 同一注册引用可能已改绑。用户重新打开目录确认前，不发送历史或附件。
            ensure!(
                selected.provider == provider.provider && selected.model_id == provider.model_id,
                "所选模型已变更，请重新打开 Bot 并确认模型"
            );
            let epoch = args["epoch"].as_u64().context("缺少行为代次")?;
            ensure!(
                self.scene.lock().unwrap().epoch == epoch,
                "状态已改变，未发送"
            );
            if args["isolated"] == true {
                if let Some(n) = self.narrator.take() {
                    n.cancel()
                }
                self.text.clear();
                self.pending_tools = 0;
                self.failed = false;
                self.cancelled = false;
                self.tool_failed = false;
                self.final_only = false;
                self.turn_epoch = None;
                self.turn += 1;
                self.public_epoch = Some(epoch);
                self.public = Some(public::PublicReply::start(
                    provider,
                    minutes,
                    text.to_owned(),
                    epoch,
                    self.scene.clone(),
                ));
                return Ok(json!({"turn":self.turn,"isolated":true}));
            }
            let live_context = if args["spoken"] != true && args["single_live"] == true {
                self.timeline.lock().unwrap().followup(&provider)
            } else {
                Vec::new()
            };
            let model_id = provider.id.clone();
            let binding = tiangong_llm::ModelBinding::from(provider);
            #[cfg(test)]
            let binding = self
                .replay_endpoint
                .clone()
                .map(tiangong_llm::ModelBinding::from)
                .unwrap_or(binding);
            let effort: ReasoningEffort = serde_json::from_value(args["effort"].clone())
                .map_err(|_| anyhow::anyhow!("无效思考强度"))?;
            ensure!(
                self.scene.lock().unwrap().epoch == epoch,
                "状态改变，已取消私人请求"
            );
            self.public_epoch = None;
            // SDK 允许宿主在后续请求才注入。Core 的插件列表在构造时固定，
            // 只在下一轮私人请求通过空闲、模型和场景校验后重新装配一次。
            if manager.is_some()
                && let Some(previous) = self.running.take_if(|r| !r.bot.manager_attached())
            {
                previous
                    .bot
                    .shutdown()
                    .map_err(|_| anyhow::anyhow!("重新接入 Manager 失败，请重试"))?;
            }
            let r = self.running.get_or_insert_with(|| {
                let (tx, events) = mpsc::channel();
                let mut plugins: Vec<_> = manager.into_iter().map(HostManager::plugin).collect();
                plugins.push(Arc::new(report_reader::Reader(
                    self.scene.clone(),
                    self.live_context.clone(),
                )));
                Running {
                    bot: BotRuntime::with_plugins(
                        root.clone(),
                        Default::default(),
                        binding.clone(),
                        tx,
                        None,
                        plugins,
                    ),
                    events,
                    model: model_id.clone(),
                }
            });
            let core = r.bot.core();
            if core.current_model() != binding.selection {
                core.switch_model(binding)
                    .map_err(|_| anyhow::anyhow!("切换模型失败"))?;
                r.model = model_id.clone();
            }
            tiangong_core::session::atomic_replace_file(
                &root.join("model-ref"),
                model_id.as_bytes(),
            )
            .context("保存模型偏好失败")?;
            core.set_reasoning_effort(effort);
            self.attention.idle_since = None;
            self.attention.compression = None;
            self.tool_failed = false;
            self.text.clear();
            *self.live_context.lock().unwrap() = live_context;
            let render = (args["spoken"] == true)
                .then(|| crate::scene::voice_render(args["voice_source"].clone()));
            core.deliver(
                AgentInputKind::prepared(vec![ContentBlock::text(text)]).with_render(render),
            )
            .map_err(|_| {
                self.live_context.lock().unwrap().clear();
                anyhow::anyhow!("Bot 无法开始对话")
            })?;
            if let Some(n) = self.narrator.take() {
                n.cancel();
            }
            self.turn += 1;
            self.output_sample = None;
            self.usage["tps"] = Value::Null;
            self.pending = true;
            self.pending_tools = 0;
            self.turn_epoch = Some(epoch);
            self.final_only = text.contains("【资料：");
            self.anchor = None;
            self.failed = false;
            self.cancelled = false;
            return Ok(json!({"turn":self.turn}));
        }
        ensure!(args["turn"] == self.turn, "Bot 轮次已失效");
        match op {
            "chat_cancel" => {
                if let Some(n) = self.narrator.take() {
                    n.cancel();
                }
                if self.public_epoch.is_some() {
                    self.public.take();
                    self.cancelled = true;
                    self.text.clear();
                } else if let Some(r) = &self.running
                    && r.bot.core().is_busy()
                {
                    r.bot
                        .core()
                        .deliver(AgentInputKind::cancel())
                        .map_err(|_| anyhow::anyhow!("取消失败"))?;
                    self.cancelled = true;
                }
            }
            "chat_poll" => {}
            _ => anyhow::bail!("未知对话操作"),
        }
        Ok(self.snapshot())
    }
}

#[cfg(test)]
mod speech_tests {
    use super::*;
    use crate::{Control, Worker, narration::Narrator};
    use std::sync::atomic::Ordering;

    #[cfg(target_os = "macos")]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn live_followup_only_supplies_authorized_final_text_on_read() -> Result<()> {
        use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
        let _guard = crate::PRIMARY_TEST.lock().await;
        let root = tempfile::tempdir()?;
        let mut chat = Chat::default();
        let server = MockServer::start().await;
        let function = json!({"name":"inbox__live","arguments":"{}"});
        for (message, reason) in [
            (
                json!({"role":"assistant","content":"","tool_calls":[{"id":"read-voice","type":"function","function":function}]}),
                "tool_calls",
            ),
            (json!({"role":"assistant","content":"可以继续。"}), "stop"),
        ] {
            Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"reply","choices":[{"index":0,"message":message,"finish_reason":reason}]}))).up_to_n_times(1).mount(&server).await;
        }
        chat.replay_model(root.path().to_owned(), server.uri())?;
        let mut line = crate::transcript::Line::new("call", "user", tiangong_types::now_text());
        {
            let mut timeline = chat.timeline.lock().unwrap();
            timeline.begin_call("call", chat.models.first());
            line.text = "临时字幕不应外发".into();
            timeline.publish(line.clone(), false);
            line.text = "春游主题定稿".into();
            timeline.publish(line, true);
        }
        assert!(server.received_requests().await.unwrap().is_empty());
        let epoch = chat.scene.lock().unwrap().epoch;
        chat.handle("chat_send",&json!({"epoch":epoch,"text":"接着刚才电话里的内容写","model":"test","effort":"low","single_live":true}),None,None).await?;
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while chat.drain() {
                tokio::time::sleep(std::time::Duration::from_millis(15)).await;
            }
        })
        .await?;
        let calls = server.received_requests().await.unwrap();
        assert_eq!(calls.len(), 2);
        assert!(!String::from_utf8_lossy(&calls[0].body).contains("春游主题定稿"));
        let result = String::from_utf8_lossy(&calls[1].body);
        assert!(result.contains("春游主题定稿") && !result.contains("临时字幕不应外发"));
        assert!(chat.live_context.lock().unwrap().is_empty());
        Ok(())
    }
    #[tokio::test]
    async fn live_history_survives_busy_core_restart_and_late_transcription() -> Result<()> {
        use crate::transcript::Line;
        let _guard = crate::PRIMARY_TEST.lock().await;
        let dir = tempfile::tempdir()?;
        let open = || {
            let mut chat = Chat::default();
            chat.root = Some(dir.path().to_owned());
            chat
        };
        let mut chat = open();
        chat.acquire_storage()?;
        let mut user = Line::new("abc", "user", "2027-01-01 10:00:01".into());
        user.text = "先说的话".into();
        let mut bot = Line::new("abc", "bot", "2027-01-01 10:00:03".into());
        bot.text = "回答".into();
        chat.pending = true;
        chat.timeline.lock().unwrap().publish(bot.clone(), false);
        bot.text.push_str("到这里");
        bot.interrupted = true;
        chat.timeline.lock().unwrap().publish(bot.clone(), true);
        chat.flush_live()?;
        assert!(!dir.path().join("sessions/primary.json").exists());
        drop(chat);
        let mut chat = open();
        chat.acquire_storage()?;
        chat.timeline.lock().unwrap().publish(user.clone(), true);
        chat.timeline.lock().unwrap().publish(bot.clone(), true);
        chat.flush_live()?;
        drop(chat);
        let stored =
            Session::load_from_storage(dir.path(), BOT_SESSION_ID).map_err(anyhow::Error::msg)?;
        assert!(stored.context().is_empty());
        let page = Chat::history(&stored, None)?;
        let rows = page["history"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["role"], "user");
        assert_eq!(rows[0]["id"], user.id);
        assert_eq!(rows[1]["role"], "bot");
        assert_eq!(rows[1]["text"], "回答到这里");
        assert_eq!(rows[1]["voice"]["interrupted"], true);
        assert_eq!(
            Chat::history(&stored, Some(&bot.id))?["history"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        Ok(())
    }
    #[tokio::test]
    async fn private_voice_rejected_before_delivery_is_display_only_after_reopen() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let _primary = crate::PRIMARY_TEST.lock().await;
        let (mut chat, w, _rx) = call("off", 4);
        chat.root = Some(dir.path().to_owned());
        chat.acquire_storage()?;
        let bot = crate::Bot {
            scene: chat.scene.clone(),
            ..Default::default()
        };
        let ctrl = w.ctrl.clone();
        let epoch = bot.scene.lock().unwrap().epoch;
        *bot.voice.lock().await = Some(w);
        *bot.chat.lock().await = chat;
        let turn = ctrl.player.lock().unwrap().begin();
        let args = json!({"spoken":true,"epoch":epoch,"voice_owner":"call","audio_turn":turn,"text":"你能听见我的声音吗？"});
        *ctrl.accepted.lock().unwrap() = Some((
            turn,
            epoch,
            args["text"].as_str().unwrap().into(),
            json!({"call_id":ctrl.call_id,"ms":91,"speaker":"me"}),
        ));
        let mut forged = args.clone();
        forged["text"] = json!("错误定稿");
        assert!(bot.handle("chat_send", forged).await.is_err());
        assert!(!dir.path().join("sessions/primary.json").exists());
        assert!(bot.handle("chat_send", args.clone()).await.is_err());
        assert!(bot.handle("chat_send", args).await.is_err());
        bot.handle("stop", json!({"owner":"call"})).await?;
        drop(bot);
        let stored =
            Session::load_from_storage(dir.path(), BOT_SESSION_ID).map_err(anyhow::Error::msg)?;
        assert!(stored.context().is_empty());
        let history = Chat::history(&stored, None)?;
        let rows = history["history"].as_array().unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["voice"]["unsent"], true);
        assert_eq!(rows[0]["voice"]["call_id"], ctrl.call_id);
        assert_eq!(rows[0]["text"], "你能听见我的声音吗？");
        Ok(())
    }
    #[test]
    fn attachment_speech_is_automatic_only_for_current_local_personal_turn() {
        let mut scene = crate::scene::Scene::default();
        for config in [
            json!({"tts":"off"}),
            json!({"tts":"external"}),
            json!({"tts":"voxcpm4","listen_only":true}),
            json!({"tts":"voxcpm4","discussion":true}),
        ] {
            scene.begin(&config);
            assert!(!scene.allow_attachment_speech(scene.epoch));
            scene.end();
        }
        scene.begin(&json!({"tts":"voxcpm4"}));
        let epoch = scene.epoch;
        assert!(scene.allow_attachment_speech(epoch));
        scene.uncertain(1);
        scene.reset_personal(2);
        assert!(!scene.allow_attachment_speech(epoch));
        assert!(scene.allow_attachment_speech(scene.epoch));
        scene.end();
        assert!(!scene.allow_attachment_speech(scene.epoch));
        scene.begin(&json!({"tts":"voxcpm4"}));
        assert!(!scene.allow_attachment_speech(epoch));
        assert!(scene.allow_attachment_speech(scene.epoch));
    }

    fn call(mode: &str, capacity: usize) -> (Chat, Worker, mpsc::Receiver<crate::Reply>) {
        let (tx, events) = tokio::sync::mpsc::channel(8);
        let (replies, rx) = mpsc::sync_channel(capacity);
        let chat = Chat::default();
        chat.scene.lock().unwrap().begin(&json!({"tts":mode}));
        let mut ctrl = Control::new(tx, true);
        ctrl.scene = chat.scene.clone();
        ctrl.speaker_online.store(true, Ordering::Release);
        let w = Worker {
            ctrl: Arc::new(ctrl),
            events,
            replies,
            owner: "call".into(),
            last: std::time::Instant::now(),
            thread: None,
        };
        (chat, w, rx)
    }
    #[test]
    fn manager_after_spoken_preface_replaces_only_its_own_audio() {
        for interrupted in [false, true] {
            let (mut chat, w, rx) = call(crate::resources::TTS, 8);
            chat.turn_epoch = Some(chat.scene.lock().unwrap().epoch);
            chat.narrator = Narrator::attach(&w, &json!({"voice_owner":"call"}));
            chat.text = "我先查询。".repeat(18);
            chat.narrate(true);
            let preface = rx.try_recv().unwrap();
            if interrupted {
                w.ctrl.player.lock().unwrap().cancel();
            }
            chat.defer_until_final();
            assert!(!w.ctrl.enqueue(preface.turn, &[1.]));
            chat.text = "中间过程。".into();
            chat.narrate(true);
            assert!(rx.try_recv().is_err());
            chat.text = "还有两个任务正在执行。".into();
            chat.narrate(false);
            if !interrupted {
                assert_eq!(rx.try_recv().unwrap().text, chat.text);
                assert!(rx.try_recv().unwrap().text.is_empty());
            }
            assert!(rx.try_recv().is_err());
            assert!(chat.narrator.is_none());
        }
    }
    #[test]
    fn manager_final_never_replays_after_mute_or_scene_change() {
        for muted in [false, true] {
            let (mut chat, w, rx) = call(crate::resources::TTS, 8);
            chat.turn_epoch = Some(chat.scene.lock().unwrap().epoch);
            chat.narrator = Narrator::attach(&w, &json!({"voice_owner":"call"}));
            chat.defer_until_final();
            if muted {
                w.ctrl.speaker_muted.store(true, Ordering::Release);
            } else {
                chat.scene.lock().unwrap().uncertain(1);
            }
            chat.text = "不应外放的最终回答。".into();
            chat.narrate(false);
            assert!(rx.try_recv().is_err());
            assert!(chat.narrator.is_none());
        }
    }
    #[test]
    fn attachment_and_manager_final_only_then_ordinary_speech() {
        let (mut chat, w, rx) = call("voxcpm4", 8);
        let attach = || Narrator::attach(&w, &json!({"voice_owner":"call"}));
        chat.turn_epoch = Some(chat.scene.lock().unwrap().epoch);
        chat.final_only = true;
        chat.narrator = attach();
        chat.text = "中间内容。".into();
        chat.narrate(true);
        assert!(rx.try_recv().is_err());
        assert!(!chat.interruptible());
        chat.text = "最终回答。".into();
        let view = chat.snapshot();
        assert_eq!(view["private_context"], true);
        assert_eq!(view["attachment_speech"], true);
        assert_eq!(rx.try_recv().unwrap().text, "最终回答。");
        assert!(rx.try_recv().unwrap().text.is_empty());
        chat.narrator = attach();
        chat.narrate(true);
        chat.defer_until_final();
        chat.text = "工具处理中。".into();
        chat.narrate(true);
        assert!(rx.try_recv().is_err());
        chat.text = "项目进度已更新。".into();
        assert_eq!(chat.snapshot()["attachment_speech"], true);
        assert_eq!(rx.try_recv().unwrap().text, "项目进度已更新。");
        assert!(rx.try_recv().unwrap().text.is_empty());
        chat.final_only = false;
        chat.text = "普通回复。".into();
        chat.narrator = attach();
        chat.narrate(true);
        assert!(rx.try_recv().is_err());
        chat.text.push_str("继续回答。");
        chat.narrate(false);
        assert_eq!(rx.try_recv().unwrap().text, "普通回复。继续回答。");
    }
    #[test]
    #[ignore = "requires local TTS pack, no audio devices"]
    fn native_continuous_replies() -> Result<()> {
        use crate::{synth, tts};
        use std::{
            thread,
            time::{Duration, Instant},
        };
        let root =
            PathBuf::from(std::env::var_os("LOCAL_BOT_TEST_VOICE").context("缺少本机测试资源")?);
        let (mut chat, w, rx) = call(crate::resources::TTS, 128);
        let ctrl = &w.ctrl;
        let c = ctrl.clone();
        let handle = thread::spawn(move || -> Result<()> {
            synth(c, tts::Voice::load(&root)?, rx);
            Ok(())
        });
        let mut opts = json!({"voice_owner":"call"});
        for (i, body) in ["你好。欢迎回来。", "这是第二次回答。", "继续下一个问题。"]
            .iter()
            .enumerate()
        {
            if i == 2 {
                let mut interrupted = Narrator::attach(&w, &opts).unwrap();
                assert!(interrupted.update("这一轮被打断。", false, false));
                interrupted.cancel();
                opts["audio_turn"] = json!(ctrl.player.lock().unwrap().begin());
            }
            chat.turn_epoch = Some(chat.scene.lock().unwrap().epoch);
            chat.final_only = i == 1;
            chat.narrator = Narrator::attach(&w, &opts);
            if i == 2 {
                chat.defer_until_final();
            }
            chat.text = body.to_string();
            chat.narrate(true);
            assert_eq!(chat.snapshot()["attachment_speech"], i != 0);
            assert!(chat.narrator.is_none());
            let start = Instant::now();
            let mut samples = Vec::new();
            loop {
                let mut p = ctrl.player.lock().unwrap();
                while let Some(x) = p.next() {
                    samples.push(x);
                }
                if !p.busy() {
                    break;
                }
                drop(p);
                ensure!(
                    !handle.is_finished() && start.elapsed() < Duration::from_secs(60),
                    "合成线程退出或超时"
                );
                thread::sleep(Duration::from_millis(10));
            }
            ensure!(
                samples.iter().all(|x| x.is_finite()) && samples.iter().any(|x| x.abs() > 0.001),
                "第 {} 轮无有效音频",
                i + 1
            );
            println!("reply {}: {} samples", i + 1, samples.len());
        }
        drop(w);
        handle.join().unwrap()
    }
}
