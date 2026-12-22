//! 插件共享的无会话推理服务。权限与连接身份来自注册表，不信任请求载荷。
use anyhow::{Context, Result, bail, ensure};
use futures_util::StreamExt;
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};
use tiangong_llm::{
    ModelEndpoint, ModelsConfig, ProviderStreamEvent as Event, RoutingSlot,
    provider_client::single_attempt_provider, request::ProviderRequest,
};
use tokio::sync::{mpsc, watch};

const MAX_CALLS: usize = 3;
const IDLE: Duration = Duration::from_secs(30);
const DEADLINE: Duration = Duration::from_secs(300);
const MAX_BYTES: usize = 4 * 1024 * 1024;
static RUNTIME: LazyLock<tokio::runtime::Runtime> = LazyLock::new(|| {
    tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .thread_name("plugin-model")
        .enable_all()
        .build()
        .expect("创建模型服务 runtime")
});
static STATE: LazyLock<Mutex<State>> = LazyLock::new(Default::default);
#[derive(Default)]
struct State {
    clients: HashMap<String, Client>,
}
#[derive(Default)]
struct Client {
    jobs: HashMap<String, Job>,
    usage: u64,
}
struct Job {
    source: String,
    last_poll: Instant,
    rx: mpsc::Receiver<Output>,
    _stop: watch::Sender<()>,
}
enum Output {
    Event(Event),
    End(Option<&'static str>),
}
#[derive(PartialEq, Eq)]
struct Identity {
    id: String,
    version: String,
    generation: u64,
    root: PathBuf,
}
fn identity(id: &str, permission: &str) -> Result<Identity> {
    let table = super::loaded_plugins()
        .lock()
        .map_err(|_| anyhow::anyhow!("注册表不可用"))?;
    let p = table
        .get(id)
        .filter(|p| p.enabled && p.load_error.is_none())
        .context("插件未启用")?;
    ensure!(
        p.manifest.has_permission(permission),
        "插件未声明 {permission}"
    );
    Ok(Identity {
        id: id.into(),
        version: p.manifest.version.clone(),
        generation: p.generation,
        root: super::storage_root_of(&p.directory).context("插件未安装")?,
    })
}
/// 停用或换代时丢弃输出并关闭所有任务的取消通道。
pub fn revoke(id: &str) {
    STATE.lock().unwrap().clients.remove(id);
}
pub(crate) fn disconnect(id: &str, source: &str) {
    if let Some(c) = STATE.lock().unwrap().clients.get_mut(id) {
        c.jobs.retain(|_, j| j.source != source);
    }
}
/// 当前启用周期内供应商上报的 token 合计；未上报的用量不估算。
pub fn reported_tokens(id: &str) -> u64 {
    STATE.lock().unwrap().clients.get(id).map_or(0, |c| c.usage)
}

// 显式注册表引用与内联默认路由不共享命名空间。外部 id 是不透明的。
fn catalog(config: &ModelsConfig) -> Vec<Value> {
    let default = config.routing.get(&RoutingSlot::Chat);
    let mut entries = config.models.iter().collect::<Vec<_>>();
    // 与普通对话相同：先按供应商，再按注册表 key；展示名可能跨组重复。
    entries.sort_by_key(|(key, entry)| (&entry.provider, *key));
    let mut rows = Vec::new();
    let mut routed = false;
    for (key, entry) in entries {
        if key.trim().is_empty() || !usable(config, entry) {
            continue;
        }
        let is_default = !routed && default == Some(entry);
        routed |= is_default;
        rows.push(item(config, format!("key:{key}"), key, entry, is_default));
    }
    if !routed
        && let Some(entry) = default
        && usable(config, entry)
    {
        rows.insert(0, item(config, "default".into(), &entry.model, entry, true));
    }
    rows
}
fn usable(config: &ModelsConfig, entry: &tiangong_llm::ModelEntry) -> bool {
    !entry.model.trim().is_empty()
        && config.providers.get(&entry.provider).is_some_and(|p| {
            !p.base_url.trim().is_empty()
                && (p.protocol.uses_oauth()
                    || !ModelsConfig::resolve_api_key(&p.api_key).trim().is_empty())
        })
}
fn item(
    config: &ModelsConfig,
    id: String,
    name: &str,
    entry: &tiangong_llm::ModelEntry,
    is_default: bool,
) -> Value {
    json!({
        "id": id, "name": name, "provider": entry.provider, "label": entry.model, "model_id": entry.model,
        "is_default": is_default,
        "uses_oauth": config.providers.get(&entry.provider).is_some_and(|p| p.protocol.uses_oauth()),
        // 已发布的 Sidecar SDK 反序列化时要求此字段；不参与模型选择。
        "capabilities": ["chat"],
        "context_window": entry.context_window,
    })
}
// 兼容旧插件的图片路由：对话模型均可接收图片，保留 Chat、Lite、注册名的优先级。
fn vision(config: &ModelsConfig) -> Result<&tiangong_llm::ModelEntry> {
    [RoutingSlot::Chat, RoutingSlot::Lite]
        .iter()
        .filter_map(|slot| config.routing.get(slot))
        .find(|e| usable(config, e))
        .or_else(|| {
            config
                .models
                .iter()
                .filter(|(key, e)| !key.trim().is_empty() && usable(config, e))
                .min_by_key(|(key, _)| *key)
                .map(|(_, e)| e)
        })
        .context("没有可用的对话模型，请先在模型设置中配置模型")
}
fn resolve(
    mut config: ModelsConfig,
    model: &str,
) -> Result<(tiangong_llm::ModelSelection, ModelEndpoint)> {
    let reference = match model {
        "route:multimodal" => {
            // 仅修改本次读取的临时配置，沿用 resolve_chat 的端点和凭据校验。
            let entry = vision(&config)?.clone();
            config.routing.insert(RoutingSlot::Chat, entry);
            None
        }
        "" | "default" => None,
        _ => Some(
            model
                .strip_prefix("key:")
                .filter(|s| !s.trim().is_empty())
                .context("无效模型引用")?,
        ),
    };
    config
        .resolve_chat(reference)
        .map_err(|_| anyhow::anyhow!("模型不可用，请重新选择"))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Invocation {
    id: String,
    request: ProviderRequest,
    #[serde(default)]
    expected: Option<tiangong_llm::ModelKey>,
}
fn job_id(payload: &Value) -> Result<&str> {
    payload["id"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && s.len() <= 96
                && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-')
        })
        .context("请求编号无效")
}

pub(crate) fn call(plugin: &str, source: &str, method: &str, payload: Value) -> Result<Value> {
    let permission = match method {
        "model.list" => "model.list",
        "model.invoke" | "model.next" | "model.cancel" => "model.invoke",
        _ => bail!("不支持的模型方法"),
    };
    let who = identity(plugin, permission)?;
    let config = || tiangong_config::io::load_models_config_at(&who.root);
    match method {
        "model.list" => {
            let cfg = config();
            match payload.get("capability").and_then(Value::as_str) {
                Some("multimodal") => {
                    let entry = vision(&cfg)?;
                    Ok(json!([item(
                        &cfg,
                        "route:multimodal".into(),
                        cfg.registered_name(entry).unwrap_or(&entry.model),
                        entry,
                        true
                    )]))
                }
                _ => Ok(Value::Array(catalog(&cfg))),
            }
        }
        "model.invoke" => {
            job_id(&payload)?;
            ensure!(payload.to_string().len() <= MAX_BYTES, "模型请求过大");
            let invocation: Invocation =
                serde_json::from_value(payload).map_err(|_| anyhow::anyhow!("模型请求格式错误"))?;
            let req = &invocation.request;
            ensure!(
                !req.messages.is_empty()
                    && (1..=131072).contains(&req.max_tokens)
                    && req.metadata.is_none(),
                "模型请求参数无效"
            );
            let endpoint = resolve(config(), &req.model)?;
            ensure!(
                invocation
                    .expected
                    .as_ref()
                    .is_none_or(|key| key == &endpoint.0.key),
                "模型引用已变更，请重新选择"
            );
            start(who, source, invocation, endpoint)?;
            Ok(json!({"accepted":true}))
        }
        _ => poll(plugin, source, job_id(&payload)?, method == "model.cancel"),
    }
}
fn poll(plugin: &str, source: &str, id: &str, cancel: bool) -> Result<Value> {
    let mut state = STATE.lock().unwrap();
    let jobs = &mut state
        .clients
        .get_mut(plugin)
        .context("模型请求不存在")?
        .jobs;
    let job = jobs
        .get_mut(id)
        .filter(|j| j.source == source)
        .context("模型请求不存在")?;
    if cancel || job.last_poll.elapsed() > IDLE {
        jobs.remove(id);
        ensure!(cancel, "模型请求已过期");
        return Ok(json!({"cancelled":true}));
    }
    job.last_poll = Instant::now();
    let mut events = Vec::new();
    let mut done = false;
    let mut error = None;
    for _ in 0..64 {
        match job.rx.try_recv() {
            Ok(Output::Event(e)) => events.push(e),
            Ok(Output::End(e)) => {
                done = true;
                error = e;
                break;
            }
            Err(mpsc::error::TryRecvError::Empty) => break,
            Err(_) => {
                done = true;
                error = Some("模型调用中断");
                break;
            }
        }
    }
    if done {
        jobs.remove(id);
    }
    Ok(json!({"events":events,"done":done,"error":error,"retryable":error==Some(TEMPORARY)}))
}
fn start(
    who: Identity,
    source: &str,
    invocation: Invocation,
    endpoint: (tiangong_llm::ModelSelection, ModelEndpoint),
) -> Result<()> {
    let Invocation { id, request, .. } = invocation;
    let (tx, rx) = mpsc::channel(128);
    let (stop, mut cancel) = watch::channel(());
    {
        let mut state = STATE.lock().unwrap();
        let c = state.clients.entry(who.id.clone()).or_default();
        c.jobs.retain(|_, j| j.last_poll.elapsed() <= IDLE);
        ensure!(
            c.jobs.len() < MAX_CALLS && !c.jobs.contains_key(&id),
            "模型调用并发已满或请求编号重复"
        );
        c.jobs.insert(
            id.clone(),
            Job {
                source: source.into(),
                rx,
                last_poll: Instant::now(),
                _stop: stop,
            },
        );
    }
    // 任务完成后若调用方消失，也必须回收尚未消费的事件；旧计时器不能清除复用编号的新任务。
    let owner = who.id.clone();
    let mut expiry = cancel.clone();
    RUNTIME.spawn(async move {
        loop {
            tokio::select! {
                biased;
                _ = expiry.changed() => return,
                _ = tokio::time::sleep(Duration::from_secs(2)) => {}
            }
            let mut state = STATE.lock().unwrap();
            let Some(client) = state.clients.get_mut(&owner) else {
                return;
            };
            if expiry.has_changed().is_err() {
                return;
            }
            if let Some(job) = client.jobs.get(&id)
                && job.last_poll.elapsed() > IDLE
            {
                client.jobs.remove(&id);
                return;
            }
        }
    });
    RUNTIME.spawn(async move {
        let run = async {
            // 排队期间可能发生换代、停用或路由更新。发送前再次检查，不向旧端点发送数据。
            let root = who.root.clone();
            let config = tokio::task::spawn_blocking(move || {
                tiangong_config::io::load_models_config_at(&root)
            })
            .await
            .map_err(|_| "模型配置读取失败")?;
            let latest = resolve(config, &request.model).map_err(|_| "模型配置已失效")?;
            let current =
                identity(&who.id, "model.invoke").map_err(|_| "插件已停用或无模型调用权限")?;
            if current != who || latest != endpoint || tx.is_closed() {
                return Err("插件状态或模型配置已变更");
            }
            infer(&who.id, request, latest.1, &tx).await
        };
        let error = tokio::select! {
            biased;
            _ = cancel.changed() => return,
            _ = tokio::time::sleep(DEADLINE) => Some("模型请求超时"),
            result = run => result.err(),
        };
        let _ = tokio::time::timeout(Duration::from_secs(5), tx.send(Output::End(error))).await;
    });
    Ok(())
}
async fn infer(
    plugin: &str,
    mut request: ProviderRequest,
    endpoint: ModelEndpoint,
    tx: &mpsc::Sender<Output>,
) -> Result<(), &'static str> {
    const FAILED: &str = "模型请求失败，请检查模型配置、登录状态或网络";
    use sha2::{Digest, Sha256};
    // 以插件身份隔离调用方缓存键，同一会话跨轮稳定，不挟带其他会话的身份。
    let key = request
        .session_id
        .take()
        .unwrap_or_else(|| scru128::new().to_string());
    let namespace = format!(
        "tg-{}",
        hex::encode(Sha256::digest(format!("{plugin}\0{key}")))[..40].to_owned()
    );
    request.session_id = Some(namespace.clone());
    request.model.clone_from(&endpoint.model);
    let provider = single_attempt_provider(&endpoint, &namespace).map_err(|_| FAILED)?;
    let mut stream = provider.stream(request).await.map_err(classify)?;
    let mut terminal = false;
    let mut reported = 0u64;
    let mut bytes = 0;
    while let Some(event) = stream.next().await {
        let event = event.map_err(classify)?;
        match &event {
            Event::Error(message) if overflow(message) => return Err(OVERFLOW),
            Event::Error(_) => return Err(FAILED),
            Event::MessageEnd { .. } => terminal = true,
            Event::Usage(u) => {
                let total = u
                    .total_tokens
                    .max(u.prompt_tokens.saturating_add(u.completion_tokens))
                    as u64;
                if let Some(c) = STATE.lock().unwrap().clients.get_mut(plugin) {
                    c.usage = c.usage.saturating_add(total.saturating_sub(reported));
                }
                reported = reported.max(total);
            }
            _ => {}
        }
        bytes += serde_json::to_vec(&event).map_err(|_| FAILED)?.len();
        if bytes > MAX_BYTES {
            return Err("模型输出过大");
        }
        tx.send(Output::Event(event))
            .await
            .map_err(|_| "模型调用已取消")?;
    }
    if !terminal {
        return Err("模型响应不完整");
    }
    Ok(())
}

