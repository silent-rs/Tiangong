//! 生图插件独立的仿 Codex（ChatGPT 账号）登录与凭据管理。
//!
//! 天工核心已切换为 OpenAI 官方 Sign in with ChatGPT（SIWC）协议，其预览阶段不支持
//! Responses 内置 `image_generation` 工具；因此生图插件在自有数据目录
//! `~/.tiangong/data/generate-image-openai/codex-auth.json` 独立维护仿 Codex 登录态：
//! - 浏览器登录：PKCE 授权码流程，本地 `http://localhost:1455/auth/callback` 接收回调；
//! - 设备码登录：无浏览器回调或远程配置页场景，用户在网页输入验证码完成授权；
//! - 自动续期：凭据位于插件自有可写目录，sidecar 串行刷新并写回轮换后的 refresh token；
//! - 用量与模型目录：`GET https://chatgpt.com/backend-api/codex/usage` 与
//!   `GET https://chatgpt.com/backend-api/codex/models?client_version=99.0.0`。

use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tiangong_plugin_generate_image_openai_protocol::{
    CodexAuthStatus, CodexLoginStart, CodexNamedLimit, CodexUsage, CodexUsageWindow, PLUGIN_ID,
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, mpsc};

use crate::transport;

/// Codex 推理后端（Responses 兼容）地址。
pub const CODEX_BASE_URL: &str = "https://chatgpt.com/backend-api/codex";
/// Codex 公开 OAuth 客户端 ID。
pub const CODEX_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
/// `/models` 必填的 `client_version` 查询参数。
const CODEX_MODELS_CLIENT_VERSION: &str = "99.0.0";
/// 请求头 `originator`。
pub const CODEX_ORIGINATOR: &str = "tiangong";

const ISSUER: &str = "https://auth.openai.com";
const OAUTH_SCOPE: &str = "openid profile email offline_access";
const OAUTH_PORT: u16 = 1455;
const CALLBACK_PATH: &str = "/auth/callback";
const AUTH_FILE: &str = "codex-auth.json";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const DEVICE_LOGIN_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const DEVICE_POLL_SAFETY_MARGIN: Duration = Duration::from_secs(3);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(10);
const DEFAULT_EXPIRES_IN_SECS: i64 = 3600;
const REFRESH_MARGIN_SECS: i64 = 60;

/// 落盘的仿 Codex 凭据。
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct CodexCredentials {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default)]
    pub expires_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

/// 发请求所需的访问凭据。
#[derive(Clone)]
pub struct CodexAccess {
    pub access_token: String,
    pub account_id: Option<String>,
    pub residency: Option<String>,
}

// ── 路径与存储 ─────────────────────────────────────────────

pub fn credentials_path() -> PathBuf {
    tiangong_plugin_sidecar::storage::storage_data_dir(PLUGIN_ID).join(AUTH_FILE)
}

pub fn load_credentials() -> Result<Option<CodexCredentials>> {
    load_credentials_from(&credentials_path())
}

fn load_credentials_from(path: &Path) -> Result<Option<CodexCredentials>> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => {
            return Err(err)
                .with_context(|| format!("读取生图 Codex 凭据失败：{}", path.display()));
        }
    };
    let creds: CodexCredentials = serde_json::from_str(&raw)
        .with_context(|| format!("解析生图 Codex 凭据失败：{}", path.display()))?;
    Ok((!creds.access_token.trim().is_empty()).then_some(creds))
}

fn save_credentials_to(path: &Path, creds: &CodexCredentials) -> Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| anyhow!("生图 Codex 凭据路径无效：{}", path.display()))?;
    std::fs::create_dir_all(dir).with_context(|| format!("创建凭据目录失败：{}", dir.display()))?;
    let body = serde_json::to_vec_pretty(creds).context("序列化生图 Codex 凭据失败")?;
    let tmp = path.with_extension(format!("json.tmp-{}", scru128::new()));
    if let Err(err) = write_private_file(&tmp, &body) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("写入生图 Codex 凭据失败：{}", tmp.display()));
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("保存生图 Codex 凭据失败：{}", path.display()));
    }
    Ok(())
}

#[cfg(unix)]
fn write_private_file(path: &Path, body: &[u8]) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::OpenOptionsExt as _;
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(body)?;
    file.sync_all()
}

#[cfg(not(unix))]
fn write_private_file(path: &Path, body: &[u8]) -> std::io::Result<()> {
    std::fs::write(path, body)
}

// ── JWT 声明解析 ───────────────────────────────────────────

