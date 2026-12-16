//! ChatGPT 官方 OAuth（Sign in with ChatGPT / SIWC）登录与凭据管理。
//!
//! 遵循 OpenAI 官方 Sign in with ChatGPT（OAuth 2.0 + OIDC + PKCE + 动态客户端注册）规范：
//! - OIDC 发现：`https://auth.openai.com/.well-known/openid-configuration`（带生产端点兜底）；
//! - 开源/本地客户端动态注册：首次使用 `client_id=dynamic_agent_client` +
//!   `agent_name_hint=Tiangong` + 持久化 `ext_agent_host_id`（`urn:uuid:...`），
//!   回调取得服务端签发的 `oaiapp_*` 客户端 ID 并持久化复用；
//! - 本机回环回调：随机空闲端口 `http://127.0.0.1:<port>/auth/callback`，校验
//!   `state`、`iss`、`id_token`（`iss`/`aud`/`nonce`/`exp`）与 `chatgpt.tokens.use.direct`；
//! - 远程/无回调兜底：支持用户将浏览器跳转后的完整回调 URL 粘贴回传完成换票；
//! - 凭据落盘：`~/.tiangong/auth/chatgpt.json`（Unix 权限 0600），跨登出保留 `ext_agent_host_id`；
//! - 续期与撤销：access token 临近过期或遇 401 时串行刷新并落盘新 refresh token；
//!   登出时调用 `revocation_endpoint` 撤销 refresh token 并清理本地令牌。

use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use anyhow::{Context, Result, anyhow};
use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, mpsc, watch};

use crate::error::LlmError;

/// ChatGPT 官方 OAuth（SIWC）API 基础地址。
pub const CHATGPT_BASE_URL: &str = "https://api.openai.com/v1";
/// ChatGPT 订阅用量与授权管理页面（与 OpenAI SIWC DevKit `CHATGPT_USAGE_URL` 一致）。
pub const CHATGPT_USAGE_SETTINGS_URL: &str = "https://chatgpt.com/settings/usage";
/// 凭据目录名（位于存储根下），沙箱对插件读写双禁、仅按 `model-config.read` 放开只读。
pub const CREDENTIALS_DIR: &str = "auth";

const ISSUER: &str = "https://auth.openai.com";
const DISCOVERY_URL: &str = "https://auth.openai.com/.well-known/openid-configuration";
const DEFAULT_AUTHORIZATION_ENDPOINT: &str = "https://auth.openai.com/api/accounts/authorize";
const DEFAULT_TOKEN_ENDPOINT: &str = "https://auth.openai.com/api/accounts/oauth/token";
const DEFAULT_REVOCATION_ENDPOINT: &str = "https://auth.openai.com/api/accounts/oauth/revoke";

/// OpenAI SIWC 开源/本地客户端首次动态注册的保留占位 client_id（永不落盘复用）。
const DYNAMIC_AGENT_CLIENT_ID: &str = "dynamic_agent_client";
/// 授权确认页展示的应用名称提示（仅首次动态注册时携带）。
const AGENT_NAME_HINT: &str = "Tiangong";
/// RFC 8707 资源标识：绑定到 OpenAI 公共 API v1。
const OAUTH_RESOURCE: &str = "https://api.openai.com/v1";
/// 计划额度直用所需作用域。
const PLAN_USAGE_SCOPE: &str = "chatgpt.tokens.use.direct";
const OAUTH_SCOPE: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

const CALLBACK_PATH: &str = "/auth/callback";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const HTTP_TIMEOUT: Duration = Duration::from_secs(30);
const DISCOVERY_TIMEOUT: Duration = Duration::from_secs(5);
const REQUEST_READ_TIMEOUT: Duration = Duration::from_secs(10);
/// 响应未携带 `expires_in` 时的默认有效期（秒）。
const DEFAULT_EXPIRES_IN_SECS: i64 = 3600;
/// 提前刷新余量（秒），避免请求途中过期。
const REFRESH_MARGIN_SECS: i64 = 60;
/// `id_token` 过期时间校验允许的时钟偏差（秒）。
const ID_TOKEN_CLOCK_SKEW_SECS: i64 = 60;

/// OIDC 发现端点集合。
#[derive(Debug, Clone, PartialEq, Eq)]
struct OidcEndpoints {
    issuer: String,
    authorization_endpoint: String,
    token_endpoint: String,
    revocation_endpoint: String,
}

impl Default for OidcEndpoints {
    fn default() -> Self {
        Self {
            issuer: ISSUER.to_string(),
            authorization_endpoint: DEFAULT_AUTHORIZATION_ENDPOINT.to_string(),
            token_endpoint: DEFAULT_TOKEN_ENDPOINT.to_string(),
            revocation_endpoint: DEFAULT_REVOCATION_ENDPOINT.to_string(),
        }
    }
}

#[derive(Deserialize)]
struct DiscoveryDocument {
    #[serde(default)]
    issuer: Option<String>,
    #[serde(default)]
    authorization_endpoint: Option<String>,
    #[serde(default)]
    token_endpoint: Option<String>,
    #[serde(default)]
    revocation_endpoint: Option<String>,
}

static DISCOVERY_CACHE: LazyLock<Mutex<Option<OidcEndpoints>>> = LazyLock::new(|| Mutex::new(None));

async fn oidc_endpoints() -> OidcEndpoints {
    if let Some(cached) = DISCOVERY_CACHE.lock().await.clone() {
        return cached;
    }
    match fetch_discovery_endpoints(DISCOVERY_URL).await {
        Ok(endpoints) => {
            *DISCOVERY_CACHE.lock().await = Some(endpoints.clone());
            endpoints
        }
        Err(err) => {
            tracing::debug!(error = %err, "获取 OpenAI OIDC 发现文档失败，使用默认生产端点");
            OidcEndpoints::default()
        }
    }
}

async fn fetch_discovery_endpoints(url: &str) -> Result<OidcEndpoints> {
    let client = reqwest::Client::builder()
        .timeout(DISCOVERY_TIMEOUT)
        .user_agent(crate::headers::TIANGONG_USER_AGENT)
        .build()
        .map_err(|err| anyhow!("创建发现客户端失败：{err}"))?;
    let request = client.get(url);
    let response = crate::http::send_with_direct_retry(request, || {
        reqwest::Client::builder()
            .timeout(DISCOVERY_TIMEOUT)
            .user_agent(crate::headers::TIANGONG_USER_AGENT)
            .no_proxy()
            .build()
    })
    .await
    .context("请求 OpenAI OIDC 发现文档失败")?;
    if !response.status().is_success() {
        return Err(anyhow!(
            "OIDC 发现文档返回异常状态码：{}",
            response.status()
        ));
    }
    let doc: DiscoveryDocument = response.json().await.context("解析 OIDC 发现文档失败")?;
    let defaults = OidcEndpoints::default();
    let pick = |value: Option<String>, fallback: String| {
        value
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or(fallback)
    };
    Ok(OidcEndpoints {
        issuer: pick(doc.issuer, defaults.issuer),
        authorization_endpoint: pick(doc.authorization_endpoint, defaults.authorization_endpoint),
        token_endpoint: pick(doc.token_endpoint, defaults.token_endpoint),
        revocation_endpoint: pick(doc.revocation_endpoint, defaults.revocation_endpoint),
    })
}

/// 落盘的 ChatGPT OAuth 持久化状态（宿主机标识 + 动态客户端 ID + 当前令牌）。
#[derive(Clone, Default, Serialize, Deserialize)]
struct ChatGptAuthStore {
    /// 持久且稳定的本机宿主标识（`urn:uuid:<v4>`），跨重启与登出保留。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ext_agent_host_id: Option<String>,
    /// 服务端动态签发的客户端 ID（通常以 `oaiapp_` 开头）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_id: Option<String>,
    /// 当前登录态凭据；退出登录后清空。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    credentials: Option<ChatGptCredentials>,
}

