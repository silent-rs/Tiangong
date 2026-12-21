use serde_json::{Value, json};
use tiangong_plugin_sidecar::protocol::Request;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
    time::{Duration, sleep, timeout},
};
use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};
struct Client(Child, Lines<BufReader<ChildStdout>>);
impl Client {
    async fn start(root: &std::path::Path) -> Self {
        let mut p = Command::new(env!("CARGO_BIN_EXE_tiangong-local-bot-sidecar"))
            .kill_on_drop(true)
            .env("TIANGONG_PLUGIN_TRANSPORT", "stdio")
            .env("TIANGONG_PLUGIN_HOST_PID", std::process::id().to_string())
            .env("TIANGONG_PLUGIN_STDIO_TOKEN", "test")
            .env("TIANGONG_PLUGIN_STORAGE_DATA_DIR", root)
            .env("TIANGONG_STORAGE_ROOT", root.parent().unwrap())
            .stdin(std::process::Stdio::piped())
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        p.stdin
            .as_mut()
            .unwrap()
            .write_all(b"{\"kind\":\"auth\",\"token\":\"test\"}\n")
            .await
            .unwrap();
        let lines = BufReader::new(p.stdout.take().unwrap()).lines();
        Self(p, lines)
    }
    async fn call(&mut self, op: &str, args: Value) -> Value {
        let req = Request::new(op, args);
        let frame = json!({"kind":"request","request_id":req.request_id,"payload":req});
        self.0
            .stdin
            .as_mut()
            .unwrap()
            .write_all(format!("{frame}\n").as_bytes())
            .await
            .unwrap();
        let line = self.1.next_line().await.unwrap().unwrap();
        assert!(!line.contains("mock-private"));
        let v: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(v["payload"]["success"], true, "{op}");
        v["payload"]["payload"].clone()
    }
    async fn close(mut self) {
        drop(self.0.stdin.take());
        assert!(self.0.wait().await.unwrap().success());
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
    let server = MockServer::start().await;
    Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).set_body_json(json!({"id":"reply","choices":[{"message":{"role":"assistant","content":"收到"},"finish_reason":"stop"}]}))).mount(&server).await;
    let mut c = Client::start(&root).await;
    assert_eq!(c.call("chat_open", json!({})).await["models"], json!([]));
    let mut config = json!({"name":"本地","url":"http://example.org/v1","model":"test-local","key":"mock-private"});
    assert!(c.call("chat_add_model", config.clone()).await["error"].is_string());
    assert!(!root.join("bot-models.json").exists());
    config["url"] = json!(server.uri());
    assert_eq!(
        c.call("chat_add_model", config.clone()).await,
        json!({"name":"本地"})
    );
    assert!(c.call("chat_add_model", config).await["error"].is_string());
    assert_eq!(
        c.call("chat_open", json!({})).await["models"],
        json!(["本地"])
    );
    for text in ["第一轮", "第二轮"] {
        let turn = c
            .call(
                "chat_send",
                json!({"text":text,"model":"本地","effort":"low"}),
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
    c.close().await;
    let mut c = Client::start(&root).await;
    let view = c.call("chat_open", json!({})).await;
    assert_eq!(view["history"].as_array().unwrap().len(), 4);
    assert_eq!(view["history"][3]["text"], "收到");
    let calls = server.received_requests().await.unwrap();
    server.reset().await;
    Mock::given(method("POST"))
        .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_secs(10)))
        .mount(&server)
        .await;
    let slow = c
        .call(
            "chat_send",
            json!({"text":"请停止","model":"本地","effort":"none"}),
        )
        .await;
    while server.received_requests().await.unwrap().is_empty() {
        sleep(Duration::from_millis(10)).await;
    }
    assert_eq!(c.call("chat_cancel", slow.clone()).await["cancelled"], true);
    while c.call("chat_poll", slow.clone()).await["busy"] == true {
        sleep(Duration::from_millis(15)).await;
    }
    c.close().await;
    assert!(!dir.path().join("sessions").exists());
    assert_eq!(calls.len(), 2);
    let body = calls[1].body_json::<Value>().unwrap();
    assert!(body["messages"].to_string().contains("第一轮"));
    assert!(!body["tools"].to_string().contains("dispatch_work"));
}
