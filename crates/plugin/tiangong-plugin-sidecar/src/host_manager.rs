//! `host-manager` 通过 stdio 握手按需注入。回调只做本地装配，不阻塞 IPC 读线程。
use serde_json::json;
use std::sync::Arc;
use tiangong_core::{core::Plugin, tools::result::ToolResult};
use tiangong_core_manager::plugin::{CoreManagerPlugin, WorkerCommand, WorkerFuture, WorkerPort};

pub trait ManagerAware: Send + Sync {
    fn inject_manager(&self, manager: HostManager);
}

/// 宿主整体授权后才由 SDK 构造，不保存分工具授权表。
#[derive(Clone)]
pub struct HostManager(());
impl HostManager {
    /// 私人面板直接查询，不构造模型请求。权限仍由宿主逐次验证。
    pub async fn list(&self, workspaces: bool) -> anyhow::Result<serde_json::Value> {
        let action = if workspaces { "workspaces" } else { "list" };
        crate::host_call::call("manager.work", json!({"action":action,"work_id":""})).await
    }
    pub fn plugin(&self) -> Arc<dyn Plugin> {
        Arc::new(CoreManagerPlugin::new(Arc::new(self.clone())))
    }
}
impl WorkerPort for HostManager {
    fn session_controls_only(&self) -> bool {
        true
    }
    fn submit_async(&self, command: WorkerCommand<'_>) -> WorkerFuture {
        let (method, args) = match command {
            WorkerCommand::Query { action, work } => {
                ("manager.work", json!({"action":action,"work_id":work}))
            }
            WorkerCommand::Control { action, work } => {
                ("manager.control", json!({"action":action,"work_id":work}))
            }
            WorkerCommand::Dispatch {
                task,
                model,
                session,
                cwd: None,
                after: None,
                parallel: false,
            } => {
                let mut payload = json!({"task":task});
                if let Some(id) = session {
                    payload["session_id"] = json!(id);
                }
                if let Some(key) = model {
                    payload["model"] = json!(key);
                }
                ("manager.dispatch_work", payload)
            }
            WorkerCommand::Dispatch { .. } => return Box::pin(std::future::ready(None)),
        };
        Box::pin(async move {
            let result = crate::host_call::call(method, args).await;
            let ok = result.is_ok();
            let (summary, stdout, stderr) = match result {
                Ok(data) => ("宿主任务响应".into(), data.to_string(), String::new()),
                Err(e) => (e.to_string(), String::new(), e.to_string()),
            };
            Some(ToolResult {
                ok,
                summary,
                stdout,
                stderr,
                exit_code: i32::from(!ok),
                error_kind: (!ok).then(|| "execution_error".into()),
                retryable: Some(false),
                execution: None,
            })
        })
    }
}
pub(crate) fn inject(receiver: &dyn ManagerAware) {
    receiver.inject_manager(HostManager(()));
}
