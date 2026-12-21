//! 独立测试进程，不启动桌面应用，不使用用户的会话或凭据。
use tiangong_core_manager::plugin::{WorkerCommand, WorkerPort};
use tiangong_plugin_local_bot_core::{BOT_SESSION_ID, BotRuntime};
struct TestPort;
impl WorkerPort for TestPort {
    fn submit(&self, _: WorkerCommand<'_>) -> Option<tiangong_core::tools::result::ToolResult> {
        panic!("unexpected dispatch")
    }
}
use serde_json::json;
use std::{
    sync::{Arc, mpsc},
    time::Duration,
};
use tiangong_core::{
    agent_input::{AgentInput, AgentInputKind},
    config::core::CoreConfig,
};
use tiangong_types::{ContentBlock, StreamEvent};
use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn local_bot_owns_core_without_tauri() {
    let root = tempfile::tempdir().unwrap();
    let server = MockServer::start().await;
    Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"reply","choices":[{"message":{"role":"assistant","content":"收到"},"finish_reason":"stop"}]}))).mount(&server).await;
    let config = CoreConfig::default();
    let (tx, rx) = mpsc::channel();
    let endpoint = tiangong_llm::ModelEndpoint {
        base_url: server.uri(),
        model: "test-local".into(),
        api_key: "mock".into(),
        ..Default::default()
    };
    let data = root.path().join("data/local-bot");
    std::fs::create_dir_all(&data).unwrap();
    let bot = BotRuntime::new(data.clone(), config, endpoint, tx, Some(Arc::new(TestPort)));
    let core = bot.core();
    for text in ["第一轮", "第二轮"] {
        core.deliver(AgentInputKind::prepared(vec![ContentBlock::text(text)]))
            .unwrap();
        tokio::time::timeout(Duration::from_secs(12), async {
            let mut done = false;
            while !done || core.is_busy() {
                for event in rx.try_iter() {
                    match event {
                        StreamEvent::Done { .. } => done = true,
                        StreamEvent::Error { message } => panic!("{message}"),
                        _ => {}
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
    }
    bot.shutdown().unwrap();
    let history =
        tiangong_core::session::Session::load_from_storage(&data, BOT_SESSION_ID).unwrap();
    assert!(!root.path().join("sessions/primary.json").exists());
    let saved = serde_json::to_string(&history.messages).unwrap();
    assert!(saved.contains("第一轮") && saved.contains("第二轮") && saved.contains("收到"));
    let calls = server.received_requests().await.unwrap();
    let body = calls
        .last()
        .unwrap()
        .body_json::<serde_json::Value>()
        .unwrap();
    assert_eq!(body["model"], "test-local");
    assert!(body["tools"].to_string().contains("dispatch_work"));
    assert!(body["messages"].to_string().contains("第一轮"));
}
