//! Generate-Image-OpenAI sidecar 业务服务。
//!
//! 通过 OpenAI Responses API 的 image_generation 工具（或 Chat Completions 兼容生图）
//! 生成图片，解析响应并归档落盘。支持三种模型来源：全局模型配置（models.json，仅限 API Key）、
//! 插件独立仿 Codex 登录的 ChatGPT 账号，或手动输入端点。

use std::path::Path;

use anyhow::{Context, Result, anyhow};
use base64::Engine;
use serde_json::{Value, json};
use tiangong_llm::{ModelCapability, ModelsConfig, ProviderProtocol};
use tiangong_plugin_generate_image_openai_protocol::{
    Ack, CODEX_AUTH_CANCEL_OPERATION, CODEX_AUTH_LOGOUT_OPERATION, CODEX_AUTH_REFRESH_OPERATION,
    CODEX_AUTH_START_OPERATION, CODEX_AUTH_STATUS_OPERATION, CODEX_AUTH_USAGE_OPERATION,
    CODEX_MODELS_OPERATION, ChatgptAccountInfo, CodexAuthStartRequest, ConfigBootstrap,
    ConfigSelection, Empty, GENERATE_OPERATION, GET_CONFIG_OPERATION, GenerateRequest,
    GenerateResponse, GeneratedImage, IMAGE_PROTOCOL_VERSION, ImageApiProtocol, ImageGenConfig,
    ImageGenConfigView, MENTION_CANDIDATES_OPERATION, ModelInfo, ModelSource, PLUGIN_ID,
    PLUGIN_VERSION, RECONFIGURE_OPERATION, ResolvedEndpoint, SET_CONFIG_OPERATION,
    TOOL_GENERATE_IMAGE,
};
use tiangong_plugin_sidecar::protocol::{
    ErrorCode, HANDSHAKE_OPERATION, HandshakeResponse, PROTOCOL_VERSION, Request, Response,
    ServiceStatus,
};

use crate::codex_auth;
use crate::config;
use crate::extract;
use crate::transport;

/// ChatGPT 账号生图的默认模型。
const DEFAULT_CHATGPT_MODEL: &str = "gpt-5.5";
/// 全局 ChatGPT 官方 OAuth（SIWC）模型不支持生图的说明文案。
const SIWC_UNSUPPORTED_REASON: &str = "ChatGPT 官方 OAuth（SIWC）当前不支持内置生图工具，请改用「ChatGPT 账号（仿 Codex）」或 API Key 模型";

pub struct ImageService;

#[async_trait::async_trait]
impl tiangong_plugin_sidecar::SidecarService for ImageService {
    async fn dispatch(&self, request: Request) -> Response {
        let request_id = request.request_id.clone();
        if request.protocol_version != PROTOCOL_VERSION {
            return Response::error(
                &request_id,
                ErrorCode::ProtocolMismatch,
                format!(
                    "协议版本不匹配: expected={PROTOCOL_VERSION}, actual={}",
                    request.protocol_version
                ),
                false,
            );
        }

        let payload = match dispatch_operation(&request.operation, request.payload).await {
            Ok(value) => value,
            Err(error) => {
                return Response::error(
                    &request_id,
                    ErrorCode::ServiceError,
                    format!("{error:#}"),
                    false,
                );
            }
        };
        Response::success(&request_id, payload)
    }
}

async fn dispatch_operation(operation: &str, payload: Value) -> Result<Value> {
    match operation {
        HANDSHAKE_OPERATION => serde_json::to_value(HandshakeResponse {
            plugin_id: PLUGIN_ID.to_string(),
            plugin_version: PLUGIN_VERSION.to_string(),
            sidecar_version: env!("CARGO_PKG_VERSION").to_string(),
            protocol_version: PROTOCOL_VERSION.to_string(),
            business_protocol: IMAGE_PROTOCOL_VERSION,
            capabilities: vec![
                "image_generation".to_string(),
                format!("tool:{TOOL_GENERATE_IMAGE}"),
            ],
            instance_id: format!("image-openai-sidecar-{}", std::process::id()),
            status: ServiceStatus::Ready,
        })
        .context("序列化握手响应失败"),

        // 工具直连：operation = 工具名，payload = 调用参数对象。
        TOOL_GENERATE_IMAGE => generate_image_tool(payload).await,

        GENERATE_OPERATION => {
            let req: GenerateRequest =
                serde_json::from_value(payload).context("解析 generate 请求失败")?;
            let result = generate(req).await?;
            serde_json::to_value(result).context("序列化 generate 响应失败")
        }

        GET_CONFIG_OPERATION => {
            let _payload: Empty = serde_json::from_value(payload).unwrap_or_default();
            let bootstrap = build_bootstrap().await?;
            serde_json::to_value(bootstrap).context("序列化配置 bootstrap 响应失败")
        }

        CODEX_AUTH_STATUS_OPERATION => {
            let _payload: Empty = serde_json::from_value(payload).unwrap_or_default();
            let status = codex_auth::status().await;
            serde_json::to_value(status).context("序列化生图 Codex 登录状态失败")
        }

        CODEX_AUTH_START_OPERATION => {
            let req: CodexAuthStartRequest = serde_json::from_value(payload).unwrap_or_default();
            let start = match req.method.as_deref().unwrap_or("browser") {
                "device" => codex_auth::start_device_login().await?,
                _ => codex_auth::start_browser_login().await?,
            };
            serde_json::to_value(start).context("序列化生图 Codex 登录引导信息失败")
        }

        CODEX_AUTH_CANCEL_OPERATION => {
            let _payload: Empty = serde_json::from_value(payload).unwrap_or_default();
            let status = codex_auth::cancel_login().await;
            serde_json::to_value(status).context("序列化生图 Codex 取消登录结果失败")
        }

        CODEX_AUTH_LOGOUT_OPERATION => {
            let _payload: Empty = serde_json::from_value(payload).unwrap_or_default();
            let status = codex_auth::logout().await?;
            serde_json::to_value(status).context("序列化生图 Codex 登出结果失败")
        }

        CODEX_AUTH_REFRESH_OPERATION => {
            let _payload: Empty = serde_json::from_value(payload).unwrap_or_default();
            let status = codex_auth::refresh_now().await?;
            serde_json::to_value(status).context("序列化生图 Codex 刷新令牌结果失败")
        }

        CODEX_AUTH_USAGE_OPERATION => {
            let _payload: Empty = serde_json::from_value(payload).unwrap_or_default();
            let usage = codex_auth::usage().await?;
            serde_json::to_value(usage).context("序列化生图 Codex 用量额度失败")
        }

        CODEX_MODELS_OPERATION => {
            let _payload: Empty = serde_json::from_value(payload).unwrap_or_default();
            let models = codex_auth::list_models().await?;
            serde_json::to_value(models).context("序列化生图 Codex 模型列表失败")
        }

        SET_CONFIG_OPERATION => {
            let selection: ConfigSelection =
                serde_json::from_value(payload).context("解析配置选择失败")?;
            let existing = config::load_or_default();
            let selection = merge_preserved_manual_secret(selection, &existing);
            // 保存时立即解析端点并缓存，运行时不再依赖 models.json。
            let resolved = resolve_selection_endpoint(&selection)?;
            config::save_selection(&selection, resolved)?;
            serde_json::to_value(Ack::default()).context("序列化配置保存响应失败")
        }

        RECONFIGURE_OPERATION => {
            // on_config_updated 触发：重新读盘并尝试刷新已缓存的端点。
            let existing = config::load_or_default();
            if let Some(updated) = try_refresh_resolved(&existing)? {
                config::save_resolved(&updated)?;
            }
            serde_json::to_value(Ack::default()).context("序列化 reconfigure 响应失败")
        }

        // @ 提及候选：仅入口 entry（value/label/kind 由宿主按清单合成），
        // 不提供内容候选。查询词过滤由 CoreManager 聚合层统一处理，载荷忽略。
        MENTION_CANDIDATES_OPERATION => Ok(json!({
            "entry": {
                "hint": "生成或编辑图片",
                "mark": "图",
            },
            "candidates": [],
        })),

        other => Err(anyhow!("未知的操作: {other}")),
    }
}

