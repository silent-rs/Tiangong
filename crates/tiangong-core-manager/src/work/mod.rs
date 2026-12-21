//! 每个 CoreManager 一份工作状态。外层负责授权来源、持久化、消息投递和展示。
use std::collections::HashSet;
use std::sync::{Arc, Mutex};
pub mod activity;
pub mod approval;
pub mod ids;
pub mod risk;
mod state;
pub mod tickets;
pub use activity::WorkActivity;
pub use state::*;
pub use tickets::TicketRegistry;

#[derive(Default)]
pub struct WorkManager {
    pub(crate) approvals: approval::Approvals,
    // 兼容宿主现有活动投影与恢复逻辑，所有句柄均指向同一份数据。
    pub registry: Arc<Mutex<Vec<WorkStatus>>>,
    pub running: Arc<Mutex<HashSet<String>>>,
    pub pending: Arc<Mutex<Vec<DispatchRequest>>>,
    pub tickets: Arc<TicketRegistry>,
}

/// 仅用于撤销对应投递；不允许调用者替换旧记录或跨执行回滚。
pub struct Registration {
    session_id: String,
    execution_id: String,
    previous: Option<WorkStatus>,
}

/// 仅可信宿主可提供目录与持久化排队授权；不可反序列化插件输入为此类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkspaceGrant {
    Directory,
    Queued,
    OneShot,
}

impl WorkManager {
    /// 入队与直接执行共用同一消费点。避免先 peek、后消费时票据过期或被抢占。
    pub fn authorize_workspace(
        &self,
        cwd: &str,
        task: &str,
        directory_approved: bool,
        preauthorized: bool,
    ) -> Option<WorkspaceGrant> {
        if preauthorized {
            Some(WorkspaceGrant::Queued)
        } else if directory_approved {
            Some(WorkspaceGrant::Directory)
        } else if self
            .tickets
            .consume_workspace_approval_for(cwd, task)
            .is_granted()
        {
            Some(WorkspaceGrant::OneShot)
        } else {
            None
        }
    }

    /// 仅判断排队条件，不构成并发派发的资源预留。
    pub fn queue_decision(&self, request: &DispatchRequest, cwd: &str) -> QueueDecision {
        let entries = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        queue_decision(
            &entries,
            Some(&request.work_id),
            request.reused_session,
            request.after_work_id.as_deref(),
            &request.session_id,
            cwd,
            request.parallel,
            &request.task,
        )
    }

    pub fn intent(&self, request: &DispatchRequest) -> DispatchIntent {
        let entries = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        let latest = entries
            .iter()
            .rev()
            .find(|e| e.session_id == request.session_id)
            .map(|e| (e.state, e.work_id.as_str()));
        classify_dispatch_intent(latest, &request.work_id, request.reused_session)
    }

    /// 将隐式写入冲突也转为可唤醒的依赖。排队不得覆盖同会话的在途工作。
    pub fn enqueue(
        &self,
        mut request: DispatchRequest,
        after: &str,
        display_task: String,
        model: Option<String>,
        dispatched_at: String,
    ) {
        request.after_work_id = Some(after.to_owned());
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let mut entries = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        if !entries.iter().any(|e| {
            e.session_id == request.session_id
                && (e.state.is_inflight() || e.state == WorkState::Queued)
        }) {
            entries.push(WorkStatus {
                work_id: request.work_id.clone(),
                session_id: request.session_id.clone(),
                task: display_task,
                model,
                dispatched_at,
                state: WorkState::Queued,
                reused_session: request.reused_session,
                last_activity: None,
                activity: WorkActivity::Pending,
                cwd: None,
                execution_id: Some(request.execution_id.clone()),
                pending_question: None,
            });
        }
        pending.push(request);
    }

    /// 在挂载可能同步重放的终态回调前调用，避免迟到的投递覆盖已推进的工作。
    pub fn mark_started(&self, request: &DispatchRequest) {
        let mut running = self.running.lock().unwrap_or_else(|e| e.into_inner());
        let entries = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        if entries
            .iter()
            .rev()
            .find(|e| e.session_id == request.session_id)
            .is_some_and(|e| {
                e.execution_id.as_deref() == Some(&request.execution_id)
                    && e.state == WorkState::Running
            })
        {
            running.insert(request.work_id.clone());
        }
    }

    /// 返回原顺序的就绪项；释放队列锁后调用方才能重新投递。
    pub fn take_ready(&self, work: &str, session: &str) -> Vec<DispatchRequest> {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        let (ready, waiting) = pending.drain(..).partition(|req| {
            req.after_work_id
                .as_deref()
                .is_some_and(|after| flush_matches(after, work, session))
        });
        *pending = waiting;
        ready
    }

