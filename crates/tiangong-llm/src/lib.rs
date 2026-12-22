//! 统一流式生成、类型适配与 SDK 集成。
mod call_state;
pub mod client;
pub mod generation;
mod retry;
pub use generation::Generation;
mod input;
pub mod options;
pub use options::Options;
pub mod collect;
pub mod embedding;
pub mod endpoint;
pub mod error;
mod headers;
mod http;
pub mod message;
pub mod model;
mod model_service;
pub mod models_config;
pub use model_service::{
    LocalModelService, ModelBinding, ModelHandle, ModelKey, ModelSelection, ModelService,
    ModelSession,
};
pub mod provider;
pub mod provider_client;
pub mod providers;
pub mod request;
pub mod rerank;
pub mod response;
pub mod stream;
pub mod text;
pub mod tool;
pub mod usage;
pub use client::rerank_provider_from_config;
pub use embedding::{
    EmbeddingEndpointConfig, EmbeddingProvider, OpenAiEmbeddingProvider,
    embedding_provider_from_config,
};
pub use endpoint::ModelEndpoint;
pub use model::{ProviderModelInfo, ProviderProtocol};
pub use models_config::{
    ModelCapability, ModelEntry, ModelsConfig, ProviderConfig, ProviderReferences, ResolvedModel,
    RoutingSlot,
};
pub use provider_client::{
    InvalidToolCall, ModelClient, ModelRequest, ModelResponse, ModelStreamChunk, OnRetryCallback,
    SingleProviderClient,
};
pub use request::ReasoningEffort;
pub use rerank::{
    RerankEndpointConfig, RerankProvider, RerankRequest, RerankResponse, RerankResult,
};
pub use response::StopReason;
pub use text::{LlmEndpointConfig, complete_text, complete_text_with_usage};
pub use usage::TokenUsageData;

pub use collect::{CollectedResponse, CompletionStatus};
pub use provider::LlmProvider;
pub use stream::{CallKey, ProviderStream, ProviderStreamEvent};
