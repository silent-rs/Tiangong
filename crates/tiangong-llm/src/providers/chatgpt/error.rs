//! OpenAI Sign in with ChatGPT（SIWC）结构化错误识别与映射。
//!
//! 按 OpenAI SIWC 规范处理四类订阅共享专用错误码：
//! - `subscription_sharing_usage_limit_exceeded`（429）：订阅共享额度用尽，
//!   不可盲目重试，提示前往 ChatGPT 用量页查看或管理额度；
//! - `subscription_sharing_user_not_eligible`（403）：账号或工作区不符合订阅共享资格；
//! - `subscription_sharing_usage_unavailable`（503）：订阅用量校验服务暂不可用，允许退避重试；
//! - `subscription_sharing_unsupported_capability`（400）：请求包含 SIWC 预览暂不支持的能力或参数。

use serde_json::Value;

use crate::error::LlmError;
use crate::providers::openai::map_responses_error;

use super::auth::CHATGPT_USAGE_SETTINGS_URL;

pub(super) const CODE_USAGE_LIMIT_EXCEEDED: &str = "subscription_sharing_usage_limit_exceeded";
pub(super) const CODE_USER_NOT_ELIGIBLE: &str = "subscription_sharing_user_not_eligible";
pub(super) const CODE_USAGE_UNAVAILABLE: &str = "subscription_sharing_usage_unavailable";
pub(super) const CODE_UNSUPPORTED_CAPABILITY: &str = "subscription_sharing_unsupported_capability";

struct SiwcErrorFields {
    code: String,
    message: Option<String>,
    param: Option<String>,
}

fn is_siwc_code(code: &str) -> bool {
    matches!(
        code,
        CODE_USAGE_LIMIT_EXCEEDED
            | CODE_USER_NOT_ELIGIBLE
            | CODE_USAGE_UNAVAILABLE
            | CODE_UNSUPPORTED_CAPABILITY
    )
}

fn non_empty_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn extract_siwc_fields(raw: &str) -> Option<SiwcErrorFields> {
    let trimmed = raw.trim();
    let json_slice = if trimmed.starts_with('{') {
        trimmed
    } else {
        let start = trimmed.find('{')?;
        &trimmed[start..]
    };
    let value: Value = serde_json::from_str(json_slice).ok()?;
    let container = value
        .get("error")
        .filter(|v| v.is_object())
        .or_else(|| value.get("detail").filter(|v| v.is_object()))
        .unwrap_or(&value);
    let code = non_empty_str(container.get("code"))
        .or_else(|| non_empty_str(container.get("type")))
        .or_else(|| non_empty_str(value.get("code")))
        .map(|s| s.to_ascii_lowercase())?;
    if !is_siwc_code(&code) {
        return None;
    }
    let message = non_empty_str(container.get("message"))
        .or_else(|| non_empty_str(value.get("message")))
        .or_else(|| non_empty_str(value.get("detail")));
    let param = non_empty_str(container.get("param")).or_else(|| non_empty_str(value.get("param")));
    Some(SiwcErrorFields {
        code,
        message,
        param,
    })
}

fn map_siwc_code(code: &str, detail: &str, param: Option<&str>) -> Option<LlmError> {
    let normalized = code.trim().to_ascii_lowercase();
    match normalized.as_str() {
        CODE_USAGE_LIMIT_EXCEEDED => Some(LlmError::Provider {
            provider: "chatgpt",
            message: format!(
                "ChatGPT 订阅共享额度已达上限（{CODE_USAGE_LIMIT_EXCEEDED}），请前往 {CHATGPT_USAGE_SETTINGS_URL} 查看或管理用量。详情：{detail}"
            ),
        }),
        CODE_USER_NOT_ELIGIBLE => Some(LlmError::Authentication(format!(
            "当前 ChatGPT 账号或工作区暂不符合订阅共享资格（{CODE_USER_NOT_ELIGIBLE}），请确认订阅状态或前往 {CHATGPT_USAGE_SETTINGS_URL} 查看权限。详情：{detail}"
        ))),
        CODE_USAGE_UNAVAILABLE => Some(LlmError::Transport(format!(
            "ChatGPT 订阅额度校验服务暂时不可用（{CODE_USAGE_UNAVAILABLE}），请稍后重试。详情：{detail}"
        ))),
        CODE_UNSUPPORTED_CAPABILITY => {
            let capability = param
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(|p| format!("参数 `{p}`，{CODE_UNSUPPORTED_CAPABILITY}"))
                .unwrap_or_else(|| CODE_UNSUPPORTED_CAPABILITY.to_string());
            Some(LlmError::InvalidRequest(format!(
                "ChatGPT 官方 OAuth（SIWC）暂不支持当前请求的能力或参数（{capability}）。详情：{detail}"
            )))
        }
        _ => None,
    }
}

/// 识别并映射 HTTP 响应体中的 SIWC 结构化错误；非 SIWC 专用码返回 `None`。
pub(super) fn map_siwc_http_error(status: reqwest::StatusCode, body: &str) -> Option<LlmError> {
    let fields = extract_siwc_fields(body)?;
    let detail = match fields.message {
        Some(message) => format!("{status}: {message}"),
        None => {
            let preview: String = body.chars().take(300).collect();
            format!("{status}: {preview}")
        }
    };
    map_siwc_code(&fields.code, &detail, fields.param.as_deref())
}

