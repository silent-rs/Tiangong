//! Bot 私有的空闲维护和未读状态。后台不读取其他会话、不自动申请工具授权。
use super::Chat;
use anyhow::{Context, Result};
use serde_json::{Value, json};
use std::{
    fs,
    path::Path,
    time::{Duration, Instant},
};
use tiangong_core::{
    agent_input::{AgentInput, AgentInputKind},
    session::{Session, atomic_replace_file},
};
use tiangong_plugin_local_bot_core::BOT_SESSION_ID;

const IDLE: Duration = Duration::from_secs(30 * 60);

#[derive(Default)]
pub(super) struct Attention {
    pub idle_since: Option<Instant>,
    pub maintenance: bool,
    pub compressing: bool,
    pub compression: Option<tiangong_types::stream::ContextCompressAction>,
    pub auto: bool,
    pub revision: u64,
    pub unread: u64,
    pub notice: String,
    pub reports: std::collections::VecDeque<String>,
}

impl Attention {
    pub fn load(root: &Path) -> Self {
        let data: Value = fs::read(root.join("attention.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            revision: data["revision"].as_u64().unwrap_or_default(),
            unread: data["unread"].as_u64().unwrap_or_default(),
            auto: data["auto"].as_bool().unwrap_or_default(),
            notice: data["notice"].as_str().unwrap_or_default().to_owned(),
            reports: data["reports"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .take(20)
                .map(str::to_owned)
                .collect(),
            ..Default::default()
        }
    }
    pub fn view(&self) -> Value {
        json!({"revision":self.revision,"unread":self.unread,"notice":self.notice,"auto":self.auto,
               "maintenance":self.maintenance,"compressing":self.compressing,"compression":self.compression.as_ref().map(|a|a.display_text())})
    }
    pub fn report(&mut self, root: &Path, text: &str, notice: &str) -> Result<()> {
        let old = (
            self.revision,
            self.unread,
            std::mem::replace(&mut self.notice, notice.into()),
        );
        self.revision = self.revision.saturating_add(1);
        self.unread = self.unread.saturating_add(1);
        self.reports.push_front(text.to_owned());
        let removed = if self.reports.len() > 20 {
            self.reports.pop_back()
        } else {
            None
        };
        if let Err(error) = self.save(root) {
            (self.revision, self.unread, self.notice) = old;
            self.reports.pop_front();
            if let Some(last) = removed {
                self.reports.push_back(last);
            }
            return Err(error);
        }
        Ok(())
    }
    fn save(&self, root: &Path) -> Result<()> {
        // 摘要只在私人任务面板按需读取，不进入侧栏快照、模型历史或工具回执。
        let mut saved = self.view();
        saved["reports"] = json!(self.reports);
        atomic_replace_file(&root.join("attention.json"), &serde_json::to_vec(&saved)?)
            .context("无法保存提醒状态")
    }
    pub fn notify(&mut self, root: &Path, notice: &str) {
        self.revision = self.revision.saturating_add(1);
        self.unread = self.unread.saturating_add(1);
        self.notice = notice.into();
        if self.save(root).is_err() {
            self.notice = "未读状态仅本次有效".into();
        }
    }
    pub fn read(&mut self, root: &Path, revision: Option<u64>) -> Result<()> {
        if self.unread > 0 && revision == Some(self.revision) {
            let old = self.unread;
            self.unread = 0;
            if let Err(e) = self.save(root) {
                self.unread = old;
                return Err(e);
            }
        }
        Ok(())
    }
    pub fn configure(&mut self, root: &Path, enabled: bool) -> Result<()> {
        let old = self.auto;
        self.auto = enabled;
        if let Err(e) = self.save(root) {
            self.auto = old;
            return Err(e);
        }
        Ok(())
    }
    fn due(&mut self, now: Instant) -> bool {
        if self
            .idle_since
            .is_some_and(|at| now.saturating_duration_since(at) >= IDLE)
        {
            self.idle_since = None;
            return true;
        }
        false
    }
}

impl Chat {
    /// 常驻 sidecar 每秒检查，UI 卸载后仍跟踪已受理的回答。
    pub(crate) async fn tick(&mut self, voice_active: bool) {
        if self.pending
            || self.public_epoch.is_some()
            || self.narrator.is_some()
            || self.attention.maintenance
        {
            self.drain();
        }
        if voice_active
            || self.scene.lock().unwrap().public()
            || self.public.is_some()
            || self.pending
            || self.attention.maintenance
        {
            return;
        }
        let (Some(root), Some(r)) = (&self.root, &self.running) else {
            return;
        };
        if r.bot.core().is_busy() || !self.attention.due(Instant::now()) {
            return;
        }
        if self.failed || self.cancelled || self.tool_failed {
            if self.attention.unread == 0 {
                self.attention
                    .notify(root, "上次任务没有完成，可返回对话检查或重试。");
            }
            return;
        }
        let Ok(session) = Session::load_from_storage(root, BOT_SESSION_ID) else {
            return;
        };
        let window = r
            .bot
            .core()
            .current_model()
            .context_window
            .filter(|w| *w > 0)
            .unwrap_or_else(tiangong_core::config::core::default_context_limit);
        if session.current_tokens < window.div_ceil(2)
            || session
                .messages
                .iter()
                .skip(session.summary_up_to)
                .filter(|m| m.is_user_input())
                .take(2)
                .count()
                < 2
        {
            return;
        }
        if !self.attention.auto {
            self.attention.notify(
                root,
                "对话已空闲 30 分钟，上下文超过一半，可在任务面板整理。",
            );
            return;
        }
        self.attention.maintenance = true;
        self.attention.compression = None;
        if r.bot
            .core()
            .deliver(AgentInputKind::compress_context())
            .is_err()
        {
            self.attention.maintenance = false;
            self.attention
                .notify(root, "空闲整理未启动，原对话已保留。");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn idle_boundary_and_single_shot() {
        let now = Instant::now();
        let mut state = Attention {
            idle_since: Some(now),
            ..Default::default()
        };
        assert!(!state.due(now + IDLE - Duration::from_secs(1)));
        assert!(state.due(now + IDLE));
        assert!(!state.due(now + IDLE + IDLE));
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn idle_checks_skip_voice_and_only_compact_with_opt_in() {
        use super::super::Running;
        use tiangong_core::session::MessageRole;
        use tiangong_plugin_local_bot_core::BotRuntime;
        use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let mut session = Session::new("test").with_storage_root(&root);
        session.id = BOT_SESSION_ID.into();
        for _ in 0..2 {
            session.append_message(MessageRole::User, "测试问题");
            session.append_message(MessageRole::Assistant, "回复");
        }
        session.current_tokens = 110_000;
        session.try_persist_to_disk().unwrap();
        let server = MockServer::start().await;
        Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"choices":[{"message":{"role":"assistant","content":"[[SUMMARY]]\n进度摘要"},"finish_reason":"stop"}]}))).mount(&server).await;
        let (tx, events) = std::sync::mpsc::channel();
        let endpoint = tiangong_llm::ModelEndpoint {
            base_url: server.uri(),
            model: "test".into(),
            api_key: "mock".into(),
            context_window: Some(200_000),
            ..Default::default()
        };
        let bot = BotRuntime::new(root.clone(), Default::default(), endpoint, tx, None);
        let mut chat = Chat::default();
        chat.root = Some(root.clone());
        chat.running = Some(Running {
            bot,
            events,
            model: "test".into(),
        });
        chat.attention.idle_since = Some(Instant::now() - IDLE);
        chat.tick(true).await;
        assert_eq!(chat.attention.unread, 0);
        chat.tick(false).await;
        chat.tick(false).await;
        assert_eq!(chat.attention.unread, 1);
        assert!(server.received_requests().await.unwrap().is_empty());
        chat.attention.configure(&root, true).unwrap();
        chat.attention.idle_since = Some(Instant::now() - IDLE);
        chat.tick(false).await;
        assert!(chat.attention.maintenance);
        tokio::time::timeout(Duration::from_secs(8), async {
            while chat.attention.maintenance {
                tokio::time::sleep(Duration::from_millis(20)).await;
                chat.tick(false).await;
            }
        })
        .await
        .unwrap();
        chat.tick(false).await;
        assert_eq!(server.received_requests().await.unwrap().len(), 1);
        assert!(
            Session::load_from_storage(&root, BOT_SESSION_ID)
                .unwrap()
                .summary_up_to
                > 0
        );
        assert_eq!(chat.attention.unread, 2);
    }

    #[test]
    fn stale_read_cannot_ack_new_reply_and_state_survives_restart() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut state = Attention::load(root);
        assert!(!state.auto);
        state.configure(root, true).unwrap();
        state.notify(root, "one");
        state.notify(root, "two");
        state.read(root, Some(1)).unwrap();
        let mut restored = Attention::load(root);
        assert!(restored.auto);
        assert_eq!(restored.unread, 2);
        restored.read(root, Some(2)).unwrap();
        assert_eq!(Attention::load(root).unread, 0);
    }
}