/// 落盘的 ChatGPT OAuth 凭据。
#[derive(Clone, Default, Serialize, Deserialize)]
pub struct ChatGptCredentials {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id_token: Option<String>,
    /// access token 过期时间（Unix 秒）。
    #[serde(default)]
    pub expires_at: i64,
    /// 服务端实际授予的 scope 字符串（空格分隔）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    /// 是否获得 `chatgpt.tokens.use.direct` 计划额度使用权限。
    #[serde(default = "default_true")]
    pub plan_usage_enabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sub: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<String>,
}

fn default_true() -> bool {
    true
}

impl std::fmt::Debug for ChatGptCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatGptCredentials")
            .field("access_token", &!self.access_token.is_empty())
            .field("refresh_token", &!self.refresh_token.is_empty())
            .field("id_token", &self.id_token.is_some())
            .field("expires_at", &self.expires_at)
            .field("plan_usage_enabled", &self.plan_usage_enabled)
            .field("sub", &self.sub)
            .field("account_id", &self.account_id)
            .field("email", &self.email)
            .field("plan_type", &self.plan_type)
            .finish()
    }
}

/// 登录状态（供 UI / CLI 展示，不含任何令牌）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatGptAuthStatus {
    pub logged_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    /// 是否已授予 `chatgpt.tokens.use.direct` 订阅额度权限。
    #[serde(default)]
    pub plan_usage_enabled: bool,
    /// 是否有进行中的登录。
    pub login_pending: bool,
    /// 退出登录时若远端撤销失败，通过此字段向用户提示手动在 ChatGPT 设置中断开连接。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

/// 发起登录后返回给调用方的信息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatGptLoginStart {
    /// 需要在浏览器中打开的授权地址。
    pub url: String,
    /// 本次登录绑定的本地回环回调地址（远程场景可用于核对粘贴地址）。
    pub redirect_uri: String,
}

/// 发请求所需的访问凭据。
#[derive(Clone)]
pub struct ChatGptAccess {
    pub access_token: String,
}

impl std::fmt::Debug for ChatGptAccess {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatGptAccess")
            .field("has_token", &!self.access_token.is_empty())
            .finish()
    }
}

// ── 路径与存储 ─────────────────────────────────────────────

/// 与 `tiangong_config::io::storage_root` 保持一致（本 crate 不依赖 config）。
fn storage_root() -> PathBuf {
    if let Some(root) = std::env::var_os("TIANGONG_STORAGE_ROOT").filter(|v| !v.is_empty()) {
        return PathBuf::from(root);
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
        .join(".tiangong")
}

/// 天工保存 ChatGPT OAuth（SIWC）凭据与动态注册信息的文件路径。
pub fn credentials_path() -> PathBuf {
    storage_root().join(CREDENTIALS_DIR).join("chatgpt.json")
}

fn load_store_from(path: &Path) -> Result<ChatGptAuthStore> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(ChatGptAuthStore::default());
        }
        Err(err) => {
            return Err(err).with_context(|| format!("读取 ChatGPT 凭据失败：{}", path.display()));
        }
    };
    let mut store: ChatGptAuthStore = serde_json::from_str(&raw)
        .with_context(|| format!("解析 ChatGPT 凭据失败：{}", path.display()))?;
    // 绝不把占位符当作已签发 client_id 复用。
    if store
        .client_id
        .as_deref()
        .is_some_and(|id| id.trim().is_empty() || id.trim() == DYNAMIC_AGENT_CLIENT_ID)
    {
        store.client_id = None;
    }
    if store
        .credentials
        .as_ref()
        .is_some_and(|creds| creds.access_token.trim().is_empty())
    {
        store.credentials = None;
    }
    Ok(store)
}

fn save_store_to(path: &Path, store: &ChatGptAuthStore) -> Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| anyhow!("ChatGPT 凭据路径无效：{}", path.display()))?;
    std::fs::create_dir_all(dir).with_context(|| format!("创建凭据目录失败：{}", dir.display()))?;
    let body = serde_json::to_vec_pretty(store).context("序列化 ChatGPT 凭据失败")?;
    let tmp = path.with_extension(format!("json.tmp-{}", scru128::new()));
    if let Err(err) = write_private_file(&tmp, &body) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("写入 ChatGPT 凭据失败：{}", tmp.display()));
    }
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err).with_context(|| format!("保存 ChatGPT 凭据失败：{}", path.display()));
    }
    Ok(())
}

/// 探测凭据路径是否可写：沙箱内只读插件进程绝不能消费单次轮换的 refresh token。
fn can_write_credentials(path: &Path) -> bool {
    let Some(dir) = path.parent() else {
        return false;
    };
    if std::fs::create_dir_all(dir).is_err() {
        return false;
    }
    let probe = dir.join(format!(".chatgpt-write-probe-{}", scru128::new()));
    match write_private_file(&probe, b"") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

/// 读取已保存的凭据；未登录返回 `Ok(None)`。
pub fn load_credentials() -> Result<Option<ChatGptCredentials>> {
    Ok(load_store_from(&credentials_path())?.credentials)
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

/// 确保本机存在稳定的 `ext_agent_host_id`（`urn:uuid:<v4>`）；首次生成并落盘。
fn ensure_host_id(path: &Path) -> Result<(ChatGptAuthStore, String)> {
    let mut store = load_store_from(path)?;
    if let Some(existing) = store
        .ext_agent_host_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
    {
        return Ok((store, existing));
    }
    let host_id = generate_host_id()?;
    store.ext_agent_host_id = Some(host_id.clone());
    save_store_to(path, &store)?;
    Ok((store, host_id))
}

/// 按 OpenAI SIWC 规范生成 `urn:uuid:<UUIDv4>` 宿主标识（RFC 4122 v4）。
fn generate_host_id() -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes).map_err(|err| anyhow!("生成宿主标识随机数失败：{err}"))?;
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Ok(format!(
        "urn:uuid:{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        bytes[0],
        bytes[1],
        bytes[2],
        bytes[3],
        bytes[4],
        bytes[5],
        bytes[6],
        bytes[7],
        bytes[8],
        bytes[9],
        bytes[10],
        bytes[11],
        bytes[12],
        bytes[13],
        bytes[14],
        bytes[15],
    ))
}

// ── JWT 声明解析与校验 ─────────────────────────────────────

