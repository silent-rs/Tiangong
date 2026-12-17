use reqwest::header::HeaderMap;
use serde_json::Value;

use crate::error::LlmError;
use crate::model::ProviderModelInfo;
use crate::providers::openai::ResponsesStreamResponse;
use crate::providers::openai::mapping::normalize_api_base;
use crate::providers::openai_chatcompletions::client::{
    StreamBody, build_http_client, resolve_stream_body, send_request,
};

use super::config::ChatGptConfig;
use super::error::{map_chatgpt_openai_error, map_siwc_http_error};

/// ChatGPT 官方 OAuth（SIWC）后端客户端：注入 OAuth Bearer 令牌，走标准 HTTP SSE Responses API。
#[derive(Clone)]
pub(super) struct ChatGptClient {
    http: Result<reqwest::Client, String>,
    config: ChatGptConfig,
}

impl ChatGptClient {
    pub(super) fn new(config: ChatGptConfig) -> Self {
        Self {
            http: build_http_client(&config.headers).map_err(|error| error.to_string()),
            config,
        }
    }

    /// 发起流式 Responses 请求（`POST {base}/responses`），遇 401 自动强制刷新令牌重试一次。
    pub(super) async fn stream(
        &self,
        model: &str,
        payload: Value,
    ) -> Result<ResponsesStreamResponse, LlmError> {
        let base = normalize_api_base(&self.config.base_url)
            .map_err(|err| LlmError::Configuration(err.to_string()))?;
        let url = format!("{base}/responses");
        let request_timeout = self.config.timeout;
        let mut headers = self.config.headers.clone();
        // 与当前请求的缓存键同源，不修改共享配置或模型列表请求；尊重显式配置。
        if let Some(id) = payload.get("prompt_cache_key").and_then(Value::as_str)
            && !id.trim().is_empty()
            && let Ok(value) = reqwest::header::HeaderValue::from_str(id)
        {
            for name in ["session-id", "thread-id", "x-client-request-id"] {
                headers.entry(name).or_insert_with(|| value.clone());
            }
        }
        let http = self
            .http
            .as_ref()
            .map_err(|error| LlmError::Configuration(error.clone()))?
            .clone();

        crate::retry::run(
            "chatgpt_stream",
            model,
            self.config.max_retries,
            self.config.retry_notifier.as_ref(),
            || {
                let url = url.clone();
                let payload = payload.clone();
                let headers = headers.clone();
                let http = http.clone();
                async move {
                    let response =
                        send_responses_with_oauth(&http, &url, &headers, &payload, request_timeout)
                            .await?;
                    match resolve_stream_body(response, request_timeout)
                        .await
                        .map_err(|err| map_chatgpt_openai_error(&err))?
                    {
                        StreamBody::Sse(stream) => Ok(ResponsesStreamResponse::Sse(stream)),
                        StreamBody::Complete(value) => {
                            tracing::info!(
                                operation = "chatgpt_stream",
                                provider = "chatgpt",
                                model,
                                "服务端未按 SSE 流式返回，转按一次性完整响应处理"
                            );
                            Ok(ResponsesStreamResponse::Complete(value))
                        }
                    }
                }
            },
        )
        .await
    }

    /// 模型目录：`GET {base}/models`，保留服务端顺序与可选元信息（`display_name` / `context_window`）。
    pub(super) async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, LlmError> {
        let base = normalize_api_base(&self.config.base_url)
            .map_err(|err| LlmError::Configuration(err.to_string()))?;
        let url = format!("{base}/models");
        let client = reqwest::Client::builder()
            .timeout(self.config.timeout)
            .default_headers(self.config.headers.clone())
            .build()
            .map_err(|err| LlmError::Transport(err.to_string()))?;
        let mut force_refresh = false;
        loop {
            let access = super::auth::access(force_refresh).await?;
            let request = client.get(&url).bearer_auth(&access.access_token);
            let headers = self.config.headers.clone();
            let timeout = self.config.timeout;
            let direct = || {
                reqwest::Client::builder()
                    .timeout(timeout)
                    .default_headers(headers)
                    .no_proxy()
                    .build()
            };
            let response = crate::http::send_with_direct_retry(request, direct)
                .await
                .map_err(|err| LlmError::Transport(format!("请求 ChatGPT 模型列表失败：{err}")))?;
            let status = response.status();
            if status == reqwest::StatusCode::UNAUTHORIZED && !force_refresh {
                force_refresh = true;
                continue;
            }
            let body = response
                .text()
                .await
                .map_err(|err| LlmError::Transport(err.to_string()))?;
            if !status.is_success() {
                if let Some(siwc_err) = map_siwc_http_error(status, &body) {
                    return Err(siwc_err);
                }
                let preview: String = body.chars().take(300).collect();
                return Err(
                    if matches!(
                        status,
                        reqwest::StatusCode::UNAUTHORIZED | reqwest::StatusCode::FORBIDDEN
                    ) {
                        LlmError::Authentication(format!("{status}: {preview}"))
                    } else {
                        LlmError::Provider {
                            provider: "chatgpt",
                            message: format!("获取模型列表失败 {status}: {preview}"),
                        }
                    },
                );
            }
            return parse_models(&body);
        }
    }
}

