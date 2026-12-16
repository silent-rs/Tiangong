//! Generate-Image-OpenAI 插件私有业务协议。
//!
//! 通过 OpenAI Responses API 的 image_generation 工具（或 Chat Completions 兼容生图）生成图片。
//! 支持三种模型来源：全局模型配置（models.json，仅限 API Key 模型）、插件独立仿 Codex 登录的
//! ChatGPT 账号，或手动输入端点。

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

pub const PLUGIN_ID: &str = "generate-image-openai";
pub const PLUGIN_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const IMAGE_PROTOCOL_VERSION: u32 = 1;

pub const TOOL_GENERATE_IMAGE: &str = "generate_image";

pub const GENERATE_OPERATION: &str = "generate";
pub const GET_CONFIG_OPERATION: &str = "get_config";
pub const SET_CONFIG_OPERATION: &str = "set_config";
pub const RECONFIGURE_OPERATION: &str = "reconfigure";
pub const CODEX_AUTH_STATUS_OPERATION: &str = "codex_auth_status";
pub const CODEX_AUTH_START_OPERATION: &str = "codex_auth_start";
pub const CODEX_AUTH_CANCEL_OPERATION: &str = "codex_auth_cancel";
pub const CODEX_AUTH_LOGOUT_OPERATION: &str = "codex_auth_logout";
pub const CODEX_AUTH_REFRESH_OPERATION: &str = "codex_auth_refresh";
pub const CODEX_AUTH_USAGE_OPERATION: &str = "codex_auth_usage";
pub const CODEX_MODELS_OPERATION: &str = "codex_models";
/// @ 提及候选查询操作：返回入口 entry（能力型插件被 `@plugin:` 点名），
/// 无内容候选。载荷为宿主 MentionQuery，查询词过滤由聚合层统一处理。
pub const MENTION_CANDIDATES_OPERATION: &str = "generate-image-openai.mention_candidates";

/// 一个类型化的 Image 业务操作。
pub trait ImageOperation {
    const NAME: &'static str;
    type Request: Serialize;
    type Response: DeserializeOwned;
}

pub struct Generate;
pub struct GetConfig;
pub struct SetConfig;
pub struct Reconfigure;

impl ImageOperation for Generate {
    const NAME: &'static str = GENERATE_OPERATION;
    type Request = GenerateRequest;
    type Response = GenerateResponse;
}

impl ImageOperation for GetConfig {
    const NAME: &'static str = GET_CONFIG_OPERATION;
    type Request = Empty;
    type Response = ConfigBootstrap;
}

impl ImageOperation for SetConfig {
    const NAME: &'static str = SET_CONFIG_OPERATION;
    type Request = ConfigSelection;
    type Response = Ack;
}

impl ImageOperation for Reconfigure {
    const NAME: &'static str = RECONFIGURE_OPERATION;
    type Request = Empty;
    type Response = Ack;
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Empty {}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Ack {}

/// 模型来源。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelSource {
    /// 选择全局模型配置（models.json）。
    #[default]
    Global,
    /// 手动输入端点。
    Manual,
    /// ChatGPT 账号（插件独立仿 Codex 登录）：凭据存于生图插件数据目录，无需 API Key。
    Chatgpt,
}

impl ModelSource {
    pub fn key(&self) -> &'static str {
        match self {
            Self::Global => "global",
            Self::Manual => "manual",
            Self::Chatgpt => "chatgpt",
        }
    }
}

/// 生图请求协议。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageApiProtocol {
    /// OpenAI Responses API（`POST /responses` + `image_generation` 工具）。
    #[default]
    Responses,
    /// Chat Completions 兼容接口（`POST /chat/completions`，从回复中提取图片）。
    ChatCompletions,
    /// ChatGPT 账号（Codex 后端，Responses 流式 + OAuth 鉴权）。
    Codex,
}

/// 手动输入的端点信息。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ManualEndpoint {
    /// OpenAI 兼容 base_url，如 `https://api.openai.com/v1`。
    #[serde(default)]
    pub base_url: String,
    /// API Key，支持 `${ENV_VAR}` 形式的环境变量引用。
    /// 保存时留空表示保留磁盘上已保存的原密钥。
    #[serde(default)]
    pub api_key: String,
    /// 主模型 id（支持 image_generation 工具的模型），如 `gpt-5.3-codex`。
    #[serde(default)]
    pub model: String,
    /// 请求协议：Responses（默认）或 Chat Completions。
    #[serde(default)]
    pub protocol: ImageApiProtocol,
}

