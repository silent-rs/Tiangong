use async_trait::async_trait;
use futures_util::{StreamExt, stream};
use serde_json::Value;

use crate::error::LlmError;
use crate::model::ProviderModelInfo;
use crate::provider::{LlmProvider, ModelCatalog, ProviderCapabilities};
use crate::providers::openai::mapping::{build_developer_request, parse_complete_response};
use crate::providers::openai::{ResponsesStreamResponse, map_responses_stream};
use crate::request::ProviderRequest;
use crate::stream::{ProviderStream, ProviderStreamEvent};

use super::client::ChatGptClient;
use super::config::ChatGptConfig;
use super::error::map_siwc_stream_error_message;

/// OpenAI Sign in with ChatGPT（SIWC）Responses API 预览阶段明确不支持的顶层字段。
const SIWC_UNSUPPORTED_FIELDS: &[&str] = &[
    "background",
    "conversation",
    "max_output_tokens",
    "max_tool_calls",
    "metadata",
    "moderation",
    "multi_agent",
    "previous_response_id",
    "prompt",
    "prompt_cache_retention",
    "safety_identifier",
    "temperature",
    "top_logprobs",
    "top_p",
    "truncation",
    "user",
];

/// ChatGPT 官方 OAuth（SIWC）provider：走标准 HTTP SSE `POST /v1/responses`，鉴权来自 OAuth 登录态。
#[derive(Clone)]
pub struct ChatGptProvider {
    client: ChatGptClient,
}

impl ChatGptProvider {
    pub fn new(config: ChatGptConfig) -> Self {
        Self {
            client: ChatGptClient::new(config),
        }
    }
}

fn build_siwc_request(req: &ProviderRequest) -> anyhow::Result<Value> {
    let mut payload = build_developer_request(req)?;
    adapt_payload(&mut payload);
    Ok(payload)
}

/// 按 OpenAI SIWC 规范改写 Responses 请求体：
/// - 强制 `store=false`、`stream=true`；
/// - 剔除 SIWC 预览阶段不支持的顶层参数；
/// - 函数工具统一 `strict=false`，兼容不满足结构化输出约束的动态 schema；
/// - 防御性保证 `input[]` 不含 `role="system"` 项。
fn adapt_payload(payload: &mut Value) {
    let Some(object) = payload.as_object_mut() else {
        return;
    };
    for key in SIWC_UNSUPPORTED_FIELDS {
        object.remove(*key);
    }
    object.insert("store".to_string(), Value::Bool(false));
    object.insert("stream".to_string(), Value::Bool(true));

    if let Some(items) = object.get_mut("input").and_then(Value::as_array_mut) {
        for item in items {
            if item.get("role").and_then(Value::as_str) == Some("system")
                && let Some(item_obj) = item.as_object_mut()
            {
                item_obj.insert("role".to_string(), Value::String("developer".to_string()));
            }
        }
    }

    if let Some(tools) = object.get_mut("tools").and_then(Value::as_array_mut) {
        for tool in tools {
            if tool.get("type").and_then(Value::as_str) == Some("function")
                && let Some(tool) = tool.as_object_mut()
            {
                tool.insert("strict".to_string(), Value::Bool(false));
            }
        }
    }
}

#[async_trait]
impl LlmProvider for ChatGptProvider {
    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            streaming: true,
            tool_calling: true,
            system_prompt: true,
            list_models: true,
        }
    }

    async fn stream(&self, req: ProviderRequest) -> Result<ProviderStream, LlmError> {
        let model = req.model.clone();
        let payload =
            build_siwc_request(&req).map_err(|err| LlmError::InvalidRequest(err.to_string()))?;
        match self.client.stream(&model, payload).await? {
            ResponsesStreamResponse::Complete(value) => {
                let response =
                    parse_complete_response(&value).map_err(|err| LlmError::Provider {
                        provider: "chatgpt",
                        message: err.to_string(),
                    })?;
                Ok(Box::pin(stream::iter(
                    crate::stream::complete_response_events(response),
                )))
            }
            ResponsesStreamResponse::Sse(sse) => {
                Ok(Box::pin(map_responses_stream(sse).map(|item| match item {
                    Ok(ProviderStreamEvent::Error(message)) => {
                        if let Some(siwc_err) = map_siwc_stream_error_message(&message) {
                            Err(siwc_err)
                        } else {
                            Ok(ProviderStreamEvent::Error(message))
                        }
                    }
                    other => other,
                })))
            }
        }
    }
}

