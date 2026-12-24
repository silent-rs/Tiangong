//! 模型配置：服务提供方、模型注册表和 Chat/Lite 路由。

use std::collections::HashMap;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::model::ProviderProtocol;

/// 路由槽位枚举 — 描述哪个模型负责什么任务
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RoutingSlot {
    Chat,
    Lite,
}

impl RoutingSlot {
    pub fn key(&self) -> &'static str {
        match self {
            RoutingSlot::Chat => "chat",
            RoutingSlot::Lite => "lite",
        }
    }

    pub fn from_key(key: &str) -> Option<Self> {
        match key {
            "chat" => Some(RoutingSlot::Chat),
            "lite" => Some(RoutingSlot::Lite),
            _ => None,
        }
    }
}

/// Provider 连接配置
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProviderConfig {
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub headers: std::collections::BTreeMap<String, String>,
    pub base_url: String,
    pub api_key: String, // 支持 ${ENV_VAR} 引用
    #[serde(default = "default_timeout_ms")]
    pub timeout_ms: u64,
    #[serde(default)]
    pub protocol: ProviderProtocol,
}

fn default_timeout_ms() -> u64 {
    60_000
}

/// 单个模型配置
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ModelEntry {
    pub provider: String,
    pub model: String,
    #[serde(default = "default_options")]
    pub options: Value,
    /// 模型上下文窗口（token 数）。
    /// None 或 0 时从 context_windows.json 映射表取默认值。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<usize>,
}

impl Default for ModelEntry {
    fn default() -> Self {
        Self {
            provider: String::new(),
            model: String::new(),
            options: default_options(),
            context_window: None,
        }
    }
}

fn default_options() -> Value {
    Value::Object(serde_json::Map::new())
}

/// 运行时只持有已解析的模型，调用方无需区分注册名和内联路由。
#[derive(Debug, Clone, Default, PartialEq, Deserialize)]
#[serde(from = "ModelsFile")]
pub struct ModelsConfig {
    pub providers: HashMap<String, ProviderConfig>,
    pub models: HashMap<String, ModelEntry>,
    pub routing: HashMap<RoutingSlot, ModelEntry>,
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct ModelsFile {
    providers: HashMap<String, ProviderConfig>,
    models: HashMap<String, ModelEntry>,
    routing: Routes,
}

// 只识别现行槽位，其余字段由 Serde 忽略，不解析已废弃路由的内容。
#[derive(Default, Deserialize)]
struct Routes {
    chat: Option<Route>,
    lite: Option<Route>,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum Route {
    Name(String),
    Inline(ModelEntry),
}

impl From<ModelsFile> for ModelsConfig {
    fn from(file: ModelsFile) -> Self {
        let routing = [
            (RoutingSlot::Chat, file.routing.chat),
            (RoutingSlot::Lite, file.routing.lite),
        ]
        .into_iter()
        .filter_map(|(slot, route)| {
            let entry = match route? {
                Route::Name(name) => file.models.get(&name)?.clone(),
                Route::Inline(model) => model,
            };
            Some((slot, entry))
        })
        .collect();
        Self {
            providers: file.providers,
            models: file.models,
            routing,
        }
    }
}

// 同一模型的别名可能有不同参数。仅完整匹配时才写注册名，否则保留内联配置。
impl Serialize for ModelsConfig {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        #[derive(Serialize)]
        #[serde(untagged)]
        enum RouteRef<'a> {
            Name(&'a str),
            Inline(&'a ModelEntry),
        }
        use serde::ser::SerializeStruct;
        let routing: HashMap<_, _> = self
            .routing
            .iter()
            .map(|(slot, entry)| {
                let route = self
                    .registered_name(entry)
                    .map_or(RouteRef::Inline(entry), RouteRef::Name);
                (slot, route)
            })
            .collect();
        let mut state = serializer.serialize_struct("ModelsConfig", 3)?;
        state.serialize_field("providers", &self.providers)?;
        state.serialize_field("models", &self.models)?;
        state.serialize_field("routing", &routing)?;
        state.end()
    }
}

/// 解析后的完整模型配置（Provider + Model 合并）
#[derive(Debug, Clone)]
pub struct ResolvedModel {
    pub headers: std::collections::BTreeMap<String, String>,
    pub provider: String,
    pub base_url: String,
    pub api_key: String, // 已解析环境变量
    pub timeout_ms: u64,
    pub protocol: ProviderProtocol,
    pub model: String,
    pub options: Value,
    /// 模型上下文窗口（透传自 ModelEntry，None 表示用映射表默认）
    pub context_window: Option<usize>,
}

// ---------------------------------------------------------------------------
// 实现
// ---------------------------------------------------------------------------

impl ModelsConfig {
    pub fn validate_headers(&self) -> Result<(), String> {
        for (name, provider) in &self.providers {
            crate::headers::resolve_headers(&provider.headers, "validation-session")
                .map_err(|error| format!("模型服务 {name}：{error}"))?;
        }
        Ok(())
    }
    /// 解析 api_key 中的 ${ENV_VAR} 引用
    pub fn resolve_api_key(raw: &str) -> String {
        if let Some(inner) = raw.strip_prefix("${").and_then(|s| s.strip_suffix('}')) {
            std::env::var(inner).unwrap_or_default()
        } else {
            raw.to_string()
        }
    }