/// generate_image 工具直连入口（原 WASM 桥接的参数解析与结果组装迁入）。
///
/// 返回 ToolOutcome 形状 `{ok, summary, stdout, stderr, exit_code}`；缺参等
/// 用户错误经 anyhow 返回，由运行时转成工具失败结果。
async fn generate_image_tool(payload: Value) -> Result<Value> {
    let prompt = payload
        .get("prompt")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    if prompt.is_empty() {
        anyhow::bail!("缺少必填参数 prompt");
    }
    let images: Vec<String> = payload
        .get("images")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let is_edit = !images.is_empty();

    let response = generate(GenerateRequest { prompt, images }).await?;
    let markdown = response
        .images
        .iter()
        .enumerate()
        .map(|(i, img)| format!("![图片 {}]({})", i + 1, img.reference))
        .collect::<Vec<_>>()
        .join("\n");
    let summary = format!(
        "图片{}成功（模型：{}）",
        if is_edit { "编辑" } else { "生成" },
        response.model
    );
    Ok(serde_json::json!({
        "ok": true,
        "summary": summary,
        "stdout": markdown,
        "stderr": "",
        "exit_code": 0,
    }))
}

/// 生成/编辑图片：读配置 → 解析端点 → 调 Responses API → 提取图片 → 归档落盘。
///
/// `req.images` 非空时为编辑模式，空时为生成模式。
async fn generate(req: GenerateRequest) -> Result<GenerateResponse> {
    if req.prompt.trim().is_empty() {
        anyhow::bail!("prompt 不能为空");
    }

    let config = config::load_or_default();
    let resolved = resolve_endpoint(&config)?;
    let payload = match resolved.protocol {
        ImageApiProtocol::ChatCompletions => {
            build_chat_request(&req.prompt, &resolved.model, &config, &req.images)?
        }
        ImageApiProtocol::Responses => {
            build_responses_request(&req.prompt, &resolved.model, &config, &req.images)?
        }
        ImageApiProtocol::Codex => {
            build_codex_request(&req.prompt, &resolved.model, &config, &req.images)?
        }
    };

    tracing::debug!(model = %resolved.model, protocol = ?resolved.protocol, "生图请求");
    let response = send_request(&resolved, payload).await?;
    let raw_images = extract::extract_images(&response)?;
    let model = response
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or(&resolved.model)
        .to_string();

    let mut images = Vec::new();
    for raw in &raw_images {
        let reference = archive_generated_image(raw)?;
        images.push(GeneratedImage { reference });
    }

    Ok(GenerateResponse { images, model })
}

/// 将生成的图片归档为本地文件，确保工具结果始终返回本地路径，绝不泄漏内联 base64。
///
/// 优先写入统一媒体目录 `<storage_root>/media/images/`；若沙箱或目录权限受限，
/// 回落到插件自有可写数据目录 `<storage_root>/data/generate-image-openai/media/images/`；
/// 若两处均失败：对 `data:` base64 直接报错，绝不把大体积 base64 写回消息与 LLM 请求。
fn archive_generated_image(raw: &str) -> Result<String> {
    let primary = tiangong_plugin_sidecar::storage::storage_root().join("media");
    let fallback = tiangong_plugin_sidecar::storage::storage_data_dir(PLUGIN_ID).join("media");
    archive_generated_image_in(raw, &primary, &fallback)
}

fn archive_into_store(root: &Path, raw: &str) -> std::result::Result<String, String> {
    tiangong_media_archive::archive_image_reference_at(root, raw, None, None)
        .map(|archived| archived.path().to_string())
}

fn archive_generated_image_in(
    raw: &str,
    primary_media_root: &Path,
    fallback_media_root: &Path,
) -> Result<String> {
    match archive_into_store(primary_media_root, raw) {
        Ok(path) => Ok(path),
        Err(primary_err) => {
            tracing::warn!(
                error = %primary_err,
                primary = %primary_media_root.display(),
                fallback = %fallback_media_root.display(),
                "主媒体目录归档图片失败，尝试写入插件自有媒体目录"
            );
            match archive_into_store(fallback_media_root, raw) {
                Ok(path) => Ok(path),
                Err(fallback_err) => {
                    let trimmed = raw.trim();
                    if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                        tracing::warn!(
                            error = %fallback_err,
                            "远端图片归档失败，保留原始 HTTP(S) 链接"
                        );
                        return Ok(trimmed.to_string());
                    }
                    anyhow::bail!(
                        "保存生成图片到本地失败（主目录：{primary_err}；插件目录：{fallback_err}）"
                    );
                }
            }
        }
    }
}