#[async_trait]
impl ModelCatalog for ChatGptProvider {
    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, LlmError> {
        self.client.list_models().await
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "真实 SIWC 额度；仅手动运行"]
    async fn live_siwc_append_only_cache() {
        use crate::message::{ChatMessage, MessageContent, MessageRole};
        use crate::tool::{ToolChoice, ToolResult, ToolResultContent, ToolSpec};
        assert_eq!(std::env::var("TIANGONG_LIVE_SIWC").as_deref(), Ok("1"));
        let mut cfg = ChatGptConfig::new("");
        cfg.max_retries = 0;
        let provider = ChatGptProvider::new(cfg);
        let mut req = sample_request();
        req.model = "gpt-6.3-astra".into();
        req.session_id = Some(scru128::new().to_string());
        req.system = Some(format!(
            "Call sample_color once per question. After the result reply only OK. Reference:\n{}",
            "blue green red amber white black.\n".repeat(1450)
        ));
        req.tools = vec![ToolSpec {
            name: "sample_color".into(),
            description: "Get a sample color".into(),
            input_schema: serde_json::json!({"type":"object","properties":{}}),
        }];
        req.tool_choice = Some(ToolChoice::Auto);
        req.messages.clear();
        for turn in 1..=2 {
            req.messages.push(ChatMessage::text(
                MessageRole::User,
                format!("Call sample_color for sample {turn}."),
            ));
            for step in 1..=2 {
                let Ok(stream) = provider.stream(req.clone()).await else {
                    panic!("SIWC request failed")
                };
                let out = crate::collect::collect_response(stream).await;
                assert!(out.error.is_none());
                let u = out.response.usage.unwrap();
                println!(
                    "turn={turn} step={step} input={} hit={:?} output={}",
                    u.prompt_tokens, u.prompt_cache_hit_tokens, u.completion_tokens
                );
                let answer = out.response.assistant_message;
                let calls: Vec<_> = answer
                    .content
                    .iter()
                    .filter_map(|c| {
                        if let MessageContent::ToolCall(call) = c {
                            Some(call.id.clone())
                        } else {
                            None
                        }
                    })
                    .collect();
                req.messages.push(answer);
                assert_eq!(calls.len(), usize::from(step == 1));
                for id in calls {
                    req.messages.push(ChatMessage::new(
                        MessageRole::Tool,
                        vec![MessageContent::ToolResult(ToolResult {
                            tool_call_id: id,
                            content: ToolResultContent::Text("blue".into()),
                            is_error: false,
                        })],
                    ));
                }
                tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            }
        }
    }

    #[test]
    fn developer_prefix_is_stable_across_turns() {
        use crate::message::{ChatMessage, MessageRole};
        let mut req = sample_request();
        req.model = "gpt-6.3-astra".into();
        req.session_id = Some("session".into());
        let first = build_siwc_request(&req).unwrap();
        assert!(first.get("instructions").is_none());
        assert_eq!(
            first["input"][0],
            serde_json::json!({"type":"message", "role":"developer", "content":"系统指令"})
        );
        assert_eq!(first["input"][1]["role"], "user");
        req.messages
            .push(ChatMessage::text(MessageRole::Assistant, "OK"));
        req.messages
            .push(ChatMessage::text(MessageRole::User, "继续"));
        req.messages
            .push(ChatMessage::text(MessageRole::System, "本轮指令"));
        let next = build_siwc_request(&req).unwrap();
        assert!(next.get("instructions").is_none());
        assert_eq!(next["input"][4]["role"], "developer");
        assert_eq!(next["input"][4]["content"], "本轮指令");
        assert_eq!(next["prompt_cache_key"], "session");
        assert_eq!(next["input"].as_array().unwrap().len(), 5);
        assert_eq!(
            first["input"].as_array().unwrap(),
            &next["input"].as_array().unwrap()[..2]
        );
    }

