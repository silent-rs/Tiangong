//! 真 Sidecar + 本地模拟宿主：测试插件只发送通用请求，原始供应商凭据不进入插件。
use serde_json::{Value, json};
use tiangong_plugin_sidecar::protocol::{CORE_MANAGER_PLUGIN, HANDSHAKE_OPERATION, Request};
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
    offer_manager: bool,
    calls: Vec<Value>,
    tools: Vec<Value>,
    discovery_failures: usize,
    invocations: Vec<Value>,
    lookup: Option<Value>,
    tool_cancelled: bool,
    overflow_once: bool,
    pending: bool,
    stream: Option<Vec<Value>>,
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
            offer_manager: false,
            calls: vec![],
            tools: vec![],
            discovery_failures: 0,
            invocations: vec![],
            lookup: None,
            tool_cancelled: false,
            overflow_once: false,
            pending: false,
            stream: None,
            cancelled: false,
        };
        c.send(json!({"kind":"auth","token":"test"})).await;
        let handshake = c.call(HANDSHAKE_OPERATION, json!({})).await;
        assert_eq!(handshake[CORE_MANAGER_PLUGIN], true);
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
        let response = self.response(op, args).await;
        assert_eq!(response["success"], true, "{op}: {response}");
        response["payload"].clone()
    }
    async fn response(&mut self, op: &str, args: Value) -> Value {
        let req = Request::new(op, args);
        let mut frame = json!({"kind":"request","request_id":req.request_id,"payload":req});
        if self.offer_manager && op != HANDSHAKE_OPERATION {
            frame["payload"][CORE_MANAGER_PLUGIN] = json!(true);
        }
        self.send(frame).await;
        loop {
            let line = self.lines.next_line().await.unwrap().unwrap();
            assert!(!line.contains("mock-private"));
            let v: Value = serde_json::from_str(&line).unwrap();
            if v["kind"] == "response" {
                assert_eq!(v["request_id"], req.request_id);
                return v["payload"].clone();
            }
            assert_eq!(v["kind"], "host_call");
            let result = match v["method"].as_str().unwrap() {
                "tool.list" if self.discovery_failures > 0 => {
                    self.discovery_failures -= 1;
                    self.send(json!({"kind":"host_reply","request_id":v["request_id"],"error":"service unavailable"})).await;
                    continue;
                }
                "tool.list" => json!(self.tools),
                "tool.invoke" => {
                    match v["payload"]["name"].as_str() {
                        Some("session_search") => {
                            self.lookup = Some(
                                json!({"done":true,"result":[{"session":"ref","title":"gaming_life 第三阶段"}]}),
                            )
                        }
                        Some("session_history") => {
                            self.lookup = Some(
                                json!({"done":true,"result":[{"role":"user","text":"我完成了阶段三"}]}),
                            )
                        }
                        _ => {}
                    }
                    self.invocations.push(v["payload"].clone());
                    json!({"accepted":true})
                }
                "tool.next" if self.lookup.is_some() => {
                    assert_eq!(v["payload"]["id"], self.invocations.last().unwrap()["id"]);
                    let result = self.lookup.clone().unwrap();
                    if result["result"].is_array()
                        && result["result"].as_array().unwrap().len() == 1
                    {
                        self.lookup = Some(json!({"done":false}));
                    }
                    result
                }
                "tool.next" => {
                    assert_eq!(v["payload"]["id"], self.invocations.last().unwrap()["id"]);
                    if self.invocations.last().unwrap()["name"] == "workspace_search"
                        && self.tools.iter().any(|t| t["name"] == "workspace_read")
                    {
                        self.stream = Some(tool_events(
                            "workspace_read",
                            json!({"workspace":"opaque","path":"Gaming-Life/PROGRESS.md"}),
                            "tool-2",
                        ));
                        json!({"done":true,"result":[{"workspace":"opaque","project":"Gaming-Life","documents":["Gaming-Life/PROGRESS.md"]}]})
                    } else {
                        json!({"done":true,"result":{"path":"Gaming-Life/PROGRESS.md","text":"阶段二已经验收"}})
                    }
                }
                "tool.cancel" => {
                    self.tool_cancelled = true;
                    json!({"cancelled":true})
                }
                "model.list" => self.catalog.clone(),
                "model.invoke" => {
                    let request = &v["payload"]["request"];
                    if let Some(row) = self
                        .catalog
                        .as_array()
                        .unwrap()
                        .iter()
                        .find(|m| m["id"] == request["model"] && m["model_id"].is_string())
                    {
                        assert_eq!(
                            v["payload"]["expected"],
                            json!({"provider":row["provider"],"model":row["model_id"]})
                        );
                    }
                    assert!(request.get("api_key").is_none() && request.get("base_url").is_none());
                    self.calls.push(request.clone());
                    json!({"accepted":true})
                }
                "model.next" if self.overflow_once => {
                    self.overflow_once = false;
                    json!({"events":[],"done":true,"error":"context_length_exceeded","retryable":false})
                }
                "model.next" if self.stream.is_some() => {
                    let events = self.stream.take().unwrap();
                    json!({"events":events, "done":!self.pending})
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
    let messages = body["messages"].to_string();
    assert!(messages.contains("系统单向事件通道，绝不主动调用"));
    assert!(messages.contains("项目资料"));
    assert!(messages.contains("区分计划与完成记录"));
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

#[tokio::test]
async fn visible_text_before_model_end() {
    timeout(Duration::from_secs(15), async {
        let dir = tempfile::tempdir().unwrap();
        let mut client = Client::start(dir.path()).await;
        client.catalog = json!([{"id":"key:a","name":"测试","provider":"A","label":"测试","is_default":true,"capabilities":["chat"]}]);
        client.call("chat_open", json!({})).await;
        client.pending = true;
        client.stream = Some(vec![json!("MessageStart"), json!({"ReasoningDelta":"不应播报"}), json!({"TextDelta":"第一句。"})]);
        let turn = client.call("chat_send", json!({"text":"请回答","model":"key:a","effort":"low"})).await;
        loop {
            sleep(Duration::from_millis(20)).await;
            let view = client.call("chat_poll", turn.clone()).await;
            assert_eq!(view["busy"], true);
            if view["text"] != "" {
                assert_eq!(view["text"], "第一句。");
                break;
            }
        }
        client.stream = Some(vec![json!({"TextDelta":"第二句。"}), json!({"MessageEnd":{"stop_reason":"end_turn"}})]);
        client.pending = false;
        loop {
            sleep(Duration::from_millis(20)).await;
            let view = client.call("chat_poll", turn.clone()).await;
            if view["busy"] == false {
                assert_eq!(view["failed"], false);
                assert_eq!(view["text"], "第一句。第二句。");
                break;
            }
        }
        client.close().await;
    }).await.unwrap();
}

fn tool_events(name: &str, arguments: Value, id: &str) -> Vec<Value> {
    vec![
        json!("MessageStart"),
        json!({"ToolCallMetadata":{"key":0,"id":id,"name":format!("host__{name}")}}),
        json!({"ToolArgumentsSnapshot":{"key":0,"arguments":arguments.to_string()}}),
        json!({"ToolCallFinished":{"key":0}}),
        json!({"MessageEnd":{"stop_reason":"tool_use"}}),
    ]
}

#[tokio::test]
async fn host_tool_roundtrip_and_catalog_removal() {
    timeout(Duration::from_secs(20), async {
        let dir = tempfile::tempdir().unwrap();
        let mut c = Client::start(dir.path()).await;
        c.catalog = json!([{"id":"key:a","name":"测试","provider":"A","label":"测试","is_default":true,"capabilities":["chat"]}]);
        c.tools = ["workspace_search","workspace_read","file_write"].into_iter().map(|name| {
            json!({"name":name,"description":"test","input_schema":{"type":"object"}})
        }).collect();
        c.call("chat_open",json!({})).await;
        c.stream = Some(tool_events("workspace_search",json!({"query":"gaming life"}),"tool-1"));
        for text in ["继续 gaming life", "普通聊天"] {
            let turn=c.call("chat_send",json!({"text":text,"model":"key:a","effort":"low"})).await;
            loop {
                sleep(Duration::from_millis(20)).await;
                let view=c.call("chat_poll",turn.clone()).await;
                if view["busy"] == false {
                    assert_eq!(view["text"], "收到");
                    assert_eq!(view["private_context"], text == "继续 gaming life");
                    break;
                }
            }
            c.tools.clear();
        }
        assert_eq!(c.invocations.len(),2);
        assert_eq!(c.invocations[1]["name"],"workspace_read");
        assert_eq!(c.invocations[1]["arguments"]["workspace"],"opaque");
        assert!(c.calls[2]["messages"].to_string().contains("阶段二已经验收"));
        assert_eq!(c.invocations[0]["name"],"workspace_search");
        assert_eq!(c.invocations[0]["arguments"],json!({"query":"gaming life"}));
        assert!(c.calls[0]["tools"].to_string().contains("host__workspace_search"));
        assert!(!c.calls[0]["tools"].to_string().contains("file_write"));
        assert!(c.calls[1]["messages"].to_string().contains("Gaming-Life/PROGRESS.md"));
        assert!(!c.calls.last().unwrap()["tools"].to_string().contains("host__workspace_search"));
        c.close().await;
    }).await.unwrap();
}

const CONTINUE_PROJECT: &str = "我想继续 gaming life 这个项目，帮我看看接下来应该进行什么阶段了？";
async fn project_client(root: &std::path::Path) -> Client {
    let mut client = Client::start(root).await;
    client.catalog =
        json!([{"id":"key:a","name":"测试","is_default":true,"capabilities":["chat"]}]);
    client.tools = ["workspace_search", "workspace_read"]
        .into_iter()
        .map(|name| json!({"name":name,"description":"test","input_schema":{"type":"object"}}))
        .collect();
    client.call("chat_open", json!({})).await;
    client
}
async fn ask_project(c: &mut Client) -> Value {
    c.call(
        "chat_send",
        json!({"text":CONTINUE_PROJECT,"model":"key:a","effort":"low"}),
    )
    .await
}
async fn finish(c: &mut Client, turn: Value) -> Value {
    loop {
        sleep(Duration::from_millis(15)).await;
        let view = c.call("chat_poll", turn.clone()).await;
        if view["busy"] == false {
            return view;
        }
    }
}
#[tokio::test]
async fn previously_failed_project_uses_real_evidence_before_first_model_request() {
    timeout(Duration::from_secs(12),async{
        use tiangong_core::session::{MessageRole,Session};
        let dir=tempfile::tempdir().unwrap();
        let mut session=Session::new("测试").with_storage_root(dir.path());
        session.id="primary".into();
        session.append_message(MessageRole::User,"查看项目");
        session.append_message(MessageRole::Assistant,"唯一可用的工具是 plugin_injection，无法读取。");
        session.try_persist_to_disk().unwrap();
        let mut c=project_client(dir.path()).await;
        c.lookup=Some(json!({"done":true,"result":[{"project":"gaming_life","workspace":"opaque","documents":["gaming_life/README.md","gaming_life/TODO.md"]}]}));
        let turn=ask_project(&mut c).await;
        while c.invocations.len()<2 {
            sleep(Duration::from_millis(10)).await;
            let view=c.call("chat_poll",turn.clone()).await;
            assert_eq!(view["using_tools"],true);
            assert!(c.calls.is_empty());
        }
        assert_eq!(c.invocations[0]["arguments"],json!({"query":"gaming life"}));
        assert_eq!(c.invocations[1]["arguments"],json!({"workspace":"opaque","path":"gaming_life/TODO.md"}));
        c.lookup=Some(json!({"done":true,"result":{"path":"gaming_life/TODO.md","text":"测试阶段二已经验收"}}));
        let view=finish(&mut c,turn).await;
        assert_eq!(view["project_source"],"gaming_life/TODO.md");
        assert_eq!(view["private_context"],true);
        assert_eq!(c.calls.len(),1);
        assert!(c.calls[0]["messages"].to_string().contains("测试阶段二已经验收"));
        let history=c.call("chat_open",json!({})).await;
        assert!(!history["history"].to_string().contains("测试阶段二已经验收"));
        assert!(history["history"].to_string().contains(CONTINUE_PROJECT));
        c.close().await;
    }).await.unwrap();
}

#[tokio::test]
async fn missing_denied_and_cancelled_do_not_ask_model_or_retry() {
    timeout(Duration::from_secs(12), async {
        let dir = tempfile::tempdir().unwrap();
        let mut c = project_client(dir.path()).await;
        for (result, pick) in [
            (json!({"done":true,"result":[]}), true),
            (json!({"done":true,"error":"拒绝"}), false),
        ] {
            c.lookup = Some(result);
            let turn = ask_project(&mut c).await;
            let view = finish(&mut c, turn).await;
            assert_eq!(view["project_pick"], pick);
            assert!(!view["text"].as_str().unwrap().is_empty());
        }
        c.lookup = Some(json!({"done":false}));
        let turn = ask_project(&mut c).await;
        while c.invocations.len() < 3 {
            sleep(Duration::from_millis(10)).await;
            c.call("chat_poll", turn.clone()).await;
        }
        let view = c.call("chat_cancel", turn.clone()).await;
        assert_eq!(view["cancelled"], true);
        while !c.tool_cancelled {
            sleep(Duration::from_millis(10)).await;
            c.call("chat_poll", turn.clone()).await;
        }
        c.tools.clear();
        let turn = ask_project(&mut c).await;
        let view = finish(&mut c, turn).await;
        assert_eq!(view["project_pick"], true);
        assert!(view["text"].as_str().unwrap().contains("宿主"));
        assert_eq!(c.invocations.len(), 3);
        assert!(c.calls.is_empty());
        c.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn only_empty_search_can_request_separately_approved_history() {
    timeout(Duration::from_secs(12), async {
        let dir = tempfile::tempdir().unwrap();
        let mut c = project_client(dir.path()).await;
        for name in ["session_search", "session_history"] {
            c.tools
                .push(json!({"name":name,"description":"test","input_schema":{"type":"object"}}));
        }
        c.lookup = Some(json!({"done":true,"error":"拒绝"}));
        let turn = ask_project(&mut c).await;
        finish(&mut c, turn).await;
        assert_eq!(c.invocations.len(), 1);
        assert!(c.calls.is_empty());
        c.lookup = Some(json!({"done":true,"result":[]}));
        let turn = ask_project(&mut c).await;
        let result = finish(&mut c, turn).await;
        assert!(
            result["project_source"]
                .as_str()
                .unwrap()
                .starts_with("历史会话：")
        );
        assert_eq!(c.invocations[2]["name"], "session_search");
        assert_eq!(c.invocations[3]["arguments"], json!({"session":"ref"}));
        assert!(
            c.calls[0]["messages"]
                .to_string()
                .contains("我完成了阶段三")
        );
        c.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn unread_survives_reopen_and_manual_compaction_preserves_history() {
    timeout(Duration::from_secs(18), async {
        let dir = tempfile::tempdir().unwrap();
        let mut c = project_client(dir.path()).await;
        for text in ["第一问", "第二问"] {
            let turn = c
                .call(
                    "chat_send",
                    json!({"text":text,"model":"key:a","effort":"low"}),
                )
                .await;
            let view = finish(&mut c, turn).await;
            assert_eq!(view["tool_count"], 2);
        }
        let state = c.call("chat_attention", json!({})).await;
        assert_eq!(state["unread"], 2);
        assert_eq!(
            c.call("chat_read", json!({"revision":1})).await["unread"],
            2
        );
        let view = c.call("chat_open", json!({})).await;
        assert_eq!(view["attention"]["unread"], 2);
        assert_eq!(
            c.call("chat_read", json!({"revision":2})).await["unread"],
            0
        );
        assert_eq!(
            c.call("chat_auto", json!({"enabled":true})).await["auto"],
            true
        );
        assert_eq!(
            c.call("chat_compact", json!({"model":"key:a"})).await["maintenance"],
            true
        );
        loop {
            sleep(Duration::from_millis(30)).await;
            let status = c.call("chat_attention", json!({})).await;
            if status["maintenance"] == false {
                assert_eq!(status["compression"], "压缩", "{status}");
                break;
            }
        }
        assert!(
            c.calls.last().unwrap()["messages"]
                .to_string()
                .contains("[[SUMMARY]]")
        );
        assert!(c.invocations.is_empty());
        c.close().await;
        let mut restored = Client::start(dir.path()).await;
        let state = restored.call("chat_attention", json!({})).await;
        assert_eq!(state["unread"], 1);
        assert_eq!(state["auto"], true);
        let history = restored.call("chat_open", json!({})).await;
        assert!(history["history"].to_string().contains("第一问"));
        assert!(history["history"].to_string().contains("第二问"));
        restored.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn high_context_is_compacted_before_resuming_chat() {
    use tiangong_core::session::{MessageRole, Session};
    timeout(Duration::from_secs(15), async {
        let dir = tempfile::tempdir().unwrap();
        let mut session = Session::new("长对话").with_storage_root(dir.path());
        session.id = "primary".into();
        session.append_message(MessageRole::User, "上一轮");
        session.append_message(MessageRole::Assistant, "以前的回答");
        session.current_tokens = 150_000;
        session.try_persist_to_disk().unwrap();
        let mut c = project_client(dir.path()).await;
        let turn = c
            .call(
                "chat_send",
                json!({"text":"继续","model":"key:a","effort":"low"}),
            )
            .await;
        let view = finish(&mut c, turn).await;
        assert_eq!(view["failed"], false);
        assert_eq!(view["attention"]["compression"], "自动压缩");
        assert!(c.calls[0]["messages"].to_string().contains("[[SUMMARY]]"));
        assert!(c.calls.len() >= 2);
        assert!(
            Session::load_from_storage(dir.path(), "primary")
                .unwrap()
                .summary_up_to
                > 0
        );
        c.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn upstream_context_overflow_forces_summary_then_retries_original_question() {
    use tiangong_core::session::{MessageRole, Session};
    timeout(Duration::from_secs(15), async {
        let dir = tempfile::tempdir().unwrap();
        let mut session = Session::new("旧历史").with_storage_root(dir.path());
        session.id = "primary".into();
        session.append_message(MessageRole::User, "旧问题");
        session.append_message(MessageRole::Assistant, "旧答案");
        session.try_persist_to_disk().unwrap();
        let mut c = project_client(dir.path()).await;
        c.overflow_once = true;
        let turn = c
            .call(
                "chat_send",
                json!({"text":"本轮问题","model":"key:a","effort":"low"}),
            )
            .await;
        let view = finish(&mut c, turn).await;
        assert_eq!(view["failed"], false, "{view}");
        assert!(c.calls[1]["messages"].to_string().contains("[[SUMMARY]]"));
        assert!(c.calls[2]["messages"].to_string().contains("本轮问题"));
        assert_eq!(view["text"], "收到");
        assert_eq!(view["attention"]["unread"], 1);
        c.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn discovery_recovers_once_and_never_invokes_unavailable_tools() {
    timeout(Duration::from_secs(12), async {
        let dir = tempfile::tempdir().unwrap();
        let mut c = project_client(dir.path()).await;
        c.discovery_failures = 1;
        let turn = c
            .call(
                "chat_send",
                json!({"text":"你好","model":"key:a","effort":"low"}),
            )
            .await;
        let view = finish(&mut c, turn).await;
        assert_eq!(view["tools"], json!(["workspace_search", "workspace_read"]));
        assert!(
            c.calls[0]["tools"]
                .to_string()
                .contains("host__workspace_search")
        );
        assert!(
            !c.calls[0]["system"]
                .to_string()
                .contains("host__session_history")
        );
        c.discovery_failures = 2;
        let turn = ask_project(&mut c).await;
        let view = finish(&mut c, turn).await;
        assert!(view["tool_count"].is_null());
        assert_eq!(view["tools"], json!([]));
        assert_eq!(view["project_pick"], true);
        assert!(c.invocations.is_empty());
        c.tools.clear();
        let turn = ask_project(&mut c).await;
        assert_eq!(finish(&mut c, turn).await["tool_count"], 0);
        c.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn changed_model_identity_requires_catalog_refresh_before_lookup_or_send() {
    timeout(Duration::from_secs(12), async {
        let dir = tempfile::tempdir().unwrap();
        let mut c = project_client(dir.path()).await;
        c.catalog[0]["provider"] = json!("A");
        c.catalog[0]["model_id"] = json!("first");
        c.call("chat_open", json!({})).await;
        let question = json!({"text":"你好","model":"key:a","effort":"low"});
        let turn = c.call("chat_send", question.clone()).await;
        assert_eq!(finish(&mut c, turn).await["failed"], false);
        for (field, value) in [("provider", "B"), ("model_id", "second")] {
            c.catalog[0][field] = json!(value);
            let rejected = c
                .response(
                    "chat_send",
                    json!({"text":CONTINUE_PROJECT,"model":"key:a","effort":"low"}),
                )
                .await;
            assert_eq!(rejected["success"], false);
            assert!(
                rejected["error_message"]
                    .as_str()
                    .unwrap()
                    .contains("模型已变更")
            );
            assert!(c.invocations.is_empty());
            c.call("chat_open", json!({})).await;
            let turn = c.call("chat_send", question.clone()).await;
            assert_eq!(finish(&mut c, turn).await["failed"], false);
        }
        assert_eq!(c.calls.len(), 3);
        c.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn workspace_only_or_ambiguous_project_never_requests_history() {
    timeout(Duration::from_secs(12), async {
        let dir = tempfile::tempdir().unwrap();
        let mut c = project_client(dir.path()).await;
        for name in ["session_search", "session_history"] {
            c.tools
                .push(json!({"name":name,"description":"test","input_schema":{"type":"object"}}));
        }
        for (text, rows) in [
            ("继续 gaming life 项目，只查工作区", json!([])),
            (
                CONTINUE_PROJECT,
                json!([{"project":"gaming-life"},{"project":"gaming_life"}]),
            ),
        ] {
            c.lookup = Some(json!({"done":true,"result":rows}));
            let turn = c
                .call(
                    "chat_send",
                    json!({"text":text,"model":"key:a","effort":"low"}),
                )
                .await;
            let result = finish(&mut c, turn).await;
            assert_eq!(result["project_pick"], true);
        }
        assert_eq!(c.invocations.len(), 2);
        assert!(
            c.invocations
                .iter()
                .all(|call| call["name"] == "workspace_search")
        );
        assert!(c.calls.is_empty());
        c.close().await;
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn manager_offer_is_transport_only_and_keeps_context_tools_separate() {
    timeout(Duration::from_secs(15), async {
        for offered in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let mut c = Client::start(dir.path()).await;
            c.catalog = json!([{"id":"key:a","name":"测试","is_default":true}]);
            c.tools = vec![json!({"name":"workspace_search","description":"test","input_schema":{"type":"object"}})];
            // 业务参数不能代替宿主在请求信封上发出的注入信号。
            c.offer_manager = offered;
            c.call("chat_open", json!({"core_manager_plugin":true})).await;
            c.offer_manager = false;
            for text in ["你好", "再说一句"] {
                let turn = c.call("chat_send", json!({"text":text,"model":"key:a","effort":"low","core_manager_plugin":true})).await;
                let view = finish(&mut c, turn).await;
                assert_eq!(view["manager_attached"], offered);
                assert_eq!(view["text"], "收到");
                let tools = c.calls.last().unwrap()["tools"].to_string();
                assert!(tools.contains("host__workspace_search"));
                assert!(!tools.contains("core_manager__"));
            }
            assert!(c.invocations.is_empty());
            c.close().await;
        }
    }).await.unwrap();
}

#[tokio::test]
async fn private_voice_settings_survive_restart_without_starting_capture() {
    let dir = tempfile::tempdir().unwrap();
    let mut client = Client::start(dir.path()).await;
    let cfg = json!({"tts":"off","aec":false,"commands":false,"transcribe_only":true});
    assert_eq!(client.call("voice_save", cfg.clone()).await["config"], cfg);
    assert_eq!(
        client
            .response("voice_prepare", json!({"pack":"asr"}))
            .await["success"],
        false
    );
    assert_eq!(
        client
            .response("voice_prepare", json!({"pack":"../bad","confirmed":true}))
            .await["success"],
        false
    );
    assert_eq!(
        client.call("start", json!({"owner":"test"})).await["missing"],
        true
    );
    client.close().await;
    let mut client = Client::start(dir.path()).await;
    let status = client.call("voice_settings", json!({})).await;
    assert_eq!(status["config"], cfg);
    assert!(
        status["packs"]
            .as_array()
            .unwrap()
            .iter()
            .all(|p| p["ready"] == false)
    );
    assert!(!dir.path().join("voice/models").exists());
    client.close().await;
}

#[tokio::test]
async fn public_scene_never_inherits_private_context_or_tools() {
    timeout(Duration::from_secs(12),async {
        let dir=tempfile::tempdir().unwrap();let mut c=Client::start(dir.path()).await;
        c.catalog=json!([{"id":"key:a","name":"测试模型","provider":"A","is_default":true,"capabilities":["chat"]}]);
        c.call("chat_open",json!({})).await;
        let first=c.call("chat_send",json!({"text":"私人测试代号紫线","model":"key:a","effort":"low"})).await;
        assert_eq!(finish(&mut c,first).await["text"],"收到");
        let initial=std::fs::read(dir.path().join("sessions/primary.json")).unwrap();
        let meeting=c.call("chat_send",json!({"text":"天工，我们现在开个会","model":"key:a"})).await;
        assert_eq!(meeting["scene"]["meeting"],true);assert_eq!(meeting["scene"]["hosting"],false);
        let host=c.call("chat_send",json!({"text":"天工，帮我们主持十分钟，决定周五能否上线","model":"key:a"})).await;
        assert_eq!(host["scene"]["hosting"],true);assert_eq!(c.calls.len(),1);
        let turn=c.call("chat_send",json!({"text":"本次公开问题甲乙","model":"key:a"})).await;
        assert_eq!(turn["isolated"],true);let view=finish(&mut c,turn).await;assert_eq!(view["text"],"收到");
        let req=c.calls.last().unwrap();assert!(!req.to_string().contains("紫线"));assert!(req.to_string().contains("公开问题甲乙"));assert_eq!(req["messages"].as_array().unwrap().len(),1);assert_eq!(req["tools"],json!([]));assert!(c.invocations.is_empty());
        assert_eq!(initial,std::fs::read(dir.path().join("sessions/primary.json")).unwrap());
        let stale=c.response("scene",json!({"action":"next","epoch":meeting["scene"]["epoch"]})).await;assert_eq!(stale["success"],false);
        let done=c.call("chat_send",json!({"text":"恢复普通"})).await;assert_eq!(done["scene"]["isolated"],false);
        let next=c.call("chat_send",json!({"text":"继续私人交流","model":"key:a","effort":"low"})).await;
        let v=finish(&mut c,next).await;assert_eq!(v["failed"],false);
        let req=c.calls.last().unwrap().to_string();assert!(req.contains("紫线"));assert!(!req.contains("公开问题甲乙"));c.close().await;
    }).await.unwrap();
}
