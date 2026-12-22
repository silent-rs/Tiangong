//! 模型身份、注册引用与起轮绑定。配置来源由宿主注入，LLM 不依赖配置目录。
use crate::{
    ModelCapability, ModelEndpoint, ModelsConfig, OnRetryCallback, RoutingSlot,
    SingleProviderClient,
};
use anyhow::{Result, anyhow, ensure};
use std::sync::{Arc, Mutex};

/// 供应商实例名和厂商模型 ID 分开保存，避免分隔符歧义。不是注册别名或凭据。
#[derive(Clone, Debug, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
pub struct ModelKey {
    pub provider: String,
    pub model: String,
}

/// 可公开的选择快照；同一身份的不同注册项可以有不同窗口和参数。
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ModelSelection {
    pub key: ModelKey,
    pub reference: Option<String>,
    pub context_window: Option<usize>,
    pub capabilities: Vec<ModelCapability>,
    // 只用于判定是否需要整理历史；绝不拿它选择供应商或缓存认证信息。
    context_route: Option<[u8; 32]>,
}

impl ModelSelection {
    pub fn new(
        key: ModelKey,
        reference: Option<String>,
        context_window: Option<usize>,
        capabilities: Vec<ModelCapability>,
    ) -> Self {
        Self {
            key,
            reference,
            context_window,
            capabilities,
            context_route: None,
        }
    }
    pub fn shares_context_with(&self, other: &Self) -> bool {
        match (self.context_route, other.context_route) {
            (Some(a), Some(b)) => a == b,
            _ => self.key == other.key,
        }
    }
    pub fn unavailable(reference: Option<String>) -> Self {
        Self {
            key: ModelKey {
                provider: String::new(),
                model: String::new(),
            },
            reference,
            context_window: None,
            capabilities: Vec::new(),
            context_route: None,
        }
    }
    pub fn is_usable(&self) -> bool {
        !self.key.provider.trim().is_empty() && !self.key.model.trim().is_empty()
    }
}

/// 绑定是同步的；IPC 目录由插件预先异步取得，生成仍是异步流。
pub trait ModelService: Send + Sync {
    fn bind(&self, selection: &ModelSelection, session_id: &str) -> Result<ModelHandle>;
}

/// 轻量服务引用与选择必须一起切换，避免将宿主引用交给本地厂商。
#[derive(Clone)]
pub struct ModelBinding {
    pub service: Arc<dyn ModelService>,
    pub selection: ModelSelection,
}

/// 仅归当前轮所有。改变请求选项不影响其他轮或已创建的生成流。
#[derive(Clone)]
pub struct ModelHandle {
    pub selection: ModelSelection,
    client: SingleProviderClient,
}
impl ModelHandle {
    pub fn new(selection: ModelSelection, client: SingleProviderClient) -> Self {
        Self { selection, client }
    }
    pub fn client(&self) -> &SingleProviderClient {
        &self.client
    }
    pub fn set_options(&mut self, options: crate::Options) {
        self.client = self.client.clone().with_options(options);
    }
    pub fn stream(&self, messages: Vec<tiangong_types::Message>) -> Result<crate::Generation> {
        self.client.stream(messages)
    }
}

/// 每个执行环境共享一份服务；不同配置根互不影响。
pub struct LocalModelService {
    load: Box<dyn Fn() -> ModelsConfig + Send + Sync>,
}
impl LocalModelService {
    pub fn new(load: impl Fn() -> ModelsConfig + Send + Sync + 'static) -> Self {
        Self {
            load: Box::new(load),
        }
    }
    pub fn resolve(&self, reference: Option<&str>) -> Result<ModelSelection> {
        (self.load)()
            .resolve_chat(reference)
            .map(|(selection, _)| selection)
    }
    pub fn binding(self: &Arc<Self>, selection: ModelSelection) -> ModelBinding {
        ModelBinding {
            service: self.clone(),
            selection,
        }
    }
}