    #[test]
    fn developer_prefix_for_all_models_and_empty_prompt() {
        for model in ["gpt-5.4", "gpt-6.1-sol", "gpt-6.3-astra", "custom"] {
            let mut req = sample_request();
            req.model = model.into();
            let body = build_siwc_request(&req).unwrap();
            assert!(body.get("instructions").is_none());
            assert_eq!(body["input"][0]["role"], "developer");
            req.system = Some("  ".into());
            let body = build_siwc_request(&req).unwrap();
            assert!(body.get("instructions").is_none());
            assert_eq!(body["input"][0]["role"], "user");
        }
    }

    #[test]
    fn adapt_payload_strips_siwc_unsupported_fields_and_relaxes_tools() {
        let mut payload = serde_json::json!({
            "model": "gpt-5.5",
            "input": [
                { "type": "message", "role": "system", "content": "extra" },
                { "type": "message", "role": "user", "content": "你好" }
            ],
            "max_output_tokens": 100,
            "temperature": 0.2,
            "top_p": 0.9,
            "background": false,
            "previous_response_id": "resp_1",
            "metadata": { "k": "v" },
            "safety_identifier": "u1",
            "prompt_cache_key": "s1",
            "tools": [{ "type": "function", "name": "t", "parameters": {} }]
        });
        adapt_payload(&mut payload);
        assert_eq!(
            payload,
            serde_json::json!({
                "model": "gpt-5.5",
                    "input": [
                    { "type": "message", "role": "developer", "content": "extra" },
                    { "type": "message", "role": "user", "content": "你好" }
                ],
                "prompt_cache_key": "s1",
                "store": false,
                "stream": true,
                "tools": [{ "type": "function", "name": "t", "parameters": {}, "strict": false }]
            })
        );
    }

    static TEST_ENV_LOCK: std::sync::LazyLock<tokio::sync::Mutex<()>> =
        std::sync::LazyLock::new(|| tokio::sync::Mutex::new(()));

    struct TempSiwcAuth {
        root: std::path::PathBuf,
        prev_storage_root: Option<std::ffi::OsString>,
    }

    impl TempSiwcAuth {
        fn setup() -> Self {
            let root = std::env::temp_dir().join(format!("tg-siwc-provider-{}", scru128::new()));
            let auth_dir = root.join("auth");
            std::fs::create_dir_all(&auth_dir).unwrap();
            let future_exp = super::super::auth::now_unix() + 3600;
            let store_json = serde_json::json!({
                "ext_agent_host_id": "urn:uuid:11111111-1111-4111-8111-111111111111",
                "client_id": "oaiapp_test",
                "credentials": {
                    "access_token": "siwc-access-token",
                    "refresh_token": "siwc-refresh-token",
                    "expires_at": future_exp,
                    "plan_usage_enabled": true
                }
            });
            std::fs::write(
                auth_dir.join("chatgpt.json"),
                serde_json::to_vec(&store_json).unwrap(),
            )
            .unwrap();
            let prev_storage_root = std::env::var_os("TIANGONG_STORAGE_ROOT");
            // SAFETY: 调用方已持有 TEST_ENV_LOCK，避免同进程并发读写环境变量。
            unsafe { std::env::set_var("TIANGONG_STORAGE_ROOT", &root) };
            Self {
                root,
                prev_storage_root,
            }
        }
    }