// 不转发可能含上游正文、URL 或凭据的错误，保留调用方的重试判断。
const TEMPORARY: &str = "上游暂时不可用";
fn overflow(message: &str) -> bool {
    let message = message.to_ascii_lowercase();
    [
        "context_length_exceeded",
        "context_window_exceeded",
        "maximum context length",
        "prompt is too long",
    ]
    .iter()
    .any(|code| message.contains(code))
}
const OVERFLOW: &str = "context_length_exceeded";
fn classify(e: tiangong_llm::error::LlmError) -> &'static str {
    if overflow(&e.to_string()) {
        return OVERFLOW;
    }
    if e.is_retryable() {
        TEMPORARY
    } else {
        "模型调用失败，请检查配置或登录状态"
    }
}

#[cfg(test)]
mod tests {
    use super::super::{LoadedPlugin, loaded_plugins};
    use super::*;
    use tiangong_llm::ProviderProtocol;
    use wiremock::{Mock, MockServer, ResponseTemplate, matchers::method};

    #[test]
    fn overflow_signal_reaches_core_without_upstream_details() {
        use tiangong_llm::error::LlmError;
        for text in [
            "context_length_exceeded",
            "context_window_exceeded",
            "Maximum context length",
            "prompt is too long",
        ] {
            let upstream = format!("private body {text} mock-private");
            assert_eq!(
                classify(LlmError::InvalidRequest(upstream.clone())),
                OVERFLOW
            );
            assert_eq!(classify(LlmError::Stream(upstream)), OVERFLOW);
        }
        assert_ne!(
            classify(LlmError::Authentication("mock-private".into())),
            OVERFLOW
        );
        assert_eq!(classify(LlmError::Timeout(10)), TEMPORARY);
    }

