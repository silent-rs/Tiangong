//! In-process Worker tools. A trusted owner injects its scoped dispatch port;
//! the calling Core is never registered as a worker. No model-supplied identity.
use std::{future::Future, pin::Pin, sync::Arc};
use tiangong_core::{
    core::Plugin,
    session::Session,
    tools::{
        extension::{PromptSectionProvider, ToolOverrideHandler, ToolSpecProvider},
        result::ToolResult,
    },
};
use tiangong_llm::tool::{ToolCall, ToolSpec};

/// Host-specific persistence and delivery stay behind the port. Only an approval
/// request is expressible here; a model cannot issue a decision or a ticket.
pub enum WorkerCommand<'a> {
    Dispatch {
        task: &'a str,
        model: Option<&'a str>,
        cwd: Option<&'a str>,
        session: Option<&'a str>,
        after: Option<&'a str>,
        parallel: bool,
    },
    Control {
        work: &'a str,
        action: &'a str,
    },
    Query {
        action: &'a str,
        work: &'a str,
    },
    RequestWorkspace {
        path: &'a str,
        task: &'a str,
    },
}
pub trait WorkerPort: Send + Sync + 'static {
    fn submit(&self, command: WorkerCommand<'_>) -> Option<ToolResult>;
}
pub struct CoreManagerPlugin(Arc<dyn WorkerPort>);
impl CoreManagerPlugin {
    pub fn new(port: Arc<dyn WorkerPort>) -> Self {
        Self(port)
    }
}
impl Plugin for CoreManagerPlugin {
    fn id(&self) -> &str {
        "core_manager"
    }
}
impl PromptSectionProvider for CoreManagerPlugin {}
impl ToolOverrideHandler for CoreManagerPlugin {
    fn handle(
        &self,
        call: &ToolCall,
        session: &mut Session,
        _: &str,
    ) -> Pin<Box<dyn Future<Output = Option<ToolResult>> + Send>> {
        let arg = |k: &str| call.arguments.get(k).and_then(|v| v.as_str());
        let command = match call.name.as_str() {
            "dispatch_work" => {
                if arg("session_id").is_some_and(|id| id.trim() == session.id) {
                    return Box::pin(async {
                        Some(ToolResult {
                            ok: false,
                            summary: "不能派发到当前主对话".into(),
                            stdout: String::new(),
                            stderr: "不能将调用方自身作为 Worker".into(),
                            exit_code: 1,
                            error_kind: Some("argument_error".into()),
                            retryable: Some(false),
                            execution: None,
                        })
                    });
                }
                WorkerCommand::Dispatch {
                    task: arg("task").unwrap_or_default(),
                    model: arg("model"),
                    cwd: arg("cwd"),
                    session: arg("session_id"),
                    after: arg("after_work_id"),
                    parallel: call.arguments["parallel"].as_bool().unwrap_or(false),
                }
            }
            "control" => WorkerCommand::Control {
                work: arg("work_id").unwrap_or_default(),
                action: arg("action").unwrap_or_default(),
            },
            "work" => WorkerCommand::Query {
                action: arg("action").unwrap_or("list"),
                work: arg("work_id").unwrap_or_default(),
            },
            "request_workspace_approval" => WorkerCommand::RequestWorkspace {
                path: arg("path").unwrap_or_default(),
                task: arg("task_fingerprint").unwrap_or_default(),
            },
            _ => return Box::pin(async { None }),
        };
        let result = self.0.submit(command);
        Box::pin(async move { result })
    }
}
impl ToolSpecProvider for CoreManagerPlugin {
    fn tool_specs(&self) -> Vec<ToolSpec> {
        vec![
            // ── 派发与控制 ─────────────────────────────────────────────
            ToolSpec {
                name: "dispatch_work".to_string(),
                description: "统一派发入口。行为按目标会话状态自动分派：新会话执行任务 / 复用空闲会话开新任务（上下文连续）/ 复用在跑会话时 task 自动作为引导消息并入当前执行（调整方向、补充要求、追问细节）。用户说「让某模型做某事」「继续上次的工作」「调整某工作」时都使用本工具。"
                    .to_string(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "task": {"type": "string", "description": "任务描述（新任务用完整描述；引导用简洁指令）"},
                        "session_id": {"type": "string", "description": "复用/引导的目标会话 ID（inspect_context focus=sessions 或 work action=list 查询）"},
                        "model": {"type": "string", "description": "指定模型 key（list_models 确认；缺省用路由默认）。复用会话时即换模型通道：空闲本轮生效并成为该会话默认（持久化），执行中本轮沿用当前模型"},
                        "cwd": {"type": "string", "description": "工作目录（缺省复用会话自身或全局默认；其他目录需用户授权）"},
                        "after_work_id": {"type": "string", "description": "排队依赖：等待该 work 终态后再投递本工作"},
                        "parallel": {"type": "boolean", "description": "写入锁豁免（仅用户明确要求并行且任务只读时使用）"}
                    },
                    "required": ["task"]
                }),
            },
            ToolSpec {
                name: "control".to_string(),
                description: "工作控制统一入口。action：cancel（终态，中断不再恢复，再做需重派）/ pause（中断执行，上下文保留）/ resume（发继续指令，回到执行中）。用户要求停止、暂停或继续某个工作时使用；不要用重派代替控制。"
                    .to_string(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "work_id": {"type": "string", "description": "目标工作 ID（work 或 list 查询）"},
                        "action": {"type": "string", "enum": ["cancel", "pause", "resume"]}
                    },
                    "required": ["work_id", "action"]
                }),
            },
            // ── 工作查询 ───────────────────────────────────────────────
            ToolSpec {
                name: "work".to_string(),
                description: "工作查询统一入口。action：list（缺省，已派发工作登记列表）/ status（单工作详情+时间线，需 work_id）/ timeline（完整事件时间线，需 work_id）/ reports（收集全部已到达回报——取走语义，收集后清空，在回复中统一转述）。"
                    .to_string(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "action": {"type": "string", "enum": ["list", "status", "timeline", "reports"], "description": "缺省 list"},
                        "work_id": {"type": "string", "description": "action=status/timeline 时必填"}
                    }
                }),
            },
            ToolSpec {
                name: "request_workspace_approval".to_string(),
                description: "向用户发起 Workspace 授权请求（触发授权卡片）。只用于事先申请。派发已经触发审批时等待用户决定，不要重复申请或重派。task_fingerprint 必须与 dispatch_work 的 task 完全一致（防偷换）。你只能请求授权，不能代替用户授权。"
                    .to_string(),
                input_schema: serde_json::json!({
                    "type": "object",
                    "properties": {
                        "path": {"type": "string", "description": "要授权的工作区绝对路径"},
                        "task_fingerprint": {"type": "string", "description": "任务指纹（与 dispatch_work 的 task 文本完全一致）"}
                    },
                    "required": ["path", "task_fingerprint"]
                }),
            },
        ]
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    #[derive(Default)]
    struct Port(Mutex<Vec<String>>);
    impl WorkerPort for Port {
        fn submit(&self, cmd: WorkerCommand<'_>) -> Option<ToolResult> {
            let value = match cmd {
                WorkerCommand::Dispatch { task, .. } => task,
                WorkerCommand::Control { action, .. } => action,
                WorkerCommand::Query { action, .. } => action,
                WorkerCommand::RequestWorkspace { path, .. } => path,
            };
            self.0.lock().unwrap().push(value.into());
            None
        }
    }
    #[tokio::test]
    async fn only_declared_worker_requests_reach_port() {
        let port = Arc::new(Port::default());
        let plugin = CoreManagerPlugin::new(port.clone());
        let mut session = Session::new("caller");
        session.id = "caller".into();
        let call = |name: &str, arguments| ToolCall {
            id: "test".into(),
            name: name.into(),
            arguments,
        };
        let recursive = call(
            "dispatch_work",
            serde_json::json!({"session_id":" caller ","task":"recursive"}),
        );
        assert!(
            !plugin
                .handle(&recursive, &mut session, "actor")
                .await
                .unwrap()
                .ok
        );
        let approve = call("approve_workspace", serde_json::json!({}));
        assert!(
            plugin
                .handle(&approve, &mut session, "actor")
                .await
                .is_none()
        );
        assert!(port.0.lock().unwrap().is_empty());
        for spec in plugin.tool_specs() {
            let action = if spec.name == "control" {
                "pause"
            } else {
                "status"
            };
            let command = call(
                &spec.name,
                serde_json::json!({"task":"test", "action":action, "path":"/tmp"}),
            );
            plugin.handle(&command, &mut session, "actor").await;
        }
        assert_eq!(*port.0.lock().unwrap(), ["test", "pause", "status", "/tmp"]);
    }
}
