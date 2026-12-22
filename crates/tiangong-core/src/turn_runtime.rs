//! 每个 Core 的执行环境。只在起轮时绑定模型，不在共享 Tokio 任务表中保存业务状态。
use crate::core::CoreError;
use std::sync::{Arc, Mutex, OnceLock, mpsc::Sender};
use tiangong_llm::{ModelBinding, ModelHandle, ModelSelection, ModelSession, OnRetryCallback};
use tiangong_types::StreamEvent;

pub struct TurnRuntime {
    binding: Mutex<ModelBinding>,
    session: ModelSession,
    retry: OnceLock<OnRetryCallback>,
}
impl TurnRuntime {
    pub fn new(binding: impl Into<ModelBinding>) -> Self {
        Self {
            binding: Mutex::new(binding.into()),
            session: ModelSession::default(),
            retry: OnceLock::new(),
        }
    }

    pub fn selection(&self) -> ModelSelection {
        self.binding
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .selection
            .clone()
    }

    pub(crate) fn replace(&self, binding: ModelBinding) -> bool {
        let mut current = self.binding.lock().unwrap_or_else(|e| e.into_inner());
        let changed = !current.selection.shares_context_with(&binding.selection);
        *current = binding;
        changed
    }

    pub(crate) fn bind(
        &self,
        session_id: &str,
        stream_tx: &Sender<StreamEvent>,
    ) -> Result<ModelHandle, CoreError> {
        let binding = self
            .binding
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        let retry = self.retry.get_or_init(|| {
            let tx = stream_tx.clone();
            Arc::new(move |attempt, max_attempts, _delay_ms, error_text| {
                let _ = tx.send(StreamEvent::Retry {
                    message: error_text.to_string(),
                    attempt,
                    max_attempts,
                });
            })
        });
        let handle = self
            .session
            .bind(&binding, session_id, retry.clone())
            .map_err(|err| CoreError::ModelSwitchFailed(err.to_string()))?;
        if handle.selection != binding.selection {
            let mut current = self.binding.lock().unwrap_or_else(|e| e.into_inner());
            if current.selection == binding.selection
                && Arc::ptr_eq(&current.service, &binding.service)
            {
                current.selection = handle.selection.clone();
            }
        }
        Ok(handle)
    }
}