fn decode_jwt_payload(jwt: &str) -> Option<Value> {
    let mut parts = jwt.split('.');
    let (_, payload, _) = (parts.next()?, parts.next()?, parts.next()?);
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn non_empty_str(value: Option<&Value>) -> Option<String> {
    value
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn auth_claims(claims: &Value) -> Option<&Value> {
    claims.get("https://api.openai.com/auth")
}

fn account_id_from_claims(claims: &Value) -> Option<String> {
    non_empty_str(claims.get("chatgpt_account_id"))
        .or_else(|| non_empty_str(auth_claims(claims).and_then(|a| a.get("chatgpt_account_id"))))
        .or_else(|| {
            non_empty_str(
                claims
                    .get("organizations")
                    .and_then(Value::as_array)
                    .and_then(|orgs| orgs.first())
                    .and_then(|org| org.get("id")),
            )
        })
}

fn residency_from_token(access_token: &str) -> Option<String> {
    let claims = decode_jwt_payload(access_token)?;
    non_empty_str(auth_claims(&claims).and_then(|a| a.get("chatgpt_compute_residency")))
        .or_else(|| non_empty_str(claims.get("chatgpt_compute_residency")))
        .filter(|value| value != "no_constraint")
}

#[derive(Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
    #[serde(default)]
    expires_in: Option<i64>,
}

fn apply_tokens(previous: Option<CodexCredentials>, tokens: TokenResponse) -> CodexCredentials {
    let previous = previous.unwrap_or_default();
    let id_claims = tokens.id_token.as_deref().and_then(decode_jwt_payload);
    let access_claims = decode_jwt_payload(&tokens.access_token);
    let claim_sources = [id_claims.as_ref(), access_claims.as_ref()];
    let account_id = claim_sources
        .iter()
        .flatten()
        .find_map(|claims| account_id_from_claims(claims))
        .or(previous.account_id);
    let email = claim_sources
        .iter()
        .flatten()
        .find_map(|claims| {
            non_empty_str(claims.get("email")).or_else(|| {
                non_empty_str(
                    claims
                        .get("https://api.openai.com/profile")
                        .and_then(|p| p.get("email")),
                )
            })
        })
        .or(previous.email);
    let plan_type = claim_sources
        .iter()
        .flatten()
        .find_map(|claims| {
            non_empty_str(auth_claims(claims).and_then(|a| a.get("chatgpt_plan_type")))
        })
        .or(previous.plan_type);
    let expires_at = access_claims
        .as_ref()
        .and_then(|claims| claims.get("exp"))
        .and_then(Value::as_i64)
        .unwrap_or_else(|| now_unix() + tokens.expires_in.unwrap_or(DEFAULT_EXPIRES_IN_SECS));
    CodexCredentials {
        access_token: tokens.access_token,
        refresh_token: tokens
            .refresh_token
            .filter(|token| !token.trim().is_empty())
            .unwrap_or(previous.refresh_token),
        expires_at,
        account_id,
        email,
        plan_type,
        updated_at: Some(chrono::Local::now().naive_local().to_string()),
    }
}

fn now_unix() -> i64 {
    chrono::Utc::now().timestamp()
}

fn needs_refresh(creds: &CodexCredentials) -> bool {
    creds.expires_at - now_unix() < REFRESH_MARGIN_SECS
}

// ── 登录任务状态（支持前端非阻塞轮询） ────────────────────

struct LoginState {
    abort: Option<tokio::task::AbortHandle>,
    pending: bool,
    last_error: Option<String>,
}

static LOGIN_STATE: LazyLock<Mutex<LoginState>> = LazyLock::new(|| {
    Mutex::new(LoginState {
        abort: None,
        pending: false,
        last_error: None,
    })
});

static REFRESH_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

fn build_status(
    creds: Option<CodexCredentials>,
    login_pending: bool,
    login_error: Option<String>,
) -> CodexAuthStatus {
    match creds {
        Some(creds) => CodexAuthStatus {
            logged_in: true,
            email: creds.email,
            plan_type: creds.plan_type,
            account_id: creds.account_id,
            expires_at: Some(creds.expires_at),
            login_pending,
            login_error,
        },
        None => CodexAuthStatus {
            login_pending,
            login_error,
            ..Default::default()
        },
    }
}

/// 当前仿 Codex 登录状态（非阻塞，不含任何令牌）。
pub async fn status() -> CodexAuthStatus {
    let (pending, last_error) = {
        let mut state = LOGIN_STATE.lock().await;
        if state.pending
            && state
                .abort
                .as_ref()
                .is_none_or(|handle| handle.is_finished())
        {
            state.pending = false;
        }
        (state.pending, state.last_error.clone())
    };
    let creds = load_credentials().ok().flatten();
    build_status(creds, pending, last_error)
}

/// 取消进行中的仿 Codex 登录。
pub async fn cancel_login() -> CodexAuthStatus {
    {
        let mut state = LOGIN_STATE.lock().await;
        if let Some(abort) = state.abort.take() {
            abort.abort();
        }
        state.pending = false;
        state.last_error = None;
    }
    status().await
}

/// 退出仿 Codex 登录并删除插件自有凭据文件。
pub async fn logout() -> Result<CodexAuthStatus> {
    let _ = cancel_login().await;
    {
        let _guard = REFRESH_LOCK.lock().await;
        let path = credentials_path();
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(err)
                    .with_context(|| format!("删除生图 Codex 凭据失败：{}", path.display()));
            }
        }
    }
    Ok(status().await)
}

// ── 令牌获取、自动续期与模型目录 ──────────────────────────

async fn send_with_direct_retry(
    request: reqwest::RequestBuilder,
    timeout: Duration,
) -> Result<reqwest::Response> {
    let (client, request) = request.build_split();
    let request = request.context("构造 HTTP 请求失败")?;
    let retry = request.try_clone();
    let error = match client.execute(request).await {
        Err(err) if err.is_connect() => err,
        result => return result.context("发送 HTTP 请求失败"),
    };
    let Some(retry) = retry else {
        return Err(error).context("发送 HTTP 请求失败");
    };
    match transport::http_client_with_timeout(timeout, true) {
        Ok(direct) => {
            tracing::warn!(error = %error, "生图 Codex 请求代理连接失败，改用直连重试");
            direct
                .execute(retry)
                .await
                .context("直连重试 HTTP 请求失败")
        }
        Err(_) => Err(error).context("发送 HTTP 请求失败"),
    }
}

async fn post_token_form(issuer: &str, params: &[(&str, &str)]) -> Result<reqwest::Response> {
    let body = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params)
        .finish();
    let request = transport::http_client_with_timeout(HTTP_TIMEOUT, false)?
        .post(format!("{issuer}/oauth/token"))
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(body);
    send_with_direct_retry(request, HTTP_TIMEOUT).await
}

