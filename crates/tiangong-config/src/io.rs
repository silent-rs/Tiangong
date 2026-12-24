//! 配置磁盘 IO
//!
//! 所有 `~/.tiangong` 下的配置文件读写集中于此。core 不做任何配置磁盘 IO，
//! 由本模块加载后转换为 core 所需的纯数据配置注入。

use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use serde_json::Value;
use tiangong_llm::models_config::ModelsConfig;
use tiangong_types::TrustMode;

const DEFAULT_CONTEXT_LIMIT: usize = 200_000;

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

/// 用户主目录（兼容 HOME / USERPROFILE / HOMEDRIVE+HOMEPATH）。
pub fn user_home_dir() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("HOME").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(home));
    }
    if let Some(profile) = std::env::var_os("USERPROFILE").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(profile));
    }
    let drive = std::env::var_os("HOMEDRIVE").filter(|v| !v.is_empty());
    let path = std::env::var_os("HOMEPATH").filter(|v| !v.is_empty());
    match (drive, path) {
        (Some(drive), Some(path)) => {
            let mut buf = PathBuf::from(drive);
            buf.push(path);
            Some(buf)
        }
        _ => None,
    }
}

/// 天工存储根目录（`~/.tiangong`）。
///
/// 设置 `TIANGONG_STORAGE_ROOT` 时使用其指向的目录；与
/// `tiangong_plugin_runtime::sidecar::STORAGE_ROOT_ENV` 共用同一环境变量，
/// 用于测试与多实例隔离。
pub fn storage_root() -> PathBuf {
    if let Some(root) = std::env::var_os("TIANGONG_STORAGE_ROOT").filter(|v| !v.is_empty()) {
        return PathBuf::from(root);
    }
    user_home_dir()
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")))
        .join(".tiangong")
}

// ---------------------------------------------------------------------------
// 应用长期配置
// ---------------------------------------------------------------------------

#[derive(serde::Serialize)]
struct AppConfigFile<'a> {
    default_trust_mode: TrustMode,
    /// 默认 Medium；仅非 Medium 档位落盘（旧文件升级无 diff）。
    #[serde(skip_serializing_if = "reasoning_effort_is_default")]
    default_reasoning_effort: tiangong_llm::request::ReasoningEffort,
    workspace_dir: &'a str,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    sandbox_disabled: bool,
    /// 默认开启；仅用户显式关闭时落盘，旧文件升级无 diff。
    #[serde(skip_serializing_if = "is_true")]
    auto_update: bool,
    #[serde(default, skip_serializing_if = "sandbox_policy_is_default")]
    sandbox_policy: &'a crate::config::SandboxUserPolicy,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    command_env_blocklist: &'a Vec<String>,
}

fn sandbox_policy_is_default(value: &&crate::config::SandboxUserPolicy) -> bool {
    **value == crate::config::SandboxUserPolicy::default()
}
fn is_true(value: &bool) -> bool {
    *value
}
fn reasoning_effort_is_default(value: &tiangong_llm::request::ReasoningEffort) -> bool {
    *value == tiangong_llm::request::ReasoningEffort::default()
}

/// 保存应用长期配置到 `app.json`。
///
/// 旧 `app.json` 中的运行状态字段（含已由 Prompt 插件接管的自定义指令）不再写回。
#[allow(clippy::too_many_arguments)]
pub fn save_app_config_at(
    dir: &Path,
    default_trust_mode: TrustMode,
    default_reasoning_effort: tiangong_llm::request::ReasoningEffort,
    workspace_dir: &str,
    sandbox_disabled: bool,
    auto_update: bool,
    sandbox_policy: &crate::config::SandboxUserPolicy,
    command_env_blocklist: &Vec<String>,
) -> Result<()> {
    let path = dir.join("app.json");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("创建目录失败：{}", parent.display()))?;
    }
    let content = serde_json::to_string_pretty(&AppConfigFile {
        default_trust_mode,
        default_reasoning_effort,
        workspace_dir,
        sandbox_disabled,
        auto_update,
        sandbox_policy,
        command_env_blocklist,
    })
    .context("序列化应用配置失败")?;
    std::fs::write(&path, content)
        .with_context(|| format!("写入 app.json 失败：{}", path.display()))?;
    Ok(())
}

// ---------------------------------------------------------------------------
// ModelsConfig
// ---------------------------------------------------------------------------