fn decode_jwt_payload(jwt: &str) -> Option<Value> {
    let mut parts = jwt.split('.');
    let (_, payload, _) = (parts.next()?, parts.next()?, parts.next()?);
    let bytes = URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub(super) fn non_empty_str(value: Option<&Value>) -> Option<String> {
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

fn issuer_matches(actual: &str, expected: &str) -> bool {
    actual.trim().trim_end_matches('/') == expected.trim().trim_end_matches('/')
}

fn aud_matches(aud: &Value, expected_client_id: &str) -> bool {
    match aud {
        Value::String(s) => s.trim() == expected_client_id,
        Value::Array(items) => items
            .iter()
            .filter_map(Value::as_str)
            .any(|s| s.trim() == expected_client_id),
        _ => false,
    }
}

fn first_aud_string(claims: &Value) -> Option<String> {
    match claims.get("aud") {
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            (!trimmed.is_empty()).then(|| trimmed.to_string())
        }
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .map(str::trim)
            .find(|s| !s.is_empty())
            .map(str::to_string),
        _ => None,
    }
}

/// 按 OIDC Core §3.1.3.7 校验直连令牌端点返回的 `id_token` 声明（iss/aud/nonce/exp）。
fn validate_id_token(
    id_token: &str,
    expected_issuer: &str,
    expected_client_id: &str,
    expected_nonce: &str,
) -> Result<Value> {
    let claims = decode_jwt_payload(id_token).ok_or_else(|| anyhow!("id_token 格式无效"))?;
    let iss = non_empty_str(claims.get("iss")).ok_or_else(|| anyhow!("id_token 缺少 iss 声明"))?;
    if !issuer_matches(&iss, expected_issuer) {
        return Err(anyhow!("id_token 的 iss 不匹配：{iss}"));
    }
    let aud = claims
        .get("aud")
        .ok_or_else(|| anyhow!("id_token 缺少 aud 声明"))?;
    if !aud_matches(aud, expected_client_id) {
        return Err(anyhow!("id_token 的 aud 与当前客户端不匹配"));
    }
    let nonce =
        non_empty_str(claims.get("nonce")).ok_or_else(|| anyhow!("id_token 缺少 nonce 声明"))?;
    if nonce != expected_nonce {
        return Err(anyhow!("id_token 的 nonce 校验失败，请重新登录"));
    }
    let exp = claims
        .get("exp")
        .and_then(Value::as_i64)
        .ok_or_else(|| anyhow!("id_token 缺少 exp 声明"))?;
    if exp + ID_TOKEN_CLOCK_SKEW_SECS < now_unix() {
        return Err(anyhow!("id_token 已过期，请重新登录"));
    }
    Ok(claims)
}

fn scope_contains_plan_usage(scope: &str) -> bool {
    scope
        .split_whitespace()
        .any(|token| token == PLAN_USAGE_SCOPE)
}

fn detect_plan_usage_enabled(
    response_scope: Option<&str>,
    access_claims: Option<&Value>,
    previous: Option<bool>,
) -> bool {
    if let Some(scope) = response_scope.map(str::trim).filter(|s| !s.is_empty()) {
        return scope_contains_plan_usage(scope);
    }
    if let Some(claims) = access_claims {
        if let Some(scope) = non_empty_str(claims.get("scope")) {
            return scope_contains_plan_usage(&scope);
        }
        if let Some(scp) = claims.get("scp") {
            match scp {
                Value::String(s) if !s.trim().is_empty() => return scope_contains_plan_usage(s),
                Value::Array(items) if !items.is_empty() => {
                    return items
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|s| s.trim() == PLAN_USAGE_SCOPE);
                }
                _ => {}
            }
        }
    }
    // RFC 6749 §5.1：令牌端点省略 scope 时代表已授予所请求的全部作用域。
    previous.unwrap_or(true)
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
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    client_id: Option<String>,
}

/// 由令牌响应构造（或更新）凭据；身份信息优先取 `id_token`，其次 `access_token`。
fn apply_tokens(previous: Option<ChatGptCredentials>, tokens: TokenResponse) -> ChatGptCredentials {
    let previous_plan_usage = previous.as_ref().map(|creds| creds.plan_usage_enabled);
    let previous = previous.unwrap_or_default();
    let id_claims = tokens.id_token.as_deref().and_then(decode_jwt_payload);
    let access_claims = decode_jwt_payload(&tokens.access_token);
    let claim_sources = [id_claims.as_ref(), access_claims.as_ref()];

    let sub = claim_sources
        .iter()
        .flatten()
        .find_map(|claims| non_empty_str(claims.get("sub")))
        .or(previous.sub);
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
    let name = claim_sources
        .iter()
        .flatten()
        .find_map(|claims| {
            non_empty_str(claims.get("name")).or_else(|| {
                non_empty_str(
                    claims
                        .get("https://api.openai.com/profile")
                        .and_then(|p| p.get("name")),
                )
            })
        })
        .or(previous.name);
    let plan_type = claim_sources
        .iter()
        .flatten()
        .find_map(|claims| {
            non_empty_str(auth_claims(claims).and_then(|a| a.get("chatgpt_plan_type")))
                .or_else(|| non_empty_str(claims.get("plan_type")))
        })
        .or(previous.plan_type);

    let plan_usage_enabled = detect_plan_usage_enabled(
        tokens.scope.as_deref(),
        access_claims.as_ref(),
        previous_plan_usage,
    );
    let scope = tokens
        .scope
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .or(previous.scope);

    // 以 access token 自身的 exp 为准；缺失时退回 expires_in，再退回默认有效期。
    let expires_at = access_claims
        .as_ref()
        .and_then(|claims| claims.get("exp"))
        .and_then(Value::as_i64)
        .unwrap_or_else(|| now_unix() + tokens.expires_in.unwrap_or(DEFAULT_EXPIRES_IN_SECS));

    ChatGptCredentials {
        access_token: tokens.access_token,
        refresh_token: tokens
            .refresh_token
            .filter(|token| !token.trim().is_empty())
            .unwrap_or(previous.refresh_token),
        id_token: tokens
            .id_token
            .filter(|token| !token.trim().is_empty())
            .or(previous.id_token),
        expires_at,
        scope,
        plan_usage_enabled,
        sub,
        account_id,
        email,
        name,
        plan_type,
        updated_at: Some(chrono::Local::now().naive_local().to_string()),
    }
}

pub(super) fn now_unix() -> i64 {
    chrono::Utc::now().timestamp()
}

fn needs_refresh(creds: &ChatGptCredentials) -> bool {
    creds.expires_at - now_unix() < REFRESH_MARGIN_SECS
}

fn status_from_credentials(
    creds: Option<ChatGptCredentials>,
    login_pending: bool,
    warning: Option<String>,
) -> ChatGptAuthStatus {
    match creds {
        Some(creds) => ChatGptAuthStatus {
            logged_in: true,
            email: creds.email,
            name: creds.name,
            plan_type: creds.plan_type,
            account_id: creds.account_id,
            expires_at: Some(creds.expires_at),
            plan_usage_enabled: creds.plan_usage_enabled,
            login_pending,
            warning,
        },
        None => ChatGptAuthStatus {
            login_pending,
            warning,
            ..Default::default()
        },
    }
}

// ── 状态查询 / 登出 ────────────────────────────────────────

/// 当前登录状态（只读，不触发网络请求）。
pub async fn status() -> ChatGptAuthStatus {
    let login_pending = LOGIN
        .lock()
        .await
        .as_ref()
        .is_some_and(|task| !task.abort.is_finished());
    let creds = load_credentials().ok().flatten();
    status_from_credentials(creds, login_pending, None)
}

/// 退出登录：取消进行中的登录、撤销远端 refresh token 并清理本地令牌（保留宿主机 ID）。
pub async fn logout() -> Result<ChatGptAuthStatus> {
    logout_with(&credentials_path(), None).await
}

async fn logout_with(path: &Path, endpoints: Option<&OidcEndpoints>) -> Result<ChatGptAuthStatus> {
    cancel_login().await;
    let _guard = REFRESH_LOCK.lock().await;
    let mut store = load_store_from(path).unwrap_or_default();
    let mut warning: Option<String> = None;

    if let (Some(client_id), Some(creds)) = (store.client_id.as_deref(), store.credentials.as_ref())
        && !creds.refresh_token.trim().is_empty()
    {
        let resolved_endpoints;
        let endpoints = match endpoints {
            Some(ep) => ep,
            None => {
                resolved_endpoints = oidc_endpoints().await;
                &resolved_endpoints
            }
        };
        if let Err(err) = revoke_refresh_token(
            &endpoints.revocation_endpoint,
            &creds.refresh_token,
            client_id,
        )
        .await
        {
            tracing::warn!(error = %err, "撤销 ChatGPT 远端刷新令牌失败");
            warning = Some(format!(
                "已清除本地登录凭据，但远端撤销未确认（{err}）；如需彻底断开，请在 ChatGPT 设置中手动移除天工授权。"
            ));
        }
    }

    // 按 OpenAI SIWC 规范：清除本地令牌，保留稳定的 ext_agent_host_id；
    // 同时清除 client_id，便于切换账号或重新授权时重新动态注册。
    store.credentials = None;
    store.client_id = None;
    if store.ext_agent_host_id.is_some() {
        save_store_to(path, &store)?;
    } else {
        match std::fs::remove_file(path) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => {
                return Err(err)
                    .with_context(|| format!("删除 ChatGPT 凭据失败：{}", path.display()));
            }
        }
    }
    Ok(status_from_credentials(None, false, warning))
}