    impl Drop for TempSiwcAuth {
        fn drop(&mut self) {
            // SAFETY: 调用方持有 TEST_ENV_LOCK。
            unsafe {
                match &self.prev_storage_root {
                    Some(prev) => std::env::set_var("TIANGONG_STORAGE_ROOT", prev),
                    None => std::env::remove_var("TIANGONG_STORAGE_ROOT"),
                }
            }
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    fn sample_request() -> ProviderRequest {
        ProviderRequest {
            session_id: None,
            model: "gpt-5.4".to_string(),
            system: Some("系统指令".to_string()),
            messages: vec![crate::message::ChatMessage::text(
                crate::message::MessageRole::User,
                "你好",
            )],
            tools: Vec::new(),
            tool_choice: None,
            max_tokens: 1024,
            temperature: Some(0.5),
            top_p: Some(0.9),
            stop_sequences: Vec::new(),
            metadata: None,
            reasoning_effort: crate::request::ReasoningEffort::None,
        }
    }

    #[tokio::test]
    async fn streams_via_http_sse_and_lists_models_without_codex_headers() {
        use wiremock::matchers::{body_json, header, header_exists, method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let _lock = TEST_ENV_LOCK.lock().await;
        let _auth = TempSiwcAuth::setup();

        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/responses"))
            .and(header("authorization", "Bearer siwc-access-token"))
            .and(header("session-id", "session-a"))
            .and(header("thread-id", "session-a"))
            .and(header("x-client-request-id", "session-a"))
            .and(body_json(serde_json::json!({
                "model": "gpt-5.4",
                "prompt_cache_key": "session-a",
                "input": [{"type":"message", "role":"developer", "content":"系统指令"}, { "type": "message", "role": "user", "content": "你好" }],
                "store": false,
                "stream": true
            })))
            .respond_with(ResponseTemplate::new(200).set_body_raw(
                concat!(
                    "data: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\"}}\n\n",
                    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"世界\"}\n\n",
                    "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\",\"output\":[]}}\n\n",
                ),
                "text/event-stream",
            ))
            .expect(1)
            .mount(&server)
            .await;

        // 禁止出现旧仿 Codex 专属请求头
        Mock::given(header_exists("ChatGPT-Account-Id"))
            .respond_with(ResponseTemplate::new(400))
            .expect(0)
            .mount(&server)
            .await;
        Mock::given(header_exists("originator"))
            .respond_with(ResponseTemplate::new(400))
            .expect(0)
            .mount(&server)
            .await;

        Mock::given(method("GET"))
            .and(path("/models"))
            .and(header("authorization", "Bearer siwc-access-token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "models": [
                    { "slug": "gpt-5.4", "display_name": "GPT-5.4", "visibility": "list", "context_window": 400000 },
                    { "slug": "gpt-hidden", "visibility": "hide" }
                ]
            })))
            .expect(1)
            .mount(&server)
            .await;

        let mut config = ChatGptConfig::new(server.uri());
        config.timeout = std::time::Duration::from_secs(5);
        config.max_retries = 0;
        let provider = ChatGptProvider::new(config);

