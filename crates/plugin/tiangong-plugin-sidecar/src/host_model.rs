//! 通过 stdio 使用宿主模型。只传模型引用、规范化请求和事件，不读取配置或凭据。
use crate::host_call::{call, send};
use anyhow::{Context, Result, anyhow, ensure};
use serde::Deserialize;
use serde_json::json;
use std::{collections::VecDeque, sync::Arc, time::Duration};
use tiangong_llm::{
    LlmProvider, ModelEndpoint, ProviderStream, ProviderStreamEvent, error::LlmError,
    provider::ProviderCapabilities, request::ProviderRequest,
};
#[derive(Clone, Debug, Deserialize)]
pub struct HostModel {
    pub id: String,
    pub name: String,
    /// 供应商实例名；旧宿主无 model_id 时按不透明引用兼容。
    #[serde(default)]
    pub provider: String,
    /// 与普通对话一致的模型显示名，旧宿主回落到 name。
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub model_id: String,
    #[serde(default)]
    pub uses_oauth: bool,
    pub is_default: bool,
    pub capabilities: Vec<String>,
    pub context_window: Option<usize>,
}
/// 宿主目录已由 `resolve` 异步获取。起轮只绑定不透明引用，不在同步入口等待 IPC。
#[derive(Default)]
pub struct HostModelService;
impl HostModelService {
    pub fn binding(self: &Arc<Self>, model: HostModel) -> tiangong_llm::ModelBinding {
        tiangong_llm::ModelBinding {
            selection: model.selection(),
            service: self.clone(),
        }
    }
}
impl tiangong_llm::ModelService for HostModelService {
    fn bind(
        &self,
        selection: &tiangong_llm::ModelSelection,
        session_id: &str,
    ) -> Result<tiangong_llm::ModelHandle> {
        let id = selection
            .reference
            .as_deref()
            .context("宿主模型缺少目录引用")?;
        let client = tiangong_llm::SingleProviderClient::new(ModelEndpoint {
            model: id.into(),
            base_url: "tiangong://host".into(),
            context_window: selection.context_window,
            ..Default::default()
        })
        .with_session_id(session_id)
        .with_provider(Arc::new(BoundHostProvider(selection.clone())));
        Ok(tiangong_llm::ModelHandle::new(selection.clone(), client))
    }
}
impl HostModel {
    fn selection(&self) -> tiangong_llm::ModelSelection {
        let key = if self.provider.is_empty() || self.model_id.is_empty() {
            tiangong_llm::ModelKey {
                provider: "tiangong://host".into(),
                model: self.id.clone(),
            }
        } else {
            tiangong_llm::ModelKey {
                provider: self.provider.clone(),
                model: self.model_id.clone(),
            }
        };
        tiangong_llm::ModelSelection::new(
            key,
            Some(self.id.clone()),
            self.context_window,
            self.capabilities
                .iter()
                .filter_map(|c| tiangong_llm::ModelCapability::from_key(c))
                .collect(),
        )
    }
    /// 只替换为受信目录引用，沿用普通请求、身份复核、取消和流收集。
    pub async fn complete(
        &self,
        mut request: ProviderRequest,
    ) -> Result<tiangong_llm::CollectedResponse> {
        request.model.clone_from(&self.id);
        let stream = BoundHostProvider(self.selection()).stream(request).await?;
        let response = tiangong_llm::collect::collect_response(stream).await;
        if let Some(error) = &response.error {
            return Err(anyhow!(error.to_string()));
        }
        Ok(response)
    }

    pub fn bind(&self, session_id: &str) -> Result<tiangong_llm::ModelHandle> {
        tiangong_llm::ModelService::bind(&HostModelService, &self.selection(), session_id)
    }
    /// 兼容轻量调用方，独立请求仍使用随机会话标识。
    pub fn client(&self) -> tiangong_llm::SingleProviderClient {
        self.bind(&scru128::new().to_string())
            .expect("HostModel 始终携带目录引用")
            .client()
            .clone()
    }
}
impl From<HostModel> for tiangong_llm::ModelBinding {
    fn from(model: HostModel) -> Self {
        Arc::new(HostModelService).binding(model)
    }
}
impl From<HostModel> for tiangong_llm::SingleProviderClient {
    fn from(model: HostModel) -> Self {
        model.client()
    }
}
/// 未显式指定模型时使用宿主 Chat 路由；指定项失效不得静默改用其他供应商。
pub async fn resolve(id: Option<&str>) -> Result<HostModel> {
    list()
        .await?
        .into_iter()
        .find(|m| match id {
            Some(id) => m.id == id,
            None => m.is_default,
        })
        .context("所选模型或默认 Chat 路由不可用")
}
pub async fn list() -> Result<Vec<HostModel>> {
    Ok(serde_json::from_value(
        call("model.list", json!({})).await?,
    )?)
}

/// 宿主按 Chat → Lite → 注册名选取可用的多模态路由，调用时再次核对模型身份。
pub async fn multimodal() -> Result<HostModel> {
    let rows: Vec<HostModel> =
        serde_json::from_value(call("model.list", json!({"capability":"multimodal"})).await?)?;
    rows.into_iter()
        .find(|m| m.id == "route:multimodal")
        .context("当前宿主不支持多模态路由，请升级天工")
}