    /// 在投递之前登记，以便即时事件可见。重复登记不覆盖活动或终态。
    pub fn prepare_running(&self, mut entry: WorkStatus) -> Option<Registration> {
        let execution_id = entry.execution_id.clone()?;
        let mut entries = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        let previous = entries
            .iter()
            .rev()
            .find(|e| e.session_id == entry.session_id);
        if previous
            .is_some_and(|e| e.execution_id == entry.execution_id && e.state != WorkState::Queued)
        {
            return None;
        }
        entry.state = WorkState::Running;
        let registration = Registration {
            session_id: entry.session_id.clone(),
            execution_id,
            previous: previous.cloned(),
        };
        upsert_registry_entry(&mut entries, entry);
        Some(registration)
    }

    pub fn rollback(&self, registration: Registration) {
        let mut entries = self.registry.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pos) = entries.iter().rposition(|e| {
            e.session_id == registration.session_id
                && e.execution_id.as_deref() == Some(&registration.execution_id)
                && e.state == WorkState::Running
        }) {
            entries.remove(pos);
            if let Some(previous) = registration.previous {
                entries.push(previous);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::risk::RiskLevel;
    use super::*;
    use crate::CoreManager;
    use tiangong_core::config::core::{CoreConfig, CoreConfigProvider};

    #[test]
    fn single_ticket_is_shared_across_clones_but_not_managers() {
        let root = tempfile::tempdir().unwrap();
        let new = || CoreManager::new(CoreConfigProvider::new(CoreConfig::default()), root.path());
        let manager = new();
        let work = manager.work();
        work.tickets
            .issue_workspace_approval("workspace", "task", RiskLevel::High, 60);
        assert_eq!(
            new()
                .work()
                .authorize_workspace("workspace", "task", false, false),
            None
        );
        assert_eq!(
            work.authorize_workspace("workspace", "other", false, false),
            None
        );
        assert_eq!(
            work.authorize_workspace("workspace", "task", true, false),
            Some(WorkspaceGrant::Directory)
        );
        assert_eq!(
            work.authorize_workspace("workspace", "task", false, true),
            Some(WorkspaceGrant::Queued)
        );
        let barrier = Arc::new(std::sync::Barrier::new(2));
        let threads = [0, 1].map(|_| {
            let caller = manager.clone();
            let start = barrier.clone();
            std::thread::spawn(move || {
                start.wait();
                caller
                    .work()
                    .authorize_workspace("workspace", "task", false, false)
            })
        });
        let grants = threads.map(|t| t.join().unwrap());
        assert!(grants.contains(&Some(WorkspaceGrant::OneShot)));
        assert!(grants.contains(&None));
    }

    #[test]
    fn stale_rollback_cannot_overwrite_new_execution_or_decision() {
        let work = WorkManager::default();
        let entry = |id: &str| WorkStatus {
            work_id: id.into(),
            session_id: "s".into(),
            task: "test".into(),
            model: None,
            dispatched_at: String::new(),
            state: WorkState::Running,
            reused_session: true,
            last_activity: None,
            cwd: None,
            execution_id: Some(id.into()),
            pending_question: None,
            activity: WorkActivity::Pending,
        };
        let first = work.prepare_running(entry("a")).unwrap();
        let second = work.prepare_running(entry("b")).unwrap();
        work.rollback(first);
        assert_eq!(work.registry.lock().unwrap()[0].work_id, "b");
        work.registry.lock().unwrap()[0].state = WorkState::WaitingUser;
        work.rollback(second);
        assert_eq!(
            work.registry.lock().unwrap()[0].state,
            WorkState::WaitingUser
        );
    }

    #[test]
    fn dependencies_are_drained_once_in_order() {
        let work = WorkManager::default();
        for (id, after) in [("a", "work"), ("b", "other"), ("c", "session")] {
            work.enqueue(
                DispatchRequest {
                    work_id: id.into(),
                    execution_id: id.into(),
                    session_id: id.into(),
                    task: "test".into(),
                    model: None,
                    cwd: None,
                    after_work_id: None,
                    parallel: false,
                    reused_session: false,
                },
                after,
                "queued".into(),
                None,
                String::new(),
            );
        }
        let ready = work.take_ready("work", "session");
        assert_eq!(
            ready.iter().map(|r| r.work_id.as_str()).collect::<Vec<_>>(),
            ["a", "c"]
        );
        assert!(work.take_ready("work", "session").is_empty());
        assert_eq!(work.take_ready("other", "s2")[0].work_id, "b");
    }
}