    /// 按路由槽位获取完整配置
    pub fn resolve_slot(&self, slot: RoutingSlot) -> Option<ResolvedModel> {
        self.resolve_entry(self.routing.get(&slot)?)
    }

    pub fn registered_name(&self, entry: &ModelEntry) -> Option<&str> {
        self.models
            .iter()
            .filter(|(_, candidate)| *candidate == entry)
            .map(|(key, _)| key.as_str())
            .min()
    }

    pub(crate) fn resolve_entry(&self, entry: &ModelEntry) -> Option<ResolvedModel> {
        let provider = self.providers.get(&entry.provider)?;

        Some(ResolvedModel {
            headers: provider.headers.clone(),
            provider: entry.provider.clone(),
            base_url: provider.base_url.clone(),
            api_key: Self::resolve_api_key(&provider.api_key),
            timeout_ms: provider.timeout_ms,
            protocol: provider.protocol,
            model: entry.model.clone(),
            options: entry.options.clone(),
            context_window: entry.context_window,
        })
    }

    /// 新增或覆盖 Provider。
    ///
    /// `api_key` 可为明文或 `${ENV_VAR}` 模板（由调用方决定）。
    pub fn upsert_provider(
        &mut self,
        name: &str,
        base_url: &str,
        api_key: &str,
        protocol: ProviderProtocol,
        timeout_ms: u64,
    ) {
        self.providers.insert(
            name.to_string(),
            ProviderConfig {
                headers: Default::default(),
                base_url: base_url.to_string(),
                api_key: api_key.to_string(),
                timeout_ms,
                protocol,
            },
        );
    }

    /// 新增或覆盖模型注册项。
    pub fn upsert_model(&mut self, name: &str, provider: &str, model_id: &str) {
        self.models.insert(
            name.to_string(),
            ModelEntry {
                provider: provider.to_string(),
                model: model_id.to_string(),
                options: default_options(),
                context_window: None,
            },
        );
    }

    /// 设置路由槽位指向某个已注册的模型。
    ///
    /// `name` 必须是 models 注册表中的 key。
    pub fn set_route_by_name(
        &mut self,
        slot: RoutingSlot,
        name: &str,
    ) -> std::result::Result<(), String> {
        let entry = self
            .models
            .get(name)
            .ok_or_else(|| format!("模型 {name} 不存在于 models 注册表"))?
            .clone();

        self.routing.insert(slot, entry);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn routes_roundtrip_by_name_and_inline_without_capabilities() {
        let config: ModelsConfig = serde_json::from_value(json!({
            "providers": {"p": {"base_url":"https://example.invalid", "api_key":"fixture"}},
            "models": {"main": {"provider":"p", "model":"m", "context_window":64000}},
            "routing": {
                "chat":"main",
                "lite":{"provider":"p", "model":"m", "options":{"temperature":0.3}}
            }
        }))
        .unwrap();
        assert_eq!(config.resolve_chat(Some("main")).unwrap().1.model, "m");
        assert_eq!(
            config
                .resolve_slot(RoutingSlot::Chat)
                .unwrap()
                .context_window,
            Some(64000)
        );
        assert_eq!(config.models["main"].options, json!({}));
        let saved = serde_json::to_value(&config).unwrap();
        assert_eq!(saved["routing"]["chat"], "main");
        assert_eq!(saved["routing"]["lite"]["options"]["temperature"], 0.3);
        assert_eq!(
            serde_json::from_value::<ModelsConfig>(saved).unwrap(),
            config
        );
    }

    #[test]
    fn missing_reference_does_not_create_a_placeholder_or_hide_other_routes() {
        let config: ModelsConfig = serde_json::from_value(json!({
            "routing":{"chat":"missing", "lite":{"provider":"p", "model":"m"}}
        }))
        .unwrap();
        assert!(!config.routing.contains_key(&RoutingSlot::Chat));
        assert_eq!(config.routing[&RoutingSlot::Lite].model, "m");
        assert!(config.resolve_chat(None).is_err());
    }

    #[test]
    fn malformed_current_entries_are_rejected() {
        for data in [
            json!({"models":{"broken":{"provider":"p"}}}),
            json!({"routing":{"chat":42}}),
        ] {
            assert!(serde_json::from_value::<ModelsConfig>(data).is_err());
        }
    }
}
