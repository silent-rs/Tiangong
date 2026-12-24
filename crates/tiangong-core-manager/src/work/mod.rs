//! 每个 CoreManager 一份工作状态。外层负责授权来源、持久化、消息投递和展示。
use std::collections::HashSet;
use std::sync::Mutex;
pub mod activity;
pub mod ids;
mod lifecycle;
mod signals;
pub use signals::classify_signal;
mod state;
pub use activity::WorkActivity;
pub use state::*;

pub struct WorkManager {
    events: crate::events::Publisher,
    state: Mutex<WorkLedger>,
}

/// 登记、运行集合与排队共用一个事务边界；锁内禁止 I/O、await 和外部回调。
#[derive(Default)]
struct WorkLedger {
    entries: Vec<WorkStatus>,
    running: HashSet<String>,
    pending: Vec<DispatchRequest>,
}

/// 仅用于撤销对应投递；不允许调用者替换旧记录或跨执行回滚。
pub struct Registration {
    session_id: String,
    execution_id: String,
    previous: Option<WorkStatus>,
}

impl WorkManager {
    pub(crate) fn new(events: crate::events::Publisher) -> Self {
        Self {
            events,
            state: Default::default(),
        }
    }
    /// 归属校验、状态推进和释放在途标记必须在同一临界区完成。
    /// 与 mark_started 同锁序；旧快照没有 execution_id 时仅接受相同 work_id。
    /// None 表示重复、迟到、未登记或用户控制已接管，不应再回报或唤醒依赖。
    pub fn finish_execution(
        &self,
        request: &DispatchRequest,
        done: bool,
        outcome: WorkOutcome,
        question: Option<String>,
    ) -> Option<WorkState> {
        let WorkLedger {
            entries, running, ..
        } = &mut *self.lock();
        let entry = entries
            .iter_mut()
            .rev()
            .find(|e| e.session_id == request.session_id)?;
        if entry.state != WorkState::Running
            || entry.work_id != request.work_id
            || entry
                .execution_id
                .as_deref()
                .is_some_and(|id| id != request.execution_id)
        {
            return None;
        }
        entry.state = transition_on_finished(Some(entry.state), outcome, done);
        entry.pending_question = if entry.state == WorkState::WaitingUser {
            question
        } else {
            None
        };
        entry.activity = WorkActivity::Pending;
        entry.last_activity = None;
        running.remove(&request.work_id);
        self.events.work(entry);
        Some(entry.state)
    }

    /// 同一临界区内判定并入队，避免依赖在判断与入队之间结束导致丢失唤醒。
    pub fn schedule(
        &self,
        request: &DispatchRequest,
        cwd: &str,
        dispatched_at: String,
    ) -> QueueDecision {
        let mut ledger = self.lock();
        let decision = queue_decision(
            &ledger.entries,
            Some(&request.work_id),
            request.reused_session,
            request.after_work_id.as_deref(),
            &request.session_id,
            cwd,
            request.parallel,
            &request.task,
        );
        if let QueueDecision::QueueAfter(after) = &decision {
            self.enqueue_locked(
                &mut ledger,
                request.clone(),
                after,
                format!("[排队] 依赖 {after} 终态后投递：{}", request.task),
                Some(request.model.clone().unwrap_or_else(|| "路由默认".into())),
                dispatched_at,
            );
        }
        decision
    }

    pub fn intent(&self, request: &DispatchRequest) -> DispatchIntent {
        let entries = &self.lock().entries;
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
        request: DispatchRequest,
        after: &str,
        display_task: String,
        model: Option<String>,
        dispatched_at: String,
    ) {
        self.enqueue_locked(
            &mut self.lock(),
            request,
            after,
            display_task,
            model,
            dispatched_at,
        );
    }
    fn enqueue_locked(
        &self,
        ledger: &mut WorkLedger,
        mut request: DispatchRequest,
        after: &str,
        display_task: String,
        model: Option<String>,
        dispatched_at: String,
    ) {
        request.after_work_id = Some(after.to_owned());
        let WorkLedger {
            entries, pending, ..
        } = ledger;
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
        self.events.publish(crate::CoreManagerEvent::Work {
            session_id: request.session_id.clone(),
            work_id: request.work_id.clone(),
            execution_id: Some(request.execution_id.clone()),
            state: WorkState::Queued,
        });
        pending.push(request);
    }

    /// 在挂载可能同步重放的终态回调前调用，避免迟到的投递覆盖已推进的工作。
    pub fn mark_started(&self, request: &DispatchRequest) {
        let WorkLedger {
            entries, running, ..
        } = &mut *self.lock();
        if let Some(entry) = entries
            .iter()
            .rev()
            .find(|e| e.session_id == request.session_id)
            && entry.execution_id.as_deref() == Some(&request.execution_id)
            && entry.work_id == request.work_id
            && entry.state == WorkState::Running
            && running.insert(request.work_id.clone())
        {
            self.events.work(entry);
        }
    }

    /// 返回原顺序的就绪项；释放队列锁后调用方才能重新投递。
    pub fn take_ready(&self, work: &str, session: &str) -> Vec<DispatchRequest> {
        let pending = &mut self.lock().pending;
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
        let entries = &mut self.lock().entries;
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
        upsert_registry_entry(entries, entry);
        Some(registration)
    }

    pub fn rollback(&self, registration: Registration) {
        let entries = &mut self.lock().entries;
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
    use super::*;

    #[test]
    fn stale_rollback_cannot_overwrite_new_execution_or_decision() {
        let work = WorkManager::new(crate::events::Events::default().publisher());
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
        assert_eq!(work.lock().entries[0].work_id, "b");
        work.lock().entries[0].state = WorkState::WaitingUser;
        work.rollback(second);
        assert_eq!(work.lock().entries[0].state, WorkState::WaitingUser);
    }

    #[test]
    fn dependencies_are_drained_once_in_order() {
        let work = WorkManager::new(crate::events::Events::default().publisher());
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