/// 获取可用的仿 Codex 访问凭据：临近过期或 `force_refresh` 时自动续期并写盘。
pub async fn access(force_refresh: bool) -> Result<CodexAccess> {
    access_with(&credentials_path(), ISSUER, force_refresh).await
}

async fn access_with(path: &Path, issuer: &str, force_refresh: bool) -> Result<CodexAccess> {
    let _guard = REFRESH_LOCK.lock().await;
    let mut creds = load_credentials_from(path)?.ok_or_else(|| {
        anyhow!("生图插件尚未登录 ChatGPT（仿 Codex）账号，请在「插件 → OpenAI 生图」设置页中登录")
    })?;
    if force_refresh || needs_refresh(&creds) {
        creds = refresh_credentials(path, issuer, creds).await?;
    }
    Ok(CodexAccess {
        residency: residency_from_token(&creds.access_token),
        access_token: creds.access_token,
        account_id: creds.account_id,
    })
}

/// 手动刷新仿 Codex 令牌。
pub async fn refresh_now() -> Result<CodexAuthStatus> {
    access(true).await?;
    Ok(status().await)
}

async fn refresh_credentials(
    path: &Path,
    issuer: &str,
    creds: CodexCredentials,
) -> Result<CodexCredentials> {
    if creds.refresh_token.trim().is_empty() {
        anyhow::bail!("生图 ChatGPT（仿 Codex）登录已过期且缺少刷新令牌，请重新登录");
    }
    let response = post_token_form(
        issuer,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", creds.refresh_token.as_str()),
            ("client_id", CODEX_CLIENT_ID),
        ],
    )
    .await?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let preview: String = body.chars().take(300).collect();
        anyhow::bail!("刷新生图 ChatGPT（仿 Codex）令牌失败（{status}）：{preview}");
    }
    let tokens: TokenResponse = response.json().await.context("解析刷新令牌响应失败")?;
    let updated = apply_tokens(Some(creds), tokens);
    save_credentials_to(path, &updated)?;
    tracing::info!(expires_at = updated.expires_at, "生图 Codex 令牌已刷新");
    Ok(updated)
}

async fn exchange_code(
    path: &Path,
    issuer: &str,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
) -> Result<CodexCredentials> {
    let response = post_token_form(
        issuer,
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("client_id", CODEX_CLIENT_ID),
            ("code_verifier", verifier),
        ],
    )
    .await?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let preview: String = body.chars().take(300).collect();
        anyhow::bail!("换取生图 ChatGPT（仿 Codex）令牌失败（{status}）：{preview}");
    }
    let tokens: TokenResponse = response.json().await.context("解析令牌响应失败")?;
    let creds = apply_tokens(None, tokens);
    {
        let _guard = REFRESH_LOCK.lock().await;
        save_credentials_to(path, &creds)?;
    }
    tracing::info!(account_id = ?creds.account_id, "生图 Codex 账号登录完成");
    Ok(creds)
}

/// 拉取仿 Codex 账号可用的模型 slug 列表。
pub async fn list_models() -> Result<Vec<String>> {
    list_models_with(&credentials_path(), ISSUER, CODEX_BASE_URL).await
}

/// 查询仿 Codex 账号的用量额度（只读 `GET {CODEX_BASE_URL}/usage`，遇 401 自动续期并重试一次）。
pub async fn usage() -> Result<CodexUsage> {
    usage_with(&credentials_path(), ISSUER, CODEX_BASE_URL).await
}

async fn usage_with(path: &Path, issuer: &str, base_url: &str) -> Result<CodexUsage> {
    let url = format!("{}/usage", base_url.trim_end_matches('/'));
    let mut force_refresh = false;
    loop {
        let cred = access_with(path, issuer, force_refresh).await?;
        let mut request = transport::http_client_with_timeout(HTTP_TIMEOUT, false)?
            .get(&url)
            .bearer_auth(&cred.access_token)
            .header("originator", CODEX_ORIGINATOR);
        if let Some(account_id) = cred.account_id.as_deref() {
            request = request.header("ChatGPT-Account-Id", account_id);
        }
        if let Some(residency) = cred.residency.as_deref() {
            request = request.header("x-openai-internal-codex-residency", residency);
        }
        let response = send_with_direct_retry(request, HTTP_TIMEOUT).await?;
        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED && !force_refresh {
            force_refresh = true;
            continue;
        }
        let body = response.text().await.context("读取用量额度响应失败")?;
        if !status.is_success() {
            let preview: String = body.chars().take(300).collect();
            anyhow::bail!("查询生图 ChatGPT 用量额度失败（{status}）：{preview}");
        }
        let value: Value = serde_json::from_str(&body).context("解析 Codex 用量额度失败")?;
        return Ok(parse_usage(&value));
    }
}

fn parse_usage_window(value: &Value) -> Option<CodexUsageWindow> {
    let used_percent = value.get("used_percent")?.as_f64()?;
    let now = now_unix();
    Some(CodexUsageWindow {
        used_percent: used_percent.clamp(0.0, 100.0),
        window_seconds: value.get("limit_window_seconds").and_then(Value::as_u64),
        reset_at: value.get("reset_at").and_then(Value::as_i64).or_else(|| {
            value
                .get("reset_after_seconds")
                .and_then(Value::as_i64)
                .map(|secs| now + secs)
        }),
    })
}

fn parse_rate_limit(value: &Value) -> (Vec<CodexUsageWindow>, bool, bool) {
    let windows = ["primary_window", "secondary_window"]
        .iter()
        .filter_map(|key| value.get(*key).and_then(parse_usage_window))
        .collect();
    let limit_reached = value
        .get("limit_reached")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let allowed = value
        .get("allowed")
        .and_then(Value::as_bool)
        .unwrap_or(!limit_reached);
    (windows, allowed, limit_reached)
}