/// 从指定目录加载 models.json，文件不存在或解析失败返回空配置。
pub fn load_models_config_at(dir: &Path) -> ModelsConfig {
    let path = dir.join("models.json");
    if !path.exists() {
        return ModelsConfig::default();
    }
    let content = match std::fs::read_to_string(&path) {
        Ok(c) => c,
        Err(_) => return ModelsConfig::default(),
    };
    serde_json::from_str(&content).unwrap_or_default()
}

/// 保存 ModelsConfig 到指定目录的 models.json。
///
/// 保存前自动将 routing 中未在 models 注册表里的条目补入 models，
/// 确保序列化时 routing 值能写为字符串引用（旧版本兼容）。
pub fn save_models_config_at(dir: &Path, config: &ModelsConfig) -> Result<()> {
    let mut cfg = config.clone();
    ensure_routing_models_registered(&mut cfg);

    let path = dir.join("models.json");
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("创建目录失败：{}", parent.display()))?;
    }
    let content = serde_json::to_string_pretty(&cfg).with_context(|| "序列化 ModelsConfig 失败")?;
    std::fs::write(&path, content)
        .with_context(|| format!("写入 models.json 失败：{}", path.display()))?;
    Ok(())
}

/// 将 routing 中未在 models 注册表中的条目自动补入 models。
fn ensure_routing_models_registered(cfg: &mut ModelsConfig) {
    for entry in cfg.routing.values() {
        let exists = cfg
            .models
            .iter()
            .any(|(_, m)| m.provider == entry.provider && m.model == entry.model);
        if !exists {
            let key = format!("{}-{}", entry.provider, entry.model);
            if cfg.models.contains_key(&key) {
                continue;
            }
            cfg.models.insert(key, entry.clone());
        }
    }
}

// ---------------------------------------------------------------------------
// context_windows
// ---------------------------------------------------------------------------

/// 内嵌的默认 context_windows.json 内容（首次安装释放到用户目录）。
pub fn default_context_windows_json() -> &'static str {
    include_str!("resources/context_windows.json")
}

/// 启动时用内嵌默认表直接覆盖 `dir/context_windows.json`，
/// 让默认映射随程序版本更新自动同步；该文件按约定不承载用户自定义。
pub fn ensure_context_windows(dir: &Path) {
    let path = dir.join("context_windows.json");
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Err(err) = std::fs::write(&path, default_context_windows_json()) {
        tracing::warn!("写入 context_windows.json 失败：{err}");
    }
}

/// 解析 context_window，优先使用模型配置的 override。
///
/// - `override` 非空非 0：直接返回（用户显式配置优先）
/// - 否则走 `resolve_context_limit_at`（context_windows.json 映射）
pub fn resolve_context_limit_with_override(
    dir: &Path,
    model_name: &str,
    override_value: Option<usize>,
) -> usize {
    if let Some(ctx) = override_value
        && ctx > 0
    {
        return ctx;
    }
    resolve_context_limit_at(dir, model_name)
}

/// 根据模型名称从预设映射表解析 context_window。
///
/// 读取 `dir/context_windows.json`（不存在则用内嵌默认表）。这是**前端编辑
/// 模型时的预填预设**，不是运行期真相——会话实际使用的窗口来自 `models.json`
/// 中该模型条目的 `context_window`（经 `ModelEndpoint` 随模型切换同步）。
///
/// 精确匹配 > 最长键匹配（无 `*` 的键按前缀匹配，含 `*` 的键按通配符匹配）
/// > `DEFAULT_CONTEXT_LIMIT`。
pub fn resolve_context_limit_at(dir: &Path, model_name: &str) -> usize {
    const DEFAULT_MAP: &str = include_str!("resources/context_windows.json");

    let path = dir.join("context_windows.json");
    let content = if path.exists() {
        std::fs::read_to_string(&path).unwrap_or_else(|_| DEFAULT_MAP.to_string())
    } else {
        DEFAULT_MAP.to_string()
    };

    let map: std::collections::HashMap<String, Value> = match serde_json::from_str(&content) {
        Ok(m) => m,
        Err(err) => {
            tracing::warn!(
                "解析 context_windows.json 失败：{err}，使用默认值 {DEFAULT_CONTEXT_LIMIT}"
            );
            return DEFAULT_CONTEXT_LIMIT;
        }
    };

    // 精确匹配
    if let Some(Some(n)) = map.get(model_name).map(|v| v.as_u64()) {
        return n as usize;
    }

    // 最长键匹配：无 `*` 的键按前缀匹配，含 `*` 的键按通配符匹配
    let mut best_match: Option<usize> = None;
    let mut best_len = 0;
    for (key, val) in &map {
        if key.starts_with('_') {
            continue;
        }
        let hit = if key.contains('*') {
            wildcard_match(key, model_name)
        } else {
            model_name.starts_with(key)
        };
        if hit
            && key.len() > best_len
            && let Some(n) = val.as_u64()
        {
            best_match = Some(n as usize);
            best_len = key.len();
        }
    }
    best_match.unwrap_or(DEFAULT_CONTEXT_LIMIT)
}

