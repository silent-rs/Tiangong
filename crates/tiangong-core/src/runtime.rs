use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::config::agent::AgentConfig;
use crate::config::models::ModelsConfig;
use crate::tools::extension::ToolOverrideHandler;
use tiangong_llm::{ModelClient, SingleProviderClient};
use tiangong_types::TokenUsage;

#[derive(Debug, Clone)]
pub struct LlmOutputRecord {
    pub stage: String,
    pub content: String,
    pub reasoning_content: String,
    pub tool_calls: Vec<String>,
    pub usage: TokenUsage,
}

#[derive(Clone)]
pub struct RuntimeEngine {
    client: SingleProviderClient,
    /// 各插件贡献的子进程环境变量（供子进程执行注入）
    runtime_env: Arc<Mutex<std::collections::BTreeMap<String, String>>>,
    pub context_limit: usize,
    agent_config: AgentConfig,
    models_config: ModelsConfig,
    core_config: Option<crate::config::core::CoreConfig>,
    /// 工具覆盖处理器（替代硬编码的工具名拦截）
    tool_overrides: Arc<Mutex<HashMap<String, Arc<dyn ToolOverrideHandler>>>>,
    /// Plugin 注册的工具规格提供者
    tool_spec_providers: Arc<Mutex<Vec<Arc<dyn crate::tools::extension::ToolSpecProvider>>>>,
    /// Plugin 注册的 Prompt 段落提供者
    prompt_section_providers:
        Arc<Mutex<Vec<Arc<dyn crate::tools::extension::PromptSectionProvider>>>>,
}

impl std::fmt::Debug for RuntimeEngine {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("RuntimeEngine")
            .field("client", &self.client)
            .field("context_limit", &self.context_limit)
            .field(
                "tool_overrides",
                &self.tool_overrides.lock().map(|g| g.len()).unwrap_or(0),
            )
            .finish_non_exhaustive()
    }
}

impl RuntimeEngine {
    pub fn new(
        client: SingleProviderClient,
        context_limit: usize,
        agent_config: AgentConfig,
        _storage_root: std::path::PathBuf,
    ) -> Self {
        Self {
            client,
            runtime_env: Arc::new(Mutex::new(std::collections::BTreeMap::new())),
            context_limit,
            agent_config,
            models_config: ModelsConfig::default(),
            core_config: None,
            tool_overrides: Arc::new(Mutex::new(HashMap::new())),
            tool_spec_providers: Arc::new(Mutex::new(Vec::new())),
            prompt_section_providers: Arc::new(Mutex::new(Vec::new())),
        }
    }

    /// 使用共享的信任模式引用创建（确保跨 clone 实例共享同一权限状态）
    pub fn with_shared_trust_mode(
        client: SingleProviderClient,
        context_limit: usize,
        agent_config: AgentConfig,
        trust_mode: crate::permission::TrustMode,
        _storage_root: std::path::PathBuf,
    ) -> Self {
        let _ = trust_mode;
        Self {
            client,
            runtime_env: Arc::new(Mutex::new(std::collections::BTreeMap::new())),
            context_limit,
            agent_config,
            models_config: ModelsConfig::default(),
            core_config: None,
            tool_overrides: Arc::new(Mutex::new(HashMap::new())),
            tool_spec_providers: Arc::new(Mutex::new(Vec::new())),
            prompt_section_providers: Arc::new(Mutex::new(Vec::new())),
        }
    }

    pub fn with_models_config(mut self, config: ModelsConfig) -> Self {
        self.models_config = config;
        self
    }

    pub fn with_core_config(mut self, config: crate::config::core::CoreConfig) -> Self {
        self.core_config = Some(config);
        self
    }

    /// 获取模型客户端引用
    pub fn client(&self) -> &SingleProviderClient {
        &self.client
    }
    /// 获取 AgentConfig 引用
    pub fn agent_config(&self) -> &AgentConfig {
        &self.agent_config
    }
    /// 获取 ModelsConfig 引用
    pub fn models_config(&self) -> &ModelsConfig {
        &self.models_config
    }

    /// 获取各插件贡献的环境变量快照（供 command 插件注入子进程）。
    pub fn runtime_env(&self) -> std::collections::BTreeMap<String, String> {
        self.runtime_env
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// 写入由各插件 exec_env 汇总的环境变量（供 core/mod.rs 在所有插件
    /// 注册完成后统一调用，并经 `Plugin::set_exec_env` 回注给消费方插件）。
    pub fn set_runtime_env(&self, env: std::collections::BTreeMap<String, String>) {
        if let Ok(mut guard) = self.runtime_env.lock() {
            *guard = env;
        }
    }

    /// 注册工具覆盖处理器（first-writer-wins）。
    ///
    /// 若该工具名已被其他插件注册，保留先注册者，跳过当前注册。
    /// 这保证了内置业务插件（fs/fetch/command 等）的工具优先于后注册的动态工具
    ///（如其他插件暴露的同名工具），对齐原 `execution_function_tools` 的
    /// `reserved_names` 冲突消解语义。
    pub fn register_tool_override(&self, name: &str, handler: Arc<dyn ToolOverrideHandler>) {
        if let Ok(mut guard) = self.tool_overrides.lock() {
            guard.entry(name.to_string()).or_insert(handler);
        }
    }

    /// 获取所有已注册的工具覆盖（用于 runtime 重建时保留）
    pub fn tool_overrides(&self) -> HashMap<String, Arc<dyn ToolOverrideHandler>> {
        self.tool_overrides
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// 注册 Plugin 工具规格提供者
    pub fn register_tool_spec_provider(
        &self,
        provider: Arc<dyn crate::tools::extension::ToolSpecProvider>,
    ) {
        if let Ok(mut guard) = self.tool_spec_providers.lock() {
            guard.push(provider);
        }
    }

    /// 获取所有已注册的工具规格提供者（用于 runtime 重建时保留）
    pub fn tool_spec_providers(&self) -> Vec<Arc<dyn crate::tools::extension::ToolSpecProvider>> {
        self.tool_spec_providers
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    /// 注册 Plugin Prompt 段落提供者
    pub fn register_prompt_section_provider(
        &self,
        provider: Arc<dyn crate::tools::extension::PromptSectionProvider>,
    ) {
        if let Ok(mut guard) = self.prompt_section_providers.lock() {
            guard.push(provider);
        }
    }

    /// 收集所有 Plugin 注册的 Prompt 段落
    pub fn collect_plugin_prompt_sections(&self) -> Vec<String> {
        self.prompt_section_providers
            .lock()
            .ok()
            .map(|guard| guard.iter().flat_map(|p| p.prompt_sections()).collect())
            .unwrap_or_default()
    }

    /// 获取所有已注册的 Prompt 段落提供者（用于 runtime 重建时保留）
    pub fn prompt_section_providers(
        &self,
    ) -> Vec<Arc<dyn crate::tools::extension::PromptSectionProvider>> {
        self.prompt_section_providers
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default()
    }

    pub fn provider_label(&self) -> String {
        format!(
            "{} @ {} · {}ms",
            self.client.api_model(),
            self.client.api_base_url(),
            self.client.api_timeout_ms()
        )
    }

    pub fn fallback_error_message(err: &anyhow::Error) -> String {
        format!("执行失败：{err}")
    }
}