impl ModelsConfig {
    /// 显式注册项严格按名称查找，默认路由按完整条目匹配，不能只比较模型名。
    pub fn resolve_chat(&self, reference: Option<&str>) -> Result<(ModelSelection, ModelEndpoint)> {
        let (reference, entry) = match reference {
            Some(name) => {
                let entry = self.models.get(name).ok_or_else(|| {
                    anyhow!("会话模型 {name} 已不在配置中，请重新选择模型或恢复该配置")
                })?;
                ensure!(
                    entry.capabilities.contains(&ModelCapability::Chat),
                    "模型 {name} 不支持对话（缺少 Chat 能力）"
                );
                (Some(name.to_owned()), entry)
            }
            None => {
                let entry = self
                    .routing
                    .get(&RoutingSlot::Chat)
                    .ok_or_else(|| anyhow!("未配置可用的对话模型，请先在设置中配置模型"))?;
                (self.registered_name(entry).map(str::to_owned), entry)
            }
        };
        let resolved = self.resolve_entry(entry).ok_or_else(|| {
            anyhow!(
                "会话模型 {} 的服务提供方 {} 已删除，请重新选择模型或恢复该配置",
                reference.as_deref().unwrap_or("默认"),
                entry.provider
            )
        })?;
        ensure!(
            !resolved.api_key.trim().is_empty() || resolved.protocol.uses_oauth(),
            "会话模型 {} 的凭据未配置（服务提供方 {} 的 api_key 为空或其环境变量未设置）",
            reference.as_deref().unwrap_or("默认"),
            entry.provider
        );
        use sha2::{Digest, Sha256};
        let endpoint = ModelEndpoint::from_resolved(resolved);
        let selection = ModelSelection {
            context_route: Some(Sha256::digest(endpoint.model_key()).into()),
            key: ModelKey {
                provider: entry.provider.clone(),
                model: entry.model.clone(),
            },
            reference,
            context_window: entry.context_window,
            capabilities: entry.capabilities.clone(),
        };

        ensure!(
            selection.is_usable() && endpoint.is_usable(),
            "未配置可用的对话模型，请先在设置中配置模型"
        );
        Ok((selection, endpoint))
    }
}

impl ModelService for LocalModelService {
    fn bind(&self, selection: &ModelSelection, session_id: &str) -> Result<ModelHandle> {
        let (latest, endpoint) = (self.load)().resolve_chat(selection.reference.as_deref())?;
        ensure!(
            latest.key == selection.key,
            "模型引用已变更，请重新选择模型"
        );
        Ok(ModelHandle::new(
            latest,
            SingleProviderClient::new(endpoint).with_session_id(session_id),
        ))
    }
}

/// 每个会话单独持有的连接缓存。不能在多个 Core 之间共享重试通知或会话头。
#[derive(Default)]
pub struct ModelSession {
    previous: Mutex<Option<crate::provider_client::SessionTransport>>,
}
impl ModelSession {
    pub fn bind(
        &self,
        binding: &ModelBinding,
        session_id: &str,
        retry: OnRetryCallback,
    ) -> Result<ModelHandle> {
        let mut handle = binding.service.bind(&binding.selection, session_id)?;
        ensure!(
            handle.selection.key == binding.selection.key,
            "模型服务返回了不匹配的身份"
        );
        let mut previous = self
            .previous
            .lock()
            .map_err(|_| anyhow!("会话模型缓存不可用"))?;
        handle
            .client
            .bind_transport(&handle.selection.key, retry, &mut previous);
        Ok(handle)
    }
}