async fn revoke_refresh_token(
    revocation_endpoint: &str,
    refresh_token: &str,
    client_id: &str,
) -> Result<()> {
    let params = [
        ("token", refresh_token),
        ("token_type_hint", "refresh_token"),
        ("client_id", client_id),
    ];
    let mut last_error: Option<String> = None;
    for attempt in 0..2 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(400)).await;
        }
        match post_form(revocation_endpoint, &params).await {
            Ok(response) => {
                let status = response.status();
                if status.is_success() {
                    return Ok(());
                }
                let body = response.text().await.unwrap_or_default();
                let preview: String = body.chars().take(200).collect();
                last_error = Some(format!("{status}: {preview}"));
                if status.is_client_error() {
                    break;
                }
            }
            Err(err) => {
                last_error = Some(err.to_string());
            }
        }
    }
    Err(anyhow!(
        "{}",
        last_error.unwrap_or_else(|| "撤销请求失败".to_string())
    ))
}

// ── 访问令牌 / 刷新 ────────────────────────────────────────

/// 串行化刷新与写盘，避免并发请求重复刷新导致 refresh token 轮换冲突。
static REFRESH_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

/// 授权请求客户端；`no_proxy` 为 true 时禁用代理，供直连重试使用（#662）。
pub(super) fn http_client(no_proxy: bool) -> Result<reqwest::Client, LlmError> {
    let mut builder = reqwest::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .user_agent(crate::headers::TIANGONG_USER_AGENT);
    if no_proxy {
        builder = builder.no_proxy();
    }
    builder
        .build()
        .map_err(|err| LlmError::Transport(format!("创建 HTTP 客户端失败：{err}")))
}

fn not_logged_in() -> LlmError {
    LlmError::Authentication(
        "尚未登录 ChatGPT 账号，请在「设置 → 模型配置 → ChatGPT」中使用 OAuth 登录".to_string(),
    )
}

fn plan_usage_not_granted() -> LlmError {
    LlmError::Authentication(
        "当前 ChatGPT 登录未授予订阅额度权限（chatgpt.tokens.use.direct），请在「设置 → 模型配置 → ChatGPT」重新登录并允许使用订阅额度".to_string(),
    )
}

fn token_expired_readonly() -> LlmError {
    LlmError::Authentication(
        "ChatGPT 登录令牌已过期：请在「设置 → 模型配置 → ChatGPT」点击「刷新令牌」后重试"
            .to_string(),
    )
}

/// 手动刷新令牌（模型管理中的「刷新令牌」按钮）。
pub async fn refresh_now() -> Result<ChatGptAuthStatus> {
    access(true).await.map_err(|err| anyhow!("{err}"))?;
    Ok(status().await)
}

/// 主 agent 取用访问凭据：临近过期或 `force_refresh`（请求返回 401）时自动续期。
pub async fn access(force_refresh: bool) -> Result<ChatGptAccess, LlmError> {
    access_with(&credentials_path(), None, force_refresh).await
}

async fn access_with(
    path: &Path,
    endpoints: Option<&OidcEndpoints>,
    force_refresh: bool,
) -> Result<ChatGptAccess, LlmError> {
    let _guard = REFRESH_LOCK.lock().await;
    let mut store =
        load_store_from(path).map_err(|err| LlmError::Configuration(err.to_string()))?;
    let mut creds = store.credentials.clone().ok_or_else(not_logged_in)?;
    if !creds.plan_usage_enabled {
        return Err(plan_usage_not_granted());
    }
    if force_refresh || needs_refresh(&creds) {
        if !can_write_credentials(path) {
            if creds.expires_at > now_unix() && !force_refresh {
                return Ok(ChatGptAccess {
                    access_token: creds.access_token,
                });
            }
            return Err(token_expired_readonly());
        }
        let resolved_endpoints;
        let endpoints = match endpoints {
            Some(ep) => ep,
            None => {
                resolved_endpoints = oidc_endpoints().await;
                &resolved_endpoints
            }
        };
        creds = refresh_credentials(path, endpoints, &mut store, creds).await?;
    }
    if !creds.plan_usage_enabled {
        return Err(plan_usage_not_granted());
    }
    Ok(ChatGptAccess {
        access_token: creds.access_token,
    })
}

/// 只读取用访问凭据：不刷新、不写盘（供沙箱只读进程调用）。
pub fn access_readonly() -> Result<ChatGptAccess, LlmError> {
    let creds = load_credentials()
        .map_err(|err| LlmError::Configuration(err.to_string()))?
        .ok_or_else(not_logged_in)?;
    if !creds.plan_usage_enabled {
        return Err(plan_usage_not_granted());
    }
    if creds.expires_at <= now_unix() {
        return Err(token_expired_readonly());
    }
    Ok(ChatGptAccess {
        access_token: creds.access_token,
    })
}

async fn post_form(url: &str, params: &[(&str, &str)]) -> Result<reqwest::Response, LlmError> {
    let body = url::form_urlencoded::Serializer::new(String::new())
        .extend_pairs(params)
        .finish();
    let request = http_client(false)?
        .post(url)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/x-www-form-urlencoded",
        )
        .body(body);
    crate::http::send_with_direct_retry(request, || http_client(true))
        .await
        .map_err(|err| LlmError::Transport(format!("请求 OpenAI 授权服务失败：{err}")))
}

async fn refresh_credentials(
    path: &Path,
    endpoints: &OidcEndpoints,
    store: &mut ChatGptAuthStore,
    creds: ChatGptCredentials,
) -> Result<ChatGptCredentials, LlmError> {
    if creds.refresh_token.trim().is_empty() {
        return Err(LlmError::Authentication(
            "ChatGPT 登录已过期且缺少刷新令牌，请重新登录".to_string(),
        ));
    }
    let Some(client_id) = store
        .client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != DYNAMIC_AGENT_CLIENT_ID)
        .map(str::to_string)
    else {
        return Err(LlmError::Authentication(
            "ChatGPT 登录缺少已注册的客户端标识，请重新登录".to_string(),
        ));
    };

    let response = post_form(
        &endpoints.token_endpoint,
        &[
            ("grant_type", "refresh_token"),
            ("refresh_token", creds.refresh_token.as_str()),
            ("client_id", client_id.as_str()),
            ("resource", OAUTH_RESOURCE),
        ],
    )
    .await?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let preview: String = body.chars().take(300).collect();
        tracing::warn!(status = status.as_u16(), body = %preview, "刷新 ChatGPT OAuth 令牌失败");
        if status.is_client_error() {
            let lower = body.to_ascii_lowercase();
            if lower.contains("invalid_client") {
                store.credentials = None;
                store.client_id = None;
                let _ = save_store_to(path, store);
            } else if lower.contains("invalid_grant") {
                store.credentials = None;
                let _ = save_store_to(path, store);
            }
            return Err(LlmError::Authentication(format!(
                "ChatGPT 登录已失效（{status}），请重新登录：{preview}"
            )));
        }
        return Err(LlmError::Transport(format!(
            "刷新 ChatGPT 登录失败（{status}）：{preview}"
        )));
    }

    let tokens: TokenResponse = response
        .json()
        .await
        .map_err(|err| LlmError::Serialization(format!("解析刷新响应失败：{err}")))?;
    let next = apply_tokens(Some(creds), tokens);
    store.credentials = Some(next.clone());
    save_store_to(path, store).map_err(|err| LlmError::Configuration(err.to_string()))?;
    tracing::info!(expires_at = next.expires_at, "ChatGPT OAuth 登录已刷新");
    Ok(next)
}