/// 运行时解析模型端点：只读 config.json 里缓存的 resolved，不再依赖 models.json。
///
/// resolved 在保存配置时（SET_CONFIG_OPERATION）或 on_config_updated 触发时已写入。
/// Codex 协议不缓存令牌：发请求时从插件自有数据目录的独立仿 Codex 凭据取用并自动续期。
fn resolve_endpoint(config: &ImageGenConfig) -> Result<ResolvedEndpoint> {
    if config.source == ModelSource::Chatgpt {
        let model = config
            .chatgpt_model
            .as_deref()
            .map(str::trim)
            .filter(|m| !m.is_empty())
            .or_else(|| {
                let m = config.resolved.model.trim();
                (!m.is_empty()).then_some(m)
            })
            .unwrap_or(DEFAULT_CHATGPT_MODEL);
        let base_url = if config.resolved.protocol == ImageApiProtocol::Codex
            && !config.resolved.base_url.trim().is_empty()
        {
            config.resolved.base_url.clone()
        } else {
            codex_auth::CODEX_BASE_URL.to_string()
        };
        return Ok(ResolvedEndpoint {
            base_url,
            api_key: String::new(),
            model: model.to_string(),
            protocol: ImageApiProtocol::Codex,
        });
    }
    let resolved = &config.resolved;
    if resolved.base_url.trim().is_empty() {
        anyhow::bail!("未配置有效端点，请在设置页选择模型或手动输入端点后保存");
    }
    if resolved.model.trim().is_empty() {
        anyhow::bail!("已缓存端点缺少 model");
    }
    if resolved.protocol == ImageApiProtocol::Codex {
        if config.source == ModelSource::Global {
            anyhow::bail!(
                "当前全局模型指向已迁移的 ChatGPT OAuth（SIWC）通道，暂不支持内置生图工具；请在「插件 → OpenAI 生图」设置页切换为「ChatGPT 账号（仿 Codex）」或 API Key 模型并保存"
            );
        }
        return Ok(resolved.clone());
    }
    // api_key 支持 ${ENV_VAR}，在保存配置时已解析；这里兜底再解析一次（兼容旧配置）。
    let api_key = ModelsConfig::resolve_api_key(&resolved.api_key);
    if api_key.trim().is_empty() {
        anyhow::bail!("已缓存端点缺少 api_key");
    }
    Ok(ResolvedEndpoint {
        api_key,
        ..resolved.clone()
    })
}

/// 按协议发送请求；Codex 协议使用插件自有仿 Codex 登录凭据，遇 401 自动续期并重试一次。
async fn send_request(resolved: &ResolvedEndpoint, payload: Value) -> Result<Value> {
    if resolved.protocol == ImageApiProtocol::Codex {
        let mut force_refresh = false;
        loop {
            let access = codex_auth::access(force_refresh).await?;
            let target = transport::Target {
                protocol: ImageApiProtocol::Codex,
                base_url: &resolved.base_url,
                api_key: &access.access_token,
                account_id: access.account_id.as_deref(),
                residency: access.residency.as_deref(),
            };
            match transport::send(&target, payload.clone()).await {
                Ok(value) => return Ok(value),
                Err(err) if transport::is_unauthorized_error(&err) && !force_refresh => {
                    force_refresh = true;
                    continue;
                }
                Err(err) => return Err(err),
            }
        }
    }
    let target = transport::Target {
        protocol: resolved.protocol,
        base_url: &resolved.base_url,
        api_key: &resolved.api_key,
        account_id: None,
        residency: None,
    };
    transport::send(&target, payload).await
}

/// 全局模型所属供应商协议 → 生图协议（ChatGPT 官方 OAuth/SIWC 在调用侧提前拦截）。
fn image_protocol_for(protocol: ProviderProtocol) -> ImageApiProtocol {
    match protocol {
        ProviderProtocol::OpenAiChatCompletions => ImageApiProtocol::ChatCompletions,
        // Responses 为 image_generation 工具的原生协议；其余 API Key 协议按 Responses 调用。
        _ => ImageApiProtocol::Responses,
    }
}

/// 保存配置时解析选择对应的端点，写入 config.resolved 缓存。
///
/// - global：从 models.json 按 key（或 chat 能力回退）解析完整端点；
///   若命中 ChatGPT 官方 OAuth（SIWC）协议，明确提示不支持并引导改用插件独立仿 Codex 登录。
/// - chatgpt：使用生图插件独立的仿 Codex 登录态（`chatgpt.com/backend-api/codex`）。
/// - manual：直接用手动输入的 base_url/api_key/model（api_key 解析 ${ENV_VAR}）。
///
/// 解析失败时返回错误（不保存），让 UI 提示用户。
fn resolve_selection_endpoint(selection: &ConfigSelection) -> Result<ResolvedEndpoint> {
    match selection.source {
        ModelSource::Global => {
            let resolved = if let Some(key) = selection.global_model_key.as_deref() {
                tiangong_plugin_sidecar::model::resolve_for_model_key(key)
            } else {
                tiangong_plugin_sidecar::model::resolve_for_capability(ModelCapability::Chat)
            }?;
            if resolved.protocol == ProviderProtocol::ChatGptOAuth {
                anyhow::bail!(
                    "全局模型「{}」使用 ChatGPT 官方 OAuth（SIWC），当前不支持内置生图工具；请切换至「ChatGPT 账号（仿 Codex）」独立登录，或改用 API Key 模型",
                    resolved.model
                );
            }
            let protocol = image_protocol_for(resolved.protocol);
            Ok(ResolvedEndpoint {
                base_url: resolved.base_url,
                api_key: resolved.api_key,
                model: resolved.model,
                protocol,
            })
        }
        ModelSource::Chatgpt => {
            let model = selection
                .chatgpt_model
                .as_deref()
                .map(str::trim)
                .filter(|model| !model.is_empty())
                .unwrap_or(DEFAULT_CHATGPT_MODEL);
            Ok(ResolvedEndpoint {
                base_url: codex_auth::CODEX_BASE_URL.to_string(),
                api_key: String::new(),
                model: model.to_string(),
                protocol: ImageApiProtocol::Codex,
            })
        }
        ModelSource::Manual => {
            let endpoint = &selection.manual_endpoint;
            if endpoint.base_url.trim().is_empty() {
                anyhow::bail!("手动端点缺少 base_url");
            }
            if endpoint.model.trim().is_empty() {
                anyhow::bail!("手动端点缺少 model id");
            }
            let api_key = ModelsConfig::resolve_api_key(&endpoint.api_key);
            if api_key.trim().is_empty() {
                anyhow::bail!("手动端点缺少 api_key");
            }
            if endpoint.protocol == ImageApiProtocol::Codex {
                anyhow::bail!("手动端点仅支持 Responses 或 Chat Completions 协议");
            }
            Ok(ResolvedEndpoint {
                base_url: endpoint.base_url.clone(),
                api_key,
                model: endpoint.model.clone(),
                protocol: endpoint.protocol,
            })
        }
    }
}

