//! ChatGPT 官方 OAuth（Sign in with ChatGPT / SIWC）后端适配层：`https://api.openai.com/v1`。
//!
//! 与 `providers/openai`（API Key 模式 Responses API）并列，复用其请求构建、
//! SSE 事件解析与完整响应解析；本模块负责 ChatGPT OAuth 特有部分：
//! - [`auth`]：Sign in with ChatGPT（OIDC 发现、`dynamic_agent_client` 动态注册、
//!   本机 `127.0.0.1` 回环 PKCE 回调与手动回调 URL 完成、凭据落盘、令牌续期与撤销）；
//! - [`client`]：注入 OAuth Bearer 令牌访问 `POST /v1/responses`（HTTP SSE）与
//!   `GET /v1/models`，遇 401 强制续期后重试一次；
//! - [`provider`]：按 SIWC 预览规范改写请求体（`store=false`、`stream=true`、
//!   剔除不支持字段、放宽工具 `strict=false`）。

pub mod auth;
mod client;
mod config;
mod error;
mod provider;

pub use auth::{
    CHATGPT_BASE_URL, CHATGPT_USAGE_SETTINGS_URL, ChatGptAuthStatus, ChatGptCredentials,
    ChatGptLoginStart, access, access_readonly, cancel_login, complete_callback_url,
    credentials_path, load_credentials, logout, refresh_now, start_browser_login, status,
    wait_login,
};
pub use config::ChatGptConfig;
pub use provider::ChatGptProvider;