/// 用授权码换取令牌、校验 `id_token` 并持久化动态客户端 ID 与凭据。
#[allow(clippy::too_many_arguments)]
async fn exchange_code(
    path: &Path,
    endpoints: &OidcEndpoints,
    code: &str,
    verifier: &str,
    redirect_uri: &str,
    expected_nonce: &str,
    requested_client_id: &str,
    callback_client_id: Option<&str>,
) -> Result<ChatGptAuthStatus> {
    // 优先采用回调中服务端动态签发的 client_id（oaiapp_*）；若非首次动态注册则复用已保存 client_id。
    let exchange_client_id = callback_client_id
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != DYNAMIC_AGENT_CLIENT_ID)
        .unwrap_or(requested_client_id);

    let response = post_form(
        &endpoints.token_endpoint,
        &[
            ("grant_type", "authorization_code"),
            ("code", code),
            ("redirect_uri", redirect_uri),
            ("client_id", exchange_client_id),
            ("code_verifier", verifier),
            ("resource", OAUTH_RESOURCE),
        ],
    )
    .await
    .map_err(|err| anyhow!("{err}"))?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        let preview: String = body.chars().take(300).collect();
        if status.is_client_error() && body.to_ascii_lowercase().contains("invalid_client") {
            clear_saved_client_id(path).await;
        }
        return Err(anyhow!("换取 ChatGPT 令牌失败（{status}）：{preview}"));
    }

    let tokens: TokenResponse = response.json().await.context("解析令牌响应失败")?;
    let id_claims_preview = tokens.id_token.as_deref().and_then(decode_jwt_payload);
    // 确认最终签发的永久 client_id：回调 > 响应字段 > id_token.aud > 请求时已保存的 client_id。
    let issued_client_id = callback_client_id
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != DYNAMIC_AGENT_CLIENT_ID)
        .map(str::to_string)
        .or_else(|| {
            tokens
                .client_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && *s != DYNAMIC_AGENT_CLIENT_ID)
                .map(str::to_string)
        })
        .or_else(|| {
            id_claims_preview
                .as_ref()
                .and_then(first_aud_string)
                .filter(|s| s != DYNAMIC_AGENT_CLIENT_ID)
        })
        .or_else(|| {
            (requested_client_id != DYNAMIC_AGENT_CLIENT_ID)
                .then(|| requested_client_id.to_string())
        })
        .ok_or_else(|| anyhow!("OpenAI 授权响应未返回已签发的 client_id，请重试登录"))?;

    if let Some(id_token) = tokens.id_token.as_deref() {
        validate_id_token(
            id_token,
            &endpoints.issuer,
            &issued_client_id,
            expected_nonce,
        )?;
    }

    let creds = apply_tokens(None, tokens);
    {
        let _guard = REFRESH_LOCK.lock().await;
        let (mut store, _) = ensure_host_id(path)?;
        store.client_id = Some(issued_client_id);
        store.credentials = Some(creds.clone());
        save_store_to(path, &store)?;
    }
    tracing::info!(
        sub = ?creds.sub,
        plan_usage_enabled = creds.plan_usage_enabled,
        "ChatGPT OAuth 登录完成"
    );
    Ok(status_from_credentials(Some(creds), false, None))
}

async fn clear_saved_client_id(path: &Path) {
    let _guard = REFRESH_LOCK.lock().await;
    if let Ok(mut store) = load_store_from(path)
        && store.client_id.take().is_some()
    {
        let _ = save_store_to(path, &store);
    }
}

// ── 登录任务管理 ───────────────────────────────────────────

type LoginOutcome = Option<Result<ChatGptAuthStatus, String>>;

struct LoginTask {
    abort: tokio::task::AbortHandle,
    result: watch::Receiver<LoginOutcome>,
    manual_tx: mpsc::Sender<String>,
}

static LOGIN: LazyLock<Mutex<Option<LoginTask>>> = LazyLock::new(|| Mutex::new(None));

fn spawn_login_task<F>(timeout: Duration, manual_tx: mpsc::Sender<String>, flow: F) -> LoginTask
where
    F: std::future::Future<Output = Result<ChatGptAuthStatus>> + Send + 'static,
{
    let (tx, rx) = watch::channel(None);
    let handle = tokio::spawn(async move {
        let outcome = match tokio::time::timeout(timeout, flow).await {
            Ok(Ok(status)) => Ok(status),
            Ok(Err(err)) => Err(format!("{err:#}")),
            Err(_) => Err("登录超时，请重新发起".to_string()),
        };
        if let Err(err) = &outcome {
            tracing::warn!(error = %err, "ChatGPT OAuth 登录未完成");
        }
        let _ = tx.send(Some(outcome));
    });
    LoginTask {
        abort: handle.abort_handle(),
        result: rx,
        manual_tx,
    }
}

/// 等待进行中的登录完成。
pub async fn wait_login() -> Result<ChatGptAuthStatus> {
    let mut rx = LOGIN
        .lock()
        .await
        .as_ref()
        .map(|task| task.result.clone())
        .ok_or_else(|| anyhow!("没有进行中的 ChatGPT 登录"))?;
    let outcome = rx
        .wait_for(Option::is_some)
        .await
        .map_err(|_| anyhow!("ChatGPT 登录已取消"))?
        .clone()
        .unwrap_or_else(|| Err("ChatGPT 登录已取消".to_string()));
    outcome.map_err(|err| anyhow!(err))
}

/// 手动提交浏览器跳转后的完整回调 URL（供远程网页配置页或回环受阻场景使用）。
pub async fn complete_callback_url(callback_url: &str) -> Result<ChatGptAuthStatus> {
    let trimmed = callback_url.trim();
    if trimmed.is_empty() {
        return Err(anyhow!("请粘贴浏览器跳转后的完整回调 URL"));
    }
    let tx = LOGIN
        .lock()
        .await
        .as_ref()
        .map(|task| task.manual_tx.clone())
        .ok_or_else(|| anyhow!("没有进行中的 ChatGPT 登录，请先点击「登录 ChatGPT」"))?;
    tx.send(trimmed.to_string())
        .await
        .map_err(|_| anyhow!("当前登录会话已结束，请重新发起登录"))?;
    wait_login().await
}

/// 取消进行中的登录（释放回调端口）。
pub async fn cancel_login() {
    if let Some(task) = LOGIN.lock().await.take() {
        task.abort.abort();
    }
}

// ── 浏览器登录（SIWC PKCE + 动态客户端注册） ───────────────

fn random_bytes(len: usize) -> Result<Vec<u8>> {
    let mut bytes = vec![0u8; len];
    getrandom::fill(&mut bytes).map_err(|err| anyhow!("生成随机数失败：{err}"))?;
    Ok(bytes)
}

/// PKCE code_verifier：43 位 unreserved 字符（RFC 7636）。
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

struct AuthorizeRequestParams<'a> {
    authorization_endpoint: &'a str,
    client_id: &'a str,
    dynamic_registration: bool,
    ext_agent_host_id: &'a str,
    redirect_uri: &'a str,
    challenge: &'a str,
    state: &'a str,
    nonce: &'a str,
    id_token_hint: Option<&'a str>,
}

