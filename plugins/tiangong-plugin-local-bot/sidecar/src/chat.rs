//! 独立会话；只保存宿主模型引用，凭据与供应商请求均留在宿主。
mod attention;
mod public;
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

struct Running {
    bot: BotRuntime,
    events: mpsc::Receiver<StreamEvent>,
    model: String,
}
#[derive(Default)]
pub(super) struct Chat {
    pub(super) scene: Arc<std::sync::Mutex<crate::scene::Scene>>,
    public: Option<public::PublicReply>,
    public_epoch: Option<u64>,
    pub(super) narrator: Option<crate::narration::Narrator>,
    attention: attention::Attention,
    tool_failed: bool,
    root: Option<PathBuf>,
    lease: Option<File>,
    running: Option<Running>,
    models: Vec<HostModel>,
    turn: u64,
    usage: Value,
    preview_id: String,
    private_context: bool,
    pending_tools: usize,
    text: String,
    failed: bool,
    cancelled: bool,
    pending: bool,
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
    pub(super) fn interruptible(&self) -> bool {
        !self.private_context && self.pending_tools == 0 && !self.attention.maintenance
    }
    pub(super) fn advance_speech(&mut self) {
        self.drain();
    }
    fn drain(&mut self) -> bool {
        let mut busy = self.poll_public();
        if self.public_epoch.is_none()
            && let Some(r) = &self.running
        {
            busy = r.bot.core().is_busy();
            for event in r.events.try_iter() {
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
                        self.private_context |=
                            names.iter().any(|name| name.starts_with("core_manager__"));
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
        // Non-streaming providers may only produce a persisted final reply.
        let completed = !busy && std::mem::take(&mut self.pending);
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
                        json!({"total":s.token_usage.total_tokens,"tps":m.text_tps()}),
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
        if let Some(n) = self.narrator.as_mut()
            && !n.update(
                &self.text,
                !busy,
                self.failed || self.cancelled || self.private_context,
            )
        {
            self.narrator = None;
        }
        busy
    }
    fn snapshot(&mut self) -> Value {
        let busy = self.drain();
        json!({"usage":self.usage,"turn":self.turn,"busy":busy,"text":self.text,"failed":self.failed,"cancelled":self.cancelled,
            "attention":self.attention.view(), "tool_failed":self.tool_failed,
            "manager_attached":self.running.as_ref().is_some_and(|r| r.bot.manager_attached()),
            "manager_tools":self.running.as_ref().map(|r| r.bot.manager_tools()).unwrap_or_default(),
            "private_context":self.private_context,"using_tools":busy && self.pending_tools > 0})
    }
    async fn open(&mut self) -> Result<Value> {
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
            self.attention = attention::Attention::load(&root);
            self.lease = Some(file);
            self.root = Some(root.clone());
        }
        let mut view = self.snapshot();
        if self.public_epoch.is_some() {
            view["text"] = json!("");
        }
        let entries = host_model::list().await;
        view["model_unavailable"] = json!(entries.is_err());
        // 保留宿主目录的供应商与组内顺序。跨供应商可重名，选择和持久化只使用 id。
        self.models = entries.unwrap_or_default();
        view["models"] = Value::Array(
            self.models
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
        view["default_model"] = json!(self.models.iter().find(|m| m.is_default).map(|m| &m.id));
        let saved = fs::read_to_string(root.join("model-ref")).ok();
        let selected = saved
            .as_ref()
            .filter(|id| self.models.iter().any(|m| &m.id == *id));
        view["missing_model"] = json!(saved.is_some() && selected.is_none());
        view["selected_model"] = json!(selected);
        let mut rows = Vec::new();
        if root.join("sessions/primary.json").exists() {
            let s = Session::load_from_storage(&root, BOT_SESSION_ID)
                .map_err(|_| anyhow::anyhow!("Bot 历史读取失败"))?;
            view["usage"] = json!({"total":s.token_usage.total_tokens,"tps":s.messages.iter().rev().find_map(|m|m.text_tps())});
            for m in s
                .messages
                .iter()
                .rev()
                .filter(|m| m.is_user_input() || s.is_final_reply(&m.id))
                .take(150)
            {
                let text = m
                    .content
                    .iter()
                    .filter_map(ContentBlock::as_text)
                    .collect::<String>();
                rows.push(json!({"role":if m.is_user_input(){"user"}else{"bot"},"text":text,"at":m.created_at}));
            }
            rows.reverse();
        }
        view["history"] = Value::Array(rows);
        Ok(view)
    }
    pub(super) async fn handle(
        &mut self,
        op: &str,
        args: &Value,
        manager: Option<&HostManager>,
    ) -> Result<Value> {
        if op == "chat_open" {
            return self.open().await;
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
            let text = args["text"]
                .as_str()
                .map(str::trim)
                .filter(|t| !t.is_empty() && t.len() <= 65536)
                .context("消息为空或过长")?;
            let model = args["model"].as_str().context("请选择模型")?;
            let selected = self
                .models
                .iter()
                .find(|m| m.id == model)
                .context("请重新选择天工模型")?;
            let provider = host_model::resolve(Some(model)).await?;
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
                self.private_context = false;
                self.turn += 1;
                self.public_epoch = Some(epoch);
                self.public = Some(public::PublicReply::start(
                    provider,
                    text.to_owned(),
                    epoch,
                    self.scene.clone(),
                ));
                return Ok(json!({"turn":self.turn,"isolated":true}));
            }
            let model_id = provider.id.clone();
            let binding = tiangong_llm::ModelBinding::from(provider);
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
                let plugins = manager.into_iter().map(HostManager::plugin).collect();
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
            core.deliver(AgentInputKind::prepared(vec![ContentBlock::text(text)]))
                .map_err(|_| anyhow::anyhow!("Bot 无法开始对话"))?;
            if let Some(n) = self.narrator.take() {
                n.cancel();
            }
            self.turn += 1;
            self.pending = true;
            self.pending_tools = 0;
            self.private_context = text.contains("【资料：");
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