struct Job {
    id: String,
    done: bool,
    error: Option<LlmError>,
    events: VecDeque<ProviderStreamEvent>,
}
impl Drop for Job {
    fn drop(&mut self) {
        if !self.done {
            let _ = send(
                scru128::new().to_string(),
                "model.cancel",
                json!({"id":self.id}),
            );
        }
    }
}
#[derive(Deserialize)]
struct Batch {
    events: Vec<ProviderStreamEvent>,
    done: bool,
    #[serde(default)]
    retryable: bool,
    error: Option<String>,
}
impl Job {
    fn new() -> Self {
        Self {
            id: scru128::new().to_string(),
            done: false,
            error: None,
            events: VecDeque::new(),
        }
    }
    async fn next(&mut self) -> Result<Option<ProviderStreamEvent>, LlmError> {
        loop {
            if let Some(event) = self.events.pop_front() {
                return Ok(Some(event));
            }
            if let Some(e) = self.error.take() {
                return Err(e);
            }
            if self.done {
                return Ok(None);
            }
            let batch: Batch = serde_json::from_value(
                call("model.next", json!({"id":self.id}))
                    .await
                    .map_err(|_| LlmError::InvalidRequest("宿主连接已关闭或授权已失效".into()))?,
            )
            .map_err(|_| LlmError::Serialization("宿主响应无效".into()))?;
            self.done = batch.done;
            self.error = batch.error.map(|e| {
                if batch.retryable {
                    LlmError::Transport(e)
                } else {
                    LlmError::InvalidRequest(e)
                }
            });
            self.events.extend(batch.events);
            if self.events.is_empty() && !self.done {
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        }
    }
}
/// request.model 为目录 id，空字符串表示宿主默认 Chat 路由。
#[derive(Debug, Default)]
pub struct HostModelProvider;
struct BoundHostProvider(tiangong_llm::ModelSelection);

#[async_trait::async_trait]
impl LlmProvider for BoundHostProvider {
    fn capabilities(&self) -> ProviderCapabilities {
        HostModelProvider.capabilities()
    }
    async fn stream(&self, mut request: ProviderRequest) -> Result<ProviderStream, LlmError> {
        // IPC 只传目录引用；身份条件仅用于拒绝被重新绑定的引用，不能替代宿主查表。
        request.max_tokens = request.max_tokens.min(131072);
        let expected = (self.0.key.provider != "tiangong://host").then_some(&self.0.key);
        HostModelProvider::open(request, expected).await
    }
}
impl HostModelProvider {
    async fn start(
        request: ProviderRequest,
        expected: Option<&tiangong_llm::ModelKey>,
    ) -> Result<Job> {
        let job = Job::new();
        let mut payload = json!({"id": job.id, "request": request});
        if let Some(expected) = expected {
            payload["expected"] = json!(expected);
        }
        ensure!(
            payload.to_string().len() <= 4 * 1024 * 1024,
            "宿主模型请求超过 4 MiB，请缩小附件"
        );
        let accepted = call("model.invoke", payload).await?;
        ensure!(accepted["accepted"] == true, "宿主拒绝请求");
        Ok(job)
    }
    pub async fn complete(request: ProviderRequest) -> Result<tiangong_llm::CollectedResponse> {
        let response = tiangong_llm::collect::collect_response(Self.stream(request).await?).await;
        if let Some(e) = &response.error {
            return Err(anyhow!(e.to_string()));
        }
        Ok(response)
    }
}
#[async_trait::async_trait]
impl LlmProvider for HostModelProvider {
    fn capabilities(&self) -> ProviderCapabilities {
        ProviderCapabilities {
            streaming: true,
            tool_calling: true,
            system_prompt: true,
            list_models: true,
        }
    }
    async fn stream(&self, request: ProviderRequest) -> Result<ProviderStream, LlmError> {
        Self::open(request, None).await
    }
}
impl HostModelProvider {
    async fn open(
        request: ProviderRequest,
        expected: Option<&tiangong_llm::ModelKey>,
    ) -> Result<ProviderStream, LlmError> {
        let err = |e: anyhow::Error| LlmError::InvalidRequest(e.to_string());
        let job = Self::start(request, expected).await.map_err(err)?;
        Ok(Box::pin(futures_util::stream::try_unfold(
            job,
            move |mut job| async move {
                let event = job.next().await?;
                Ok(event.map(|v| (v, job)))
            },
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_catalog_preserves_opaque_ids_even_for_duplicate_labels() {
        let legacy = |id: &str| {
            serde_json::from_value::<HostModel>(json!({
                "id": id, "name": "demo", "provider": "vendor", "label": "same",
                "is_default": false, "capabilities": ["chat"], "context_window": 4096
            }))
            .unwrap()
        };
        let first = legacy("key:first").bind("session").unwrap();
        let second = legacy("key:second").bind("session").unwrap();
        assert_ne!(first.selection.key, second.selection.key);
        assert_eq!(first.client().model_name(), "key:first");
        assert_eq!(second.client().model_name(), "key:second");
        assert_eq!(first.selection.context_window, Some(4096));
    }
}