/// 通配符匹配：`*` 匹配任意（含空）字符串，其余字符字面相等。
/// 如 `glm-4.5*` 匹配 glm-4.5 及其变体，`*-flash` 匹配任意 flash 后缀，
/// `gpt-*-mini` 匹配中间任意。
fn wildcard_match(pattern: &str, name: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    let Some((first, rest)) = parts.split_first() else {
        return false;
    };
    let Some(mut s) = name.strip_prefix(first) else {
        return false;
    };
    let Some((last, mid)) = rest.split_last() else {
        return true;
    };
    for part in mid {
        match s.find(part) {
            Some(i) => s = &s[i + part.len()..],
            None => return false,
        }
    }
    s.ends_with(last)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tiangong_llm::ProviderProtocol;
    use tiangong_llm::models_config::{ModelEntry, ModelsConfig, ProviderConfig, RoutingSlot};

    /// 按需进程沙箱开关持久化：关闭状态写入 app.json 并能读回；
    /// 默认开启时序列化省略该字段（旧版文件兼容）。
    #[test]
    fn app_config_roundtrips_sandbox_disabled() {
        let dir = tempfile::tempdir().unwrap();
        save_app_config_at(
            dir.path(),
            TrustMode::default(),
            tiangong_llm::request::ReasoningEffort::default(),
            dir.path().to_str().unwrap(),
            true,
            true,
            &crate::config::SandboxUserPolicy::default(),
            &vec!["MY_SECRET_TOKEN".to_string()],
        )
        .unwrap();
        assert!(crate::loader::load_tiangong_config_from_dir(dir.path()).sandbox_disabled);
        assert_eq!(
            crate::loader::load_tiangong_config_from_dir(dir.path()).command_env_blocklist,
            vec!["MY_SECRET_TOKEN".to_string()]
        );

        save_app_config_at(
            dir.path(),
            TrustMode::default(),
            tiangong_llm::request::ReasoningEffort::default(),
            dir.path().to_str().unwrap(),
            false,
            true,
            &crate::config::SandboxUserPolicy::default(),
            &Vec::new(),
        )
        .unwrap();
        let raw = std::fs::read_to_string(dir.path().join("app.json")).unwrap();
        assert!(
            !raw.contains("sandbox_disabled"),
            "默认开启时不应写入字段: {raw}"
        );
        assert!(!crate::loader::load_tiangong_config_from_dir(dir.path()).sandbox_disabled);
    }
    /// 自动更新开关持久化：关闭状态写入 app.json 并能读回；默认开启时
    /// 序列化省略该字段（旧版文件升级无 diff，缺失按 true 加载）。
    #[test]
    fn app_config_roundtrips_auto_update() {
        let dir = tempfile::tempdir().unwrap();
        save_app_config_at(
            dir.path(),
            TrustMode::default(),
            tiangong_llm::request::ReasoningEffort::default(),
            dir.path().to_str().unwrap(),
            false,
            false,
            &crate::config::SandboxUserPolicy::default(),
            &Vec::new(),
        )
        .unwrap();
        let raw = std::fs::read_to_string(dir.path().join("app.json")).unwrap();
        assert!(
            raw.contains("\"auto_update\": false"),
            "关闭时应写入字段: {raw}"
        );
        assert!(!crate::loader::load_tiangong_config_from_dir(dir.path()).auto_update);
        // 默认开启：字段省略，读取按 true
        save_app_config_at(
            dir.path(),
            TrustMode::default(),
            tiangong_llm::request::ReasoningEffort::default(),
            dir.path().to_str().unwrap(),
            false,
            true,
            &crate::config::SandboxUserPolicy::default(),
            &Vec::new(),
        )
        .unwrap();
        let raw = std::fs::read_to_string(dir.path().join("app.json")).unwrap();
        assert!(
            !raw.contains("auto_update"),
            "默认开启时不应写入字段: {raw}"
        );
        assert!(crate::loader::load_tiangong_config_from_dir(dir.path()).auto_update);
    }

    /// 默认思考强度持久化：非默认档位写入 app.json 并能读回；默认 Medium 时
    /// 序列化省略该字段（旧文件升级无 diff），缺失按 Medium 加载。
    #[test]
    fn app_config_roundtrips_default_reasoning_effort() {
        let dir = tempfile::tempdir().unwrap();
        save_app_config_at(
            dir.path(),
            TrustMode::default(),
            tiangong_llm::request::ReasoningEffort::High,
            dir.path().to_str().unwrap(),
            false,
            true,
            &crate::config::SandboxUserPolicy::default(),
            &Vec::new(),
        )
        .unwrap();
        let raw = std::fs::read_to_string(dir.path().join("app.json")).unwrap();
        assert!(
            raw.contains("\"default_reasoning_effort\": \"high\""),
            "非默认档位应写入字段: {raw}"
        );
        assert_eq!(
            crate::loader::load_tiangong_config_from_dir(dir.path())
                .default_reasoning_effort
                .as_str(),
            "high"
        );

        // 默认 Medium：字段省略，读取按 Medium。
        save_app_config_at(
            dir.path(),
            TrustMode::default(),
            tiangong_llm::request::ReasoningEffort::default(),
            dir.path().to_str().unwrap(),
            false,
            true,
            &crate::config::SandboxUserPolicy::default(),
            &Vec::new(),
        )
        .unwrap();
        let raw = std::fs::read_to_string(dir.path().join("app.json")).unwrap();
        assert!(
            !raw.contains("default_reasoning_effort"),
            "默认档位不应写入字段: {raw}"
        );
        assert_eq!(
            crate::loader::load_tiangong_config_from_dir(dir.path())
                .default_reasoning_effort
                .as_str(),
            "medium"
        );
    }

    #[test]
    fn app_config_roundtrips_user_sandbox_policy_without_restricting_paths() {
        let dir = tempfile::tempdir().unwrap();
        let policy = crate::config::SandboxUserPolicy {
            directory_allowlist: vec!["/".to_string()],
            environment_blocklist: vec!["SECRET".to_string()],
        };
        save_app_config_at(
            dir.path(),
            TrustMode::default(),
            tiangong_llm::request::ReasoningEffort::default(),
            dir.path().to_str().unwrap(),
            false,
            true,
            &policy,
            &Vec::new(),
        )
        .unwrap();
        assert_eq!(
            crate::loader::load_tiangong_config_from_dir(dir.path()).sandbox_policy,
            policy
        );
    }

    #[test]
    fn unknown_model_fields_disappear_only_on_save() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("models.json");
        let original = serde_json::json!({
            "obsolete": true,
            "providers": {"p": {"base_url":"https://example.invalid", "api_key":"fixture", "old":42}},
            "models": {
                "a": {"provider":"p", "model":"a", "capabilities":["embedding"], "options":{"custom":true}},
                "b": {"provider":"p", "model":"b", "capabilities":{"unexpected":"shape"}, "old":1}
            },
            "routing": {
                "chat":"a", "multimodal":42,
                "embedding":"a", "rerank":{"provider":"p", "model":"old-rerank"},
                "lite":{"provider":"p", "model":"b", "context_window":4096, "capabilities":false}
            }
        });
        let bytes = serde_json::to_vec(&original).unwrap();
        std::fs::write(&path, &bytes).unwrap();
        let config = crate::loader::load_tiangong_config_from_dir(dir.path()).models;
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
        assert_eq!(config.models.len(), 2);
        assert_eq!(config.routing[&RoutingSlot::Chat], config.models["a"]);
        assert_eq!(
            config.routing[&RoutingSlot::Lite].context_window,
            Some(4096)
        );
        save_models_config_at(dir.path(), &config).unwrap();
        let saved: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(saved.get("obsolete").is_none());
        assert!(saved["providers"]["p"].get("old").is_none());
        assert!(saved["models"]["b"].get("old").is_none());
        assert_eq!(saved["routing"].as_object().unwrap().len(), 2);
        assert_eq!(saved["routing"]["chat"], "a");
        assert_eq!(saved["routing"]["lite"]["context_window"], 4096);
        assert!(!saved.to_string().contains("capabilities"));
        assert_eq!(saved["models"]["a"]["options"]["custom"], true);
        assert_eq!(load_models_config_at(dir.path()), config);
        assert!(!dir.path().join("data/memory").exists());
    }

    #[test]
    fn save_auto_registers_routing_entries_to_models() {
        let dir = tempfile::tempdir().unwrap();
        let mut config = ModelsConfig::default();
        config.providers.insert(
            "p".to_string(),
            ProviderConfig {
                headers: Default::default(),
                base_url: "https://api.test.com".to_string(),
                api_key: "k".to_string(),
                timeout_ms: 60_000,
                protocol: ProviderProtocol::OpenAiChatCompletions,
            },
        );
        config.routing.insert(
            RoutingSlot::Chat,
            ModelEntry {
                provider: "p".to_string(),
                model: "gpt-4".to_string(),
                options: serde_json::json!({}),
                context_window: None,
            },
        );

        save_models_config_at(dir.path(), &config).unwrap();
        let reloaded = load_models_config_at(dir.path());
        assert!(reloaded.models.values().any(|m| m.model == "gpt-4"));
    }

    #[test]
    fn resolve_context_limit_exact_and_prefix_match() {
        let dir = tempfile::tempdir().unwrap();
        ensure_context_windows(dir.path());
        // 内嵌默认表含 gpt-4o 与 glm-4.5 前缀
        assert!(resolve_context_limit_at(dir.path(), "gpt-4o") > 0);
        assert!(resolve_context_limit_at(dir.path(), "glm-4.5-flash") > 0);
        // 未知模型回退默认值
        assert_eq!(
            resolve_context_limit_at(dir.path(), "totally-unknown-model"),
            DEFAULT_CONTEXT_LIMIT
        );
    }

    /// 通配符键（含 `*`）按 glob 匹配：尾部、后缀、中间通配各自生效，
    /// 与其他键同时命中时取最长键；不命中任何键回退默认值。
    #[test]
    fn resolve_context_limit_wildcard_match() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("context_windows.json"),
            r#"{
              "_default": 200000,
              "glm-4.5*": 128000,
              "glm-4*": 300000,
              "*-flash": 400000,
              "gpt-*-mini": 500000,
              "glm-4.5": 600000
            }"#,
        )
        .unwrap();

        // 同时命中 glm-4.5*（最长）与 glm-4*、*-flash
        assert_eq!(
            resolve_context_limit_at(dir.path(), "glm-4.5-flash"),
            128000
        );
        // 尾部通配可匹配空串，精确键优先于通配符键
        assert_eq!(resolve_context_limit_at(dir.path(), "glm-4.5"), 600000);
        assert_eq!(resolve_context_limit_at(dir.path(), "glm-4.5-air"), 128000);
        // 仅命中更短的 glm-4*
        assert_eq!(resolve_context_limit_at(dir.path(), "glm-4.6"), 300000);
        // 后缀通配
        assert_eq!(
            resolve_context_limit_at(dir.path(), "deepseek-v4-flash"),
            400000
        );
        // 中间通配
        assert_eq!(resolve_context_limit_at(dir.path(), "gpt-4.1-mini"), 500000);
        // 不命中任何键
        assert_eq!(
            resolve_context_limit_at(dir.path(), "gpt-4.1"),
            DEFAULT_CONTEXT_LIMIT
        );
    }

    /// ensure 时无条件用内嵌默认表覆盖用户目录文件：旧内容被还原为新表，
    /// 手改过的键同样在下次 ensure 时被还原。
    #[test]
    fn context_windows_overwritten_on_ensure() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("context_windows.json");

        // 任意旧内容覆盖为新默认表
        std::fs::write(&file, r#"{ "gpt-4o": 1, "_default": 200000 }"#).unwrap();
        ensure_context_windows(dir.path());
        assert_eq!(resolve_context_limit_at(dir.path(), "gpt-4o"), 128000);

        // 手改后在下次 ensure 被还原
        let content = std::fs::read_to_string(&file).unwrap();
        let customized = content.replace("\"gpt-5.6*\": 1050000", "\"gpt-5.6*\": 999999");
        assert_ne!(customized, content, "替换目标键应存在于默认表");
        std::fs::write(&file, customized).unwrap();
        ensure_context_windows(dir.path());
        assert_eq!(resolve_context_limit_at(dir.path(), "gpt-5.6-sol"), 1050000);
    }
}
