//! 真 Sidecar + 本地模拟宿主：测试插件只发送通用请求，原始供应商凭据不进入插件。
use serde_json::{Value, json};
use tiangong_plugin_sidecar::protocol::Request;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
    time::{Duration, sleep, timeout},
};
use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};

struct Client {
    process: Child,
    lines: Lines<BufReader<ChildStdout>>,
    catalog: Value,
    calls: Vec<Value>,
    pending: bool,
    cancelled: bool,
    server: MockServer,
}
impl Client {
    async fn start(root: &std::path::Path) -> Self {
        let mut process = Command::new(env!("CARGO_BIN_EXE_tiangong-local-bot-sidecar"))
            .kill_on_drop(true)
            .env("TIANGONG_PLUGIN_TRANSPORT", "stdio")
            .env("TIANGONG_PLUGIN_HOST_PID", std::process::id().to_string())
            .env("TIANGONG_PLUGIN_STDIO_TOKEN", "test")
            .env("TIANGONG_PLUGIN_STORAGE_DATA_DIR", root)
            .env_remove("TIANGONG_STORAGE_ROOT")
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let lines = BufReader::new(process.stdout.take().unwrap()).lines();
        let server = MockServer::start().await;
        Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"reply","choices":[{"message":{"role":"assistant","content":"收到"},"finish_reason":"stop"}]}))).mount(&server).await;
        let mut c = Self {
            process,
            lines,
            server,
            catalog: json!([]),
            calls: vec![],
            pending: false,
            cancelled: false,
        };
        c.send(json!({"kind":"auth","token":"test"})).await;
        c.call("runtime.handshake", json!({})).await;
        c
    }
    async fn send(&mut self, frame: Value) {
        assert!(!frame.to_string().contains("mock-private"));
        self.process
            .stdin
            .as_mut()
            .unwrap()
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
    }
    async fn call(&mut self, op: &str, args: Value) -> Value {
        let req = Request::new(op, args);
        self.send(json!({"kind":"request","request_id":req.request_id,"payload":req}))
            .await;
        loop {
            let line = self.lines.next_line().await.unwrap().unwrap();
            assert!(!line.contains("mock-private"));
            let v: Value = serde_json::from_str(&line).unwrap();
            if v["kind"] == "response" {
                assert_eq!(v["request_id"], req.request_id);
                assert_eq!(v["payload"]["success"], true, "{op}: {v}");
                return v["payload"]["payload"].clone();
            }
            assert_eq!(v["kind"], "host_call");
            let result = match v["method"].as_str().unwrap() {
                "model.list" => self.catalog.clone(),
                "model.invoke" => {
                    let request = &v["payload"]["request"];
                    assert!(request.get("api_key").is_none() && request.get("base_url").is_none());
                    self.calls.push(request.clone());
                    json!({"accepted":true})
                }
                "model.next" if self.pending => json!({"events":[],"done":false}),
                "model.next" => {
                    let mut req: tiangong_llm::request::ProviderRequest =
                        serde_json::from_value(self.calls.last().unwrap().clone()).unwrap();
                    let endpoint = tiangong_llm::ModelEndpoint {
                        base_url: self.server.uri(),
                        model: "upstream".into(),
                        api_key: "mock-private".into(),
                        ..Default::default()
                    };
                    req.model = endpoint.model.clone();
                    let provider =
                        tiangong_llm::provider_client::single_attempt_provider(&endpoint, "test")
                            .unwrap();
                    let response = tiangong_llm::collect::collect_response(
                        provider.stream(req).await.unwrap(),
                    )
                    .await;
                    let events = tiangong_llm::stream::complete_response_events(response.response)
                        .into_iter()
                        .collect::<Result<Vec<_>, _>>()
                        .unwrap();
                    json!({"events":events,"done":true})
                }
                "model.cancel" => {
                    self.cancelled = true;
                    json!({"cancelled":true})
                }
                _ => panic!("unknown method"),
            };
            self.send(json!({"kind":"host_reply","request_id":v["request_id"],"result":result}))
                .await;
        }
    }
    async fn close(mut self) {
        drop(self.process.stdin.take());
        assert!(self.process.wait().await.unwrap().success());
    }
}
#[tokio::test]
async fn private_chat_over_stdio() {
    timeout(Duration::from_secs(25), scenario()).await.unwrap();
}
async fn scenario() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("local-bot");
    std::fs::create_dir(&root).unwrap();
    let mut c = Client::start(&root).await;
    assert_eq!(c.call("chat_open", json!({})).await["models"], json!([]));
    let catalog = json!([
        {"id":"key:a","name":"名称二","provider":"A","label":"同名模型","is_default":true,"capabilities":["chat"]},
        {"id":"key:b","name":"名称一","provider":"B","label":"同名模型","is_default":false,"capabilities":["chat"]}
    ]);
    c.catalog = catalog.clone();
    let view = c.call("chat_open", json!({})).await;
    assert_eq!(view["default_model"], "key:a");
    assert_eq!(
        view["models"],
        json!([
            {"key":"key:a","label":"同名模型","provider":"A"},
            {"key":"key:b","label":"同名模型","provider":"B"}
        ])
    );
    for (text, model) in [("第一轮", "key:a"), ("第二轮", "key:b")] {
        let turn = c
            .call(
                "chat_send",
                json!({"text":text,"model":model,"effort":"low"}),
            )
            .await;
        loop {
            sleep(Duration::from_millis(20)).await;
            let v = c.call("chat_poll", turn.clone()).await;
            if v["busy"] == false {
                assert_eq!(v["failed"], false);
                assert_eq!(v["text"], "收到");
                break;
            }
        }
    }
    assert_eq!(c.calls.len(), 2);
    assert_eq!(c.calls[0]["model"], "key:a");
    assert_eq!(c.calls[1]["model"], "key:b");
    assert_eq!(c.calls[1]["reasoning_effort"], "low");
    let calls = c.server.received_requests().await.unwrap();
    assert_eq!(calls.len(), 2);
    let body = calls[1].body_json::<Value>().unwrap();
    assert!(body["messages"].to_string().contains("第一轮"));
    assert!(!body["tools"].to_string().contains("dispatch_work"));
    c.close().await;
    assert!(!root.join("bot-models.json").exists());
    assert_eq!(
        std::fs::read_to_string(root.join("model-ref")).unwrap(),
        "key:b"
    );
    let mut c = Client::start(&root).await;
    let view = c.call("chat_open", json!({})).await;
    assert_eq!(view["missing_model"], true);
    assert!(view["selected_model"].is_null());
    assert_eq!(view["history"].as_array().unwrap().len(), 4);
    assert_eq!(view["history"][3]["text"], "收到");
    c.catalog = catalog;
    assert_eq!(
        c.call("chat_open", json!({})).await["selected_model"],
        "key:b"
    );
    c.pending = true;
    let slow = c
        .call(
            "chat_send",
            json!({"text":"请停止","model":"key:b","effort":"none"}),
        )
        .await;
    while c.calls.is_empty() {
        sleep(Duration::from_millis(15)).await;
        c.call("chat_poll", slow.clone()).await;
    }
    assert_eq!(c.call("chat_cancel", slow.clone()).await["cancelled"], true);
    while c.call("chat_poll", slow.clone()).await["busy"] == true || !c.cancelled {
        sleep(Duration::from_millis(15)).await;
    }
    c.close().await;
    assert!(!dir.path().join("sessions").exists());
}