async fn send_responses_with_oauth(
    http: &reqwest::Client,
    url: &str,
    headers: &HeaderMap,
    payload: &Value,
    timeout: std::time::Duration,
) -> Result<reqwest::Response, LlmError> {
    let mut force_refresh = false;
    loop {
        let access = super::auth::access(force_refresh).await?;
        match send_request(
            http,
            url,
            &access.access_token,
            headers,
            payload,
            timeout,
            true,
        )
        .await
        {
            Ok(response) => return Ok(response),
            Err(async_openai::error::OpenAIError::ApiError(ref api_err))
                if api_err.status_code == reqwest::StatusCode::UNAUTHORIZED && !force_refresh =>
            {
                force_refresh = true;
                continue;
            }
            Err(err) => return Err(map_chatgpt_openai_error(&err)),
        }
    }
}

/// 解析 `GET /v1/models` 响应：
/// - 优先按 SIWC 文档格式解析 `.models[]`（过滤 `visibility` 为 `"list"` / `"display"` 或未标注，取 `slug` / `id`、`display_name`、`context_window`）；
/// - 若响应为标准 OpenAI `.data[]` 格式则回退解析 `.data[]`。
pub(super) fn parse_models(body: &str) -> Result<Vec<ProviderModelInfo>, LlmError> {
    let value: Value = serde_json::from_str(body)
        .map_err(|err| LlmError::Serialization(format!("解析 ChatGPT 模型列表失败：{err}")))?;
    let mut seen = std::collections::HashSet::new();

    if let Some(items) = value.get("models").and_then(Value::as_array) {
        let models = items
            .iter()
            .filter(|item| {
                item.get("visibility")
                    .and_then(Value::as_str)
                    .is_none_or(|visibility| matches!(visibility, "list" | "display"))
            })
            .filter_map(|item| {
                let id = item
                    .get("slug")
                    .or_else(|| item.get("id"))
                    .and_then(Value::as_str)?
                    .trim();
                (!id.is_empty() && seen.insert(id.to_string())).then(|| ProviderModelInfo {
                    id: id.to_string(),
                    display_name: item
                        .get("display_name")
                        .and_then(Value::as_str)
                        .map(str::to_string),
                    context_window: ["max_context_window", "context_window"]
                        .iter()
                        .find_map(|key| item.get(*key).and_then(Value::as_u64))
                        .filter(|window| *window > 0)
                        .map(|window| window as usize),
                })
            })
            .collect();
        return Ok(models);
    }

    let models = value
        .get("data")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let id = item
                        .get("id")
                        .or_else(|| item.get("slug"))
                        .and_then(Value::as_str)?
                        .trim();
                    (!id.is_empty() && seen.insert(id.to_string())).then(|| ProviderModelInfo {
                        id: id.to_string(),
                        display_name: item
                            .get("display_name")
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        context_window: ["max_context_window", "context_window"]
                            .iter()
                            .find_map(|key| item.get(*key).and_then(Value::as_u64))
                            .filter(|window| *window > 0)
                            .map(|window| window as usize),
                    })
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(models)
}

#[cfg(test)]
mod tests {
    use super::parse_models;

    #[test]
    fn parses_siwc_models_array_preserving_order_and_visibility() {
        let body = r#"{"models":[
            {"slug":"gpt-5.6-sol","display_name":"GPT-5.6 Sol","visibility":"list","context_window":272000,"max_context_window":872000},
            {"slug":"gpt-5.5","display_name":"GPT-5.5","visibility":"display","context_window":272000},
            {"slug":"gpt-hidden","visibility":"hide","max_context_window":872000},
            {"slug":"gpt-5.5","visibility":"list"},
            {"slug":"gpt-x"}
        ]}"#;
        let models = parse_models(body).unwrap();
        let got: Vec<_> = models
            .iter()
            .map(|m| (m.id.as_str(), m.display_name.as_deref(), m.context_window))
            .collect();
        assert_eq!(
            got,
            vec![
                ("gpt-5.6-sol", Some("GPT-5.6 Sol"), Some(872_000)),
                ("gpt-5.5", Some("GPT-5.5"), Some(272_000)),
                ("gpt-x", None, None),
            ]
        );
    }

    #[test]
    fn falls_back_to_standard_openai_data_array() {
        let body = r#"{"object":"list","data":[
            {"id":"gpt-5.4","object":"model"},
            {"id":"gpt-5.4","object":"model"},
            {"id":"gpt-4.1","object":"model"}
        ]}"#;
        let models = parse_models(body).unwrap();
        let ids: Vec<_> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(ids, vec!["gpt-5.4", "gpt-4.1"]);
    }
}