        let models = provider.list_models().await.unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].id, "gpt-5.4");
        assert_eq!(models[0].context_window, Some(400_000));

        let mut req = sample_request();
        req.session_id = Some(" session-a ".into());
        let mut stream = provider.stream(req).await.unwrap();
        let mut collected = String::new();
        while let Some(item) = stream.next().await {
            if let crate::stream::ProviderStreamEvent::TextDelta(delta) = item.unwrap() {
                collected.push_str(&delta);
            }
        }
        assert_eq!(collected, "世界");
        server.verify().await;
    }

    #[tokio::test]
    async fn siwc_usage_limit_exceeded_stops_immediately_without_retries() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let _lock = TEST_ENV_LOCK.lock().await;
        let _auth = TempSiwcAuth::setup();

        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/responses"))
            .respond_with(ResponseTemplate::new(429).set_body_json(serde_json::json!({
                "error": {
                    "code": "subscription_sharing_usage_limit_exceeded",
                    "message": "Subscription sharing limit exceeded"
                }
            })))
            .expect(1)
            .mount(&server)
            .await;

        let mut config = ChatGptConfig::new(server.uri());
        config.timeout = std::time::Duration::from_secs(5);
        // 即使配置了允许重试，SIWC 额度上限也必须立刻停止，仅发送 1 次请求。
        config.max_retries = 2;
        let provider = ChatGptProvider::new(config);

        let err = match provider.stream(sample_request()).await {
            Ok(_) => panic!("429 额度上限应返回错误"),
            Err(err) => err,
        };
        assert!(!err.is_retryable());
        let text = err.to_string();
        assert!(
            text.contains(super::super::auth::CHATGPT_USAGE_SETTINGS_URL),
            "{text}"
        );
        assert!(
            text.contains("subscription_sharing_usage_limit_exceeded"),
            "{text}"
        );
        server.verify().await;
    }

    #[tokio::test]
    async fn siwc_usage_unavailable_retries_and_recovers() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let _lock = TEST_ENV_LOCK.lock().await;
        let _auth = TempSiwcAuth::setup();

        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/responses"))
            .respond_with(ResponseTemplate::new(503).set_body_json(serde_json::json!({
                "error": {
                    "code": "subscription_sharing_usage_unavailable",
                    "message": "Usage service temporarily unavailable"
                }
            })))
            .up_to_n_times(1)
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/responses"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(
                concat!(
                    "data: {\"type\":\"response.output_text.delta\",\"delta\":\"恢复\"}\n\n",
                    "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"resp_2\",\"status\":\"completed\",\"output\":[]}}\n\n",
                ),
                "text/event-stream",
            ))
            .expect(1)
            .mount(&server)
            .await;

        let mut config = ChatGptConfig::new(server.uri());
        config.timeout = std::time::Duration::from_secs(5);
        config.max_retries = 1;
        let provider = ChatGptProvider::new(config);

        let mut stream = provider.stream(sample_request()).await.unwrap();
        let mut collected = String::new();
        while let Some(item) = stream.next().await {
            if let ProviderStreamEvent::TextDelta(delta) = item.unwrap() {
                collected.push_str(&delta);
            }
        }
        assert_eq!(collected, "恢复");
        server.verify().await;
    }

    #[tokio::test]
    async fn siwc_in_stream_and_models_errors_are_structured() {
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let _lock = TEST_ENV_LOCK.lock().await;
        let _auth = TempSiwcAuth::setup();

        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(path("/models"))
            .respond_with(ResponseTemplate::new(403).set_body_json(serde_json::json!({
                "error": {
                    "code": "subscription_sharing_user_not_eligible",
                    "message": "Not eligible"
                }
            })))
            .expect(1)
            .mount(&server)
            .await;
        Mock::given(method("POST"))
            .and(path("/responses"))
            .respond_with(ResponseTemplate::new(200).set_body_raw(
                "data: {\"type\":\"response.failed\",\"response\":{\"error\":{\"code\":\"subscription_sharing_usage_limit_exceeded\",\"message\":\"Cap hit\"}}}\n\n",
                "text/event-stream",
            ))
            .expect(1)
            .mount(&server)
            .await;

        let mut config = ChatGptConfig::new(server.uri());
        config.timeout = std::time::Duration::from_secs(5);
        config.max_retries = 0;
        let provider = ChatGptProvider::new(config);

        let models_err = provider.list_models().await.unwrap_err();
        assert!(matches!(models_err, LlmError::Authentication(_)));
        assert!(
            models_err
                .to_string()
                .contains(super::super::auth::CHATGPT_USAGE_SETTINGS_URL)
        );

        let mut stream = provider.stream(sample_request()).await.unwrap();
        let first = stream.next().await.unwrap();
        let stream_err = first.unwrap_err();
        assert!(!stream_err.is_retryable());
        assert!(matches!(stream_err, LlmError::Provider { .. }));
        assert!(
            stream_err
                .to_string()
                .contains(super::super::auth::CHATGPT_USAGE_SETTINGS_URL)
        );
        server.verify().await;
    }
}