/// on_config_updated 触发时尝试刷新已缓存的端点。
///
/// 仅 global 来源重新解析（用户可能改了 models.json）；manual 来源保持不变。
/// 解析失败时返回 None（保留旧配置，不阻断服务）。
fn try_refresh_resolved(existing: &ImageGenConfig) -> Result<Option<ImageGenConfig>> {
    if existing.source != ModelSource::Global {
        return Ok(None);
    }
    let selection = ConfigSelection::from(existing);
    match resolve_selection_endpoint(&selection) {
        Ok(new_resolved) => {
            if new_resolved == existing.resolved {
                Ok(None)
            } else {
                let mut updated = existing.clone();
                updated.resolved = new_resolved;
                Ok(Some(updated))
            }
        }
        Err(err) => {
            tracing::warn!(error = %err, "刷新全局端点失败，保留旧配置");
            Ok(None)
        }
    }
}

/// 构造 Responses API 请求体。
///
/// 使用 OpenAI Responses API 的内置 `image_generation` 工具。
/// - 无图片时为生成模式（input 是字符串）。
/// - 有图片时为编辑模式（input 是数组，含 input_text + 每张图的 input_image，tools 设 action: edit）。
fn build_responses_request(
    prompt: &str,
    model: &str,
    config: &ImageGenConfig,
    images: &[String],
) -> Result<Value> {
    let mut body = if images.is_empty() {
        // 生成模式
        json!({
            "model": model,
            "tools": [{"type": "image_generation"}],
            "input": prompt,
        })
    } else {
        // 编辑模式：input 数组含文本 + 每张原图
        let mut content = vec![json!({"type": "input_text", "text": prompt})];
        for path in images {
            let data_uri = read_image_as_data_uri(path)?;
            content.push(json!({"type": "input_image", "image_url": data_uri}));
        }
        json!({
            "model": model,
            "tools": [{"type": "image_generation", "action": "edit"}],
            "input": [{"role": "user", "content": content}],
        })
    };

    if let Some(extra) = config.extra_prompt.as_deref() {
        let trimmed = extra.trim();
        if !trimmed.is_empty() {
            body["instructions"] = json!(trimmed);
        }
    }
    Ok(body)
}

/// 读取本地图片文件，编码为 `data:image/{mime};base64,...` 形式。
fn read_image_as_data_uri(path: &str) -> Result<String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        anyhow::bail!("图片路径为空");
    }
    let bytes = std::fs::read(trimmed).with_context(|| format!("读取图片文件失败：{trimmed}"))?;
    let mime = infer_image_mime(trimmed);
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    Ok(format!("data:{mime};base64,{b64}"))
}

/// 按扩展名推断图片 MIME。
fn infer_image_mime(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else if lower.ends_with(".gif") {
        "image/gif"
    } else {
        "image/png"
    }
}

/// 构造 Codex（ChatGPT 账号）生图请求。
///
/// Codex 后端约束：`input` 必须是消息数组、强制 `stream=true` / `store=false`，
/// `instructions` 必须存在（可为空串）。
fn build_codex_request(
    prompt: &str,
    model: &str,
    config: &ImageGenConfig,
    images: &[String],
) -> Result<Value> {
    let mut content = vec![json!({ "type": "input_text", "text": prompt })];
    for path in images {
        let data_uri = read_image_as_data_uri(path)?;
        content.push(json!({ "type": "input_image", "image_url": data_uri }));
    }
    let tool = if images.is_empty() {
        json!({ "type": "image_generation" })
    } else {
        json!({ "type": "image_generation", "action": "edit" })
    };
    let instructions = config
        .extra_prompt
        .as_deref()
        .map(str::trim)
        .unwrap_or_default();
    Ok(json!({
        "model": model,
        "instructions": instructions,
        "input": [{ "type": "message", "role": "user", "content": content }],
        "tools": [tool],
        "store": false,
        "stream": true,
    }))
}

/// 构造 Chat Completions 生图请求：提示词与原图作为多模态 user 消息。
fn build_chat_request(
    prompt: &str,
    model: &str,
    config: &ImageGenConfig,
    images: &[String],
) -> Result<Value> {
    let mut messages = Vec::new();
    if let Some(extra) = config
        .extra_prompt
        .as_deref()
        .map(str::trim)
        .filter(|extra| !extra.is_empty())
    {
        messages.push(json!({ "role": "system", "content": extra }));
    }
    let user_content = if images.is_empty() {
        json!(prompt)
    } else {
        let mut parts = vec![json!({ "type": "text", "text": prompt })];
        for path in images {
            let data_uri = read_image_as_data_uri(path)?;
            parts.push(json!({ "type": "image_url", "image_url": { "url": data_uri } }));
        }
        Value::Array(parts)
    };
    messages.push(json!({ "role": "user", "content": user_content }));
    Ok(json!({
        "model": model,
        "messages": messages,
        // OpenRouter 等兼容网关以 modalities 声明需要图片输出，其他服务会忽略该字段。
        "modalities": ["image", "text"],
        "stream": false,
    }))
}

/// UI 提交 `manual_endpoint.api_key` 为空时保留磁盘已保存的原密钥，
/// 避免脱敏回传后用户修改其他字段或切换模型来源时意外清空密钥。
fn merge_preserved_manual_secret(
    mut selection: ConfigSelection,
    existing: &ImageGenConfig,
) -> ConfigSelection {
    if selection.manual_endpoint.api_key.trim().is_empty()
        && !existing.manual_endpoint.api_key.trim().is_empty()
    {
        selection.manual_endpoint.api_key = existing.manual_endpoint.api_key.clone();
    }
    selection
}