/// 解析 `GET {CODEX_BASE_URL}/usage` 响应，仅保留额度相关字段，剥离邮箱/账号 ID 等个人信息。
fn parse_usage(body: &Value) -> CodexUsage {
    let (windows, allowed, limit_reached) = body
        .get("rate_limit")
        .filter(|v| v.is_object())
        .map(parse_rate_limit)
        .unwrap_or((Vec::new(), true, false));
    let mut extra_limits = Vec::new();
    if let Some(review) = body.get("code_review_rate_limit").filter(|v| v.is_object()) {
        let (windows, _, reached) = parse_rate_limit(review);
        extra_limits.push(CodexNamedLimit {
            name: "代码审查".to_string(),
            windows,
            limit_reached: reached,
        });
    }
    let additional: Vec<(String, &Value)> = match body.get("additional_rate_limits") {
        Some(Value::Array(items)) => items
            .iter()
            .enumerate()
            .map(|(i, item)| {
                let name = ["limit_name", "name", "metered_feature"]
                    .iter()
                    .find_map(|k| non_empty_str(item.get(*k)))
                    .unwrap_or_else(|| format!("额度 {}", i + 1));
                (name, item.get("rate_limit").unwrap_or(item))
            })
            .collect(),
        Some(Value::Object(map)) => map
            .iter()
            .map(|(name, item)| (name.clone(), item.get("rate_limit").unwrap_or(item)))
            .collect(),
        _ => Vec::new(),
    };
    for (name, limit) in additional {
        let (windows, _, reached) = parse_rate_limit(limit);
        if !windows.is_empty() || reached {
            extra_limits.push(CodexNamedLimit {
                name,
                windows,
                limit_reached: reached,
            });
        }
    }
    let credits = body.get("credits");
    let has_credits = credits
        .and_then(|c| c.get("has_credits"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    CodexUsage {
        plan_type: non_empty_str(body.get("plan_type")),
        allowed,
        limit_reached,
        windows,
        extra_limits,
        credits_balance: has_credits
            .then(|| non_empty_str(credits.and_then(|c| c.get("balance"))))
            .flatten(),
        credits_unlimited: credits
            .and_then(|c| c.get("unlimited"))
            .and_then(Value::as_bool)
            .unwrap_or(false),
    }
}

async fn list_models_with(path: &Path, issuer: &str, base_url: &str) -> Result<Vec<String>> {
    let url = format!(
        "{}/models?client_version={CODEX_MODELS_CLIENT_VERSION}",
        base_url.trim_end_matches('/')
    );
    let mut force_refresh = false;
    loop {
        let cred = access_with(path, issuer, force_refresh).await?;
        let mut request = transport::http_client_with_timeout(HTTP_TIMEOUT, false)?
            .get(&url)
            .bearer_auth(&cred.access_token)
            .header("originator", CODEX_ORIGINATOR);
        if let Some(account_id) = cred.account_id.as_deref() {
            request = request.header("ChatGPT-Account-Id", account_id);
        }
        if let Some(residency) = cred.residency.as_deref() {
            request = request.header("x-openai-internal-codex-residency", residency);
        }
        let response = send_with_direct_retry(request, HTTP_TIMEOUT).await?;
        let status = response.status();
        if status == reqwest::StatusCode::UNAUTHORIZED && !force_refresh {
            force_refresh = true;
            continue;
        }
        let body = response.text().await.context("读取模型列表响应失败")?;
        if !status.is_success() {
            let preview: String = body.chars().take(300).collect();
            anyhow::bail!("获取生图 ChatGPT 模型列表失败（{status}）：{preview}");
        }
        return parse_model_slugs(&body);
    }
}

fn parse_model_slugs(body: &str) -> Result<Vec<String>> {
    let value: Value = serde_json::from_str(body).context("解析 Codex 模型列表失败")?;
    let mut seen = std::collections::HashSet::new();
    let models = value
        .get("models")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter(|item| {
                    item.get("visibility")
                        .and_then(Value::as_str)
                        .is_none_or(|visibility| visibility == "list")
                })
                .filter_map(|item| {
                    let slug = item.get("slug").and_then(Value::as_str)?.trim();
                    (!slug.is_empty() && seen.insert(slug.to_string())).then(|| slug.to_string())
                })
                .collect()
        })
        .unwrap_or_default();
    Ok(models)
}

// ── 后台登录任务派生 ───────────────────────────────────────

async fn spawn_login_flow<F>(timeout: Duration, flow: F)
where
    F: std::future::Future<Output = Result<CodexCredentials>> + Send + 'static,
{
    let mut state = LOGIN_STATE.lock().await;
    if let Some(previous) = state.abort.take() {
        previous.abort();
    }
    state.pending = true;
    state.last_error = None;
    let handle = tokio::spawn(async move {
        let outcome = match tokio::time::timeout(timeout, flow).await {
            Ok(Ok(_)) => Ok(()),
            Ok(Err(err)) => Err(format!("{err:#}")),
            Err(_) => Err("登录超时，请重新发起".to_string()),
        };
        let mut state = LOGIN_STATE.lock().await;
        state.pending = false;
        state.abort = None;
        match outcome {
            Ok(()) => state.last_error = None,
            Err(err) => {
                tracing::warn!(error = %err, "生图插件仿 Codex 登录未完成");
                state.last_error = Some(err);
            }
        }
    });
    state.abort = Some(handle.abort_handle());
}

// ── 浏览器登录（PKCE，本地 1455 回调） ─────────────────────

