//! `host-manager` 是可选的 stdio 接收端。服务实现 ManagerAware 并从
//! `SidecarService::manager_receiver` 返回 `Some(self)`，在回调中保存句柄或把
//! `manager.plugin()` 加入自持 Core。回调只做本地装配，不阻塞读取 IPC 的线程。
use crate::host_call;
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::Arc;
use tiangong_core::{core::Plugin, tools::result::ToolResult};
use tiangong_core_manager::plugin::{CoreManagerPlugin, WorkerCommand, WorkerFuture, WorkerPort};

pub trait ManagerAware: Send + Sync {
    fn inject_manager(&self, manager: HostManager);
}

/// 只持有反向调用能力，不持有宿主的管理器、凭据或审批决定权。
#[derive(Clone)]
pub struct HostManager(());

impl HostManager {
    pub fn plugin(&self) -> Arc<dyn Plugin> {
        Arc::new(CoreManagerPlugin::new(Arc::new(self.clone())))
    }

    pub async fn request_workspace_approval(&self, path: &str, task: &str) -> Result<Value> {
        host_call::call(
            crate::protocol::MANAGER_WORKSPACE,
            json!({"path":path,"task_fingerprint":task}),
        )
        .await
    }
}

impl WorkerPort for HostManager {
    fn supports(&self, tool: &str) -> bool {
        tool == "request_workspace_approval"
    }

    fn submit_async(&self, command: WorkerCommand<'_>) -> WorkerFuture {
        let WorkerCommand::RequestWorkspace { path, task } = command else {
            return Box::pin(std::future::ready(None));
        };
        let (manager, path, task) = (self.clone(), path.to_owned(), task.to_owned());
        Box::pin(async move {
            let result = manager.request_workspace_approval(&path, &task).await;
            let ok = result.is_ok();
            let (summary, stdout, stderr) = match result {
                Ok(reply) => (
                    if reply["status"] == "allowed" {
                        "工作区已获授权"
                    } else {
                        "工作区待审核"
                    },
                    reply.to_string(),
                    String::new(),
                ),
                Err(err) => ("工作区申请未获确认", String::new(), err.to_string()),
            };
            Some(ToolResult {
                ok,
                summary: summary.into(),
                stdout,
                stderr,
                exit_code: i32::from(!ok),
                error_kind: (!ok).then(|| "command_failed".into()),
                retryable: Some(false),
                execution: None,
            })
        })
    }
}

pub(crate) fn inject(service: &dyn crate::SidecarService) {
    if let Some(receiver) = service.manager_receiver() {
        receiver.inject_manager(HostManager(()));
    }
}