/// 构造设置页 bootstrap：当前脱敏配置 + 全局可选模型列表 + 插件独立仿 Codex 登录态。
async fn build_bootstrap() -> Result<ConfigBootstrap> {
    let config = config::load_or_default();
    let models =
        match tiangong_plugin_sidecar::model::list_models_for_capability(ModelCapability::Chat) {
            Ok(models) => models,
            Err(err) => {
                tracing::warn!(
                    error = %err,
                    "读取全局模型列表失败，降级为空列表（仍可使用 ChatGPT 账号或手动端点）"
                );
                Vec::new()
            }
        };
    let models_cfg = tiangong_plugin_sidecar::model::load_models_config().ok();
    let model_infos = models
        .into_iter()
        .map(|m| {
            let is_siwc = models_cfg
                .as_ref()
                .and_then(|cfg| cfg.providers.get(&m.provider))
                .is_some_and(|provider| provider.protocol == ProviderProtocol::ChatGptOAuth);
            ModelInfo {
                key: m.key,
                provider: m.provider,
                model: m.model,
                configured: m.configured && !is_siwc,
                unsupported_reason: is_siwc.then(|| SIWC_UNSUPPORTED_REASON.to_string()),
            }
        })
        .collect();
    Ok(ConfigBootstrap {
        config: ImageGenConfigView::from(&config),
        models: model_infos,
        chatgpt: chatgpt_account_info(&config).await,
    })
}

