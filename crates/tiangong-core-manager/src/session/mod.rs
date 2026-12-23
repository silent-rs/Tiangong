//! 会话实例与磁盘存储。CoreManager 保留原有会话操作入口。
mod metadata;
pub mod registry;
mod sessions;
use crate::CoreManager;
pub use metadata::SessionMetadata;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
type MetadataCache = HashMap<String, ((Option<std::time::SystemTime>, u64), SessionMetadata)>;
pub struct SessionManager {
    events: crate::events::Publisher,
    pub(crate) cores: Mutex<registry::CoreRegistry>,
    /// 宿主注入的 @提及候选来源（非插件、不占插件位，与 Core 执行无关）。
    pub(crate) mention_sources: Mutex<Vec<Arc<dyn crate::core_manager::mentions::MentionSource>>>,
    /// 会话元数据缓存：id → ((修改时间, 文件大小), 元数据)。
    pub(crate) metadata_cache: Mutex<MetadataCache>,
    /// 每会话最后交互时刻：ensure / 成功投递 / turn 运行都会刷新，
    /// 是空闲回收的计时依据（见 `idle` 模块）。
    pub(crate) last_activity: Mutex<HashMap<String, std::time::Instant>>,
    /// 空闲回收豁免的激活会话槽位（始终至多一个，见 `idle` 模块）。
    pub(crate) exempt_session: Mutex<Option<String>>,
    pub(crate) storage_root: PathBuf,
}
impl SessionManager {
    pub(crate) fn new(storage_root: PathBuf, events: crate::events::Publisher) -> Self {
        Self {
            storage_root,
            events,
            cores: Default::default(),
            mention_sources: Default::default(),
            metadata_cache: Default::default(),
            last_activity: Default::default(),
            exempt_session: Default::default(),
        }
    }
    pub fn registry(&self) -> registry::CoreRegistryGuard<'_> {
        registry::CoreRegistryGuard::lock(&self.cores).with_events(&self.events)
    }
    pub fn live_count(&self) -> usize {
        self.cores.lock().unwrap_or_else(|e| e.into_inner()).len()
    }
    pub fn storage_root(&self) -> &std::path::Path {
        &self.storage_root
    }
}
