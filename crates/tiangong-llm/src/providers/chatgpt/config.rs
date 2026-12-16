use std::time::Duration;

use reqwest::header::HeaderMap;

use crate::provider_client::OnRetryCallback;

/// ChatGPT 官方 OAuth（SIWC）后端配置。
///
/// 鉴权不在配置中：每次请求从 Sign in with ChatGPT 登录态取得 Bearer 令牌。
/// 旧配置中的 `https://chatgpt.com/backend-api/codex` 会自动归一化到官方 `https://api.openai.com/v1`。
#[derive(Clone)]
pub struct ChatGptConfig {
    pub base_url: String,
    pub headers: HeaderMap,
    pub timeout: Duration,
    pub max_retries: u32,
    pub retry_notifier: Option<OnRetryCallback>,
}

/// 旧仿 Codex 后端地址，仅用于平滑迁移旧 `models.json`。
const LEGACY_CODEX_BASE_URL: &str = "https://chatgpt.com/backend-api/codex";

/// 归一化 ChatGPT OAuth 后端地址：空地址与旧仿 Codex 地址统一落到官方 `https://api.openai.com/v1`。
pub(crate) fn normalize_chatgpt_base_url(base_url: &str) -> String {
    let trimmed = base_url.trim().trim_end_matches('/');
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case(LEGACY_CODEX_BASE_URL) {
        super::auth::CHATGPT_BASE_URL.to_string()
    } else {
        trimmed.to_string()
    }
}

impl ChatGptConfig {
    pub fn new(base_url: impl Into<String>) -> Self {
        let base_url = base_url.into();
        Self {
            base_url: normalize_chatgpt_base_url(&base_url),
            headers: HeaderMap::new(),
            timeout: Duration::from_secs(60),
            max_retries: 2,
            retry_notifier: None,
        }
    }
}

impl std::fmt::Debug for ChatGptConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatGptConfig")
            .field("base_url", &self.base_url)
            .field("timeout", &self.timeout)
            .field("max_retries", &self.max_retries)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_empty_and_legacy_codex_urls_to_official_v1() {
        assert_eq!(
            normalize_chatgpt_base_url(""),
            super::super::auth::CHATGPT_BASE_URL
        );
        assert_eq!(
            normalize_chatgpt_base_url("https://chatgpt.com/backend-api/codex"),
            super::super::auth::CHATGPT_BASE_URL
        );
        assert_eq!(
            normalize_chatgpt_base_url("https://chatgpt.com/backend-api/codex/"),
            super::super::auth::CHATGPT_BASE_URL
        );
        assert_eq!(
            normalize_chatgpt_base_url("https://api.openai.com/v1/"),
            "https://api.openai.com/v1"
        );
    }
}