    #[test]
    fn catalog_groups_by_provider_then_key_without_merging_duplicate_labels() {
        let mut cfg = ModelsConfig::default();
        for provider in ["B", "A"] {
            cfg.upsert_provider(
                provider,
                "https://example.invalid",
                "mock",
                ProviderProtocol::OpenAi,
                1000,
            );
        }
        for (key, provider, label) in [
            ("a", "B", "same"),
            ("z", "A", "another"),
            ("m", "A", "same"),
        ] {
            cfg.upsert_model(key, provider, label);
        }
        cfg.set_route_by_name(RoutingSlot::Chat, "a").unwrap();
        let rows = catalog(&cfg);
        let fields = rows
            .iter()
            .map(|r| json!([r["provider"], r["id"], r["label"], r["is_default"]]))
            .collect::<Vec<_>>();
        assert_eq!(
            json!(fields),
            json!([
                ["A", "key:m", "same", false],
                ["A", "key:z", "another", false],
                ["B", "key:a", "same", true]
            ])
        );
    }

    #[test]
    fn vision_prioritizes_chat_then_lite_then_stable_name() {
        let mut cfg = ModelsConfig::default();
        cfg.upsert_provider(
            "p",
            "https://example.invalid",
            "fixture",
            ProviderProtocol::OpenAi,
            2000,
        );
        cfg.upsert_model("0-missing", "missing-provider", "unusable");
        assert!(vision(&cfg).is_err());
        for name in ["b", "c", "a"] {
            cfg.upsert_model(name, "p", name);
        }
        assert_eq!(
            resolve(cfg.clone(), "route:multimodal").unwrap().1.model,
            "a"
        );
        cfg.set_route_by_name(RoutingSlot::Lite, "b").unwrap();
        assert_eq!(vision(&cfg).unwrap().model, "b");
        cfg.set_route_by_name(RoutingSlot::Chat, "c").unwrap();
        assert_eq!(vision(&cfg).unwrap().model, "c");
    }

