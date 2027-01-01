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
    legacy_offer: bool,
    calls: Vec<Value>,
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
            legacy_offer: false,
            calls: vec![],
            pending: false,
            stream: None,
            cancelled: false,
        };
        c.send(json!({"kind":"auth","token":"test"})).await;
        let handshake = c.call(HANDSHAKE_OPERATION, json!({})).await;
        assert_eq!(handshake[CORE_MANAGER_PLUGIN], true);
        assert_eq!(handshake["capabilities"], json!(["tool:report"]));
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
        self.response_with_context(op, args, Value::Null).await
    }
    async fn response_with_context(&mut self, op: &str, args: Value, context: Value) -> Value {
        let req = Request::new(op, args);
        let mut frame = json!({"kind":"request","request_id":req.request_id,"payload":req});
        if !context.is_null() {
            frame["payload"]["context"] = context;
        }
        if self.offer_manager && op != HANDSHAKE_OPERATION {
            frame["payload"][tiangong_plugin_sidecar::protocol::CORE_MANAGER_GRANTED] = json!(true);
        } else if self.legacy_offer && op != HANDSHAKE_OPERATION {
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
                "manager.dispatch_work" if self.offer_manager => {
                    let args = &v["payload"];
                    assert_eq!(args["session_id"], "session:target");
                    match args["task"].as_str() {
                        Some("按原模型继续") => assert!(args.get("model").is_none()),
                        Some("使用指定模型") => assert_eq!(args["model"], "model-b"),
                        _ => panic!("意外的派工内容"),
                    }
                    json!({"accepted":true,"terminal":false,"work_id":"session:target","message_id":"test-dispatched"})
                }
                "manager.work"
                    if self.offer_manager && v["payload"]["action"] == "default_workspace" =>
                {
                    assert_eq!(v["payload"]["work_id"], "");
                    json!({"default_workspace":"/example/current-default"})
                }
                "manager.work" if self.offer_manager => {
                    assert_eq!(v["payload"]["action"], "workspaces");
                    json!({"items":[{"workspace":"test-project"}]})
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
    assert!(!body["tools"].to_string().contains("plugin_injection"));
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

const CONTINUE_PROJECT: &str = "我想继续 gaming life 这个项目，帮我看看接下来应该进行什么阶段了？";
async fn project_client(root: &std::path::Path) -> Client {
    let mut client = Client::start(root).await;
    client.catalog =
        json!([{"id":"key:a","name":"测试","is_default":true,"capabilities":["chat"]}]);
    client.call("chat_open", json!({})).await;
    client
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
async fn settings_do_not_open_history_and_survive_restart_before_first_send() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::start(dir.path()).await;
    c.catalog = json!([{"id":"key:a","name":"测试","is_default":true,"capabilities":["chat"]}]);
    let view = c.call("chat_settings", json!({})).await;
    assert!(view.get("history").is_none() && view.get("text").is_none());
    assert_eq!(view["default_model"], "key:a");
    for args in [
        json!({"model":"key:a","effort":"bad"}),
        json!({"model":"missing","effort":"low"}),
    ] {
        assert_eq!(
            c.response("chat_save_settings", args).await["success"],
            false
        );
    }
    c.call(
        "chat_save_settings",
        json!({"model":"key:a","effort":"high"}),
    )
    .await;
    assert!(c.calls.is_empty());
    let catalog = c.catalog.clone();
    c.close().await;
    let mut c = Client::start(dir.path()).await;
    c.catalog = catalog;
    let view = c.call("chat_open", json!({})).await;
    assert_eq!(view["selected_model"], "key:a");
    assert_eq!(view["effort"], "high");
    assert_eq!(view["history"], json!([]));
    c.close().await;
}
#[tokio::test]
async fn project_requests_use_only_private_chat_and_explicit_attachments() {
    timeout(Duration::from_secs(12), async {
        let dir = tempfile::tempdir().unwrap();
        let mut c = project_client(dir.path()).await;
        for (text, private) in [
            (CONTINUE_PROJECT, false),
            ("可以", false),
            ("查看 demo 项目\n【资料：TODO.md】\n测试附件", true),
        ] {
            let turn = c
                .call(
                    "chat_send",
                    json!({"text":text,"model":"key:a","effort":"low"}),
                )
                .await;
            let view = finish(&mut c, turn).await;
            assert_eq!(view["private_context"], private);
            assert_eq!(view["text"], "收到");
            let request = c.calls.last().unwrap();
            assert!(!request["tools"].to_string().contains("host__"));
            assert_eq!(
                request["messages"].to_string().contains("测试附件"),
                private
            );
        }
        assert_eq!(c.calls.len(), 3);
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
            assert_eq!(view["failed"], false);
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
async fn changed_model_identity_requires_catalog_refresh_before_send() {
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
async fn manager_grant_is_all_or_nothing_and_cannot_be_forged() {
    timeout(Duration::from_secs(15), async {
        for offered in [false, true] {
            let dir = tempfile::tempdir().unwrap();
            let mut c = Client::start(dir.path()).await;
            c.catalog = json!([{"id":"key:a","name":"测试","is_default":true}]);
            // 业务参数不能代替宿主在请求信封上发出的注入信号。
            c.offer_manager = offered;
            let open = c.call("chat_open", json!({"core_manager_granted":true})).await;
            assert_eq!(open["manager_available"], offered);
            assert_eq!(open["manager_attached"], false);
            assert_eq!(open["manager_tools"], json!([]));
            c.offer_manager = false;
            for text in ["你好", "再说一句"] {
                let turn = c.call("chat_send", json!({"text":text,"model":"key:a","effort":"low","core_manager_granted":true})).await;
                let view = finish(&mut c, turn).await;
                assert_eq!(view["manager_available"], offered);
                assert_eq!(view["manager_attached"], offered);
                assert_eq!(view["manager_tools"], if offered {json!(["dispatch_work","control","work"])} else {json!([])});
                assert_eq!(view["text"], "收到");
                let tools = c.calls.last().unwrap()["tools"].to_string();
                assert!(!tools.contains("host__"));
                assert!(!tools.contains("plugin_injection"));
                let prompt=c.calls.last().unwrap().to_string();
                assert_eq!(prompt.contains("本轮已接入天工任务管理"),offered);
                assert_eq!(tools.contains("core_manager__work"),offered);
                assert_eq!(tools.contains("core_manager__control"),offered);
            }

            c.close().await;
        }
    }).await.unwrap();
}

#[tokio::test]
async fn late_manager_injection_waits_for_next_private_turn() {
    timeout(Duration::from_secs(15), async {
        let dir = tempfile::tempdir().unwrap();
        let mut c = Client::start(dir.path()).await;
        c.catalog = json!([{"id":"key:a","name":"测试","is_default":true}]);
        c.call("chat_open", json!({})).await;
        c.pending = true;
        let send = |text: &str| json!({"text":text,"model":"key:a","effort":"low"});
        let first = c.call("chat_send", send("接入前的私人内容")).await;
        c.offer_manager = true;
        let pending = c.call("chat_poll", first.clone()).await;
        c.offer_manager = false;
        assert_eq!(pending["busy"], true);
        assert_eq!(pending["manager_available"], true);
        assert_eq!(pending["manager_attached"], false);
        c.pending = false;
        assert_eq!(finish(&mut c, first).await["text"], "收到");
        c.call("chat_send", send("开始会议")).await;
        let public = c.call("chat_send", send("临时讨论内容")).await;
        assert_eq!(finish(&mut c, public).await["manager_attached"], false);
        assert_eq!(c.calls.last().unwrap()["tools"], json!([]));
        c.call("chat_send", send("恢复普通")).await;
        let next = c.call("chat_send", send("接入后继续")).await;
        let view = finish(&mut c, next).await;
        assert_eq!(view["manager_attached"], true);
        assert_eq!(
            view["manager_tools"],
            json!(["dispatch_work", "control", "work"])
        );
        assert_eq!(view["text"], "收到");
        assert_eq!(c.calls.len(), 3);
        let messages = c.calls.last().unwrap()["messages"].to_string();
        assert!(messages.contains("接入前的私人内容") && !messages.contains("临时讨论内容"));
        assert!(!c.cancelled);
        c.close().await;
    })
    .await
    .unwrap();
}
#[tokio::test]
async fn private_voice_settings_survive_restart_without_starting_capture() {
    let dir = tempfile::tempdir().unwrap();
    let mut client = Client::start(dir.path()).await;
    #[cfg(target_os = "macos")]
    {
        assert_eq!(
            client.call("dial", json!({"owner":"test"})).await["missing"],
            true
        );
        assert_eq!(client.call("call_snapshot", json!({})).await, json!({}));
        let view = client.call("chat_open", json!({})).await;
        assert_eq!(view["desktop_call"], true);
        assert!(view["call"].is_null());
    }
    let cfg = json!({"tts":"off","aec":true,"commands":true,"transcribe_only":true,"sense":true});
    let prefs = json!({"tts":"off","transcribe_only":true});
    assert_eq!(client.call("voice_save", prefs).await["config"], cfg);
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
        let req=c.calls.last().unwrap();assert!(!req.to_string().contains("紫线"));assert!(req.to_string().contains("公开问题甲乙"));assert_eq!(req["messages"].as_array().unwrap().len(),1);assert_eq!(req["tools"],json!([]));
        assert_eq!(initial,std::fs::read(dir.path().join("sessions/primary.json")).unwrap());
        let stale=c.response("scene",json!({"action":"next","epoch":meeting["scene"]["epoch"]})).await;assert_eq!(stale["success"],false);
        let done=c.call("chat_send",json!({"text":"恢复普通"})).await;assert_eq!(done["scene"]["isolated"],false);
        let next=c.call("chat_send",json!({"text":"继续私人交流","model":"key:a","effort":"low"})).await;
        let v=finish(&mut c,next).await;assert_eq!(v["failed"],false);
        let req=c.calls.last().unwrap().to_string();assert!(req.contains("紫线"));assert!(!req.contains("公开问题甲乙"));c.close().await;
    }).await.unwrap();
}

#[tokio::test]
async fn stored_voice_messages_are_paged_and_shared_only_by_selected_batch() {
    use tiangong_core::session::{Message, MessageRender, MessageRole, Session};
    let dir = tempfile::tempdir().unwrap();
    let voice = |batch: &str, seq: usize, body: &str| {
        Message::new(MessageRole::Notice,body).with_render(Some(MessageRender{
        plugin:"local-bot".into(),view:"voice".into(),data:json!({"batch":batch,"seq":seq,"name":"林工","speaker":"S1","call":1,"ms":500,"item":1})
    }))
    };
    let mut entries = vec![voice("old", 1, "上次讨论")];
    entries.extend((1..=151).map(|seq| {
        voice(
            "chosen",
            seq,
            if seq == 1 {
                "首句验收"
            } else {
                "本次讨论"
            },
        )
    }));
    Session::append_display_messages(dir.path(), "primary", entries).unwrap();
    let mut c = project_client(dir.path()).await;
    let view = c.call("chat_open", json!({})).await;
    assert_eq!(view["history"].as_array().unwrap().len(), 150);
    assert_eq!(view["history"][0]["voice"]["name"], "林工");
    let epoch = &view["scene"]["epoch"];
    let older = c
        .call(
            "chat_history",
            json!({"before":view["before"],"epoch":epoch}),
        )
        .await;
    assert_eq!(older["history"].as_array().unwrap().len(), 2);
    assert_eq!(older["history"][1]["text"], "首句验收");
    let preview = json!({"action":"stored_preview","batch":"chosen","epoch":epoch});
    let page = c.call("scene", preview.clone()).await;
    assert_eq!(page["page"]["total"], 151);
    assert!(c.calls.is_empty());
    let mut args = json!({"share_notes":true,"batch":"chosen","epoch":epoch,"model":"key:a","text":"不能以此替代原文"});
    assert_eq!(
        c.response("chat_send", args.clone()).await["success"],
        false
    );
    args["confirmed"] = json!(true);
    let turn = c.call("chat_send", args.clone()).await;
    assert_eq!(turn["isolated"], true);
    assert_eq!(finish(&mut c, turn).await["text"], "收到");
    let payload = c.calls.last().unwrap();
    assert_eq!(payload["tools"], json!([]));
    let request = payload.to_string();
    assert!(request.contains("首句验收") && request.contains("本次讨论"));
    assert!(!request.contains("上次讨论") && !request.contains("不能以此替代原文"));
    let private = c
        .call(
            "chat_send",
            json!({"text":"普通输入","model":"key:a","effort":"low"}),
        )
        .await;
    finish(&mut c, private).await;
    let request = c.calls.last().unwrap().to_string();
    assert!(
        request.contains("普通输入")
            && !request.contains("本次讨论")
            && !request.contains("首句验收")
    );
    let meeting = c
        .call("scene", json!({"action":"meeting","epoch":epoch}))
        .await;
    args["epoch"] = meeting["epoch"].clone();
    assert_eq!(c.response("chat_send", args).await["success"], false);
    assert_eq!(c.response("scene", preview).await["success"], false);
    c.close().await;
}

#[tokio::test]
async fn default_workspace_uses_desktop_query_only_in_private_chat() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = project_client(dir.path()).await;
    c.offer_manager = true;
    c.stream = Some(vec![
        json!("MessageStart"),
        json!({"ToolCallMetadata":{"key":1,"id":"default-dir","name":"core_manager__work"}}),
        json!({"ToolArgumentsSnapshot":{"key":1,"arguments":r#"{"action":"default_workspace"}"#}}),
        json!({"ToolCallFinished":{"key":1}}),
        json!({"MessageEnd":{"stop_reason":"tool_use"}}),
    ]);
    let args = json!({"text":"查看默认工作空间的地址","model":"key:a","effort":"low"});
    let turn = c.call("chat_send", args.clone()).await;
    assert_eq!(turn["scene"]["isolated"], false);
    let view = timeout(Duration::from_secs(15), finish(&mut c, turn))
        .await
        .unwrap();
    assert_eq!(view["tool_failed"], false);
    assert!(
        c.calls[0]["tools"]
            .to_string()
            .contains("default_workspace")
    );
    assert!(
        c.calls
            .last()
            .unwrap()
            .to_string()
            .contains("/example/current-default")
    );
    c.call(
        "scene",
        json!({"action":"group","epoch":view["scene"]["epoch"]}),
    )
    .await;
    let turn = c.call("chat_send", args).await;
    assert_eq!(turn["isolated"], true);
    timeout(Duration::from_secs(15), finish(&mut c, turn))
        .await
        .unwrap();
    let public = c.calls.last().unwrap();
    assert_eq!(public["tools"], json!([]));
    assert!(!public.to_string().contains("/example/current-default"));
    c.close().await;
}
#[tokio::test]
async fn task_offer_routes_only_private_manager_requests() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = project_client(dir.path()).await;
    c.offer_manager = true;
    let epoch = c.call("scene", json!({"action":"view"})).await["epoch"].clone();
    let page = c
        .call("manager_list", json!({"epoch":epoch,"workspaces":true}))
        .await;
    assert_eq!(page["items"][0]["workspace"], "test-project");
    assert!(c.calls.is_empty());
    assert_eq!(
        c.response("manager_list", json!({"epoch":-1,"workspaces":true}))
            .await["success"],
        false
    );
    c.stream = Some(vec![
        json!("MessageStart"),
        json!({"ToolCallMetadata":{"key":1,"id":"query","name":"core_manager__work"}}),
        json!({"ToolArgumentsSnapshot":{"key":1,"arguments":"{\"action\":\"workspaces\"}"}}),
        json!({"ToolCallFinished":{"key":1}}),
        json!({"MessageEnd":{"stop_reason":"tool_use"}}),
    ]);
    let turn = c
        .call(
            "chat_send",
            json!({"text":"查询工作区","model":"key:a","effort":"low"}),
        )
        .await;
    let view = timeout(Duration::from_secs(15), finish(&mut c, turn))
        .await
        .unwrap();
    assert_eq!(
        view["manager_tools"],
        json!(["dispatch_work", "control", "work"])
    );
    assert_eq!(view["private_context"], true);
    assert_eq!(view["attachment_speech"], false);
    assert!(c.calls.last().unwrap().to_string().contains("test-project"));
    assert!(c.calls[0]["tools"].to_string().contains("dispatch_work"));
    assert!(!c.calls[0]["tools"].to_string().contains("pause"));
    c.close().await;
}

#[tokio::test]
async fn report_tool_persists_private_display_messages_without_model_context() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = Client::start(dir.path()).await;
    let context = json!({"session_id":"ordinary","invocation_id":"host-1","workspace":"/private/team-a/tiangong/"});
    let report = json!({"status":"done","summary":"项目测试通过"});
    assert_eq!(c.response("report", report.clone()).await["success"], false);
    for invalid in [
        json!({"status":"done","summary":"内容","session_id":"fake"}),
        json!({"status":"done","summary":"内容","workspace":"fake"}),
        json!({"status":"other","summary":"内容"}),
        json!({"status":"done","summary":"长".repeat(121)}),
        json!({"status":"done","summary":"   "}),
    ] {
        assert_eq!(
            c.response_with_context("report", invalid, context.clone())
                .await["success"],
            false
        );
    }
    for _ in 0..2 {
        let reply = c
            .response_with_context("report", report.clone(), context.clone())
            .await;
        assert_eq!(reply["payload"]["ok"], true, "{reply}");
        assert!(!reply.to_string().contains("项目测试通过"));
        assert!(!reply.to_string().contains("tiangong"));
    }
    let status = c.call("chat_attention", json!({})).await;
    assert_eq!(status["unread"], 1);
    assert!(status["report_id"].is_string());
    assert!(!status.to_string().contains("项目测试通过"));
    assert!(!status.to_string().contains("tiangong"));
    assert!(
        !std::fs::read_to_string(dir.path().join("attention.json"))
            .unwrap()
            .contains("team-a")
    );
    assert!(c.calls.is_empty());
    let session =
        tiangong_core::session::Session::load_from_storage(dir.path(), "primary").unwrap();
    assert_eq!(session.messages.len(), 1);
    assert_eq!(
        session.messages[0].role,
        tiangong_types::MessageRole::Notice
    );
    assert_eq!(
        session.messages[0].meta.render.as_ref().unwrap().view,
        "task-report"
    );
    c.close().await;
    let mut c = project_client(dir.path()).await;
    let epoch = c.call("scene", json!({"action":"view"})).await["epoch"].clone();
    let reports = c.call("chat_reports", json!({"epoch":epoch})).await;
    assert_eq!(reports["reports"], json!(["任务完成：项目测试通过"]));
    assert_eq!(reports["items"][0]["id"], status["report_id"]);
    assert_eq!(reports["items"][0]["workspace"]["name"], "tiangong");
    assert_eq!(reports["items"][0]["status"], "done");
    assert!(!reports.to_string().contains("team-a"));
    assert_eq!(reports["items"][0]["text"], reports["reports"][0]);
    assert!(!reports["items"][0]["at"].as_str().unwrap().is_empty());
    let summary = "图片统计完成：当前目录本层 0 个，含子目录共 55 个图片文件。";
    let ack = c
        .response_with_context(
            "report",
            json!({"status":"done","summary":summary}),
            json!({"session_id":"images","invocation_id":"host-2","workspace":"/private/team-b/leeuwen-images"}),
        )
        .await;
    assert_eq!(ack["success"], true);
    assert!(!ack.to_string().contains(summary));
    let both = c.call("chat_reports", json!({"epoch":epoch})).await;
    assert_eq!(both["items"][0]["workspace"]["name"], "leeuwen-images");
    assert_eq!(both["items"][1]["workspace"]["name"], "tiangong");
    assert!(!both.to_string().contains("team-b"));
    // 不再由固定中文关键词吞掉追问，用户轮次正常送往中枢模型，原始回报不自动拼入。
    let follow = c
        .call(
            "chat_send",
            json!({"epoch":epoch,"text":"现在怎么样了？","model":"key:a","effort":"low"}),
        )
        .await;
    assert!(follow["local"].is_null());
    assert_eq!(finish(&mut c, follow).await["text"], "收到");
    assert_eq!(c.calls.len(), 1);
    assert!(c.calls[0]["tools"].to_string().contains("inbox__recent"));
    assert!(!c.calls[0].to_string().contains(summary));
    c.close().await;
    let mut c = project_client(dir.path()).await;
    let reopened = c.call("chat_open", json!({})).await;
    let history = reopened["history"].as_array().unwrap();
    assert_eq!(history.len(), 4);
    assert_eq!(
        history[0]["id"],
        format!("report-{}", status["report_id"].as_str().unwrap())
    );
    assert_eq!(history[1]["role"], "task-report");
    assert_eq!(history[1]["report"]["workspace"]["name"], "leeuwen-images");
    assert_eq!(history[2]["role"], "user");
    assert_eq!(history[2]["text"], "现在怎么样了？");
    assert_eq!(history[3]["role"], "bot");
    assert_eq!(history[3]["text"], "收到");
    assert!(reopened["reports_saved"] == true);
    let turn = c
        .call(
            "chat_send",
            json!({"text":"新的私人问题","model":"key:a","effort":"low"}),
        )
        .await;
    assert_eq!(finish(&mut c, turn).await["text"], "收到");
    let req = c.calls.last().unwrap().to_string();
    assert!(
        !req.contains("55 个图片文件")
            && !req.contains("项目测试通过")
            && req.contains("现在怎么样了")
    );
    assert_eq!(
        c.call("chat_open", json!({})).await["history"]
            .as_array()
            .unwrap()
            .len(),
        6
    );
    let meeting = c
        .call(
            "chat_send",
            json!({"text":"天工，我们现在开个会","model":"key:a"}),
        )
        .await;
    assert_eq!(meeting["scene"]["meeting"], true);
    assert_eq!(
        c.response("chat_reports", json!({"epoch":meeting["scene"]["epoch"]}))
            .await["success"],
        false
    );
    c.close().await;
}

#[tokio::test]
async fn legacy_handshake_is_not_authorization() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = project_client(dir.path()).await;
    c.legacy_offer = true;
    let turn = c
        .call(
            "chat_send",
            json!({"text":"你好","model":"key:a","effort":"low","core_manager_granted":true}),
        )
        .await;
    let view = timeout(Duration::from_secs(15), finish(&mut c, turn))
        .await
        .unwrap();
    assert_eq!(view["manager_available"], false);
    assert_eq!(view["manager_tools"], json!([]));
    assert!(
        !c.calls[0]["tools"]
            .to_string()
            .contains("core_manager__control")
    );
    c.close().await;
}

#[tokio::test]
async fn dispatch_over_stdio_keeps_model_optional_and_separate_from_bot() {
    for args in [
        json!({"task":"按原模型继续","session_id":"session:target"}),
        json!({"task":"使用指定模型","session_id":"session:target","model":"model-b"}),
    ] {
        let dir = tempfile::tempdir().unwrap();
        let mut c = project_client(dir.path()).await;
        c.offer_manager = true;
        c.stream = Some(vec![
            json!("MessageStart"),
            json!({"ToolCallMetadata":{"key":1,"id":"dispatch","name":"core_manager__dispatch_work"}}),
            json!({"ToolArgumentsSnapshot":{"key":1,"arguments":args.to_string()}}),
            json!({"ToolCallFinished":{"key":1}}),
            json!({"MessageEnd":{"stop_reason":"tool_use"}}),
        ]);
        let turn = c
            .call(
                "chat_send",
                json!({"text":"请安排任务","model":"key:a","effort":"low"}),
            )
            .await;
        let view = timeout(Duration::from_secs(15), finish(&mut c, turn))
            .await
            .unwrap();
        assert_eq!(view["tool_failed"], false);
        assert!(
            c.calls.last().unwrap()["messages"]
                .to_string()
                .contains("test-dispatched")
        );
        assert!(c.calls.iter().all(|req| req["model"] == "key:a"));
        c.close().await;
    }
}

#[tokio::test]
async fn busy_reports_survive_turn_and_restart_beyond_panel_limit() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = project_client(dir.path()).await;
    c.pending = true;
    c.stream = Some(vec![json!("MessageStart"), json!({"TextDelta":"生成中"})]);
    let turn = c
        .call(
            "chat_send",
            json!({"text":"等待回答","model":"key:a","effort":"low"}),
        )
        .await;
    assert_eq!(c.call("chat_poll", turn.clone()).await["busy"], true);
    for i in 0..23 {
        let result=c.response_with_context("report",json!({"status":"done","summary":format!("批次任务 {i}")}),json!({"session_id":"background","invocation_id":format!("job-{i}"),"workspace":"/test/demo"})).await;
        assert_eq!(result["success"], true);
    }
    let pending: Value =
        serde_json::from_slice(&std::fs::read(dir.path().join("attention.json")).unwrap()).unwrap();
    assert_eq!(pending["reports"].as_array().unwrap().len(), 20);
    assert_eq!(pending["pending_reports"].as_array().unwrap().len(), 23);
    c.stream = Some(vec![
        json!({"TextDelta":"完成"}),
        json!({"MessageEnd":{"stop_reason":"end_turn"}}),
    ]);
    c.pending = false;
    let view = timeout(Duration::from_secs(10), finish(&mut c, turn))
        .await
        .unwrap();
    assert_eq!(view["text"], "生成中完成");
    c.close().await;
    // 模拟追加已持久化但清理暂存前退出，恢复不能重复写卡片。
    std::fs::write(
        dir.path().join("attention.json"),
        serde_json::to_vec(&pending).unwrap(),
    )
    .unwrap();
    let mut c = project_client(dir.path()).await;
    let restored = c.call("chat_open", json!({})).await;
    let rows = restored["history"].as_array().unwrap();
    assert_eq!(rows.len(), 25);
    assert_eq!(rows[1]["text"], "生成中完成");
    assert_eq!(rows[2]["text"], "任务完成：批次任务 0");
    assert_eq!(rows[24]["text"], "任务完成：批次任务 22");
    assert_eq!(restored["reports_saved"], true);
    assert!(c.calls.is_empty());
    c.close().await;
}

#[tokio::test]
async fn migrate_legacy_and_pending_reports_once() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("attention.json");
    std::fs::write(&file,serde_json::to_vec(&json!({"revision":7,"reports":[{"id":"recent","text":"任务完成：新版记录","at":"2026-01-01 10:00:00"},"任务受阻：旧版记录"]})).unwrap()).unwrap();
    for _ in 0..2 {
        let mut c = project_client(dir.path()).await;
        let view = c.call("chat_open", json!({})).await;
        let rows = view["history"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["text"], "任务受阻：旧版记录");
        assert_eq!(rows[1]["id"], "report-recent");
        assert_eq!(view["attention"]["revision"], 7);
        c.close().await;
    }
}

async fn deliver_report(c: &mut Client, id: &str, text: &str) {
    let ack=c.response_with_context("report",json!({"status":"done","summary":text}),json!({"session_id":"target","invocation_id":id,"workspace":"/private/secret-path/demo"})).await;
    assert_eq!(ack["payload"]["ok"], true);
    assert!(!ack.to_string().contains(text));
}
#[tokio::test]
async fn briefing_batches_new_reports_with_selected_model_and_survives_reopen() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = project_client(dir.path()).await;
    assert_eq!(c.call("chat_settings", json!({})).await["briefing"], false);
    deliver_report(&mut c, "old", "之前的旧回报").await;
    c.catalog = json!([{"id":"key:a","name":"默认","is_default":true},{"id":"key:b","name":"中枢","provider":"P","model_id":"M","is_default":false}]);
    c.call(
        "chat_save_settings",
        json!({"model":"key:b","effort":"low"}),
    )
    .await;
    c.call("chat_briefing", json!({"enabled":true,"model":"key:b"}))
        .await;
    let opened = c.call("chat_open", json!({})).await;
    let epoch = opened["scene"]["epoch"].clone();
    c.offer_manager = true;
    c.stream = Some(vec![
        json!("MessageStart"),
        json!({"ReasoningDelta":"不可见"}),
        json!({"TextDelta":"demo 已清点 55 张图片，测试也已通过。"}),
        json!({"MessageEnd":{"stop_reason":"end_turn"}}),
    ]);
    for (id, text) in [
        ("1", "图片共 55 张"),
        ("1", "图片共 55 张"),
        ("2", "测试通过"),
    ] {
        deliver_report(&mut c, id, text).await;
    }
    let reports = timeout(Duration::from_secs(10), async {
        loop {
            sleep(Duration::from_millis(50)).await;
            let page = c.call("chat_reports", json!({"epoch":epoch})).await;
            if page["briefings"][0].is_object() {
                break page;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(c.calls.len(), 1);
    let req = &c.calls[0];
    assert_eq!(req["model"], "key:b");
    assert_eq!(req["tools"], json!([]));
    let input = req["messages"].to_string();
    assert!(input.contains("55 张") && input.contains("测试通过") && input.contains("demo"));
    assert!(
        !input.contains("secret-path") && !input.contains("旧回报") && !input.contains("target")
    );
    let reply = &reports["briefings"][0];
    assert_eq!(
        reply["reports"],
        json!([reports["items"][1]["id"], reports["items"][0]["id"]])
    );
    assert_eq!(reply["text"], "demo 已清点 55 张图片，测试也已通过。");
    let state = c.call("chat_attention", json!({})).await;
    assert_eq!(state["unread"], 3);
    assert!(!state.to_string().contains("55 张"));
    assert_eq!(state["briefing_id"], reply["id"]);
    c.close().await;
    let mut c = project_client(dir.path()).await;
    let view = c.call("chat_open", json!({})).await;
    assert_eq!(view["history"][3]["role"], "briefing");
    assert_eq!(view["history"][3]["reports"], reply["reports"]);
    assert_eq!(view["history"][3]["id"], reply["id"]);
    assert_eq!(view["history"].as_array().unwrap().len(), 4);
    assert_eq!(view["turn"], 0);
    assert!(c.calls.is_empty());
    c.close().await;
}
#[tokio::test]
async fn model_can_read_result_for_natural_followup_without_manager() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = project_client(dir.path()).await;
    deliver_report(&mut c, "img", "子目录共 55 张图片").await;
    c.stream = Some(vec![
        json!("MessageStart"),
        json!({"ToolCallMetadata":{"key":1,"id":"read","name":"inbox__recent"}}),
        json!({"ToolArgumentsSnapshot":{"key":1,"arguments":"{}"}}),
        json!({"ToolCallFinished":{"key":1}}),
        json!({"MessageEnd":{"stop_reason":"tool_use"}}),
    ]);
    let turn = c
        .call(
            "chat_send",
            json!({"text":"你刚才提到的那个数字包括子文件夹吗？","model":"key:a","effort":"low"}),
        )
        .await;
    let result = timeout(Duration::from_secs(10), finish(&mut c, turn))
        .await
        .unwrap();
    assert_eq!(result["tool_failed"], false);
    assert_eq!(c.calls.len(), 2);
    assert!(!c.calls[0].to_string().contains("55 张"));
    let second = c.calls[1]["messages"].to_string();
    assert!(
        second.contains("55 张图片") && second.contains("demo") && !second.contains("secret-path")
    );
    c.close().await;
}
#[tokio::test]
async fn briefing_does_not_start_for_meeting_or_changed_model() {
    let dir = tempfile::tempdir().unwrap();
    let mut c = project_client(dir.path()).await;
    c.call("chat_briefing", json!({"enabled":true,"model":"key:a"}))
        .await;
    c.catalog = json!([{"id":"key:a","name":"已改绑","is_default":true,"provider":"other","model_id":"different"}]);
    deliver_report(&mut c, "one", "不能发到新模型").await;
    for _ in 0..35 {
        sleep(Duration::from_millis(100)).await;
        c.call("chat_attention", json!({})).await;
    }
    assert!(c.calls.is_empty());
    let epoch = c.call("scene", json!({"action":"view"})).await["epoch"].clone();
    c.call("scene", json!({"action":"meeting","epoch":epoch}))
        .await;
    c.catalog = json!([{"id":"key:a","name":"测试","is_default":true}]);
    deliver_report(&mut c, "two", "会议期间的私人消息").await;
    for _ in 0..25 {
        sleep(Duration::from_millis(100)).await;
        c.call("chat_attention", json!({})).await;
    }
    assert!(c.calls.is_empty());
    c.close().await;
}
