use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tiangong_core::{
    core::Plugin,
    session::Session,
    tools::{
        extension::{
            RenamedToolHandler, ToolOverrideHandler, ToolSpecProvider, namespace_tool_specs,
        },
        result::ToolResult,
    },
};
use tiangong_core_manager::plugin::{CoreManagerPlugin, WorkerCommand, WorkerPort};
use tiangong_llm::tool::ToolCall;

#[derive(Default)]
struct Port(Mutex<Vec<Value>>);
impl WorkerPort for Port {
    fn submit(&self, command: WorkerCommand<'_>) -> Option<ToolResult> {
        let data = match command {
            WorkerCommand::Dispatch {
                task,
                model,
                cwd,
                session,
                after,
                parallel,
            } => json!([task, model, cwd, session, after, parallel]),
            WorkerCommand::Control { work, action } => json!([work, action]),
            WorkerCommand::Query { action, work } => json!([action, work]),
            WorkerCommand::RequestWorkspace { path, task } => json!([path, task]),
        };
        self.0.lock().unwrap().push(data);
        None
    }
}
fn call(name: &str, arguments: Value) -> ToolCall {
    ToolCall {
        id: "call".into(),
        name: name.into(),
        arguments,
    }
}

#[tokio::test]
async fn core_namespace_routes_all_four_requests_and_preserves_task_text() {
    let port = Arc::new(Port::default());
    let plugin = Arc::new(CoreManagerPlugin::new(port.clone()));
    assert_eq!(plugin.id(), "core_manager");
    assert!(!plugin.names_own_tools());
    let tools = namespace_tool_specs(plugin.id(), plugin.tool_specs());
    assert_eq!(tools.len(), 4);
    let cwd = tempfile::tempdir().unwrap();
    let path = cwd.path().to_str().unwrap();
    let mut session = Session::new("main");
    session.id = "caller".into();
    let task = "  原任务\n";
    for (name, args, expected) in [
        (
            "dispatch_work",
            json!({"task":task,"model":"m","cwd":path,"session_id":" worker ","after_work_id":"prior","parallel":true}),
            json!([task, "m", path, "worker", "prior", true]),
        ),
        (
            "dispatch_work",
            json!({"task":task}),
            json!([task, null, null, null, null, false]),
        ),
        (
            "control",
            json!({"action":"pause","work_id":"w"}),
            json!(["w", "pause"]),
        ),
        ("work", json!({}), json!(["list", ""])),
        (
            "work",
            json!({"action":"timeline","work_id":"w"}),
            json!(["timeline", "w"]),
        ),
        (
            "request_workspace_approval",
            json!({"path":path,"task_fingerprint":task}),
            json!([path, task]),
        ),
    ] {
        let (original, spec) = tools
            .iter()
            .find(|(_, spec)| spec.name == format!("core_manager__{name}"))
            .unwrap();
        let handler = RenamedToolHandler::new(plugin.clone(), original.clone());
        let result = handler
            .handle(&call(&spec.name, args), &mut session, "actor")
            .await
            .unwrap();
        assert_eq!(result.error_kind.as_deref(), Some("environment_missing"));
        assert_eq!(port.0.lock().unwrap().pop(), Some(expected));
    }
    assert!(port.0.lock().unwrap().is_empty());
    assert_eq!(session.id, "caller");
}

#[tokio::test]
async fn invalid_or_privileged_arguments_never_reach_port() {
    let port = Arc::new(Port::default());
    let plugin = CoreManagerPlugin::new(port.clone());
    let mut session = Session::new("main");
    session.id = "caller".into();
    for (name, args) in [
        (
            "dispatch_work",
            json!({"task":"x", "session_id":" caller "}),
        ),
        ("dispatch_work", json!({"task":"  \n"})),
        ("dispatch_work", json!({"task":"x", "parallel":"true"})),
        ("dispatch_work", json!({"task":"x", "plugin_id":"bogus"})),
        ("dispatch_work", json!({"task":"x", "queued_grant":true})),
        ("dispatch_work", json!({"task":"x", "session_id":null})),
        ("control", json!({"action":"resume"})),
        ("control", json!({"action":"approve", "work_id":"w"})),
        ("work", json!({"action":"timeline"})),
        ("work", json!({"action":"status","work_id":""})),
        ("work", json!({"action":false})),
        ("work", json!({"action":"unknown"})),
        ("work", json!(null)),
        (
            "request_workspace_approval",
            json!({"path":"relative", "task_fingerprint":"x"}),
        ),
        ("request_workspace_approval", json!({"path":"/tmp"})),
    ] {
        let result = plugin
            .handle(&call(name, args), &mut session, "actor")
            .await
            .unwrap();
        assert_eq!(
            result.error_kind.as_deref(),
            Some("argument_error"),
            "{name}"
        );
        assert_eq!(result.retryable, Some(false));
    }
    assert!(
        plugin
            .handle(&call("approve_workspace", json!({})), &mut session, "actor")
            .await
            .is_none()
    );
    assert!(port.0.lock().unwrap().is_empty());
}

#[tokio::test]
async fn scoped_port_returns_real_pending_approval_without_granting_access() {
    use tiangong_core::config::core::{CoreConfig, CoreConfigProvider};
    use tiangong_core_manager::{
        CoreManager, CoreManagerEvent, SessionOrigin, WorkspaceAccess, approval::ApprovalStatus,
    };
    struct Scoped(CoreManager);
    impl WorkerPort for Scoped {
        fn submit(&self, command: WorkerCommand<'_>) -> Option<ToolResult> {
            let WorkerCommand::RequestWorkspace { path, task } = command else {
                panic!()
            };
            let origin = SessionOrigin::Plugin {
                plugin_id: "owner".into(),
            };
            let WorkspaceAccess::Pending(review) = self
                .0
                .approval()
                .request_workspace(origin, "", path, task)
                .unwrap()
            else {
                panic!()
            };
            Some(ToolResult {
                ok: true,
                summary: "待审核".into(),
                stdout: review.approval_id,
                stderr: String::new(),
                exit_code: 0,
                error_kind: None,
                retryable: None,
                execution: None,
            })
        }
    }
    let root = tempfile::tempdir().unwrap();
    let manager = CoreManager::new(CoreConfigProvider::new(CoreConfig::default()), root.path());
    let mut events = manager.events().subscribe();
    let plugin = CoreManagerPlugin::new(Arc::new(Scoped(manager.clone())));
    let mut session = Session::new("main");
    let request = call(
        "request_workspace_approval",
        json!({"path":root.path(),"task_fingerprint":"任务"}),
    );
    let result = plugin
        .handle(&request, &mut session, "actor")
        .await
        .unwrap();
    assert!(result.ok);
    let CoreManagerEvent::Approval(review) = events.try_recv().unwrap() else {
        panic!()
    };
    assert_eq!(review.approval_id, result.stdout);
    assert_eq!(review.status, ApprovalStatus::Requested);
    assert_eq!(
        review.origin,
        SessionOrigin::Plugin {
            plugin_id: "owner".into()
        }
    );
    assert_eq!(manager.approval().pending_approvals().len(), 1);
    assert!(manager.work().snapshot().is_empty());
}