/// 设置页展示用的手动端点视图（不回传明文 `api_key`，仅以 `has_api_key` 标识是否已保存）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ManualEndpointView {
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub protocol: ImageApiProtocol,
    /// 当前是否已保存手动端点 API Key。
    #[serde(default)]
    pub has_api_key: bool,
}

impl From<&ManualEndpoint> for ManualEndpointView {
    fn from(endpoint: &ManualEndpoint) -> Self {
        Self {
            base_url: endpoint.base_url.clone(),
            model: endpoint.model.clone(),
            protocol: endpoint.protocol,
            has_api_key: !endpoint.api_key.trim().is_empty(),
        }
    }
}

/// 设置页展示用的脱敏配置视图：不包含 `resolved` 缓存与任何明文密钥。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ImageGenConfigView {
    #[serde(default)]
    pub source: ModelSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_model_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chatgpt_model: Option<String>,
    #[serde(default)]
    pub manual_endpoint: ManualEndpointView,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_prompt: Option<String>,
}

impl From<&ImageGenConfig> for ImageGenConfigView {
    fn from(config: &ImageGenConfig) -> Self {
        Self {
            source: config.source.clone(),
            global_model_key: config.global_model_key.clone(),
            chatgpt_model: config.chatgpt_model.clone(),
            manual_endpoint: ManualEndpointView::from(&config.manual_endpoint),
            extra_prompt: config.extra_prompt.clone(),
        }
    }
}

/// 已解析的模型端点（保存配置时从 models.json 解析并缓存，运行时不再依赖 models.json）。
///
/// 与 memory 插件的做法一致：保存配置时一次性解析，避免运行时反复读 models.json。
/// 含明文密钥，仅供 sidecar 内部使用，不返回给 UI。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResolvedEndpoint {
    pub base_url: String,
    pub api_key: String,
    pub model: String,
    /// 请求协议（旧配置缺省为 Responses）。
    #[serde(default)]
    pub protocol: ImageApiProtocol,
}

impl From<&ManualEndpoint> for ResolvedEndpoint {
    fn from(endpoint: &ManualEndpoint) -> Self {
        Self {
            base_url: endpoint.base_url.clone(),
            api_key: endpoint.api_key.clone(),
            model: endpoint.model.clone(),
            protocol: endpoint.protocol,
        }
    }
}

/// 插件持久化配置（存于 `~/.tiangong/data/generate-image-openai/config.json`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImageGenConfig {
    /// 模型来源。
    #[serde(default)]
    pub source: ModelSource,
    /// 选择全局模型时对应的 models.json key。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_model_key: Option<String>,
    /// 选择 ChatGPT 账号时使用的模型 id。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chatgpt_model: Option<String>,
    /// 手动输入端点。
    #[serde(default)]
    pub manual_endpoint: ManualEndpoint,
    /// 已解析并缓存的端点（保存配置时写入，运行时直接使用）。
    #[serde(default)]
    pub resolved: ResolvedEndpoint,
    /// 附加系统提示（可选）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_prompt: Option<String>,
}

impl Default for ImageGenConfig {
    fn default() -> Self {
        Self {
            source: ModelSource::Global,
            global_model_key: None,
            chatgpt_model: None,
            manual_endpoint: ManualEndpoint::default(),
            resolved: ResolvedEndpoint::default(),
            extra_prompt: None,
        }
    }
}

/// UI 保存配置时发送（只含选择，不含 models.json 已有密钥）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ConfigSelection {
    #[serde(default)]
    pub source: ModelSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub global_model_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chatgpt_model: Option<String>,
    #[serde(default)]
    pub manual_endpoint: ManualEndpoint,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub extra_prompt: Option<String>,
}

impl From<&ImageGenConfig> for ConfigSelection {
    fn from(config: &ImageGenConfig) -> Self {
        Self {
            source: config.source.clone(),
            global_model_key: config.global_model_key.clone(),
            chatgpt_model: config.chatgpt_model.clone(),
            manual_endpoint: config.manual_endpoint.clone(),
            extra_prompt: config.extra_prompt.clone(),
        }
    }
}

