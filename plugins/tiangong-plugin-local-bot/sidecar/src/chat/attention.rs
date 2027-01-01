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
use tiangong_types::{Message, MessageRender, MessageRole};

const IDLE: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct Workspace {
    name: String,
    key: String,
}
impl Workspace {
    // 工作目录属于上报会话。仅保存末级目录和用于区分同名项目的短标识。
    fn from_context(path: &str) -> Option<Self> {
        use sha2::{Digest, Sha256};
        let path = path.trim().trim_end_matches(['/', '\\']);
        let name = path.rsplit(['/', '\\']).next()?.trim();
        if matches!(name, "" | "." | ".." | "~")
            || name.ends_with(':')
            || name.chars().any(char::is_control)
        {
            return None;
        }
        let hash = Sha256::digest(path.as_bytes());
        Some(Self {
            name: name.to_owned(),
            key: format!(
                "{:02x}{:02x}{:02x}{:02x}",
                hash[0], hash[1], hash[2], hash[3]
            ),
        })
    }
}
#[derive(Clone, serde::Serialize, serde::Deserialize)]
pub(super) struct Report {
    pub id: String,
    pub text: String,
    pub at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    workspace: Option<Workspace>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    status: Option<String>,
}
impl Report {
    pub(super) fn facts(&self) -> Value {
        json!({"workspace":self.workspace.as_ref().map(|w|&w.name),"status":self.status,"result":self.text,"at":self.at})
    }
    fn message(&self) -> Message {
        let mut m =
            Message::new(MessageRole::Notice, &self.text).with_render(Some(MessageRender {
                plugin: "local-bot".into(),
                view: "task-report".into(),
                data: json!({"workspace":self.workspace,"status":self.status}),
            }));
        m.id = format!("report-{}", self.id);
        m.created_at = self.at.clone();
        m
    }
}
#[derive(Default)]
pub(super) struct Attention {
    pub idle_since: Option<Instant>,
    pub maintenance: bool,
    pub compressing: bool,
    pub compression: Option<tiangong_types::stream::ContextCompressAction>,
    pub auto: bool,
    pub(super) briefing: Option<super::briefing::Binding>,
    pub(super) summaries: std::collections::VecDeque<Value>,
    pub revision: u64,
    pub unread: u64,
    pub notice: String,
    pub reports: std::collections::VecDeque<Report>,
    // 仅用于活动轮次持有 primary 快照时的可靠交接，不受面板 20 条上限影响。
    pending_reports: Vec<Report>,
}

