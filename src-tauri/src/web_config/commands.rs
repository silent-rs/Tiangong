//! 浏览器配置页的命令分发：按 Tauri 命令名实现设置页用到的命令子集。
//!
//! 前端组件在浏览器中经 `POST api/invoke/<命令名>` 调用，参数与 Tauri invoke
//! 完全一致（camelCase）。这里不依赖 Tauri 运行时状态：每次从磁盘读取配置、
//! 写盘后刷新进程级配置单例。配置页由用户本人临时打开，关闭即退出，
//! 因此不做额外的访问授权与密钥脱敏，行为与桌面设置页一致。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tiangong_llm::models_config::{ModelCapability, ModelsConfig};
use tiangong_llm::{ModelEndpoint, ProviderProtocol, SingleProviderClient};
use tiangong_plugin_runtime::registry::{self, RuntimeKind};

use crate::view::{ModelCapabilityInfo, ModelsConfigView, ServerConfigView};

/// 插件配置页可用的桥接命名空间（与桌面 PluginIframe 一致；配置页没有会话，
/// 不提供终端等依赖会话的宿主能力）。`sidecar.` 仍需插件声明
/// `sidecar.invoke` 权限（bridge 层校验），只到达本插件自己的 sidecar。
const PAGE_BRIDGE_NAMESPACES: &[&str] = &["plugin.", "storage.", "session.", "tool.", "sidecar."];

/// 命令错误：HTTP 状态码 + 文本（前端按 Tauri 语义当作字符串错误抛出）。
#[derive(Debug)]
pub(crate) struct CommandError {
    pub status: u16,
    pub message: String,
}

impl CommandError {
    pub(super) fn bad(message: impl Into<String>) -> Self {
        Self {
            status: 400,
            message: message.into(),
        }
    }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self::bad(message)
    }
}

impl From<anyhow::Error> for CommandError {
    fn from(error: anyhow::Error) -> Self {
        Self::bad(format!("{error:#}"))
    }
}

pub(super) type CommandResult = Result<Value, CommandError>;

/// 配置页运行期上下文。
pub(crate) struct WebConfigContext {
    dir: PathBuf,
}

impl WebConfigContext {
    pub(crate) fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }
}

fn load_models(dir: &Path) -> ModelsConfig {
    tiangong_config::io::load_models_config_at(dir)
}

pub(super) fn parse<T: DeserializeOwned>(args: Value) -> Result<T, CommandError> {
    serde_json::from_value(args).map_err(|error| CommandError::bad(format!("参数无效：{error}")))
}

pub(super) fn to_json<T: serde::Serialize>(value: T) -> CommandResult {
    serde_json::to_value(value).map_err(|error| CommandError::bad(error.to_string()))
}

async fn blocking<T, F>(task: F) -> Result<T, CommandError>
where
    T: Send + 'static,
    F: FnOnce() -> anyhow::Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(task)
        .await
        .map_err(|error| CommandError::bad(format!("后台任务失败：{error}")))?
        .map_err(CommandError::from)
}