fn build_authorize_url(params: &AuthorizeRequestParams<'_>) -> Result<String> {
    let mut query: Vec<(&str, &str)> = vec![
        ("response_type", "code"),
        ("client_id", params.client_id),
        ("redirect_uri", params.redirect_uri),
        ("scope", OAUTH_SCOPE),
        ("resource", OAUTH_RESOURCE),
        ("code_challenge", params.challenge),
        ("code_challenge_method", "S256"),
        ("state", params.state),
        ("nonce", params.nonce),
        ("ext_agent_host_id", params.ext_agent_host_id),
    ];
    if params.dynamic_registration {
        query.push(("agent_name_hint", AGENT_NAME_HINT));
    } else if let Some(hint) = params
        .id_token_hint
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        query.push(("id_token_hint", hint));
    }
    let url = url::Url::parse_with_params(params.authorization_endpoint, query)
        .context("构建授权地址失败")?;
    Ok(url.into())
}

/// 发起 ChatGPT OAuth 浏览器登录：绑定 `127.0.0.1` 随机空闲端口并返回授权地址。
///
/// 重复调用会取消上一次未完成的登录。
pub async fn start_browser_login() -> Result<ChatGptLoginStart> {
    let endpoints = oidc_endpoints().await;
    start_browser_login_with(credentials_path(), endpoints).await
}

async fn start_browser_login_with(
    path: PathBuf,
    endpoints: OidcEndpoints,
) -> Result<ChatGptLoginStart> {
    let mut guard = LOGIN.lock().await;
    if let Some(previous) = guard.take() {
        previous.abort.abort();
        tokio::task::yield_now().await;
    }

    let (store, host_id) = {
        let _lock = REFRESH_LOCK.lock().await;
        ensure_host_id(&path)?
    };
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .context("启动本地 OAuth 回调监听失败")?;
    let port = listener
        .local_addr()
        .context("获取本地回调端口失败")?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{port}{CALLBACK_PATH}");

    let verifier = generate_verifier()?;
    let state = URL_SAFE_NO_PAD.encode(random_bytes(32)?);
    let nonce = URL_SAFE_NO_PAD.encode(random_bytes(32)?);
    let challenge = pkce_challenge(&verifier);

    let saved_client_id = store
        .client_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != DYNAMIC_AGENT_CLIENT_ID)
        .map(str::to_string);
    let dynamic_registration = saved_client_id.is_none();
    let requested_client_id = saved_client_id
        .clone()
        .unwrap_or_else(|| DYNAMIC_AGENT_CLIENT_ID.to_string());
    let id_token_hint = store
        .credentials
        .as_ref()
        .and_then(|c| c.id_token.as_deref());

    let url = build_authorize_url(&AuthorizeRequestParams {
        authorization_endpoint: &endpoints.authorization_endpoint,
        client_id: &requested_client_id,
        dynamic_registration,
        ext_agent_host_id: &host_id,
        redirect_uri: &redirect_uri,
        challenge: &challenge,
        state: &state,
        nonce: &nonce,
        id_token_hint,
    })?;

    let (manual_tx, manual_rx) = mpsc::channel::<String>(4);
    let flow = serve_login_callback(
        path,
        endpoints,
        listener,
        manual_rx,
        CallbackContext {
            state,
            nonce,
            verifier,
            redirect_uri: redirect_uri.clone(),
            requested_client_id,
        },
    );
    *guard = Some(spawn_login_task(LOGIN_TIMEOUT, manual_tx, flow));
    Ok(ChatGptLoginStart { url, redirect_uri })
}

struct CallbackContext {
    state: String,
    nonce: String,
    verifier: String,
    redirect_uri: String,
    requested_client_id: String,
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
    let url = url::Url::parse(&format!("http://127.0.0.1{target}")).ok()?;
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

fn parse_manual_callback_query(input: &str) -> Result<Vec<(String, String)>> {
    let trimmed = input.trim();
    let parsed = if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
        url::Url::parse(trimmed).context("回调 URL 格式无效")?
    } else if trimmed.starts_with('/') {
        url::Url::parse(&format!("http://127.0.0.1{trimmed}")).context("回调路径格式无效")?
    } else if trimmed.starts_with('?') {
        url::Url::parse(&format!("http://127.0.0.1{CALLBACK_PATH}{trimmed}"))
            .context("回调查询参数格式无效")?
    } else {
        url::Url::parse(&format!("http://127.0.0.1{CALLBACK_PATH}?{trimmed}"))
            .context("回调查询参数格式无效")?
    };
    Ok(parsed.query_pairs().into_owned().collect())
}

enum CallbackValidation {
    Ok {
        code: String,
        callback_client_id: Option<String>,
    },
    Failed {
        http_status: &'static str,
        user_message: String,
        error: anyhow::Error,
        clear_client_id: bool,
    },
}

fn validate_callback_query(
    query: &[(String, String)],
    expected_state: &str,
    expected_issuer: &str,
) -> CallbackValidation {
    if let Some(error) = query_value(query, "error") {
        let detail = query_value(query, "error_description").unwrap_or(error);
        return CallbackValidation::Failed {
            http_status: "200 OK",
            user_message: detail.to_string(),
            error: anyhow!("授权失败：{detail}"),
            clear_client_id: error == "invalid_client",
        };
    }
    if let Some(iss) = query_value(query, "iss")
        && !issuer_matches(iss, expected_issuer)
    {
        return CallbackValidation::Failed {
            http_status: "400 Bad Request",
            user_message: "授权签发方（iss）校验失败，请重新发起登录。".to_string(),
            error: anyhow!("登录回调 iss 校验失败：{iss}"),
            clear_client_id: false,
        };
    }
    let Some(code) = query_value(query, "code").map(str::to_string) else {
        return CallbackValidation::Failed {
            http_status: "400 Bad Request",
            user_message: "缺少授权码。".to_string(),
            error: anyhow!("登录回调缺少授权码"),
            clear_client_id: false,
        };
    };
    if query_value(query, "state") != Some(expected_state) {
        return CallbackValidation::Failed {
            http_status: "400 Bad Request",
            user_message: "state 校验失败，请重新发起登录。".to_string(),
            error: anyhow!("登录回调 state 校验失败"),
            clear_client_id: false,
        };
    }
    let callback_client_id = query_value(query, "client_id").map(str::to_string);
    CallbackValidation::Ok {
        code,
        callback_client_id,
    }
}

