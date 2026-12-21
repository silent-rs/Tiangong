//! One private conversation per Sidecar. Never consult the host's model registry.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    path::PathBuf,
    sync::mpsc,
};
use tiangong_core::{
    agent_input::{AgentInput, AgentInputKind},
    session::Session,
};
use tiangong_llm::{ModelEndpoint, ProviderProtocol, ReasoningEffort};
use tiangong_plugin_local_bot_core::{BOT_SESSION_ID, BotRuntime};
use tiangong_types::{ContentBlock, StreamEvent};

struct Running {
    bot: BotRuntime,
    events: mpsc::Receiver<StreamEvent>,
    model: String,
}
#[derive(Default)]
pub(super) struct Chat {
    root: Option<PathBuf>,
    lease: Option<File>,
    running: Option<Running>,
    models: BTreeMap<String, ModelEndpoint>,
    turn: u64,
    usage: Value,
    preview_id: String,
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
    fn snapshot(&mut self) -> Value {
        let mut busy = false;
        if let Some(r) = &self.running {
            busy = r.bot.core().is_busy();
            for event in r.events.try_iter() {
                match event {
                    // React is a provisional on-screen preview, never a speech source.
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
                    StreamEvent::UserMessage { message_id, .. } => self.anchor = Some(message_id),
                    StreamEvent::Error { .. } => self.failed = true,
                    _ => {}
                }
            }
        }
        // Non-streaming providers may only produce a persisted final reply.
        if !busy && std::mem::take(&mut self.pending) && !self.cancelled && !self.failed {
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
        json!({"usage":self.usage,"turn":self.turn,"busy":busy,"text":self.text,"failed":self.failed,"cancelled":self.cancelled})
    }
    fn open(&mut self) -> Result<Value> {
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
            self.lease = Some(file);
            self.root = Some(root.clone());
        }
        let mut view = self.snapshot();
        if view["busy"] == false {
            self.models = fs::read(root.join("bot-models.json"))
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok())
                .unwrap_or_default();
            self.models.retain(|name, e| {
                !name.trim().is_empty()
                    && e.is_usable()
                    && e.protocol != ProviderProtocol::ChatGptOAuth
            });
        }
        view["models"] = json!(self.models.keys().collect::<Vec<_>>());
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
    // Append only: never expose existing credentials or reassign them to a new URL.
    fn add_model(&mut self, args: &Value) -> Result<Value> {
        ensure!(
            self.lease.is_some() && self.snapshot()["busy"] == false,
            "请在空闲时配置模型"
        );
        let path = self
            .root
            .as_ref()
            .context("缺少插件目录")?
            .join("bot-models.json");
        let field = |name: &str| args[name].as_str().unwrap_or_default().trim();
        let name = field("name");
        let model = field("model");
        ensure!(
            !name.is_empty() && name.len() <= 128 && !model.is_empty() && model.len() <= 256,
            "请检查模型名称"
        );
        let Ok(url) = reqwest::Url::parse(field("url")) else {
            return Ok(json!({"error":"请填写完整的 API 地址"}));
        };
        let local = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(url.scheme() == "https" || (url.scheme() == "http" && local))
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Ok(json!({"error":"请使用 HTTPS 或本机 HTTP 地址，不要包含凭据和查询参数"}));
        }
        let mut entries: serde_json::Map<String, Value> = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|_| anyhow::anyhow!("原模型配置无效，未修改"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Default::default(),
            Err(_) => anyhow::bail!("无法读取模型配置"),
        };
        if entries.contains_key(name) {
            return Ok(json!({"error":"名称已存在，请换一个显示名称"}));
        }
        entries.insert(name.into(), json!({"base_url":url.as_str().trim_end_matches('/'),"model":model,"api_key":field("key")}));
        let bytes = serde_json::to_vec_pretty(&entries)?;
        let models: BTreeMap<String, ModelEndpoint> = serde_json::from_slice(&bytes)
            .map_err(|_| anyhow::anyhow!("原模型配置无效，未修改"))?;
        tiangong_core::session::atomic_replace_file(&path, &bytes).context("保存失败")?;
        self.models.insert(name.into(), models[name].clone());
        Ok(json!({"name":name}))
    }
    pub(super) fn handle(&mut self, op: &str, args: &Value) -> Result<Value> {
        if op == "chat_add_model" {
            return self.add_model(args);
        }
        if op == "chat_open" {
            return self.open();
        }
        let root = self.root.as_ref().context("请重新打开 Bot")?.clone();
        if op == "chat_send" {
            ensure!(self.snapshot()["busy"] == false, "Bot 正在回答");
            let text = args["text"]
                .as_str()
                .map(str::trim)
                .filter(|t| !t.is_empty() && t.len() <= 65536)
                .context("消息为空或过长")?;
            let model = args["model"].as_str().context("请选择模型")?;
            let endpoint = self.models.get(model).context("未配置 Bot 模型")?.clone();
            let effort: ReasoningEffort = serde_json::from_value(args["effort"].clone())
                .map_err(|_| anyhow::anyhow!("无效思考强度"))?;
            let r = self.running.get_or_insert_with(|| {
                let (tx, events) = mpsc::channel();
                Running {
                    bot: BotRuntime::new(root, Default::default(), endpoint.clone(), tx, None),
                    events,
                    model: model.into(),
                }
            });
            let core = r.bot.core();
            if r.model != model
                || serde_json::to_value(core.current_endpoint()).ok()
                    != serde_json::to_value(&endpoint).ok()
            {
                core.switch_model(endpoint)
                    .map_err(|_| anyhow::anyhow!("切换模型失败"))?;
                r.model = model.into();
            }
            core.set_reasoning_effort(effort);
            core.deliver(AgentInputKind::prepared(vec![ContentBlock::text(text)]))
                .map_err(|_| anyhow::anyhow!("Bot 无法开始对话"))?;
            self.turn += 1;
            self.pending = true;
            self.anchor = None;
            self.text.clear();
            self.failed = false;
            self.cancelled = false;
            return Ok(json!({"turn":self.turn}));
        }
        ensure!(args["turn"] == self.turn, "Bot 轮次已失效");
        match op {
            "chat_cancel" => {
                if let Some(r) = &self.running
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