fn random_bytes(len: usize) -> Result<Vec<u8>> {
    let mut bytes = vec![0u8; len];
    getrandom::fill(&mut bytes).map_err(|err| anyhow!("生成随机数失败：{err}"))?;
    Ok(bytes)
}

fn generate_verifier() -> Result<String> {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
    Ok(random_bytes(43)?
        .into_iter()
        .map(|b| CHARS[b as usize % CHARS.len()] as char)
        .collect())
}

fn pkce_challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}

fn build_authorize_url(
    issuer: &str,
    redirect_uri: &str,
    challenge: &str,
    state: &str,
) -> Result<String> {
    let url = url::Url::parse_with_params(
        &format!("{issuer}/oauth/authorize"),
        [
            ("response_type", "code"),
            ("client_id", CODEX_CLIENT_ID),
            ("redirect_uri", redirect_uri),
            ("scope", OAUTH_SCOPE),
            ("code_challenge", challenge),
            ("code_challenge_method", "S256"),
            ("id_token_add_organizations", "true"),
            ("codex_cli_simplified_flow", "true"),
            ("state", state),
            ("originator", CODEX_ORIGINATOR),
        ],
    )
    .context("构建仿 Codex 授权地址失败")?;
    Ok(url.into())
}

async fn request_foreign_cancel() {
    let Ok(Ok(mut stream)) = tokio::time::timeout(
        Duration::from_secs(2),
        TcpStream::connect(("127.0.0.1", OAUTH_PORT)),
    )
    .await
    else {
        return;
    };
    let request = format!(
        "GET /cancel HTTP/1.1\r\nHost: localhost:{OAUTH_PORT}\r\nConnection: close\r\n\r\n"
    );
    let _ = stream.write_all(request.as_bytes()).await;
    let mut buf = [0u8; 64];
    let _ = tokio::time::timeout(Duration::from_secs(2), stream.read(&mut buf)).await;
}

