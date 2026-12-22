use async_trait::async_trait;

use crate::error::LlmError;
use crate::model::ProviderModelInfo;
use crate::request::ProviderRequest;
use crate::stream::ProviderStream;

/// Provider 能力说明。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProviderCapabilities {
    pub streaming: bool,
    pub tool_calling: bool,
    pub system_prompt: bool,
    pub list_models: bool,
}

/// 统一 LLM provider trait。
#[async_trait]
pub trait LlmProvider: Send + Sync {
    fn capabilities(&self) -> ProviderCapabilities;

    async fn stream(&self, req: ProviderRequest) -> Result<ProviderStream, LlmError>;
}
#[async_trait]
pub trait ModelCatalog: Send + Sync {
    async fn list_models(&self) -> Result<Vec<ProviderModelInfo>, LlmError>;
}

/// 天工原生通用模型通道。inner 是传递一次 ProviderRequest 的连接，
/// 不持有供应商凭据。只有调用方的生成循环拥有重试策略和取消权。
pub struct TiangongProvider {
    inner: std::sync::Arc<dyn LlmProvider>,
    max_retries: u32,
    on_retry: Option<crate::OnRetryCallback>,
}
impl TiangongProvider {
    pub fn new(
        inner: std::sync::Arc<dyn LlmProvider>,
        max_retries: u32,
        on_retry: Option<crate::OnRetryCallback>,
    ) -> Self {
        Self {
            inner,
            max_retries,
            on_retry,
        }
    }
}
#[async_trait]
impl LlmProvider for TiangongProvider {
    fn capabilities(&self) -> ProviderCapabilities {
        self.inner.capabilities()
    }
    async fn stream(&self, req: ProviderRequest) -> Result<ProviderStream, LlmError> {
        crate::retry::run(
            "tiangong_stream",
            &req.model,
            self.max_retries,
            self.on_retry.as_ref(),
            || self.inner.stream(req.clone()),
        )
        .await
    }
}
