//! CoreManager 负责会话与执行治理，不驱动模型 turn。每个实例拥有五个独立子系统：
//! - [`session`]：会话注册、元数据与磁盘生命周期；
//! - [`work`]：调度、排队与执行状态；
//! - [`approval`]：目录信任、待审请求和票据；
//! - [`events`]：唯一的变更通知总线及执行终态路由；
//! - [`resource`]：创建互斥、派发资源预留与工作目录解析。
//!
//! 先通过 `manager.events().subscribe()` 订阅，再按需读取领域快照。
//! 审批决定经 `manager.approval()` 校验，不从广播反向执行操作。
pub mod approval;
pub mod core_manager;
pub mod events;
pub mod plugin;
pub mod resource;
pub mod session;
pub use events::execution_router;
pub mod work;
pub use approval::{SessionOrigin, WorkspaceAccess};
pub use events::CoreManagerEvent;
pub use execution_router::{ExecutionRouter, StreamFinishedHandler};

pub use core_manager::mentions::MentionSource;
pub use core_manager::{
    ContextCompactionError, CoreManager, CoreRegistry, CoreRegistryGuard, EnsuredCore,
};
pub use resource::workspace::resolve_effective_cwd;
pub use session::SessionMetadata;

use std::path::{Path, PathBuf};

/// 会话文件路径：委托 [`tiangong_core::session::Session::session_file_path`]，
/// 读取、持久化、元数据与回收站共用同一规则。
fn session_file_path(storage_root: &Path, session_id: &str) -> Result<PathBuf, String> {
    tiangong_core::session::Session::session_file_path(storage_root, session_id)
}