async fn bind_callback_listener() -> Result<TcpListener> {
    for attempt in 0..10 {
        match TcpListener::bind(("127.0.0.1", OAUTH_PORT)).await {
            Ok(listener) => return Ok(listener),
            Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => {
                if attempt == 0 {
                    request_foreign_cancel().await;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            Err(err) => return Err(err).context("启动本地登录回调服务失败"),
        }
    }
    Err(anyhow!(
        "本地回调端口 {OAUTH_PORT} 被占用（可能有其他 Codex 登录正在进行），请关闭后重试或改用设备码登录"
    ))
}

/// 发起浏览器登录（PKCE + localhost:1455 回调），后台等待回调完成后写入插件数据目录。
pub async fn start_browser_login() -> Result<CodexLoginStart> {
    {
        let mut state = LOGIN_STATE.lock().await;
        if let Some(previous) = state.abort.take() {
            previous.abort();
            tokio::task::yield_now().await;
        }
        state.pending = false;
        state.last_error = None;
    }
    let listener = bind_callback_listener().await?;
    let verifier = generate_verifier()?;
    let state = URL_SAFE_NO_PAD.encode(random_bytes(32)?);
    let redirect_uri = format!("http://localhost:{OAUTH_PORT}{CALLBACK_PATH}");
    let url = build_authorize_url(ISSUER, &redirect_uri, &pkce_challenge(&verifier), &state)?;
    let path = credentials_path();
    spawn_login_flow(
        LOGIN_TIMEOUT,
        serve_login_callback(
            path,
            ISSUER.to_string(),
            listener,
            state,
            verifier,
            redirect_uri,
        ),
    )
    .await;
    Ok(CodexLoginStart {
        url,
        user_code: None,
    })
}

struct CallbackRequest {
    stream: TcpStream,
    path: String,
    query: Vec<(String, String)>,
}

async fn read_callback_request(mut stream: TcpStream) -> Option<CallbackRequest> {
    let mut buf = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    let read = async {
        loop {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") || buf.len() > 16 * 1024 {
                break;
            }
        }
        Some(())
    };
    tokio::time::timeout(REQUEST_READ_TIMEOUT, read)
        .await
        .ok()
        .flatten()?;
    let head = String::from_utf8_lossy(&buf);
    let target = head.lines().next()?.split_whitespace().nth(1)?.to_string();
    let url = url::Url::parse(&format!("http://localhost{target}")).ok()?;
    Some(CallbackRequest {
        path: url.path().to_string(),
        query: url.query_pairs().into_owned().collect(),
        stream,
    })
}

fn html_escape(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

async fn respond_html(mut stream: TcpStream, status: &str, title: &str, message: &str) {
    let body = format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>{title}</title>\
         <style>body{{font-family:-apple-system,BlinkMacSystemFont,'PingFang SC',sans-serif;\
         display:flex;align-items:center;justify-content:center;height:100vh;margin:0;background:#f7f7f8}}\
         .card{{background:#fff;padding:32px 40px;border-radius:12px;box-shadow:0 2px 12px rgba(0,0,0,.08);\
         text-align:center}}h1{{font-size:20px;margin:0 0 8px}}p{{color:#666;margin:0}}</style></head>\
         <body><div class=\"card\"><h1>{title}</h1><p>{message}</p></div></body></html>",
        title = html_escape(title),
        message = html_escape(message),
    );
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\n\
         Connection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(response.as_bytes()).await;
    let _ = stream.shutdown().await;
}

fn query_value<'a>(query: &'a [(String, String)], key: &str) -> Option<&'a str> {
    query
        .iter()
        .find(|(name, _)| name == key)
        .map(|(_, value)| value.as_str())
        .filter(|value| !value.is_empty())
}

async fn serve_login_callback(
    path: PathBuf,
    issuer: String,
    listener: TcpListener,
    state: String,
    verifier: String,
    redirect_uri: String,
) -> Result<CodexCredentials> {
    let (tx, mut rx) = mpsc::channel::<CallbackRequest>(8);
    loop {
        tokio::select! {
            accepted = listener.accept() => {
                let (stream, _) = accepted.context("接收登录回调连接失败")?;
                let tx = tx.clone();
                tokio::spawn(async move {
                    if let Some(request) = read_callback_request(stream).await {
                        let _ = tx.send(request).await;
                    }
                });
            }
            Some(request) = rx.recv() => {
                if request.path == "/cancel" {
                    respond_html(request.stream, "200 OK", "已取消", "生图插件登录已取消。").await;
                    return Err(anyhow!("登录已取消"));
                }
                if request.path != CALLBACK_PATH {
                    respond_html(request.stream, "404 Not Found", "Not Found", "").await;
                    continue;
                }
                if let Some(error) = query_value(&request.query, "error") {
                    let detail = query_value(&request.query, "error_description").unwrap_or(error);
                    respond_html(request.stream, "200 OK", "登录失败", detail).await;
                    return Err(anyhow!("授权失败：{detail}"));
                }
                let Some(code) = query_value(&request.query, "code").map(str::to_string) else {
                    respond_html(request.stream, "400 Bad Request", "登录失败", "缺少授权码。").await;
                    return Err(anyhow!("登录回调缺少授权码"));
                };
                if query_value(&request.query, "state") != Some(state.as_str()) {
                    respond_html(request.stream, "400 Bad Request", "登录失败", "state 校验失败，请重新发起登录。").await;
                    return Err(anyhow!("登录回调 state 校验失败"));
                }
                return match exchange_code(&path, &issuer, &code, &verifier, &redirect_uri).await {
                    Ok(creds) => {
                        respond_html(
                            request.stream,
                            "200 OK",
                            "登录成功",
                            "已完成生图插件 ChatGPT（仿 Codex）授权，可以关闭此页面返回天工。",
                        ).await;
                        Ok(creds)
                    }
                    Err(err) => {
                        respond_html(request.stream, "200 OK", "登录失败", &format!("{err:#}")).await;
                        Err(err)
                    }
                };
            }
        }
    }
}

// ── 设备码登录（无浏览器回调 / 远程场景） ──────────────────

#[derive(Deserialize)]
struct DeviceUserCode {
    device_auth_id: String,
    user_code: String,
    #[serde(default)]
    interval: Value,
}

#[derive(Deserialize)]
struct DeviceTokenGrant {
    authorization_code: String,
    code_verifier: String,
}

/// 发起设备码登录，后台轮询授权结果并写入插件数据目录。
pub async fn start_device_login() -> Result<CodexLoginStart> {
    let client = transport::http_client_with_timeout(HTTP_TIMEOUT, false)?;
    let request = client
        .post(format!("{ISSUER}/api/accounts/deviceauth/usercode"))
        .json(&serde_json::json!({ "client_id": CODEX_CLIENT_ID }));
    let response = send_with_direct_retry(request, HTTP_TIMEOUT)
        .await
        .context("请求设备码失败")?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let preview: String = body.chars().take(300).collect();
        anyhow::bail!("请求设备码失败（{status}）：{preview}");
    }
    let device: DeviceUserCode = response.json().await.context("解析设备码响应失败")?;
    let interval_secs = match &device.interval {
        Value::Number(number) => number.as_u64(),
        Value::String(text) => text.trim().parse().ok(),
        _ => None,
    }
    .unwrap_or(5)
    .max(1);
    let user_code = device.user_code.clone();
    let path = credentials_path();
    spawn_login_flow(
        DEVICE_LOGIN_TIMEOUT,
        poll_device_login(
            path,
            ISSUER.to_string(),
            device,
            Duration::from_secs(interval_secs) + DEVICE_POLL_SAFETY_MARGIN,
        ),
    )
    .await;
    Ok(CodexLoginStart {
        url: format!("{ISSUER}/codex/device"),
        user_code: Some(user_code),
    })
}

async fn poll_device_login(
    path: PathBuf,
    issuer: String,
    device: DeviceUserCode,
    interval: Duration,
) -> Result<CodexCredentials> {
    let client = transport::http_client_with_timeout(HTTP_TIMEOUT, false)?;
    loop {
        let request = client
            .post(format!("{issuer}/api/accounts/deviceauth/token"))
            .json(&serde_json::json!({
                "device_auth_id": device.device_auth_id,
                "user_code": device.user_code,
            }));
        match send_with_direct_retry(request, HTTP_TIMEOUT).await {
            Ok(response) if response.status().is_success() => {
                let grant: DeviceTokenGrant =
                    response.json().await.context("解析设备码授权结果失败")?;
                return exchange_code(
                    &path,
                    &issuer,
                    &grant.authorization_code,
                    &grant.code_verifier,
                    &format!("{issuer}/deviceauth/callback"),
                )
                .await;
            }
            Ok(response)
                if matches!(
                    response.status(),
                    reqwest::StatusCode::FORBIDDEN | reqwest::StatusCode::NOT_FOUND
                ) => {}
            Ok(response) => {
                let status = response.status();
                let body = response.text().await.unwrap_or_default();
                let preview: String = body.chars().take(300).collect();
                return Err(anyhow!("设备码授权失败（{status}）：{preview}"));
            }
            Err(err) => tracing::warn!(error = %err, "轮询生图插件设备码授权失败，稍后重试"),
        }
        tokio::time::sleep(interval).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn jwt(claims: Value) -> String {
        format!(
            "e30.{}.sig",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
        )
    }

    #[test]
    fn pkce_and_authorize_url_match_codex_protocol() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        let verifier = generate_verifier().unwrap();
        assert_eq!(verifier.len(), 43);
        let url = build_authorize_url(
            ISSUER,
            "http://localhost:1455/auth/callback",
            &pkce_challenge(&verifier),
            "st-1",
        )
        .unwrap();
        let parsed = url::Url::parse(&url).unwrap();
        let pairs: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(parsed.path(), "/oauth/authorize");
        assert_eq!(pairs["client_id"], CODEX_CLIENT_ID);
        assert_eq!(pairs["codex_cli_simplified_flow"], "true");
        assert_eq!(pairs["originator"], CODEX_ORIGINATOR);
        assert_eq!(pairs["state"], "st-1");
    }

    #[test]
    fn parse_model_slugs_filters_visibility_and_deduplicates() {
        let body = r#"{"models":[
            {"slug":"gpt-5.6-sol","visibility":"list"},
            {"slug":"gpt-hidden","visibility":"hide"},
            {"slug":"gpt-5.6-sol","visibility":"list"},
            {"slug":"gpt-5.5"}
        ]}"#;
        assert_eq!(
            parse_model_slugs(body).unwrap(),
            vec!["gpt-5.6-sol".to_string(), "gpt-5.5".to_string()]
        );
    }

    #[test]
    fn apply_tokens_extracts_account_email_plan_and_residency() {
        let tokens = TokenResponse {
            access_token: jwt(serde_json::json!({
                "exp": 1_900_000_000,
                "https://api.openai.com/auth": { "chatgpt_compute_residency": "us" }
            })),
            refresh_token: Some("rt-1".to_string()),
            id_token: Some(jwt(serde_json::json!({
                "email": "img@example.com",
                "https://api.openai.com/auth": {
                    "chatgpt_account_id": "acct-img",
                    "chatgpt_plan_type": "plus"
                }
            }))),
            expires_in: Some(3600),
        };
        let creds = apply_tokens(None, tokens);
        assert_eq!(creds.email.as_deref(), Some("img@example.com"));
        assert_eq!(creds.account_id.as_deref(), Some("acct-img"));
        assert_eq!(creds.plan_type.as_deref(), Some("plus"));
        assert_eq!(creds.expires_at, 1_900_000_000);
        assert_eq!(
            residency_from_token(&creds.access_token).as_deref(),
            Some("us")
        );
    }

    #[tokio::test]
    async fn exchange_refresh_and_list_models_in_plugin_data_dir() {
        use wiremock::matchers::{body_string_contains, header, method, path, query_param};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let auth_path = tmp.path().join(AUTH_FILE);

        let token_1 = jwt(serde_json::json!({ "exp": now_unix() + 10 }));
        let token_2 = jwt(serde_json::json!({ "exp": now_unix() + 3600 }));

        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .and(body_string_contains("grant_type=authorization_code"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": token_1,
                "refresh_token": "rt-old",
                "id_token": jwt(serde_json::json!({
                    "email": "artist@example.com",
                    "https://api.openai.com/auth": {
                        "chatgpt_account_id": "acct-artist",
                        "chatgpt_plan_type": "pro"
                    }
                })),
                "expires_in": 10
            })))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .and(body_string_contains("grant_type=refresh_token"))
            .and(body_string_contains("refresh_token=rt-old"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": token_2,
                "refresh_token": "rt-new",
                "expires_in": 3600
            })))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("GET"))
            .and(path("/models"))
            .and(query_param("client_version", CODEX_MODELS_CLIENT_VERSION))
            .and(header("originator", CODEX_ORIGINATOR))
            .and(header("ChatGPT-Account-Id", "acct-artist"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "models": [
                    { "slug": "gpt-5.6", "visibility": "list" },
                    { "slug": "gpt-5.5", "visibility": "list" }
                ]
            })))
            .expect(1)
            .mount(&server)
            .await;

        let creds = exchange_code(
            &auth_path,
            &server.uri(),
            "code-1",
            "verifier-1",
            "http://localhost:1455/auth/callback",
        )
        .await
        .unwrap();
        assert_eq!(creds.email.as_deref(), Some("artist@example.com"));

        // 临近过期自动续期并拉取模型列表
        let models = list_models_with(&auth_path, &server.uri(), &server.uri())
            .await
            .unwrap();
        assert_eq!(models, vec!["gpt-5.6", "gpt-5.5"]);
        assert_eq!(
            load_credentials_from(&auth_path)
                .unwrap()
                .unwrap()
                .refresh_token,
            "rt-new"
        );
        server.verify().await;
    }

    #[tokio::test]
    async fn credentials_path_is_isolated_in_plugin_data_dir_not_app_auth() {
        let _env_lock = crate::TEST_ENV_LOCK.lock().await;
        struct EnvGuard(Vec<(&'static str, Option<std::ffi::OsString>)>);
        impl Drop for EnvGuard {
            fn drop(&mut self) {
                for (key, value) in &self.0 {
                    // SAFETY: 测试内单线程恢复环境变量。
                    unsafe {
                        match value {
                            Some(value) => std::env::set_var(key, value),
                            None => std::env::remove_var(key),
                        }
                    }
                }
            }
        }
        let keys = [
            "TIANGONG_STORAGE_ROOT",
            "TIANGONG_PLUGIN_STORAGE_DATA_DIR",
            "TIANGONG_PLUGIN_ID",
        ];
        let _guard = EnvGuard(
            keys.iter()
                .map(|key| (*key, std::env::var_os(key)))
                .collect(),
        );
        let root = std::path::PathBuf::from("/tmp/tg-auth-isolation-test");
        // SAFETY: nextest 独立进程执行本测试。
        unsafe {
            std::env::set_var("TIANGONG_STORAGE_ROOT", &root);
            std::env::remove_var("TIANGONG_PLUGIN_STORAGE_DATA_DIR");
            std::env::remove_var("TIANGONG_PLUGIN_ID");
        }
        let path = credentials_path();
        assert_eq!(path, root.join("data").join(PLUGIN_ID).join(AUTH_FILE));
        assert!(
            !path.starts_with(root.join("auth")),
            "生图插件凭据不得混入宿主 auth/ 目录：{path:?}"
        );
    }

    #[test]
    fn parse_usage_extracts_windows_without_personal_fields() {
        let body = serde_json::json!({
            "user_id": "u", "account_id": "a", "email": "x@y.z",
            "plan_type": "pro",
            "rate_limit": {
                "allowed": true, "limit_reached": false,
                "primary_window": {"used_percent": 12.5, "limit_window_seconds": 18000, "reset_at": 1_791_000_000},
                "secondary_window": {"used_percent": 150, "limit_window_seconds": 604800, "reset_after_seconds": 60}
            },
            "code_review_rate_limit": {"limit_reached": true, "primary_window": {"used_percent": 100}},
            "additional_rate_limits": [
                {"limit_name": "gpt-6-astra", "rate_limit": {"primary_window": {"used_percent": 3}}}
            ],
            "credits": {"has_credits": true, "unlimited": false, "balance": "12.50"}
        });
        let usage = parse_usage(&body);
        assert_eq!(usage.plan_type.as_deref(), Some("pro"));
        assert!(usage.allowed && !usage.limit_reached);
        assert_eq!(usage.windows.len(), 2);
        assert_eq!(usage.windows[0].used_percent, 12.5);
        assert_eq!(usage.windows[0].window_seconds, Some(18000));
        assert_eq!(usage.windows[0].reset_at, Some(1_791_000_000));
        assert_eq!(usage.windows[1].used_percent, 100.0);
        assert!(usage.windows[1].reset_at.unwrap() >= now_unix() + 59);
        assert_eq!(usage.extra_limits.len(), 2);
        assert_eq!(usage.extra_limits[0].name, "代码审查");
        assert!(usage.extra_limits[0].limit_reached);
        assert_eq!(usage.extra_limits[1].name, "gpt-6-astra");
        assert_eq!(usage.credits_balance.as_deref(), Some("12.50"));
        let json = serde_json::to_string(&usage).unwrap();
        assert!(!json.contains("x@y.z") && !json.contains("account_id"));
    }

    #[test]
    fn parse_usage_tolerates_nulls() {
        let body = serde_json::json!({
            "plan_type": "plus",
            "rate_limit": {
                "allowed": true,
                "limit_reached": false,
                "primary_window": {"used_percent": 1, "limit_window_seconds": 604800, "reset_at": 1},
                "secondary_window": null
            },
            "code_review_rate_limit": null,
            "additional_rate_limits": null,
            "credits": {"has_credits": false, "unlimited": false, "balance": "0E-10"}
        });
        let usage = parse_usage(&body);
        assert_eq!(usage.windows.len(), 1);
        assert!(usage.extra_limits.is_empty());
        assert_eq!(usage.credits_balance, None);
    }

    #[tokio::test]
    async fn usage_with_refreshes_on_401_and_returns_parsed_windows() {
        use wiremock::matchers::{body_string_contains, header, method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        let tmp = tempfile::tempdir().unwrap();
        let auth_path = tmp.path().join(AUTH_FILE);

        let token_old = jwt(serde_json::json!({ "exp": now_unix() + 3600 }));
        let token_new = jwt(serde_json::json!({ "exp": now_unix() + 7200 }));
        save_credentials_to(
            &auth_path,
            &CodexCredentials {
                access_token: token_old.clone(),
                refresh_token: "rt-1".to_string(),
                expires_at: now_unix() + 3600,
                account_id: Some("acct-u".to_string()),
                email: Some("artist@example.com".to_string()),
                plan_type: Some("plus".to_string()),
                updated_at: None,
            },
        )
        .unwrap();

        Mock::given(method("GET"))
            .and(path("/usage"))
            .and(header("authorization", format!("Bearer {token_old}")))
            .respond_with(ResponseTemplate::new(401).set_body_string("expired"))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("POST"))
            .and(path("/oauth/token"))
            .and(body_string_contains("grant_type=refresh_token"))
            .and(body_string_contains("refresh_token=rt-1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": token_new,
                "refresh_token": "rt-2",
                "expires_in": 7200
            })))
            .expect(1)
            .mount(&server)
            .await;

        Mock::given(method("GET"))
            .and(path("/usage"))
            .and(header("authorization", format!("Bearer {token_new}")))
            .and(header("originator", CODEX_ORIGINATOR))
            .and(header("ChatGPT-Account-Id", "acct-u"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "plan_type": "plus",
                "rate_limit": {
                    "allowed": true,
                    "limit_reached": false,
                    "primary_window": {"used_percent": 25.0, "limit_window_seconds": 18000, "reset_at": 1_800_000_000}
                }
            })))
            .expect(1)
            .mount(&server)
            .await;

        let usage = usage_with(&auth_path, &server.uri(), &server.uri())
            .await
            .unwrap();
        assert_eq!(usage.plan_type.as_deref(), Some("plus"));
        assert!(usage.allowed && !usage.limit_reached);
        assert_eq!(usage.windows.len(), 1);
        assert_eq!(usage.windows[0].used_percent, 25.0);
        assert_eq!(
            load_credentials_from(&auth_path)
                .unwrap()
                .unwrap()
                .refresh_token,
            "rt-2"
        );
        server.verify().await;
    }
}
