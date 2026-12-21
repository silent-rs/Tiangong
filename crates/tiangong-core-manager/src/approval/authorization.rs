use super::{ApprovalManager, TicketRegistry};
/// 仅可信宿主可提供目录与持久化排队授权；不可反序列化插件输入为此类型。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WorkspaceGrant {
    Directory,
    Queued,
    OneShot,
}
impl ApprovalManager {
    pub fn tickets(&self) -> &TicketRegistry {
        &self.tickets
    }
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
}
#[cfg(test)]
mod ticket_tests {
    use super::*;
    use crate::approval::risk::RiskLevel;

    use crate::CoreManager;
    use std::sync::Arc;
    use tiangong_core::config::core::{CoreConfig, CoreConfigProvider};

    #[test]
    fn single_ticket_is_shared_across_clones_but_not_managers() {
        let root = tempfile::tempdir().unwrap();
        let new = || CoreManager::new(CoreConfigProvider::new(CoreConfig::default()), root.path());
        let manager = new();
        let work = manager.approval();
        work.tickets
            .issue_workspace_approval("workspace", "task", RiskLevel::High, 60);
        assert_eq!(
            new()
                .approval()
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
                    .approval()
                    .authorize_workspace("workspace", "task", false, false)
            })
        });
        let grants = threads.map(|t| t.join().unwrap());
        assert!(grants.contains(&Some(WorkspaceGrant::OneShot)));
        assert!(grants.contains(&None));
    }
}
