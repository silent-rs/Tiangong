//! `host-manager` 通过 stdio 握手按需注入。回调只做本地装配，不阻塞 IPC 读线程。
use std::sync::Arc;
use tiangong_core::core::Plugin;
use tiangong_core_manager::plugin::{CoreManagerPlugin, WorkerPort};

pub trait ManagerAware: Send + Sync {
    fn inject_manager(&self, manager: HostManager);
}

/// 注入只表示宿主可用，不等于具有工作区访问权。
#[derive(Clone)]
pub struct HostManager(());

impl HostManager {
    pub fn plugin(&self) -> Arc<dyn Plugin> {
        Arc::new(CoreManagerPlugin::new(Arc::new(self.clone())))
    }
}

impl WorkerPort for HostManager {
    // 尚未接通跨进程 Worker 操作，不能沿用进程内端口默认的工具列表。
    fn supports(&self, _tool: &str) -> bool {
        false
    }
}

pub(crate) fn inject(receiver: &dyn ManagerAware) {
    receiver.inject_manager(HostManager(()));
}