/// 映射 `async_openai::error::OpenAIError`：优先识别 SIWC 结构化错误，其余沿用 Responses 映射。
pub(super) fn map_chatgpt_openai_error(error: &async_openai::error::OpenAIError) -> LlmError {
    if let async_openai::error::OpenAIError::ApiError(resp) = error {
        if let Some(code) = resp.api_error.code.as_deref()
            && let Some(mapped) = map_siwc_code(
                code,
                &resp.api_error.message,
                resp.api_error.param.as_deref(),
            )
        {
            return mapped;
        }
        if let Some(mapped) = map_siwc_http_error(resp.status_code, &resp.api_error.message) {
            return mapped;
        }
    }
    map_responses_error(error)
}

/// 识别并映射 SSE 流内 `error` / `response.failed` 事件中的 SIWC 错误码。
pub(super) fn map_siwc_stream_error_message(message: &str) -> Option<LlmError> {
    if let Some((code, rest)) = message
        .strip_prefix('[')
        .and_then(|tail| tail.split_once(']'))
    {
        let detail = rest.trim();
        let detail = if detail.is_empty() { message } else { detail };
        if let Some(mapped) = map_siwc_code(code, detail, None) {
            return Some(mapped);
        }
    }
    let fields = extract_siwc_fields(message)?;
    let detail = fields.message.as_deref().unwrap_or(message);
    map_siwc_code(&fields.code, detail, fields.param.as_deref())
}

#[cfg(test)]
mod tests {
    use reqwest::StatusCode;

    use super::*;

    #[test]
    fn usage_limit_exceeded_maps_to_non_retryable_provider_error_with_usage_url() {
        let body = r#"{"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"Usage cap reached for this app"}}"#;
        let err = map_siwc_http_error(StatusCode::TOO_MANY_REQUESTS, body).unwrap();
        assert!(!err.is_retryable(), "额度上限不得自动重试: {err:?}");
        match err {
            LlmError::Provider { provider, message } => {
                assert_eq!(provider, "chatgpt");
                assert!(message.contains(CHATGPT_USAGE_SETTINGS_URL), "{message}");
                assert!(message.contains(CODE_USAGE_LIMIT_EXCEEDED), "{message}");
                assert!(
                    message.contains("Usage cap reached for this app"),
                    "{message}"
                );
            }
            other => panic!("expected Provider error, got {other:?}"),
        }
    }

    #[test]
    fn user_not_eligible_maps_to_authentication_error() {
        let body = r#"{"error":{"code":"subscription_sharing_user_not_eligible","message":"Workspace disabled subscription sharing"}}"#;
        let err = map_siwc_http_error(StatusCode::FORBIDDEN, body).unwrap();
        assert!(!err.is_retryable());
        match err {
            LlmError::Authentication(message) => {
                assert!(message.contains(CHATGPT_USAGE_SETTINGS_URL), "{message}");
                assert!(message.contains(CODE_USER_NOT_ELIGIBLE), "{message}");
            }
            other => panic!("expected Authentication error, got {other:?}"),
        }
    }

    #[test]
    fn usage_unavailable_maps_to_retryable_transport_error() {
        let body = r#"{"error":{"code":"subscription_sharing_usage_unavailable","message":"Temporary outage"}}"#;
        let err = map_siwc_http_error(StatusCode::SERVICE_UNAVAILABLE, body).unwrap();
        assert!(err.is_retryable(), "503 临时不可用应允许重试: {err:?}");
        assert!(matches!(err, LlmError::Transport(_)));
    }

    #[test]
    fn unsupported_capability_maps_to_invalid_request_with_param() {
        let body = r#"{"error":{"code":"subscription_sharing_unsupported_capability","param":"tools.image_generation","message":"image_generation is not supported"}}"#;
        let err = map_siwc_http_error(StatusCode::BAD_REQUEST, body).unwrap();
        assert!(!err.is_retryable());
        match err {
            LlmError::InvalidRequest(message) => {
                assert!(message.contains("tools.image_generation"), "{message}");
                assert!(message.contains(CODE_UNSUPPORTED_CAPABILITY), "{message}");
            }
            other => panic!("expected InvalidRequest error, got {other:?}"),
        }
    }

    #[test]
    fn openai_api_error_with_status_prefix_extracts_siwc_json() {
        let openai_err =
            async_openai::error::OpenAIError::ApiError(async_openai::error::ApiErrorResponse {
                status_code: StatusCode::TOO_MANY_REQUESTS,
                api_error: async_openai::error::ApiError {
                    message: r#"429 Too Many Requests: {"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"limit reached"}}"#.to_string(),
                    r#type: None,
                    param: None,
                    code: None,
                },
            });
        let mapped = map_chatgpt_openai_error(&openai_err);
        assert!(!mapped.is_retryable());
        assert!(matches!(mapped, LlmError::Provider { .. }));
    }

    #[test]
    fn stream_error_prefix_maps_siwc_codes() {
        let limit = map_siwc_stream_error_message(
            "[subscription_sharing_usage_limit_exceeded] Plan limit reached",
        )
        .unwrap();
        assert!(!limit.is_retryable());
        assert!(limit.to_string().contains(CHATGPT_USAGE_SETTINGS_URL));

        let unavail = map_siwc_stream_error_message(
            "[subscription_sharing_usage_unavailable] backend check failed",
        )
        .unwrap();
        assert!(unavail.is_retryable());

        assert!(map_siwc_stream_error_message("[server_is_overloaded] busy").is_none());
    }
}
