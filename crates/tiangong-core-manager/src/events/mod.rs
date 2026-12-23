//! 每个管理器只有一个广播通道。订阅者只能接收通知，不能通过事件授予权限。
//! 先订阅再查询快照；Lagged 后重新查询，不把广播当作持久化日志。
pub mod execution_router;
use crate::{approval::Approval, work::WorkState};
use serde::Serialize;
use tokio::sync::broadcast;

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", content = "payload")]
pub enum CoreManagerEvent {
    Session {
        session_id: String,
        live: bool,
    },
    Work {
        session_id: String,
        work_id: String,
        execution_id: Option<String>,
        state: WorkState,
    },
    Approval(Approval),
}

pub struct Events {
    sender: broadcast::Sender<CoreManagerEvent>,
    router: execution_router::ExecutionRouter,
}
impl Default for Events {
    fn default() -> Self {
        Self {
            sender: broadcast::channel(128).0,
            router: Default::default(),
        }
    }
}
impl Events {
    pub fn subscribe(&self) -> broadcast::Receiver<CoreManagerEvent> {
        self.sender.subscribe()
    }
    pub fn execution_router(&self) -> &execution_router::ExecutionRouter {
        &self.router
    }
    pub(crate) fn publisher(&self) -> Publisher {
        Publisher(self.sender.clone())
    }
}
#[derive(Clone)]
pub(crate) struct Publisher(broadcast::Sender<CoreManagerEvent>);
impl Publisher {
    pub(crate) fn publish(&self, event: CoreManagerEvent) {
        let _ = self.0.send(event);
    }
    pub(crate) fn session(&self, id: &str, live: bool) {
        self.publish(CoreManagerEvent::Session {
            session_id: id.into(),
            live,
        });
    }
    pub(crate) fn work(&self, entry: &crate::work::WorkStatus) {
        self.publish(CoreManagerEvent::Work {
            session_id: entry.session_id.clone(),
            work_id: entry.work_id.clone(),
            execution_id: entry.execution_id.clone(),
            state: entry.state,
        });
    }
}