/// 兼容没有注册表的独立调用方和自定义 Provider。端点和委托只由服务持有。
struct FixedService(SingleProviderClient);
impl ModelService for FixedService {
    fn bind(&self, selection: &ModelSelection, session_id: &str) -> Result<ModelHandle> {
        Ok(ModelHandle::new(
            selection.clone(),
            self.0.clone().with_session_id(session_id),
        ))
    }
}
impl From<SingleProviderClient> for ModelBinding {
    fn from(client: SingleProviderClient) -> Self {
        let selection = client.direct_selection();
        Self {
            service: Arc::new(FixedService(client)),
            selection,
        }
    }
}
impl From<ModelEndpoint> for ModelBinding {
    fn from(endpoint: ModelEndpoint) -> Self {
        SingleProviderClient::new(endpoint).into()
    }
}
impl From<SingleProviderClient> for ModelHandle {
    fn from(client: SingleProviderClient) -> Self {
        Self::new(client.direct_selection(), client)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ProviderProtocol;

    fn config() -> ModelsConfig {
        let mut cfg = ModelsConfig::default();
        for provider in ["one", "two"] {
            cfg.upsert_provider(
                provider,
                "http://localhost:1",
                "mock",
                ProviderProtocol::OpenAiChatCompletions,
                1000,
            );
        }
        for (name, provider) in [("small", "one"), ("large", "one"), ("other", "two")] {
            cfg.upsert_model(name, provider, "shared", vec![ModelCapability::Chat]);
        }
        cfg.models.get_mut("large").unwrap().context_window = Some(64000);
        cfg.set_route_by_name(RoutingSlot::Chat, "large").unwrap();
        cfg
    }

    #[test]
    fn aliases_keep_window_and_default_across_roundtrip() {
        let cfg = config();
        let json = serde_json::to_value(&cfg).unwrap();
        assert_eq!(json["routing"]["chat"], "large");
        let restored: ModelsConfig = serde_json::from_value(json).unwrap();
        let (default, _) = restored.resolve_chat(None).unwrap();
        let (small, _) = restored.resolve_chat(Some("small")).unwrap();
        let (other, _) = restored.resolve_chat(Some("other")).unwrap();
        assert_eq!(default.key, small.key);
        assert_ne!(default.key, other.key);
        assert_eq!(default.context_window, Some(64000));
        assert_eq!(small.context_window, None);
        assert_eq!(default.reference.as_deref(), Some("large"));
    }

    #[test]
    fn turn_snapshot_reuses_only_matching_transport_and_rejects_retarget() {
        let state = Arc::new(Mutex::new(config()));
        let source = state.clone();
        let service = Arc::new(LocalModelService::new(move || {
            source.lock().unwrap().clone()
        }));
        let binding = service.binding(service.resolve(Some("small")).unwrap());
        let session = ModelSession::default();
        let retry: OnRetryCallback = Arc::new(|_, _, _, _| {});
        let bind = |sid| session.bind(&binding, sid, retry.clone());
        let mut first = bind("a").unwrap();
        first.set_options(crate::Options {
            max_output_tokens: 99,
            ..Default::default()
        });
        let provider = |h: &ModelHandle| h.client().build_provider_dispatch(1000, None, 0).unwrap();
        let initial = provider(&first);
        let second = bind("a").unwrap();
        assert!(Arc::ptr_eq(&initial, &provider(&second)));
        assert_ne!(second.client().options().max_output_tokens, 99);
        assert!(!Arc::ptr_eq(&initial, &provider(&bind("b").unwrap())));
        let before = bind("a").unwrap();
        {
            let mut cfg = state.lock().unwrap();
            cfg.providers
                .get_mut("one")
                .unwrap()
                .headers
                .insert("x-tenant".into(), "updated".into());
            cfg.models.get_mut("small").unwrap().context_window = Some(8192);
        }
        let next = bind("a").unwrap();
        assert!(!Arc::ptr_eq(&provider(&before), &provider(&next)));
        assert_eq!(first.selection.context_window, None);
        assert!(first.client().endpoint().headers.is_empty());
        assert_eq!(next.selection.context_window, Some(8192));
        assert_eq!(next.client().endpoint().headers["x-tenant"], "updated");
        state
            .lock()
            .unwrap()
            .models
            .get_mut("small")
            .unwrap()
            .provider = "two".into();
        assert!(bind("a").is_err());
        state.lock().unwrap().models.remove("small");
        assert!(bind("a").is_err());
    }
}