/// 沙箱程序状态（与桌面端 `get_sandbox_update_state` 返回结构一致）。
fn sandbox_update_state(
    (status, version): (
        tiangong_plugin_runtime::launcher_update::SandboxLauncherStatus,
        Option<String>,
    ),
) -> crate::commands::SandboxUpdateState {
    use tiangong_plugin_runtime::launcher_update as launcher;
    let failure = (status == launcher::SandboxLauncherStatus::Failed).then(|| {
        launcher::startup_prepare_failure_reason().unwrap_or_else(|| "启动准备失败".to_string())
    });
    crate::commands::SandboxUpdateState {
        status: status.as_str().to_string(),
        version,
        failure,
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FetchModelsArgs {
    base_url: String,
    api_key: String,
    timeout_ms: Option<u64>,
    protocol: Option<String>,
    headers: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PluginIdArgs {
    plugin_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ContributionArgs {
    plugin_id: String,
    contribution_id: String,
}

/// 按 Tauri 命令名分发。未实现的命令返回 404，前端按普通错误处理。
pub(crate) async fn dispatch(ctx: &WebConfigContext, command: &str, args: Value) -> CommandResult {
    let dir = ctx.dir().to_path_buf();
    match command {
        // ── 智能体 / 通用 ──
        "get_default_trust_mode" => {
            let config = tiangong_config::load_tiangong_config_from_dir(&dir);
            let mode = serde_json::to_value(config.default_trust_mode).unwrap_or_default();
            Ok(Value::String(
                mode.as_str().unwrap_or("full_trust").to_string(),
            ))
        }
        "set_default_trust_mode" => {
            #[derive(Deserialize)]
            struct Args {
                mode: String,
            }
            let Args { mode } = parse(args)?;
            let trust_mode: tiangong_core::permission::TrustMode =
                serde_json::from_value(Value::String(mode))
                    .map_err(|e| CommandError::bad(format!("无效的默认信任模式: {e}")))?;
            let mut config = tiangong_config::load_tiangong_config_from_dir(&dir);
            config.default_trust_mode = trust_mode;
            tiangong_config::registry::update(config)?;
            Ok(Value::Null)
        }
        "get_default_reasoning_effort" => {
            let config = tiangong_config::load_tiangong_config_from_dir(&dir);
            Ok(Value::String(
                config.default_reasoning_effort.as_str().to_string(),
            ))
        }
        "set_default_reasoning_effort" => {
            #[derive(Deserialize)]
            struct Args {
                effort: String,
            }
            let Args { effort } = parse(args)?;
            // parse_flexible 对未知值回退 Medium，与桌面命令口径一致。
            let mut config = tiangong_config::load_tiangong_config_from_dir(&dir);
            config.default_reasoning_effort =
                tiangong_llm::request::ReasoningEffort::parse_flexible(&effort);
            tiangong_config::registry::update(config)?;
            Ok(Value::Null)
        }
        // ── 沙箱 ──
        "get_sandbox_disabled" => Ok(Value::Bool(
            tiangong_config::load_tiangong_config_from_dir(&dir).sandbox_disabled,
        )),
        "set_sandbox_disabled" => {
            #[derive(Deserialize)]
            struct Args {
                disabled: bool,
            }
            let Args { disabled } = parse(args)?;
            let mut config = tiangong_config::load_tiangong_config_from_dir(&dir);
            if config.sandbox_disabled != disabled {
                config.sandbox_disabled = disabled;
                tiangong_config::registry::update(config)?;
                // 停止当前按需 sidecar，下次使用按新开关重建（OS 沙箱不能原地切换）。
                blocking(|| {
                    tiangong_plugin_runtime::registry::on_sandbox_setting_changed();
                    Ok(())
                })
                .await?;
            }
            Ok(Value::Null)
        }
        "get_sandbox_policy" => to_json(crate::commands::SandboxPolicyView::from(
            tiangong_config::load_tiangong_config_from_dir(&dir).sandbox_policy,
        )),
        "set_sandbox_policy" => {
            #[derive(Deserialize)]
            struct Args {
                policy: crate::commands::SandboxPolicyView,
            }
            let Args { policy } = parse(args)?;
            let cleaned = tiangong_config::SandboxUserPolicy {
                directory_allowlist: crate::commands::normalize_path_list(
                    policy.directory_allowlist,
                )?,
                environment_blocklist: crate::commands::normalize_env_list(
                    policy.environment_blocklist,
                )?,
            };
            let mut config = tiangong_config::load_tiangong_config_from_dir(&dir);
            config.sandbox_policy = cleaned.clone();
            config.command_env_blocklist = cleaned.environment_blocklist.clone();
            tiangong_config::registry::update(config)?;
            let storage_root = dir.clone();
            blocking(move || {
                tiangong_plugin_runtime::registry::on_sandbox_setting_changed();
                #[cfg(windows)]
                tiangong_plugin_runtime::registry::invalidate_persistent_grants(&storage_root)?;
                #[cfg(not(windows))]
                drop(storage_root);
                Ok(())
            })
            .await
            .map_err(|error| {
                CommandError::bad(format!(
                    "配置已保存，但旧授权清理或插件重载失败：{}",
                    error.message
                ))
            })?;
            to_json(crate::commands::SandboxPolicyView::from(cleaned))
        }
        "get_sandbox_update_state" => {
            let storage_root = dir.clone();
            let status = blocking(move || {
                Ok(tiangong_plugin_runtime::launcher_update::launcher_status(
                    &storage_root,
                ))
            })
            .await?;
            to_json(sandbox_update_state(status))
        }
        "upgrade_launcher" => {
            use tiangong_plugin_runtime::launcher_update as launcher;
            launcher::mark_launcher_preparing(true);
            let result = launcher::LauncherUpdater::new()
                .install_or_update(&dir)
                .await;
            launcher::mark_launcher_preparing(false);
            match result {
                Ok(version) => {
                    launcher::record_startup_prepare_failure(None);
                    // 沙箱修复后重新加载此前因沙箱不可用而失败的插件。
                    let preload_dir = dir.clone();
                    blocking(move || {
                        tiangong_plugin_runtime::registry::preload_installed_plugins(&preload_dir);
                        Ok(())
                    })
                    .await?;
                    Ok(json!({ "status": "installed", "version": version }))
                }
                Err(error) => {
                    let reason = format!("{error:#}");
                    launcher::record_startup_prepare_failure(Some(reason.clone()));
                    Err(CommandError::bad(format!(
                        "Sandbox 安装或更新失败：{reason}"
                    )))
                }
            }
        }

        "get_workspace_dir" => {
            let config = tiangong_config::load_tiangong_config_from_dir(&dir);
            Ok(Value::String(config.workspace_dir))
        }
        "set_workspace_dir" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                workspace_dir: String,
            }
            let Args { workspace_dir } = parse(args)?;
            if !Path::new(&workspace_dir).is_dir() {
                return Err(CommandError::bad(format!(
                    "路径不存在或不是目录：{workspace_dir}"
                )));
            }
            let mut config = tiangong_config::load_tiangong_config_from_dir(&dir);
            config.workspace_dir = workspace_dir;
            tiangong_config::registry::update(config)?;
            Ok(Value::Null)
        }

        // ── 模型配置 ──
        "get_models_config" => to_json(ModelsConfigView::from_core(&load_models(&dir))),
        "get_token_usage_stats" => {
            #[derive(Deserialize, Default)]
            #[serde(default)]
            struct Args {
                query: Option<crate::token_stats::TokenUsageQuery>,
            }
            let Args { query } = parse(args)?;
            let stats_dir = dir.clone();
            let report = blocking(move || {
                crate::token_stats::query_token_usage(&stats_dir, query.unwrap_or_default())
                    .map_err(anyhow::Error::msg)
            })
            .await?;
            to_json(report)
        }
        "set_models_config" => {
            #[derive(Deserialize)]
            struct Args {
                config: ModelsConfigView,
            }
            let Args { config } = parse(args)?;
            let current = tiangong_config::load_tiangong_config_from_dir(&dir);
            tiangong_config::registry::update_models(&current, config.to_core())?;
            Ok(Value::Null)
        }
        "get_model_capabilities" => {
            let caps: Vec<ModelCapabilityInfo> = ModelCapability::all()
                .iter()
                .map(|c| ModelCapabilityInfo {
                    key: serde_json::to_value(c)
                        .ok()
                        .and_then(|key| key.as_str().map(str::to_string))
                        .unwrap_or_default(),
                    display_name: c.display_name().to_string(),
                })
                .collect();
            to_json(caps)
        }
        "fetch_provider_models" | "fetch_provider_model_infos" => {
            let req: FetchModelsArgs = parse(args)?;
            let endpoint = ModelEndpoint {
                headers: req.headers.unwrap_or_default(),
                base_url: req.base_url,
                api_key: ModelsConfig::resolve_api_key(&req.api_key),
                model: String::new(),
                protocol: req
                    .protocol
                    .as_deref()
                    .and_then(|value| value.parse::<ProviderProtocol>().ok())
                    .unwrap_or_default(),
                timeout_ms: req.timeout_ms.unwrap_or(60_000),
                options: json!({}),
                context_window: None,
            };
            if command == "fetch_provider_models" {
                to_json(
                    SingleProviderClient::list_models_async(&endpoint)
                        .await
                        .map_err(|e| CommandError::bad(e.to_string()))?,
                )
            } else {
                to_json(
                    SingleProviderClient::list_model_infos_async(&endpoint)
                        .await
                        .map_err(|e| CommandError::bad(e.to_string()))?,
                )
            }
        }
        "resolve_model_context_window" => {
            #[derive(Deserialize)]
            struct Args {
                model: String,
            }
            let Args { model } = parse(args)?;
            to_json(tiangong_config::io::resolve_context_limit_at(&dir, &model))
        }
        "get_provider_balance" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                provider_name: String,
            }
            let Args { provider_name } = parse(args)?;
            let models = load_models(&dir);
            let provider = models
                .providers
                .get(&provider_name)
                .ok_or_else(|| CommandError::bad(format!("Provider '{provider_name}' 不存在")))?;
            let key = ModelsConfig::resolve_api_key(&provider.api_key);
            crate::commands::query_provider_balance(&provider.base_url, &key)
                .await
                .map_err(CommandError::from)
        }

        // ── ChatGPT 官方 OAuth（SIWC）账号 ──
        "chatgpt_auth_status" => to_json(tiangong_llm::providers::chatgpt::status().await),
        "chatgpt_auth_start" => {
            // 授权页由浏览器页面自行打开（服务端可能没有图形环境）；
            // 远程访问时前端可引导用户完成授权后粘贴回调 URL 到 chatgpt_auth_complete_callback。
            to_json(tiangong_llm::providers::chatgpt::start_browser_login().await?)
        }
        "chatgpt_auth_complete_callback" => {
            #[derive(Deserialize)]
            struct Args {
                #[serde(alias = "callbackUrl")]
                callback_url: String,
            }
            let Args { callback_url } = parse(args)?;
            to_json(
                tiangong_llm::providers::chatgpt::complete_callback_url(&callback_url)
                    .await
                    .map_err(|error| CommandError::bad(format!("{error:#}")))?,
            )
        }
        "chatgpt_auth_wait" => to_json(tiangong_llm::providers::chatgpt::wait_login().await?),
        "chatgpt_auth_cancel" => {
            tiangong_llm::providers::chatgpt::cancel_login().await;
            to_json(tiangong_llm::providers::chatgpt::status().await)
        }
        "chatgpt_auth_logout" => to_json(tiangong_llm::providers::chatgpt::logout().await?),
        "chatgpt_auth_refresh" => to_json(tiangong_llm::providers::chatgpt::refresh_now().await?),

        // ── Server ──
        "get_server_config" => {
            let config = tiangong_config::load_server_config_from_dir(&dir);
            let running = crate::commands::server_health_check(&config);
            to_json(ServerConfigView {
                status: crate::commands::server_status_name(config.enabled, running).to_string(),
                auth_token_masked: config.masked_auth_token(),
                host: config.host,
                port: config.port,
                enabled: config.enabled,
                running,
            })
        }
        "set_server_config" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                host: String,
                port: u16,
                auth_token: Option<String>,
            }
            let req: Args = parse(args)?;
            let mut config = tiangong_config::load_server_config_from_dir(&dir);
            config.host = req.host;
            config.port = req.port;
            if let Some(token) = req
                .auth_token
                .map(|token| token.trim().to_string())
                .filter(|token| !token.is_empty())
            {
                config.auth_token = Some(token);
            }
            tiangong_config::save_server_config_to_dir(&dir, &config)?;
            to_json("Server 配置已保存（运行中的 Server 需重启后生效）")
        }

        // ── 插件管理 ──
        "list_plugins" => {
            let statuses =
                blocking(move || Ok(registry::list_plugins(&dir, RuntimeKind::Cli))).await?;
            to_json(statuses)
        }
        "list_available_plugins" => {
            let repository = tiangong_plugin_runtime::artifacts::PluginRepository::new()?;
            to_json(repository.list_available(&dir).await?)
        }
        "install_plugin" | "upgrade_plugin" => {
            let PluginIdArgs { plugin_id } = parse(args)?;
            to_json(
                tiangong_plugin_runtime::registry::install_plugin_from_repository(
                    &dir, &plugin_id, None,
                )
                .await?,
            )
        }
        "set_plugin_enabled" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                plugin_id: String,
                enabled: bool,
            }
            let req: Args = parse(args)?;
            to_json(
                blocking(move || registry::set_plugin_enabled(&dir, &req.plugin_id, req.enabled))
                    .await?,
            )
        }
        "rollback_plugin" => {
            let PluginIdArgs { plugin_id } = parse(args)?;
            to_json(blocking(move || registry::rollback_plugin(&dir, &plugin_id)).await?)
        }
        "reload_plugin" => {
            let PluginIdArgs { plugin_id } = parse(args)?;
            to_json(blocking(move || registry::reload_plugin(&dir, &plugin_id)).await?)
        }
        "uninstall_plugin" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                plugin_id: String,
                keep_data: bool,
            }
            let req: Args = parse(args)?;
            blocking(move || registry::uninstall_plugin(&dir, &req.plugin_id, req.keep_data))
                .await?;
            Ok(Value::Null)
        }
        "import_local_plugin" => {
            #[derive(Deserialize)]
            struct Args {
                path: String,
            }
            let Args { path } = parse(args)?;
            let source = PathBuf::from(path.trim());
            to_json(
                blocking(move || {
                    let staged = if source
                        .extension()
                        .and_then(|value| value.to_str())
                        .is_some_and(|value| value.eq_ignore_ascii_case("zst"))
                    {
                        tiangong_plugin_runtime::artifacts::stage_plugin_archive(&dir, &source)?
                    } else {
                        tiangong_plugin_runtime::artifacts::stage_local_plugin(&dir, &source)?
                    };
                    registry::import_staged_plugin(&dir, staged.path())
                })
                .await?,
            )
        }
        "plugin_list_trusted_publishers" => to_json(
            blocking(move || tiangong_plugin_runtime::trust::list_trusted_publishers(&dir)).await?,
        ),
        "plugin_import_trusted_publisher" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                publisher: String,
                public_key: String,
            }
            let req: Args = parse(args)?;
            to_json(
                blocking(move || {
                    tiangong_plugin_runtime::trust::import_trusted_publisher(
                        &dir,
                        &req.publisher,
                        &req.public_key,
                    )
                })
                .await?,
            )
        }
        "plugin_remove_trusted_publisher" => {
            #[derive(Deserialize)]
            struct Args {
                publisher: String,
            }
            let Args { publisher } = parse(args)?;
            to_json(
                blocking(move || {
                    tiangong_plugin_runtime::trust::remove_trusted_publisher(&dir, &publisher)
                })
                .await?,
            )
        }
        "plugin_read_public_key_file" => {
            #[derive(Deserialize)]
            struct Args {
                path: String,
            }
            let Args { path } = parse(args)?;
            to_json(crate::commands::plugin_read_public_key_file(path).await?)
        }
        "plugin_user_key_fingerprint" => to_json(
            tiangong_plugin_runtime::trust::user_public_key_b64(&dir)
                .ok()
                .and_then(|key| tiangong_plugin_runtime::trust::publisher_fingerprint(&key).ok()),
        ),

        // ── 插件配置页（settings.plugin-page） ──
        "list_slot_contributions" => {
            #[derive(Deserialize)]
            struct Args {
                slot: String,
            }
            let Args { slot } = parse(args)?;
            to_json(registry::list_slot_contributions(&slot))
        }
        "plugin_open_entry" => {
            let req: ContributionArgs = parse(args)?;
            to_json(registry::open_manifest_view(
                &req.plugin_id,
                &req.contribution_id,
            )?)
        }
        "plugin_read_entry_resource" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                plugin_id: String,
                contribution_id: String,
                path: String,
            }
            let req: Args = parse(args)?;
            let (data, mime) =
                registry::read_manifest_resource(&req.plugin_id, &req.contribution_id, &req.path)?;
            Ok(json!({ "data": data, "mime": mime }))
        }
        "bridge_call" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args {
                plugin_id: String,
                method: String,
                payload: String,
            }
            let req: Args = parse(args)?;
            if !PAGE_BRIDGE_NAMESPACES
                .iter()
                .any(|prefix| req.method.starts_with(prefix))
            {
                return Err(CommandError::bad(format!(
                    "配置页不支持调用 {}",
                    req.method
                )));
            }
            to_json(
                tiangong_plugin_runtime::bridge::dispatch_call(req.method, move |method| {
                    tiangong_plugin_runtime::bridge_call(&req.plugin_id, method, &req.payload)
                })
                .await?,
            )
        }
        // 配置页不推送宿主事件，订阅为空操作。
        "bridge_subscribe" | "bridge_unsubscribe" => Ok(Value::Null),

        other => Err(CommandError {
            status: 404,
            message: format!("配置页不支持命令 {other}"),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context() -> (tempfile::TempDir, WebConfigContext) {
        let dir = tempfile::tempdir().expect("tempdir");
        let ctx = WebConfigContext::new(dir.path().to_path_buf());
        (dir, ctx)
    }

    fn run(ctx: &WebConfigContext, command: &str, args: Value) -> CommandResult {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(dispatch(ctx, command, args))
    }

    #[test]
    fn models_config_round_trip() {
        let (dir, ctx) = context();
        let config = json!({
            "providers": {"o": {"base_url": "https://api.example.com/v1", "api_key": "sk-test", "timeout_ms": 30000, "protocol": "openai"}},
            "models": {},
            "routing": {}
        });
        run(&ctx, "set_models_config", json!({ "config": config })).expect("保存");
        let loaded = run(&ctx, "get_models_config", json!({})).expect("读取");
        assert_eq!(loaded["providers"]["o"]["api_key"], "sk-test");
        assert_eq!(load_models(dir.path()).providers["o"].timeout_ms, 30_000);
    }

    #[test]
    fn token_usage_stats_command_queries_sessions() {
        let (dir, ctx) = context();
        let sessions_dir = dir.path().join("sessions");
        std::fs::create_dir_all(&sessions_dir).unwrap();
        std::fs::write(
            sessions_dir.join("s1.json"),
            serde_json::to_vec(&json!({
                "id": "s1",
                "messages": [{
                    "id": "m1",
                    "role": "assistant",
                    "created_at": "2026-12-16 12:00:00",
                    "ttft_ms": 500,
                    "usage": {
                        "prompt_tokens": 120,
                        "completion_tokens": 30,
                        "total_tokens": 150,
                        "model": "deepseek-chat",
                        "source": "react",
                        "status": "success"
                    }
                }]
            }))
            .unwrap(),
        )
        .unwrap();

        let report = run(&ctx, "get_token_usage_stats", json!({})).expect("查询全量统计");
        assert_eq!(report["summary"]["total_tokens"], 150);
        assert_eq!(report["by_model"][0]["model"], "deepseek-chat");
        assert_eq!(report["by_model"][0]["avg_ttft_ms"], 500.0);

        let filtered = run(
            &ctx,
            "get_token_usage_stats",
            json!({ "query": { "models": ["other-model"], "granularity": "month" } }),
        )
        .expect("按模型过滤查询");
        assert_eq!(filtered["summary"]["total_tokens"], 0);
        assert_eq!(filtered["global_summary"]["total_tokens"], 150);
    }

    #[test]
    fn trust_mode_workspace_and_server() {
        let (dir, ctx) = context();
        run(&ctx, "set_default_trust_mode", json!({"mode":"supervised"})).unwrap();
        assert_eq!(
            run(&ctx, "get_default_trust_mode", json!({})).unwrap(),
            "supervised"
        );
        // 默认思考强度读写回环：未知档位回退 Medium。
        run(
            &ctx,
            "set_default_reasoning_effort",
            json!({"effort":"max"}),
        )
        .unwrap();
        assert_eq!(
            run(&ctx, "get_default_reasoning_effort", json!({})).unwrap(),
            "max"
        );
        run(
            &ctx,
            "set_default_reasoning_effort",
            json!({"effort":"bogus"}),
        )
        .unwrap();
        assert_eq!(
            run(&ctx, "get_default_reasoning_effort", json!({})).unwrap(),
            "medium"
        );
        let workspace = dir.path().to_string_lossy().to_string();
        run(
            &ctx,
            "set_workspace_dir",
            json!({"workspaceDir": workspace}),
        )
        .unwrap();
        assert!(run(
            &ctx,
            "set_workspace_dir",
            json!({"workspaceDir":"/no/such/dir"})
        )
        .is_err());

        run(
            &ctx,
            "set_server_config",
            json!({"host":"0.0.0.0","port":9000,"authToken":"tg_token_value"}),
        )
        .unwrap();
        assert_eq!(
            run(&ctx, "get_server_config", json!({})).unwrap()["port"],
            9000
        );
        // 不传 Token 时保留原值（与桌面端一致）。
        run(
            &ctx,
            "set_server_config",
            json!({"host":"127.0.0.1","port":9001}),
        )
        .unwrap();
        let saved = tiangong_config::load_server_config_from_dir(dir.path());
        assert_eq!(saved.auth_token.as_deref(), Some("tg_token_value"));
    }

    #[test]
    fn sandbox_settings_round_trip() {
        let (dir, ctx) = context();
        assert_eq!(run(&ctx, "get_sandbox_disabled", json!({})).unwrap(), false);
        run(&ctx, "set_sandbox_disabled", json!({"disabled": true})).unwrap();
        assert!(tiangong_config::load_tiangong_config_from_dir(dir.path()).sandbox_disabled);

        let allowed = dir.path().join("allowed");
        std::fs::create_dir_all(&allowed).unwrap();
        let saved = run(
            &ctx,
            "set_sandbox_policy",
            json!({"policy": {
                "directory_allowlist": [allowed.to_string_lossy(), allowed.to_string_lossy(), " "],
                "environment_blocklist": ["MY_TOKEN", "my_token", ""]
            }}),
        )
        .unwrap();
        // 目录规范化去重、环境变量名大小写不敏感去重。
        assert_eq!(saved["directory_allowlist"].as_array().unwrap().len(), 1);
        assert_eq!(saved["environment_blocklist"], json!(["MY_TOKEN"]));
        assert_eq!(run(&ctx, "get_sandbox_policy", json!({})).unwrap(), saved);
        let config = tiangong_config::load_tiangong_config_from_dir(dir.path());
        assert_eq!(config.command_env_blocklist, vec!["MY_TOKEN".to_string()]);

        assert!(run(
            &ctx,
            "set_sandbox_policy",
            json!({"policy": {"directory_allowlist": ["/no/such/dir"], "environment_blocklist": []}})
        )
        .is_err());
        assert!(run(
            &ctx,
            "set_sandbox_policy",
            json!({"policy": {"directory_allowlist": [], "environment_blocklist": ["BAD NAME"]}})
        )
        .is_err());
        let state = run(&ctx, "get_sandbox_update_state", json!({})).unwrap();
        assert!(state["status"].is_string());
    }

    #[test]
    fn unsupported_commands() {
        let (_dir, ctx) = context();
        assert_eq!(
            run(&ctx, "send_message", json!({})).unwrap_err().status,
            404
        );
        assert!(run(
            &ctx,
            "bridge_call",
            json!({"pluginId":"none","method":"sidecar.invoke","payload":""})
        )
        .is_err());
        assert_eq!(
            run(&ctx, "codex_auth_usage", json!({})).unwrap_err().status,
            404
        );
        let (_dir, remote) = context();
        assert!(run(
            &remote,
            "chatgpt_auth_complete_callback",
            json!({"callbackUrl": ""})
        )
        .is_err());
    }
}
