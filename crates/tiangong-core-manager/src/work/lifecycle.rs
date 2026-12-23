//! 工作台账的状态转移。宿主只提供业务信号和持久化快照，不持有内部锁。
use super::{
    DispatchRequest, WorkActivity, WorkLedger, WorkManager, WorkState, WorkStatus,
    retention_removals,
};

impl WorkManager {
    pub(super) fn lock(&self) -> std::sync::MutexGuard<'_, WorkLedger> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn snapshot(&self) -> Vec<WorkStatus> {
        self.lock().entries.clone()
    }
    pub fn has_running(&self) -> bool {
        !self.lock().running.is_empty()
    }
    pub fn is_running(&self, session: &str) -> bool {
        self.lock()
            .entries
            .iter()
            .rev()
            .any(|e| e.session_id == session && e.state == WorkState::Running)
    }
    /// None 表示没有活跃工作；Some 表示活动投影是否发生变化。
    pub fn update_activity(
        &self,
        session: &str,
        activity: WorkActivity,
        detail: &str,
    ) -> Option<bool> {
        let mut state = self.lock();
        let entry = state
            .entries
            .iter_mut()
            .rev()
            .find(|e| e.session_id == session && e.state == WorkState::Running)?;
        if entry.activity == activity && entry.last_activity.as_deref() == Some(detail) {
            return Some(false);
        }
        entry.activity = activity;
        entry.last_activity = Some(detail.into());
        self.events.work(entry);
        Some(true)
    }
    /// 恢复只允许在空台账上发生，避免覆盖启动期间已建立的新执行。
    pub fn restore(&self, mut entries: Vec<WorkStatus>) -> bool {
        if entries.is_empty() {
            return false;
        }
        for e in &mut entries {
            if e.state.is_inflight() {
                e.state = WorkState::Interrupted;
                e.activity = WorkActivity::Pending;
                e.last_activity = None;
                e.pending_question = None;
            }
        }
        let mut state = self.lock();
        if !state.entries.is_empty() || !state.pending.is_empty() || !state.running.is_empty() {
            return false;
        }
        state.entries = entries;
        for entry in &state.entries {
            self.events.work(entry);
        }
        true
    }
    /// 规划阶段只读；投递前由 prepare_running 替换登记，以便失败时完整回滚。
    pub fn waiting_owner(&self, session: &str) -> Option<(String, String)> {
        self.lock()
            .entries
            .iter()
            .rev()
            .find(|e| e.session_id == session && e.state == WorkState::WaitingUser)
            .map(|e| (e.work_id.clone(), e.task.clone()))
    }
    /// None 表示控制目标已被其他工作替换；返回值指示是否需要中断正在执行的 Core。
    pub fn stop_work(&self, session: &str, work: &str, cancel: bool) -> Option<bool> {
        let mut state = self.lock();
        let entry = state
            .entries
            .iter_mut()
            .rev()
            .find(|e| e.session_id == session)?;
        if entry.work_id != work {
            return None;
        }
        entry.state = if cancel {
            WorkState::Cancelled
        } else {
            WorkState::Paused
        };
        entry.activity = WorkActivity::Pending;
        entry.last_activity = None;
        if cancel {
            entry.pending_question = None;
        }
        self.events.work(entry);
        state
            .pending
            .retain(|p| p.session_id != session || p.work_id != work);
        Some(state.running.remove(work))
    }
    pub fn interrupt_queued(&self, request: &DispatchRequest) {
        if let Some(e) = self.lock().entries.iter_mut().rev().find(|e| {
            e.session_id == request.session_id
                && e.work_id == request.work_id
                && e.state == WorkState::Queued
                && e.execution_id
                    .as_deref()
                    .is_none_or(|id| id == request.execution_id)
        }) {
            e.state = WorkState::Interrupted;
            self.events.work(e);
        }
    }
    pub fn acknowledge_reports(&self, keep: usize) {
        let entries = &mut self.lock().entries;
        for entry in entries.iter_mut() {
            if entry.state == WorkState::ReportQueued {
                entry.state = WorkState::Completed;
                self.events.work(entry);
            }
        }
        for index in retention_removals(entries, keep).into_iter().rev() {
            entries.remove(index);
        }
    }
}

// 集成测试需要构造历史异常状态。生产构建不导出测试入口或锁守卫。
#[cfg(feature = "test-support")]
impl WorkManager {
    pub fn test_entries(&self, edit: impl FnOnce(&mut Vec<WorkStatus>)) {
        edit(&mut self.lock().entries);
    }
    pub fn test_queue(&self, request: DispatchRequest) {
        self.lock().pending.push(request);
    }
    pub fn test_pending(&self) -> Vec<DispatchRequest> {
        self.lock().pending.clone()
    }
    pub fn test_running(&self) -> std::collections::HashSet<String> {
        self.lock().running.clone()
    }
    pub fn test_started(&self, id: String) {
        self.lock().running.insert(id);
    }
}