impl Attention {
    pub fn load(root: &Path) -> Self {
        let data: Value = fs::read(root.join("attention.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let mut state = Self {
            revision: data["revision"].as_u64().unwrap_or_default(),
            unread: data["unread"].as_u64().unwrap_or_default(),
            briefing: serde_json::from_value(data["briefing"].clone()).ok(),
            auto: data["auto"].as_bool().unwrap_or_default(),
            notice: data["notice"].as_str().unwrap_or_default().to_owned(),
            reports: data["reports"]
                .as_array()
                .into_iter()
                .flatten()
                .take(20)
                .enumerate()
                .filter_map(|(i, value)| match value.as_str() {
                    // 旧版本只有摘要，保留原顺序，不虚构时间或启动时补播。
                    Some(text) => Some(Report {
                        id: format!("legacy-{i}"),
                        text: text.into(),
                        at: String::new(),
                        workspace: None,
                        status: None,
                    }),
                    None => serde_json::from_value(value.clone()).ok(),
                })
                .collect(),
            ..Default::default()
        };
        state.pending_reports = match data.get("pending_reports") {
            Some(items) => serde_json::from_value(items.clone()).unwrap_or_default(),
            None => state.reports.iter().rev().cloned().collect(),
        };
        state
    }
    // 独占 Chat 时调用。若进程在追加后、清队列前退出，按同一消息 ID 恢复。
    fn flush(&mut self, root: &Path) -> Result<()> {
        if self.pending_reports.is_empty()
            || tiangong_core::shared_runtime::is_running(BOT_SESSION_ID)
        {
            return Ok(());
        }
        let existing = if root.join("sessions/primary.json").try_exists()? {
            Session::load_from_storage(root, BOT_SESSION_ID)
                .map_err(anyhow::Error::msg)?
                .messages
                .into_iter()
                .map(|m| m.id)
                .collect::<std::collections::HashSet<_>>()
        } else {
            Default::default()
        };
        let rows = self
            .pending_reports
            .iter()
            .map(Report::message)
            .filter(|m| !existing.contains(&m.id))
            .collect();
        Session::append_display_messages(root, BOT_SESSION_ID, rows).map_err(anyhow::Error::msg)?;
        self.pending_reports.clear();
        // 清理失败时磁盘上的旧队列仍可按 ID 重试。
        self.save(root)
    }
    pub(super) fn reports_saved(&self) -> bool {
        self.pending_reports.is_empty()
    }
    pub fn view(&self) -> Value {
        json!({"briefing_id":self.summaries.front().map(|m| &m["id"]),"report_id":self.reports.front().map(|r| &r.id),"revision":self.revision,"unread":self.unread,"notice":self.notice,"auto":self.auto,
               "maintenance":self.maintenance,"compressing":self.compressing,"compression":self.compression.as_ref().map(|a|a.display_text())})
    }
    pub fn report(
        &mut self,
        root: &Path,
        text: &str,
        notice: &str,
        status: &str,
        workspace: &str,
    ) -> Result<()> {
        let old = (
            self.revision,
            self.unread,
            std::mem::replace(&mut self.notice, notice.into()),
        );
        self.revision = self.revision.saturating_add(1);
        self.unread = self.unread.saturating_add(1);
        self.reports.push_front(Report {
            id: scru128::new_string(),
            text: text.into(),
            at: tiangong_types::now_text(),
            workspace: Workspace::from_context(workspace),
            status: Some(status.to_owned()),
        });
        self.pending_reports.push(self.reports[0].clone());
        let removed = if self.reports.len() > 20 {
            self.reports.pop_back()
        } else {
            None
        };
        if let Err(error) = self.save(root) {
            (self.revision, self.unread, self.notice) = old;
            self.pending_reports.pop();
            self.reports.pop_front();
            if let Some(last) = removed {
                self.reports.push_back(last);
            }
            return Err(error);
        }
        Ok(())
    }
    pub(super) fn bind_briefing(
        &mut self,
        root: &Path,
        binding: Option<super::briefing::Binding>,
    ) -> Result<()> {
        let old = std::mem::replace(&mut self.briefing, binding);
        if let Err(e) = self.save(root) {
            self.briefing = old;
            return Err(e);
        }
        Ok(())
    }
    pub(super) fn publish_briefing(&mut self, root: &Path, row: Value) {
        self.summaries.push_front(row);
        self.summaries.truncate(20);
        // 同一回报只计一次未读，汇报正文从会话恢复，侧栏不含内容。
        self.revision = self.revision.saturating_add(1);
        if self.save(root).is_err() {
            self.notice = "汇报已保存，未读状态仅本次有效".into();
        }
    }
    fn save(&self, root: &Path) -> Result<()> {
        // 摘要只在私人消息流和任务面板读取，不进入侧栏快照、模型历史或工具回执。
        let mut saved = self.view();
        saved["briefing"] = json!(self.briefing);
        saved["reports"] = json!(self.reports);
        saved["pending_reports"] = json!(self.pending_reports);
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
    pub(super) fn flush_reports(&mut self) {
        self.flush_voice();
        if let Some(root) = &self.root
            && self.lease.is_some()
            && !self.pending
            && !self.attention.maintenance
            && self.attention.flush(root).is_err()
        {
            self.attention.notice = "回报已暂存，消息历史写入失败，稍后重试".into();
        }
    }
    /// 常驻 sidecar 每秒检查，UI 卸载后仍跟踪已受理的回答。
    pub(crate) async fn tick(&mut self, voice_active: bool) {
        if self.pending
            || self.public_epoch.is_some()
            || self.narrator.is_some()
            || self.attention.maintenance
        {
            self.drain();
        }
        self.flush_reports();
        self.briefing_tick();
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
        let _primary = crate::PRIMARY_TEST.lock().await;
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
    fn workspace_labels_are_portable_and_disambiguate_equal_names() {
        let a = Workspace::from_context("/one/示例工程/").unwrap();
        let b = Workspace::from_context(r"C:\two\示例工程\").unwrap();
        assert_eq!(a.name, "示例工程");
        assert_eq!(a.name, b.name);
        assert_ne!(a.key, b.key);
        assert_eq!(a.key, Workspace::from_context("/one/示例工程").unwrap().key);
        for path in ["", "/", "C:\\", ".", "..", "/one/bad\nname"] {
            assert!(Workspace::from_context(path).is_none());
        }
    }
    #[test]
    fn legacy_private_reports_keep_identity_and_do_not_leak_into_badges() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::write(
            root.join("attention.json"),
            serde_json::to_vec(&json!({"revision":7,"reports":["任务完成：图片统计 55 张"]}))
                .unwrap(),
        )
        .unwrap();
        let mut state = Attention::load(root);
        let old = state.view()["report_id"].clone();
        assert!(!state.view().to_string().contains("图片统计"));
        assert!(state.reports[0].at.is_empty());
        state
            .report(
                root,
                "任务受阻：等待授权",
                "任务受阻",
                "blocked",
                "/Projects/demo",
            )
            .unwrap();
        let restored = Attention::load(root);
        assert!(restored.reports[1].workspace.is_none());
        assert_eq!(restored.reports[0].workspace.as_ref().unwrap().name, "demo");
        assert_eq!(restored.reports[1].id, old);
        assert_eq!(restored.reports[1].text, "任务完成：图片统计 55 张");
        assert_ne!(restored.view()["report_id"], old);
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