/// 生图插件独立的 ChatGPT（仿 Codex）账号状态：不依赖天工核心 SIWC 凭据。
async fn chatgpt_account_info(config: &ImageGenConfig) -> ChatgptAccountInfo {
    let auth = codex_auth::status().await;
    let mut models = Vec::new();
    if let Some(saved) = config
        .chatgpt_model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
    {
        models.push(saved.to_string());
    }
    if !models.iter().any(|m| m == DEFAULT_CHATGPT_MODEL) {
        models.push(DEFAULT_CHATGPT_MODEL.to_string());
    }
    ChatgptAccountInfo {
        logged_in: auth.logged_in,
        email: auth.email,
        plan_type: auth.plan_type,
        expires_at: auth.expires_at,
        login_pending: auth.login_pending,
        login_error: auth.login_error,
        models,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn 工具直连分发_缺参错误与未知操作可区分() {
        let error = dispatch_operation(TOOL_GENERATE_IMAGE, serde_json::json!({ "images": [] }))
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(error, "缺少必填参数 prompt");

        let unknown = dispatch_operation("generate_image_typo", serde_json::json!({}))
            .await
            .unwrap_err()
            .to_string();
        assert!(unknown.contains("未知的操作"), "{unknown}");
    }

    #[tokio::test]
    async fn 握手声明工具能力() {
        let handshake = dispatch_operation(
            tiangong_plugin_sidecar::protocol::HANDSHAKE_OPERATION,
            serde_json::json!({}),
        )
        .await
        .unwrap();
        let capabilities = handshake["capabilities"].as_array().unwrap();
        assert!(
            capabilities
                .iter()
                .any(|cap| cap.as_str() == Some("tool:generate_image")),
            "握手须声明 tool:generate_image：{capabilities:?}"
        );
    }

    #[test]
    fn global_protocol_mapping() {
        assert_eq!(
            image_protocol_for(ProviderProtocol::OpenAiChatCompletions),
            ImageApiProtocol::ChatCompletions
        );
        assert_eq!(
            image_protocol_for(ProviderProtocol::OpenAi),
            ImageApiProtocol::Responses
        );
    }

    /// @ 提及候选查询：返回入口 entry（hint 非空、mark 1-4 字符）与空
    /// candidates；载荷为完整 MentionQuery，任意查询词下响应一致。
    #[tokio::test]
    async fn mention_candidates_returns_entry_only() {
        let response = dispatch_operation(
            MENTION_CANDIDATES_OPERATION,
            serde_json::json!({ "query": "生图", "context": {} }),
        )
        .await
        .unwrap();

        let entry = response.get("entry").expect("entry 必须存在");
        let hint = entry["hint"].as_str().unwrap_or_default();
        assert!(!hint.trim().is_empty(), "hint 不能为空：{entry}");
        let mark = entry["mark"].as_str().unwrap_or_default();
        assert!(
            (1..=4).contains(&mark.chars().count()),
            "mark 须为 1-4 字符：{mark}"
        );
        assert!(
            response["candidates"].as_array().is_some_and(Vec::is_empty),
            "无内容候选，candidates 须为空数组：{response}"
        );
    }

    /// 设置页全链路回归：get_config 返回 chat 模型列表（含 codex provider），
    /// set_config 保存 global=codex key 成功且回显。隔离 env 驱动，不依赖真实
    /// models.json / 数据目录。
    #[tokio::test]
    async fn settings_config_roundtrip_lists_models_and_saves_selection() {
        let _env_lock = crate::TEST_ENV_LOCK.lock().await;
        struct EnvRestore(Vec<(&'static str, Option<std::ffi::OsString>)>);
        impl Drop for EnvRestore {
            fn drop(&mut self) {
                for (key, value) in &self.0 {
                    // SAFETY: 测试尾部恢复，无并发。
                    unsafe {
                        match value {
                            Some(value) => std::env::set_var(key, value),
                            None => std::env::remove_var(key),
                        }
                    }
                }
            }
        }
        let tmp = tempfile::tempdir().expect("临时目录");
        std::fs::write(
            tmp.path().join("models.json"),
            r#"{
              "providers": {
                "codex-main": { "base_url": "", "api_key": "", "protocol": "codex" },
                "openai-main": { "base_url": "https://api.openai.com/v1", "api_key": "sk-test", "protocol": "openai" }
              },
              "models": {
                "gpt-chatgpt": { "provider": "codex-main", "model": "gpt-5.6", "capabilities": ["chat"] },
                "gpt-api": { "provider": "openai-main", "model": "gpt-5.4", "capabilities": ["chat"] }
              },
              "routing": {}
            }"#,
        )
        .expect("写 models.json");
        let data_dir = tmp.path().join("data");
        std::fs::create_dir_all(&data_dir).expect("建数据目录");
        let saved: Vec<(&'static str, Option<std::ffi::OsString>)> = [
            "TIANGONG_STORAGE_ROOT",
            "TIANGONG_PLUGIN_STORAGE_DATA_DIR",
            "TIANGONG_PLUGIN_ID",
        ]
        .iter()
        .map(|key| {
            let key: &'static str = unsafe { std::mem::transmute(*key) };
            (key, std::env::var_os(key))
        })
        .collect();
        // SAFETY: 测试独占进程内的该静态锁前已串行化（无并发 env 访问）。
        unsafe {
            std::env::set_var("TIANGONG_STORAGE_ROOT", tmp.path());
            std::env::set_var("TIANGONG_PLUGIN_STORAGE_DATA_DIR", &data_dir);
            std::env::remove_var("TIANGONG_PLUGIN_ID");
        }
        let _restore = EnvRestore(saved);

        // 1) get_config：全局 SIWC ChatGPT 模型被标注 unsupported_reason，API Key 模型可用；
        //    chatgpt 账号状态独立取自插件自有仿 Codex 凭据（未登录）。
        let bootstrap = dispatch_operation(GET_CONFIG_OPERATION, serde_json::json!({}))
            .await
            .expect("get_config 应成功");
        let models = bootstrap["models"].as_array().expect("models 数组");
        assert_eq!(models.len(), 2, "应列出全部 chat 模型: {bootstrap}");
        let by_key = |key: &str| {
            models
                .iter()
                .find(|m| m["key"].as_str() == Some(key))
                .unwrap_or_else(|| panic!("缺少模型 {key}: {bootstrap}"))
        };
        assert_eq!(by_key("gpt-chatgpt")["provider"], "codex-main");
        assert_eq!(by_key("gpt-chatgpt")["configured"], false);
        assert!(
            by_key("gpt-chatgpt")["unsupported_reason"]
                .as_str()
                .is_some_and(|s| s.contains("SIWC")),
            "全局 SIWC 模型应提示不支持生图: {bootstrap}"
        );
        assert_eq!(by_key("gpt-api")["configured"], true);
        assert_eq!(bootstrap["chatgpt"]["logged_in"], false);

        // 2) set_config：global 选择 SIWC 模型应明确拒绝，引导改用插件独立仿 Codex 或 API Key
        let siwc_err = dispatch_operation(
            SET_CONFIG_OPERATION,
            serde_json::json!({"source": "global", "global_model_key": "gpt-chatgpt"}),
        )
        .await
        .unwrap_err()
        .to_string();
        assert!(siwc_err.contains("SIWC"), "{siwc_err}");

        // 3) set_config：chatgpt 模式走生图插件独立仿 Codex 通道并正常保存回显
        dispatch_operation(
            SET_CONFIG_OPERATION,
            serde_json::json!({"source": "chatgpt", "chatgpt_model": "gpt-5.6"}),
        )
        .await
        .expect("set_config(chatgpt) 应成功");
        let bootstrap2 = dispatch_operation(GET_CONFIG_OPERATION, serde_json::json!({}))
            .await
            .expect("get_config 二次应成功");
        assert_eq!(bootstrap2["config"]["source"], "chatgpt");
        assert_eq!(
            bootstrap2["config"]["chatgpt_model"].as_str(),
            Some("gpt-5.6"),
            "配置应回显: {bootstrap2}"
        );
        assert!(
            bootstrap2["config"].get("resolved").is_none(),
            "bootstrap 不得泄露内部 resolved 缓存: {bootstrap2}"
        );
        assert_eq!(
            bootstrap2["config"]["manual_endpoint"]["has_api_key"],
            false
        );

        // 3.5) 独立仿 Codex 鉴权与用量查询操作可正常分发
        let auth_status = dispatch_operation(CODEX_AUTH_STATUS_OPERATION, serde_json::json!({}))
            .await
            .expect("codex_auth_status 应成功");
        assert_eq!(auth_status["logged_in"], false);
        let usage_err = dispatch_operation(CODEX_AUTH_USAGE_OPERATION, serde_json::json!({}))
            .await
            .unwrap_err()
            .to_string();
        assert!(usage_err.contains("尚未登录"), "{usage_err}");

        // 4) global 选择含 API Key 的 openai 模型：resolved 不下发给 UI
        dispatch_operation(
            SET_CONFIG_OPERATION,
            serde_json::json!({"source": "global", "global_model_key": "gpt-api"}),
        )
        .await
        .expect("set_config(global=openai) 应成功");
        let bootstrap3 = dispatch_operation(GET_CONFIG_OPERATION, serde_json::json!({}))
            .await
            .expect("get_config 三次应成功");
        assert!(
            !bootstrap3.to_string().contains("sk-test"),
            "global 模式的 models.json 明文密钥不得泄露给 UI: {bootstrap3}"
        );

        // 5) manual 模式保存密钥后：bootstrap 仅返回 has_api_key=true 不回传明文；
        //    后续留空 api_key 保存应保留原密钥，输入新密钥应覆盖。
        dispatch_operation(
            SET_CONFIG_OPERATION,
            serde_json::json!({
                "source": "manual",
                "manual_endpoint": {
                    "protocol": "responses",
                    "base_url": "https://api.openai.com/v1",
                    "api_key": "sk-manual-secret-1",
                    "model": "gpt-5.4"
                },
                "extra_prompt": "高清细节"
            }),
        )
        .await
        .expect("set_config(manual) 首次保存应成功");

        let bootstrap4 = dispatch_operation(GET_CONFIG_OPERATION, serde_json::json!({}))
            .await
            .expect("get_config 四次应成功");
        assert_eq!(bootstrap4["config"]["source"], "manual");
        assert_eq!(bootstrap4["config"]["manual_endpoint"]["has_api_key"], true);
        assert!(
            bootstrap4["config"]["manual_endpoint"]
                .get("api_key")
                .is_none()
        );
        assert!(
            !bootstrap4.to_string().contains("sk-manual-secret-1"),
            "manual 模式明文密钥不得回传给 UI: {bootstrap4}"
        );

        // 仅修改 extra_prompt、留空 api_key：保留原密钥且解析成功。
        dispatch_operation(
            SET_CONFIG_OPERATION,
            serde_json::json!({
                "source": "manual",
                "manual_endpoint": {
                    "protocol": "chat_completions",
                    "base_url": "https://api.openai.com/v1",
                    "api_key": "",
                    "model": "gpt-5.4-mini"
                },
                "extra_prompt": "极简风格"
            }),
        )
        .await
        .expect("留空 api_key 保存应保留原密钥");
        let persisted = config::load().expect("读取持久化配置");
        assert_eq!(persisted.manual_endpoint.api_key, "sk-manual-secret-1");
        assert_eq!(persisted.resolved.api_key, "sk-manual-secret-1");
        assert_eq!(persisted.resolved.model, "gpt-5.4-mini");
        assert_eq!(persisted.extra_prompt.as_deref(), Some("极简风格"));

        // 输入新密钥：覆盖原密钥。
        dispatch_operation(
            SET_CONFIG_OPERATION,
            serde_json::json!({
                "source": "manual",
                "manual_endpoint": {
                    "protocol": "responses",
                    "base_url": "https://api.openai.com/v1",
                    "api_key": "sk-manual-secret-2",
                    "model": "gpt-5.4"
                }
            }),
        )
        .await
        .expect("覆盖新密钥应成功");
        let persisted2 = config::load().expect("读取覆盖后配置");
        assert_eq!(persisted2.manual_endpoint.api_key, "sk-manual-secret-2");
        assert_eq!(persisted2.resolved.api_key, "sk-manual-secret-2");
    }

    #[test]
    fn config_view_redacts_secrets_and_preserves_manual_key_on_empty_submit() {
        let existing = ImageGenConfig {
            source: ModelSource::Manual,
            global_model_key: Some("gpt-api".to_string()),
            chatgpt_model: Some("gpt-5.5".to_string()),
            manual_endpoint: tiangong_plugin_generate_image_openai_protocol::ManualEndpoint {
                base_url: "https://example.com/v1".to_string(),
                api_key: "sk-keep-me".to_string(),
                model: "gpt-5.4".to_string(),
                protocol: ImageApiProtocol::Responses,
            },
            resolved: ResolvedEndpoint {
                base_url: "https://example.com/v1".to_string(),
                api_key: "sk-keep-me".to_string(),
                model: "gpt-5.4".to_string(),
                protocol: ImageApiProtocol::Responses,
            },
            extra_prompt: Some("natural light".to_string()),
        };

        let view = ImageGenConfigView::from(&existing);
        let serialized = serde_json::to_string(&view).unwrap();
        assert!(!serialized.contains("sk-keep-me"));
        assert!(!serialized.contains("\"resolved\""));
        assert!(view.manual_endpoint.has_api_key);

        let merged_empty = merge_preserved_manual_secret(
            ConfigSelection {
                source: ModelSource::Manual,
                manual_endpoint: tiangong_plugin_generate_image_openai_protocol::ManualEndpoint {
                    base_url: "https://example.com/v1".to_string(),
                    api_key: "   ".to_string(),
                    model: "gpt-5.4".to_string(),
                    protocol: ImageApiProtocol::Responses,
                },
                ..Default::default()
            },
            &existing,
        );
        assert_eq!(merged_empty.manual_endpoint.api_key, "sk-keep-me");

        let merged_override = merge_preserved_manual_secret(
            ConfigSelection {
                source: ModelSource::Manual,
                manual_endpoint: tiangong_plugin_generate_image_openai_protocol::ManualEndpoint {
                    base_url: "https://example.com/v1".to_string(),
                    api_key: "sk-new-key".to_string(),
                    model: "gpt-5.4".to_string(),
                    protocol: ImageApiProtocol::Responses,
                },
                ..Default::default()
            },
            &existing,
        );
        assert_eq!(merged_override.manual_endpoint.api_key, "sk-new-key");
    }
    #[test]
    fn chatgpt_selection_resolves_without_secret() {
        let selection = ConfigSelection {
            source: ModelSource::Chatgpt,
            chatgpt_model: Some("gpt-6-sol".to_string()),
            ..Default::default()
        };
        let resolved = resolve_selection_endpoint(&selection).unwrap();
        assert_eq!(resolved.protocol, ImageApiProtocol::Codex);
        assert_eq!(resolved.model, "gpt-6-sol");
        assert!(resolved.api_key.is_empty());
        assert_eq!(resolved.base_url, codex_auth::CODEX_BASE_URL);

        let default_model = resolve_selection_endpoint(&ConfigSelection {
            source: ModelSource::Chatgpt,
            ..Default::default()
        })
        .unwrap();
        assert_eq!(default_model.model, DEFAULT_CHATGPT_MODEL);
    }

    #[test]
    fn manual_selection_keeps_protocol_and_rejects_codex() {
        let mut selection = ConfigSelection {
            source: ModelSource::Manual,
            manual_endpoint: tiangong_plugin_generate_image_openai_protocol::ManualEndpoint {
                base_url: "https://example.com/v1".to_string(),
                api_key: "sk-test".to_string(),
                model: "img".to_string(),
                protocol: ImageApiProtocol::ChatCompletions,
            },
            ..Default::default()
        };
        let resolved = resolve_selection_endpoint(&selection).unwrap();
        assert_eq!(resolved.protocol, ImageApiProtocol::ChatCompletions);
        selection.manual_endpoint.protocol = ImageApiProtocol::Codex;
        assert!(resolve_selection_endpoint(&selection).is_err());
    }

    #[test]
    fn legacy_config_defaults_to_responses() {
        let legacy: ImageGenConfig = serde_json::from_value(json!({
            "source": "manual",
            "manual_endpoint": { "base_url": "https://x/v1", "api_key": "k", "model": "m" },
            "resolved": { "base_url": "https://x/v1", "api_key": "k", "model": "m" }
        }))
        .unwrap();
        assert_eq!(legacy.resolved.protocol, ImageApiProtocol::Responses);
        assert_eq!(legacy.manual_endpoint.protocol, ImageApiProtocol::Responses);
    }

    #[test]
    fn codex_request_uses_message_list_and_stream() {
        let body =
            build_codex_request("一只猫", "gpt-5.5", &ImageGenConfig::default(), &[]).unwrap();
        assert!(body["input"].is_array(), "Codex 要求 input 为数组");
        assert_eq!(body["input"][0]["content"][0]["text"], "一只猫");
        assert_eq!(body["store"], false);
        assert_eq!(body["stream"], true);
        assert_eq!(body["instructions"], "");
        assert_eq!(body["tools"][0]["type"], "image_generation");
    }

    #[test]
    fn chat_request_carries_prompt_and_extra_instructions() {
        let config = ImageGenConfig {
            extra_prompt: Some("写实风格".to_string()),
            ..Default::default()
        };
        let body = build_chat_request("一只猫", "img", &config, &[]).unwrap();
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][1]["content"], "一只猫");
        assert_eq!(body["stream"], false);
    }

    #[test]
    fn archive_generated_image_returns_local_path_and_never_falls_back_to_base64() {
        let png = base64::engine::general_purpose::STANDARD
            .encode([0x89_u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
        let data_url = format!("data:image/png;base64,{png}");

        // 1) 主媒体目录可用时落盘至主目录
        let root = tempfile::tempdir().unwrap();
        let primary = root.path().join("media");
        let fallback = root.path().join("data/generate-image-openai/media");
        let archived = archive_generated_image_in(&data_url, &primary, &fallback).unwrap();
        assert!(!archived.starts_with("data:"), "{archived}");
        assert!(Path::new(&archived).is_file(), "{archived}");
        assert!(archived.contains("media/images/"), "{archived}");

        // 2) 主媒体目录被文件占位不可写时，自动回落至插件自有目录
        let blocked_primary = root.path().join("not-a-dir");
        std::fs::write(&blocked_primary, b"blocker").unwrap();
        let archived_fallback =
            archive_generated_image_in(&data_url, &blocked_primary, &fallback).unwrap();
        assert!(
            !archived_fallback.starts_with("data:"),
            "{archived_fallback}"
        );
        assert!(
            Path::new(&archived_fallback).is_file(),
            "{archived_fallback}"
        );
        assert!(
            archived_fallback.contains("generate-image-openai/media/images/"),
            "{archived_fallback}"
        );

        // 3) 两处均不可写时必须返回错误，绝不能把 data: base64 原样返回
        let blocked_fallback = root.path().join("not-a-dir-2");
        std::fs::write(&blocked_fallback, b"blocker").unwrap();
        let err = archive_generated_image_in(&data_url, &blocked_primary, &blocked_fallback)
            .unwrap_err()
            .to_string();
        assert!(err.contains("保存生成图片到本地失败"), "{err}");
        assert!(!err.contains(&png), "错误信息也不应回显 base64 数据");
    }

    #[test]
    fn chatgpt_source_resolves_without_cached_resolved_and_legacy_global_codex_rejected() {
        let chatgpt_cfg = ImageGenConfig {
            source: ModelSource::Chatgpt,
            chatgpt_model: Some("gpt-5.6".to_string()),
            ..Default::default()
        };
        let resolved = resolve_endpoint(&chatgpt_cfg).unwrap();
        assert_eq!(resolved.protocol, ImageApiProtocol::Codex);
        assert_eq!(resolved.base_url, codex_auth::CODEX_BASE_URL);
        assert_eq!(resolved.model, "gpt-5.6");

        let legacy_global_codex = ImageGenConfig {
            source: ModelSource::Global,
            global_model_key: Some("gpt-5.5".to_string()),
            resolved: ResolvedEndpoint {
                base_url: codex_auth::CODEX_BASE_URL.to_string(),
                api_key: String::new(),
                model: "gpt-5.5".to_string(),
                protocol: ImageApiProtocol::Codex,
            },
            ..Default::default()
        };
        let err = resolve_endpoint(&legacy_global_codex)
            .unwrap_err()
            .to_string();
        assert!(err.contains("SIWC"), "{err}");
    }

    #[tokio::test]
    async fn bootstrap_succeeds_even_without_storage_root_env() {
        let _env_lock = crate::TEST_ENV_LOCK.lock().await;
        let tmp = tempfile::tempdir().unwrap();
        let saved: Vec<(&'static str, Option<std::ffi::OsString>)> = [
            "TIANGONG_STORAGE_ROOT",
            "TIANGONG_PLUGIN_STORAGE_DATA_DIR",
            "TIANGONG_PLUGIN_ID",
        ]
        .into_iter()
        .map(|k| (k, std::env::var_os(k)))
        .collect();
        // SAFETY: nextest 独立进程执行，尾部恢复环境变量。
        unsafe {
            std::env::remove_var("TIANGONG_STORAGE_ROOT");
            std::env::set_var("TIANGONG_PLUGIN_STORAGE_DATA_DIR", tmp.path());
            std::env::set_var("TIANGONG_PLUGIN_ID", PLUGIN_ID);
        }
        let result = dispatch_operation(GET_CONFIG_OPERATION, serde_json::json!({})).await;
        // SAFETY: 恢复环境变量。
        unsafe {
            for (k, v) in saved {
                match v {
                    Some(val) => std::env::set_var(k, val),
                    None => std::env::remove_var(k),
                }
            }
        }
        let bootstrap = result.expect("缺少 TIANGONG_STORAGE_ROOT 时设置页 bootstrap 仍应成功");
        assert!(bootstrap["models"].as_array().is_some_and(Vec::is_empty));
    }

    /// 真实 ChatGPT 生图：需设置 `TIANGONG_CODEX_IMAGE_E2E=1`，并以
    /// `TIANGONG_STORAGE_ROOT` 指向含 `data/generate-image-openai/codex-auth.json` 与 `config.json` 的目录。
    #[tokio::test]
    async fn chatgpt_image_generation_e2e() {
        if std::env::var("TIANGONG_CODEX_IMAGE_E2E").is_err() {
            return;
        }
        let response = generate(GenerateRequest {
            prompt: "a simple red circle on white background".to_string(),
            images: Vec::new(),
        })
        .await
        .expect("ChatGPT 生图失败");
        assert_eq!(response.images.len(), 1);
        let path = &response.images[0].reference;
        assert!(std::path::Path::new(path).is_file(), "图片未归档：{path}");
        let edited = generate(GenerateRequest {
            prompt: "make the circle blue".to_string(),
            images: vec![path.clone()],
        })
        .await
        .expect("ChatGPT 改图失败");
        assert_eq!(edited.images.len(), 1);
        eprintln!("generated={path} edited={}", edited.images[0].reference);
    }
}
