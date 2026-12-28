//! 主线 CoreManagerPlugin + 受限测试端口，不接触桌面 Manager 或真实工作。
use serde_json::{Value, json};
use std::{
    sync::{Arc, mpsc},
    time::Duration,
};
use tiangong_core::{
    agent_input::{AgentInput, AgentInputKind},
    tools::result::ToolResult,
};
use tiangong_core_manager::plugin::{CoreManagerPlugin, WorkerCommand, WorkerPort};
use tiangong_plugin_local_bot_core::BotRuntime;
use tiangong_types::{ContentBlock, StreamEvent};
use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};

struct QueryOnly(mpsc::Sender<String>);
impl WorkerPort for QueryOnly {
    fn supports(&self, name: &str) -> bool {
        name == "work"
    }
    fn submit(&self, command: WorkerCommand<'_>) -> Option<ToolResult> {
        let WorkerCommand::Query {
            action: "status",
            work,
        } = command
        else {
            panic!("unexpected command")
        };
        self.0.send(work.to_owned()).unwrap();
        Some(ToolResult {
            ok: true,
            summary: "已查询".into(),
            stdout: "work-status-running".into(),
            stderr: String::new(),
            exit_code: 0,
            error_kind: None,
            retryable: None,
            execution: None,
        })
    }
}
struct OtherPort;
impl WorkerPort for OtherPort {}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn only_injected_manager_handles_the_request() {
    let root = tempfile::tempdir().unwrap();
    let server = MockServer::start().await;
    let function = json!({"name":"core_manager__work","arguments":json!({"action":"status","work_id":"test-work"}).to_string()});
    for (message, reason) in [
        (
            json!({"role":"assistant","content":"","tool_calls":[{"id":"query-1","type":"function","function":function}]}),
            "tool_calls",
        ),
        (json!({"role":"assistant","content":"正在执行。"}), "stop"),
    ] {
        Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"reply","choices":[{"index":0,"message":message,"finish_reason":reason}]}))).up_to_n_times(1).mount(&server).await;
    }
    let (commands, received) = mpsc::channel();
    let manager = Arc::new(CoreManagerPlugin::new(Arc::new(QueryOnly(commands))));
    let (tx, events) = mpsc::channel();
    let endpoint = tiangong_llm::ModelEndpoint {
        base_url: server.uri(),
        model: "mock".into(),
        api_key: "mock".into(),
        ..Default::default()
    };
    let bot = BotRuntime::with_plugins(
        root.path().to_owned(),
        Default::default(),
        endpoint,
        tx,
        Some(Arc::new(OtherPort)),
        vec![manager],
    );
    assert!(bot.manager_attached());
    assert_eq!(bot.manager_tools(), ["work"]);
    bot.core()
        .deliver(AgentInputKind::prepared(vec![ContentBlock::text(
            "查询工作状态",
        )]))
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        while bot.core().is_busy() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(received.try_iter().collect::<Vec<_>>(), ["test-work"]);
    assert!(
        !events
            .try_iter()
            .any(|e| matches!(e, StreamEvent::Error { .. }))
    );
    let calls = server.received_requests().await.unwrap();
    assert_eq!(calls.len(), 2);
    let request = calls[0].body_json::<Value>().unwrap();
    let tools = request["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["function"]["name"].as_str())
        .filter(|n| n.starts_with("core_manager__"))
        .collect::<Vec<_>>();
    assert_eq!(tools, ["core_manager__work"]);
    assert!(
        calls[1].body_json::<Value>().unwrap()["messages"]
            .to_string()
            .contains("work-status-running")
    );
    bot.shutdown().unwrap();
}