/// 发起生图插件独立仿 Codex 登录的请求参数。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct CodexAuthStartRequest {
    /// `browser`（默认，本机 1455 回调）或 `device`（设备码登录）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub method: Option<String>,
}

/// 发起生图插件仿 Codex 登录后返回的信息。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexLoginStart {
    /// 需要在浏览器中打开的授权地址。
    pub url: String,
    /// 设备码登录时需要用户输入的验证码。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
}

/// 生图插件独立仿 Codex 登录状态（不含令牌）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexAuthStatus {
    pub logged_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub login_pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_error: Option<String>,
}

/// 单个仿 Codex 限流窗口的用量（如 5 小时 / 7 天额度）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CodexUsageWindow {
    /// 已用百分比（0-100）。
    pub used_percent: f64,
    /// 窗口时长（秒），如 18000=5 小时、604800=7 天。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_seconds: Option<u64>,
    /// 额度重置时间（Unix 秒）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reset_at: Option<i64>,
}

/// 具名额度（如代码审查及附加模型额度）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CodexNamedLimit {
    pub name: String,
    #[serde(default)]
    pub windows: Vec<CodexUsageWindow>,
    pub limit_reached: bool,
}

/// 生图插件独立仿 Codex 账号的用量额度（不含邮箱、账号 ID 等个人信息）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CodexUsage {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    /// 当前是否允许继续请求。
    pub allowed: bool,
    /// 是否已触达限额。
    pub limit_reached: bool,
    /// 主额度窗口（primary / secondary，按服务端返回顺序）。
    #[serde(default)]
    pub windows: Vec<CodexUsageWindow>,
    /// 其他额度（代码审查及 additional_rate_limits）。
    #[serde(default)]
    pub extra_limits: Vec<CodexNamedLimit>,
    /// 按量点数余额（字符串原样透传，如 "12.50"）；无点数时为 None。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credits_balance: Option<String>,
    /// 点数是否不限量。
    pub credits_unlimited: bool,
}

/// 脱敏模型信息（设置页展示用，不含 API Key）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ModelInfo {
    /// models.json 中的 key。
    pub key: String,
    pub provider: String,
    pub model: String,
    /// 是否已完成配置（provider 存在且凭据可用）。
    pub configured: bool,
    /// 若该全局模型不适用于生图（例如使用 ChatGPT 官方 OAuth/SIWC），说明原因。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unsupported_reason: Option<String>,
}

/// ChatGPT 账号状态（设置页展示用，不含令牌；来源为生图插件独立的仿 Codex 登录态）。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ChatgptAccountInfo {
    /// 生图插件是否已独立登录 ChatGPT（仿 Codex）。
    pub logged_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<i64>,
    #[serde(default)]
    pub login_pending: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub login_error: Option<String>,
    /// 建议或已拉取的 ChatGPT 模型列表（供输入框候选）。
    #[serde(default)]
    pub models: Vec<String>,
}

/// 设置页加载时一次性返回当前脱敏配置 + 可选模型列表。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct ConfigBootstrap {
    /// 当前已保存的脱敏配置（不含 `resolved` 端点与明文 API Key）。
    pub config: ImageGenConfigView,
    /// 全局 chat 能力模型列表（脱敏）。
    pub models: Vec<ModelInfo>,
    /// ChatGPT 账号状态。
    #[serde(default)]
    pub chatgpt: ChatgptAccountInfo,
}

/// 生成请求。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GenerateRequest {
    /// 图片描述。
    pub prompt: String,
    /// 要编辑的原图本地路径列表（可选）。
    ///
    /// 传入时进入编辑模式（Responses API 的 `action: edit`），
    /// 不传时为纯生成模式。
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<String>,
}

/// 单张生成图片的归档结果。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GeneratedImage {
    /// 本地归档路径（或远端图片 URL；绝不回落为内联 base64）。
    pub reference: String,
}

/// 生成响应。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct GenerateResponse {
    /// 归档后的图片列表。
    pub images: Vec<GeneratedImage>,
    /// 实际使用的模型名。
    pub model: String,
}
