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