    fn request(id: &str, model: &str) -> Value {
        json!({"id":id,"request":{"model":model,"session_id":"primary","messages":[{"role":"user","content":[{"text":"Hello"}]}],"max_tokens":512,"reasoning_effort":"high","tools":[{"name":"example","description":"demo","input_schema":{"type":"object"}}]}})
    }
    async fn drain(id: &str, job: &str) -> Value {
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut events = Vec::new();
            loop {
                let mut b = call(id, "a", "model.next", json!({"id":job})).unwrap();
                events.extend(b["events"].as_array().unwrap().iter().cloned());
                if b["done"] == true {
                    b["events"] = json!(events);
                    return b;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap()
    }
    #[tokio::test]
    async fn scoped_single_attempt_and_revocation() {
        let root = tempfile::tempdir().unwrap();
        let server = MockServer::start().await;
        let id = format!("models-{}", scru128::new());
        let directory = root.path().join("plugins").join(&id);
        let manifest = serde_json::from_value(
            json!({"schema_version":2,"id":id,"version":"0.1.0","permissions":["model.list"]}),
        )
        .unwrap();
        loaded_plugins().lock().unwrap().insert(
            id.clone(),
            LoadedPlugin {
                directory,
                manifest,
                signed_release: None,
                generation: 1,
                plugin_instances: vec![],
                sidecar: None,
                verified_sidecar: None,
                prompt_sections: None,
                dynamic_tool_specs: None,
                load_error: None,
                runtime_error: None,
                enabled: true,
            },
        );
        let mut cfg = ModelsConfig::default();
        cfg.upsert_provider(
            "p",
            &server.uri(),
            "mock-secret",
            ProviderProtocol::OpenAiChatCompletions,
            2000,
        );
        cfg.providers
            .get_mut("p")
            .unwrap()
            .headers
            .insert("x-session".into(), "${session_id}".into());
        cfg.upsert_model("chat", "p", "upstream");
        cfg.upsert_provider(
            "q",
            &server.uri(),
            "mock-secret-q",
            ProviderProtocol::OpenAiChatCompletions,
            2000,
        );
        cfg.upsert_model("other", "q", "upstream");
        cfg.upsert_model("unusable", "missing-provider", "bare");
        cfg.set_route_by_name(RoutingSlot::Chat, "chat").unwrap();
        tiangong_config::io::save_models_config_at(root.path(), &cfg).unwrap();
        let list = crate::bridge_call(&id, "model.list", "{}").unwrap();
        assert!(
            !list.contains("mock-secret")
                && !list.contains(&server.uri())
                && !list.contains("x-session")
        );
        let list: Value = serde_json::from_str(&list).unwrap();
        assert_eq!(list.as_array().unwrap().len(), 2);
        assert_eq!(list[0]["is_default"], true);
        assert_eq!(list[0]["capabilities"], json!(["chat"]));
        assert!(call(&id, "a", "model.invoke", request("1", "key:chat")).is_err());
        loaded_plugins()
            .lock()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .manifest
            .permissions
            .push("model.invoke".into());
        let mut stale = request("stale", "key:chat");
        stale["expected"] = json!({"provider":"q", "model":"upstream"});
        assert!(call(&id, "a", "model.invoke", stale).is_err());
        for model in ["key:unusable", "key:deleted", "http://example.test"] {
            assert!(call(&id, "a", "model.invoke", request("1", model)).is_err());
        }
        assert!(server.received_requests().await.unwrap().is_empty());
        Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).insert_header("content-type","text/event-stream").set_body_string(concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":2,\"completion_tokens\":1,\"total_tokens\":3}}\n\n",
            "data: [DONE]\n\n"))).mount(&server).await;
        // 无 UI、无确认回调：连续请求和切换模型均只依赖启用状态与清单权限。
        for (job, model) in [("1", "key:chat"), ("2", "key:chat"), ("3", "key:other")] {
            call(&id, "a", "model.invoke", request(job, model)).unwrap();
            assert!(call(&id, "b", "model.cancel", json!({"id":job})).is_err());
            let output = drain(&id, job).await;
            assert!(output["error"].is_null(), "{output}");
            assert!(
                output["events"]
                    .as_array()
                    .unwrap()
                    .contains(&json!({"TextDelta":"Hi"}))
            );
        }
        assert_eq!(reported_tokens(&id), 9);
        let calls = server.received_requests().await.unwrap();
        assert_eq!(calls.len(), 3);
        assert_eq!(calls[2].body_json::<Value>().unwrap()["model"], "upstream");
        assert!(calls[0].headers["authorization"] == "Bearer mock-secret");
        assert!(calls[2].headers["authorization"] == "Bearer mock-secret-q");
        assert_eq!(calls[0].headers["x-session"], calls[1].headers["x-session"]);
        assert_ne!(calls[0].headers["x-session"], "primary");
        let body = calls[0].body_json::<Value>().unwrap();
        assert_eq!(body["model"], "upstream");
        assert_eq!(body["tools"][0]["function"]["name"], "example");
        server.reset().await;
        Mock::given(method("POST")).respond_with(ResponseTemplate::new(200).set_body_json(json!({
            "choices":[{"message":{"role":"assistant","content":"Hello"},"finish_reason":"stop"}],
            "private":"not forwarded"
        }))).mount(&server).await;
        call(&id, "a", "model.invoke", request("complete", "key:chat")).unwrap();
        let result = drain(&id, "complete").await;
        assert!(
            result["events"]
                .as_array()
                .unwrap()
                .contains(&json!({"TextDelta":"Hello"}))
        );
        assert!(!result.to_string().contains("not forwarded"));
        server.reset().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(503).set_body_string("mock-secret"))
            .mount(&server)
            .await;
        call(&id, "a", "model.invoke", request("4", "")).unwrap();
        let error = drain(&id, "4").await;
        assert!(error["error"].is_string() && !error.to_string().contains("mock-secret"));
        assert_eq!(
            server.received_requests().await.unwrap().len(),
            1,
            "宿主不得自行重试"
        );
        server.reset().await;
        Mock::given(method("POST"))
            .respond_with(ResponseTemplate::new(200).set_delay(Duration::from_secs(30)))
            .mount(&server)
            .await;
        for job in ["5", "6", "7"] {
            call(&id, "a", "model.invoke", request(job, "key:chat")).unwrap();
        }
        assert!(call(&id, "a", "model.invoke", request("8", "key:chat")).is_err());
        tokio::time::timeout(Duration::from_secs(3), async {
            while server.received_requests().await.unwrap().len() != 3 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        call(&id, "a", "model.cancel", json!({"id":"5"})).unwrap();
        assert!(call(&id, "a", "model.next", json!({"id":"5"})).is_err());
        disconnect(&id, "b");
        assert!(poll(&id, "a", "6", false).is_ok());
        disconnect(&id, "a");
        assert!(poll(&id, "a", "6", false).is_err());
        call(&id, "a", "model.invoke", request("9", "key:chat")).unwrap();
        loaded_plugins()
            .lock()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .enabled = false;
        crate::events::announce_plugin_change(
            crate::events::PluginChangeKind::Disabled,
            &id,
            Some(root.path()),
        );
        assert!(poll(&id, "a", "9", false).is_err());
        assert_eq!(reported_tokens(&id), 0);
        assert!(call(&id, "a", "model.list", json!({})).is_err());
        assert!(call(&id, "a", "model.invoke", request("10", "key:chat")).is_err());
        loaded_plugins()
            .lock()
            .unwrap()
            .get_mut(&id)
            .unwrap()
            .enabled = true;
        assert!(call(&id, "a", "model.next", json!({"id":"9"})).is_err());
        call(&id, "a", "model.invoke", request("11", "key:chat")).unwrap();
        call(&id, "a", "model.cancel", json!({"id":"11"})).unwrap();
        revoke(&id);
        loaded_plugins().lock().unwrap().remove(&id);
    }
}