async fn serve_login_callback(
    path: PathBuf,
    endpoints: OidcEndpoints,
    listener: TcpListener,
    mut manual_rx: mpsc::Receiver<String>,
    ctx: CallbackContext,
) -> Result<ChatGptAuthStatus> {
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
            Some(manual_url) = manual_rx.recv() => {
                let query = parse_manual_callback_query(&manual_url)?;
                match validate_callback_query(&query, &ctx.state, &endpoints.issuer) {
                    CallbackValidation::Failed { error, clear_client_id, .. } => {
                        if clear_client_id {
                            clear_saved_client_id(&path).await;
                        }
                        return Err(error);
                    }
                    CallbackValidation::Ok { code, callback_client_id } => {
                        return exchange_code(
                            &path,
                            &endpoints,
                            &code,
                            &ctx.verifier,
                            &ctx.redirect_uri,
                            &ctx.nonce,
                            &ctx.requested_client_id,
                            callback_client_id.as_deref(),
                        ).await;
                    }
                }
            }
            Some(request) = rx.recv() => {
                if request.path == "/cancel" {
                    respond_html(request.stream, "200 OK", "已取消", "登录已取消。").await;
                    return Err(anyhow!("ChatGPT 登录已取消"));
                }
                if request.path != CALLBACK_PATH {
                    respond_html(request.stream, "404 Not Found", "Not Found", "").await;
                    continue;
                }
                match validate_callback_query(&request.query, &ctx.state, &endpoints.issuer) {
                    CallbackValidation::Failed { http_status, user_message, error, clear_client_id } => {
                        if clear_client_id {
                            clear_saved_client_id(&path).await;
                        }
                        respond_html(request.stream, http_status, "登录失败", &user_message).await;
                        return Err(error);
                    }
                    CallbackValidation::Ok { code, callback_client_id } => {
                        return match exchange_code(
                            &path,
                            &endpoints,
                            &code,
                            &ctx.verifier,
                            &ctx.redirect_uri,
                            &ctx.nonce,
                            &ctx.requested_client_id,
                            callback_client_id.as_deref(),
                        ).await {
                            Ok(status) => {
                                respond_html(
                                    request.stream,
                                    "200 OK",
                                    "登录成功",
                                    "已完成 ChatGPT 账号授权，可以关闭此页面返回天工。",
                                ).await;
                                Ok(status)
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
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    static TEST_LOGIN_SERIAL: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

    fn jwt(claims: Value) -> String {
        format!(
            "e30.{}.sig",
            URL_SAFE_NO_PAD.encode(serde_json::to_vec(&claims).unwrap())
        )
    }

    fn temp_store_path() -> (PathBuf, PathBuf) {
        let dir = std::env::temp_dir().join(format!("tg-chatgpt-auth-{}", scru128::new()));
        let path = dir.join("auth").join("chatgpt.json");
        (dir, path)
    }

    #[test]
    fn host_id_uses_urn_uuid_v4_format() {
        let id = generate_host_id().unwrap();
        assert!(id.starts_with("urn:uuid:"), "{id}");
        let raw = id.strip_prefix("urn:uuid:").unwrap();
        let parts: Vec<&str> = raw.split('-').collect();
        assert_eq!(parts.len(), 5, "{id}");
        assert_eq!(parts[0].len(), 8);
        assert_eq!(parts[1].len(), 4);
        assert_eq!(parts[2].len(), 4);
        assert!(parts[2].starts_with('4'), "应为 UUIDv4：{id}");
        assert_eq!(parts[3].len(), 4);
        assert!(
            matches!(parts[3].chars().next(), Some('8' | '9' | 'a' | 'b')),
            "应为 RFC 4122 变体：{id}"
        );
        assert_eq!(parts[4].len(), 12);
    }

    #[test]
    fn build_authorize_url_distinguishes_dynamic_registration_and_reauth() {
        let first = build_authorize_url(&AuthorizeRequestParams {
            authorization_endpoint: DEFAULT_AUTHORIZATION_ENDPOINT,
            client_id: DYNAMIC_AGENT_CLIENT_ID,
            dynamic_registration: true,
            ext_agent_host_id: "urn:uuid:11111111-1111-4111-8111-111111111111",
            redirect_uri: "http://127.0.0.1:54321/auth/callback",
            challenge: "chal-1",
            state: "st-1",
            nonce: "nn-1",
            id_token_hint: Some("ignored-on-first"),
        })
        .unwrap();
        let parsed = url::Url::parse(&first).unwrap();
        let pairs: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(parsed.path(), "/api/accounts/authorize");
        assert_eq!(pairs["client_id"], DYNAMIC_AGENT_CLIENT_ID);
        assert_eq!(pairs["agent_name_hint"], AGENT_NAME_HINT);
        assert_eq!(pairs["resource"], OAUTH_RESOURCE);
        assert_eq!(pairs["scope"], OAUTH_SCOPE);
        assert_eq!(pairs["nonce"], "nn-1");
        assert!(!pairs.contains_key("id_token_hint"));

        let reauth = build_authorize_url(&AuthorizeRequestParams {
            authorization_endpoint: DEFAULT_AUTHORIZATION_ENDPOINT,
            client_id: "oaiapp_saved123",
            dynamic_registration: false,
            ext_agent_host_id: "urn:uuid:11111111-1111-4111-8111-111111111111",
            redirect_uri: "http://127.0.0.1:54321/auth/callback",
            challenge: "chal-2",
            state: "st-2",
            nonce: "nn-2",
            id_token_hint: Some("prev-id-token"),
        })
        .unwrap();
        let parsed = url::Url::parse(&reauth).unwrap();
        let pairs: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        assert_eq!(pairs["client_id"], "oaiapp_saved123");
        assert!(!pairs.contains_key("agent_name_hint"));
        assert_eq!(pairs["id_token_hint"], "prev-id-token");
    }

    #[test]
    fn pkce_challenge_matches_rfc7636_vector() {
        assert_eq!(
            pkce_challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
        assert_eq!(generate_verifier().unwrap().len(), 43);
    }

    #[test]
    fn id_token_validation_enforces_iss_aud_nonce_and_exp() {
        let valid = jwt(serde_json::json!({
            "iss": "https://auth.openai.com",
            "aud": "oaiapp_abc",
            "nonce": "n-1",
            "exp": now_unix() + 600,
            "sub": "user-1",
            "email": "user@example.com"
        }));
        assert!(validate_id_token(&valid, "https://auth.openai.com", "oaiapp_abc", "n-1").is_ok());
        assert!(validate_id_token(&valid, "https://evil.example", "oaiapp_abc", "n-1").is_err());
        assert!(
            validate_id_token(&valid, "https://auth.openai.com", "oaiapp_other", "n-1").is_err()
        );
        assert!(
            validate_id_token(&valid, "https://auth.openai.com", "oaiapp_abc", "wrong").is_err()
        );

        let expired = jwt(serde_json::json!({
            "iss": "https://auth.openai.com",
            "aud": ["oaiapp_abc"],
            "nonce": "n-1",
            "exp": now_unix() - 600
        }));
        assert!(
            validate_id_token(&expired, "https://auth.openai.com", "oaiapp_abc", "n-1").is_err()
        );
    }

    #[test]
    fn plan_usage_scope_detection_handles_granted_and_declined() {
        assert!(detect_plan_usage_enabled(
            Some("openid profile email offline_access chatgpt.tokens.use.direct"),
            None,
            None,
        ));
        assert!(!detect_plan_usage_enabled(
            Some("openid profile email"),
            None,
            None,
        ));
        let jwt_with = serde_json::json!({ "scp": ["openid", "chatgpt.tokens.use.direct"] });
        let jwt_without = serde_json::json!({ "scp": ["openid", "email"] });
        assert!(detect_plan_usage_enabled(None, Some(&jwt_with), None));
        assert!(!detect_plan_usage_enabled(None, Some(&jwt_without), None));
        assert!(detect_plan_usage_enabled(None, None, None));
    }

    #[tokio::test]
    async fn full_dynamic_registration_refresh_and_revoke_lifecycle() {
        let _serial = TEST_LOGIN_SERIAL.lock().await;
        use wiremock::matchers::{body_string_contains, method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        let (root_dir, store_path) = temp_store_path();

        let id_token = jwt(serde_json::json!({
            "iss": server.uri(),
            "aud": "oaiapp_issued_001",
            "nonce": "test-nonce",
            "exp": now_unix() + 3600,
            "sub": "user-sub-1",
            "email": "alice@example.com",
            "name": "Alice",
            "https://api.openai.com/auth": {
                "chatgpt_account_id": "acct-99",
                "chatgpt_plan_type": "plus"
            }
        }));
        let access_1 = jwt(serde_json::json!({ "exp": now_unix() + 10 }));
        let access_2 = jwt(serde_json::json!({ "exp": now_unix() + 3600 }));

        // 1. 授权码换票
        Mock::given(method("POST"))
            .and(path("/api/accounts/oauth/token"))
            .and(body_string_contains("grant_type=authorization_code"))
            .and(body_string_contains("client_id=oaiapp_issued_001"))
            .and(body_string_contains("code=auth-code-xyz"))
            .and(body_string_contains("resource=https%3A%2F%2Fapi.openai.com%2Fv1"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": access_1,
                "refresh_token": "rt-1",
                "id_token": id_token,
                "expires_in": 10,
                "scope": "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
            })))
            .expect(1)
            .mount(&server)
            .await;

        // 2. 自动续期 + refresh_token 轮换
        Mock::given(method("POST"))
            .and(path("/api/accounts/oauth/token"))
            .and(body_string_contains("grant_type=refresh_token"))
            .and(body_string_contains("refresh_token=rt-1"))
            .and(body_string_contains("client_id=oaiapp_issued_001"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": access_2,
                "refresh_token": "rt-2",
                "expires_in": 3600,
                "scope": "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
            })))
            .expect(1)
            .mount(&server)
            .await;

        // 3. 登出撤销 refresh_token
        Mock::given(method("POST"))
            .and(path("/api/accounts/oauth/revoke"))
            .and(body_string_contains("token=rt-2"))
            .and(body_string_contains("token_type_hint=refresh_token"))
            .and(body_string_contains("client_id=oaiapp_issued_001"))
            .respond_with(ResponseTemplate::new(200))
            .expect(1)
            .mount(&server)
            .await;

        let endpoints = OidcEndpoints {
            issuer: server.uri(),
            authorization_endpoint: format!("{}/api/accounts/authorize", server.uri()),
            token_endpoint: format!("{}/api/accounts/oauth/token", server.uri()),
            revocation_endpoint: format!("{}/api/accounts/oauth/revoke", server.uri()),
        };

        let status = exchange_code(
            &store_path,
            &endpoints,
            "auth-code-xyz",
            "verifier-1",
            "http://127.0.0.1:12345/auth/callback",
            "test-nonce",
            DYNAMIC_AGENT_CLIENT_ID,
            Some("oaiapp_issued_001"),
        )
        .await
        .unwrap();
        assert!(status.logged_in);
        assert!(status.plan_usage_enabled);
        assert_eq!(status.email.as_deref(), Some("alice@example.com"));
        assert_eq!(status.plan_type.as_deref(), Some("plus"));

        let saved_host_id = load_store_from(&store_path)
            .unwrap()
            .ext_agent_host_id
            .expect("host_id 应已落盘");
        assert_eq!(
            load_store_from(&store_path).unwrap().client_id.as_deref(),
            Some("oaiapp_issued_001")
        );

        // access_1 剩余 10s (< 60s 余量)，自动触发续期并轮换 rt-1 → rt-2。
        let token = access_with(&store_path, Some(&endpoints), false)
            .await
            .unwrap();
        assert_eq!(token.access_token, access_2);
        assert_eq!(
            load_store_from(&store_path)
                .unwrap()
                .credentials
                .unwrap()
                .refresh_token,
            "rt-2"
        );

        // 登出撤销 rt-2，清理本地令牌与 client_id，但保留稳定 host_id。
        let after_logout = logout_with(&store_path, Some(&endpoints)).await.unwrap();
        assert!(!after_logout.logged_in);
        assert!(after_logout.warning.is_none());
        let after_store = load_store_from(&store_path).unwrap();
        assert!(after_store.credentials.is_none());
        assert!(after_store.client_id.is_none());
        assert_eq!(
            after_store.ext_agent_host_id.as_deref(),
            Some(saved_host_id.as_str())
        );

        server.verify().await;
        let _ = std::fs::remove_dir_all(&root_dir);
    }

    #[tokio::test]
    async fn loopback_callback_completes_login_and_validates_iss_and_state() {
        let _serial = TEST_LOGIN_SERIAL.lock().await;
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        let (root_dir, store_path) = temp_store_path();
        let endpoints = OidcEndpoints {
            issuer: server.uri(),
            authorization_endpoint: format!("{}/api/accounts/authorize", server.uri()),
            token_endpoint: format!("{}/api/accounts/oauth/token", server.uri()),
            revocation_endpoint: format!("{}/api/accounts/oauth/revoke", server.uri()),
        };

        let start = start_browser_login_with(store_path.clone(), endpoints)
            .await
            .unwrap();
        let parsed = url::Url::parse(&start.url).unwrap();
        let pairs: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        let state = pairs["state"].clone();
        let nonce = pairs["nonce"].clone();
        assert!(start.redirect_uri.starts_with("http://127.0.0.1:"));

        let id_token = jwt(serde_json::json!({
            "iss": server.uri(),
            "aud": "oaiapp_loopback_1",
            "nonce": nonce,
            "exp": now_unix() + 3600,
            "sub": "u-loop",
            "email": "loop@example.com"
        }));
        Mock::given(method("POST"))
            .and(path("/api/accounts/oauth/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": jwt(serde_json::json!({ "exp": now_unix() + 3600 })),
                "refresh_token": "rt-loop",
                "id_token": id_token,
                "scope": "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
            })))
            .expect(1)
            .mount(&server)
            .await;

        let callback_url = url::Url::parse_with_params(
            &start.redirect_uri,
            [
                ("code", "code-loop"),
                ("state", state.as_str()),
                ("client_id", "oaiapp_loopback_1"),
                ("iss", server.uri().as_str()),
            ],
        )
        .unwrap();
        let resp = reqwest::Client::builder()
            .no_proxy()
            .build()
            .unwrap()
            .get(callback_url)
            .send()
            .await
            .unwrap();
        assert!(resp.status().is_success());

        let status = wait_login().await.unwrap();
        assert!(status.logged_in);
        assert_eq!(status.email.as_deref(), Some("loop@example.com"));

        server.verify().await;
        let _ = std::fs::remove_dir_all(&root_dir);
    }

    #[tokio::test]
    async fn manual_callback_url_completes_login_for_remote_flow() {
        let _serial = TEST_LOGIN_SERIAL.lock().await;
        use wiremock::matchers::{method, path};
        use wiremock::{Mock, MockServer, ResponseTemplate};

        let server = MockServer::start().await;
        let (root_dir, store_path) = temp_store_path();
        let endpoints = OidcEndpoints {
            issuer: server.uri(),
            authorization_endpoint: format!("{}/api/accounts/authorize", server.uri()),
            token_endpoint: format!("{}/api/accounts/oauth/token", server.uri()),
            revocation_endpoint: format!("{}/api/accounts/oauth/revoke", server.uri()),
        };

        let start = start_browser_login_with(store_path.clone(), endpoints)
            .await
            .unwrap();
        let parsed = url::Url::parse(&start.url).unwrap();
        let pairs: std::collections::HashMap<_, _> = parsed.query_pairs().into_owned().collect();
        let state = pairs["state"].clone();
        let nonce = pairs["nonce"].clone();

        let id_token = jwt(serde_json::json!({
            "iss": server.uri(),
            "aud": "oaiapp_remote_1",
            "nonce": nonce,
            "exp": now_unix() + 3600,
            "sub": "u-remote",
            "email": "remote@example.com"
        }));
        Mock::given(method("POST"))
            .and(path("/api/accounts/oauth/token"))
            .respond_with(ResponseTemplate::new(200).set_body_json(serde_json::json!({
                "access_token": jwt(serde_json::json!({ "exp": now_unix() + 3600 })),
                "refresh_token": "rt-remote",
                "id_token": id_token,
                "scope": "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct"
            })))
            .expect(1)
            .mount(&server)
            .await;

        let pasted = url::Url::parse_with_params(
            &start.redirect_uri,
            [
                ("code", "code-remote"),
                ("state", state.as_str()),
                ("client_id", "oaiapp_remote_1"),
                ("iss", server.uri().as_str()),
            ],
        )
        .unwrap();
        let status = complete_callback_url(pasted.as_str()).await.unwrap();
        assert!(status.logged_in);
        assert_eq!(status.email.as_deref(), Some("remote@example.com"));

        server.verify().await;
        let _ = std::fs::remove_dir_all(&root_dir);
    }
}
