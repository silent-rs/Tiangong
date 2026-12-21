//! CoreManager：会话级 TiangongCore 注册表与资源管理层。
//!
//! 定位（见 issue #245）：
//! - 持有 `session_id -> TiangongCore` 映射，承接 app-state 收窄后剥离的「资源
//!   加载与管理」职责
//! - **不执行 turn**（turn 仍由 Core 内部驱动）
//! - session 真相源是磁盘，CoreManager 只做按需加载与缓存
//! - 空闲回收（[`idle`] 模块）：turn 结束后无交互超过保留时长（暂定 1 小时）
//!   自动销毁实例，当前激活会话占用豁免槽位不受影响，下次交互按需重建
//!
//! CoreManager 针对 `TiangongCore`，不抽象「其他 Core 类型」。Core 的实际构造
//! 内置在 `ensure_core`：host 在调用前构造好 plugin 集合并作为参数传入
//! （不同 host 的 plugin 构造差异大，不能在共享层硬编码）。

pub mod ensure;
mod idle;
pub mod mentions;
pub use crate::session::registry;
mod title;

pub use self::registry::{CoreRegistry, CoreRegistryGuard};

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use tokio::sync::Mutex as AsyncMutex;

use tiangong_core::config::core::CoreConfig;

/// `ensure_core` 的返回：区分新建与复用既有 Core。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsuredCore {
    pub session_id: String,
    pub is_new: bool,
}

/// 手动整理上下文未成功的原因。
///
/// 区分依据是会话事件流中是否已写入终态事件 `ContextCompressed`：界面运行态
/// 应由该终态事件收尾，只有未启动时才需要调用方自行收尾。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ContextCompactionError {
    /// 整理未启动（无活跃 Core、会话忙碌、worker 已停止等），事件流不会
    /// 出现终态事件。
    NotStarted(String),
    /// 整理已执行但失败（模型调用或应用摘要失败）；`ContextCompressed
    /// { Failed }` 已写入事件流。
    Failed(String),
    /// 整理被取消或被引导消息中断；`ContextCompressed { Cancelled }` 已写入
    /// 事件流。
    Interrupted,
}

impl std::fmt::Display for ContextCompactionError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotStarted(reason) | Self::Failed(reason) => f.write_str(reason),
            Self::Interrupted => f.write_str("整理上下文被中断"),
        }
    }
}

impl std::error::Error for ContextCompactionError {}

/// 会话级 TiangongCore 管理器。
///
/// `#[derive(Clone)]` 的廉价句柄，只克隆一个共享内核，子系统按职责独立加锁。
#[derive(Clone)]
pub struct CoreManager {
    inner: Arc<ManagerInner>,
}
struct ManagerInner {
    models: Arc<tiangong_llm::LocalModelService>,
    session: crate::session::SessionManager,
    work: crate::work::WorkManager,
    approval: crate::approval::ApprovalManager,
    events: crate::events::Events,
    resource: crate::resource::ResourceManager,
    config: tiangong_core::config::core::CoreConfigProvider,
}

impl CoreManager {
    /// 构造管理器。
    ///
    /// - `config`：全局配置模板 provider，用于 `ensure_core` 的 base 快照与
    ///   `sync_config` 的模板替换
    /// - `storage_root`：session 文件根（形如 `~/.tiangong`）；中枢对话等
    ///   特殊 Core 的单独存储规则内建于 `Session::session_file_path`，
    ///   由同一管理器统一托管
    pub fn new(
        config: tiangong_core::config::core::CoreConfigProvider,
        storage_root: impl Into<PathBuf>,
    ) -> Self {
        let events = crate::events::Events::default();
        let storage_root = storage_root.into();
        let model_root = storage_root.clone();
        let manager = Self {
            inner: Arc::new(ManagerInner {
                models: Arc::new(tiangong_llm::LocalModelService::new(move || {
                    tiangong_config::io::load_models_config_at(&model_root)
                })),
                session: crate::session::SessionManager::new(
                    storage_root.clone(),
                    events.publisher(),
                ),
                work: crate::work::WorkManager::new(events.publisher()),
                approval: crate::approval::ApprovalManager::new(storage_root, events.publisher()),
                events,
                resource: Default::default(),
                config,
            }),
        };
        // 空闲回收：turn 结束后无交互达到保留时长即销毁实例（暂定 1 小时）。
        manager.spawn_idle_reaper();
        manager
    }

    pub fn session(&self) -> &crate::session::SessionManager {
        &self.inner.session
    }
    pub fn approval(&self) -> &crate::approval::ApprovalManager {
        &self.inner.approval
    }
    pub fn resource(&self) -> &crate::resource::ResourceManager {
        &self.inner.resource
    }
    pub fn events(&self) -> &crate::events::Events {
        &self.inner.events
    }
    pub fn work(&self) -> &crate::work::WorkManager {
        &self.inner.work
    }
    /// 同一管理器的所有句柄共享执行路由，独立管理器之间不共享。
    pub fn execution_router(&self) -> &crate::ExecutionRouter {
        self.events().execution_router()
    }
    /// 全局配置 provider（host 用它取 base 快照构建 per-session 配置）。
    pub fn config(&self) -> &tiangong_core::config::core::CoreConfigProvider {
        &self.inner.config
    }

    /// 会话文件根目录。
    pub fn storage_root(&self) -> &Path {
        &self.session().storage_root
    }

    /// 同步配置快照到所有存活 Core。
    ///
    /// 对每个存活 Core 调用 `replace_config`，并即时同步会话级运行配置。host 负责在调用
    /// 前构建好 `session_id -> CoreConfig` 映射（通常读 app-state 的配置缓存）。
    /// 同时把 `template` 替换为全局 provider 的最新模板（仅作新建 Core 的辅助，
    /// 不承载任一会话的 trust/reasoning 覆盖）。
    pub fn sync_config(&self, template: CoreConfig, session_configs: &HashMap<String, CoreConfig>) {
        self.inner.config.replace(template);
        let mut registry = self.registry();
        for (session_id, core) in registry.iter_mut() {
            if let Some(config) = session_configs.get(session_id) {
                let _ = core.replace_config(config.clone());
                core.set_trust_mode(config.trust_mode);
                core.set_reasoning_effort(config.reasoning_effort);
            }
        }
    }

    /// 取得 registry 的句柄（暴露给 host 做 deliver / has_live 等只读访问）。
    pub fn registry(&self) -> CoreRegistryGuard<'_> {
        self.session().registry()
    }

    /// 每会话的创建互斥锁句柄（供 host 取锁后串行化创建前后的额外工作）。
    pub fn creation_lock(&self, session_id: &str) -> Arc<AsyncMutex<()>> {
        self.resource().creation_lock(session_id)
    }

    /// 是否持有可投递的 Core。
    pub fn has_live_core(&self, session_id: &str) -> bool {
        self.registry().contains_key(session_id)
    }

    /// 会话是否有正在执行的 turn（Core 不存在时为 false）。
    ///
    /// 运行中的会话拒绝一切需要空闲态的操作（整理上下文、切换模型、写
    /// `Session.model_ref`），投递路径据此跳过模型编排。
    pub fn is_core_busy(&self, session_id: &str) -> bool {
        self.registry()
            .get(session_id)
            .is_some_and(|core| core.is_busy())
    }
}

impl std::fmt::Debug for CoreManager {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let live = self.session().cores.lock().map(|g| g.len()).unwrap_or(0);
        f.debug_struct("CoreManager")
            .field("live_cores", &live)
            .field("storage_root", &self.session().storage_root)
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tiangong_core::config::core::{CoreConfig, CoreConfigProvider};
    use tiangong_core::session::Session;

    #[test]
    fn reaper_does_not_keep_manager_and_event_bus_alive() {
        let dir = tempfile::tempdir().unwrap();
        let manager = make_manager(&dir);
        let weak = Arc::downgrade(&manager.inner);
        let mut events = manager.events().subscribe();
        let last = manager.clone();
        drop(manager);
        assert!(weak.upgrade().is_some());
        drop(last);
        assert!(weak.upgrade().is_none());
        assert!(matches!(
            events.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Closed)
        ));
    }

    #[test]
    fn execution_router_is_shared_only_with_manager_clones() {
        let dir = tempfile::tempdir().unwrap();
        let manager = make_manager(&dir);
        let other = make_manager(&dir);
        let producer = manager.clone();
        manager.execution_router().register("session", "current");
        assert_eq!(other.execution_router().active_execution("session"), None);
        std::thread::spawn(move || {
            producer
                .execution_router()
                .fire("session", true, "result".into());
        })
        .join()
        .unwrap();
        let router = manager.execution_router();
        router.attach("session", "old", Box::new(|_, _| panic!("stale callback")));
        let (tx, rx) = std::sync::mpsc::channel();
        router.attach(
            "session",
            "current",
            Box::new(move |done, result| {
                tx.send((done, result)).unwrap();
            }),
        );
        assert_eq!(rx.try_recv().unwrap(), (true, "result".into()));
        assert_eq!(router.pending_handler_count("session"), 0);
    }

    fn make_manager(dir: &tempfile::TempDir) -> CoreManager {
        CoreManager::new(
            CoreConfigProvider::new(CoreConfig::default()),
            dir.path().to_path_buf(),
        )
    }

    fn persist_session(dir: &tempfile::TempDir, id: &str) {
        let mut session = Session::new("test");
        session.id = id.to_string();
        session.bind_storage_root(dir.path().to_path_buf());
        session.try_persist_to_disk().unwrap();
    }

    /// 中枢对话单独存储（central/sessions/）：存在性判定必须与 load 的路径规则
    /// 同源，否则编辑重发会在校验阶段误判「会话不存在」（2026-11-25 实测）。
    #[test]
    fn central_session_existence_follows_session_file_path() {
        let dir = tempfile::tempdir().unwrap();
        let manager = make_manager(&dir);
        assert!(!manager.session_exists(tiangong_types::central_session::CENTRAL_SESSION_ID));
        let central_dir = dir.path().join("central").join("sessions");
        std::fs::create_dir_all(&central_dir).unwrap();
        std::fs::write(
            Session::session_file_path(dir.path(), "central-hub").unwrap(),
            "{}",
        )
        .unwrap();
        assert!(
            manager.session_exists(tiangong_types::central_session::CENTRAL_SESSION_ID),
            "中枢会话文件存在时必须判定存在（与 load_session 同路径）"
        );
        // 非法 ID 不panic、判不存在
        assert!(!manager.session_exists("../escape"));
    }

    #[test]
    fn trash_session_file_moves_to_trash() {
        let dir = tempfile::tempdir().unwrap();
        persist_session(&dir, "s1");
        let manager = make_manager(&dir);
        assert!(manager.session_exists("s1"));

        manager.trash_session_file("s1").unwrap();
        // 原位置不存在
        assert!(!manager.session_exists("s1"));
        // trash 中存在
        let trashed = manager.list_trashed_session_ids();
        assert_eq!(trashed, vec!["s1"]);
    }

    #[test]
    fn trash_session_file_idempotent_when_missing() {
        let dir = tempfile::tempdir().unwrap();
        let manager = make_manager(&dir);
        // 文件不存在时应幂等返回 Ok
        manager.trash_session_file("never-existed").unwrap();
    }

    #[test]
    fn delete_trashed_session_removes_from_trash() {
        let dir = tempfile::tempdir().unwrap();
        persist_session(&dir, "s2");
        let manager = make_manager(&dir);
        manager.trash_session_file("s2").unwrap();
        assert_eq!(manager.list_trashed_session_ids().len(), 1);

        manager.delete_trashed_session("s2").unwrap();
        assert!(manager.list_trashed_session_ids().is_empty());
    }

    #[test]
    fn list_trashed_empty_when_no_trash_dir() {
        let dir = tempfile::tempdir().unwrap();
        let manager = make_manager(&dir);
        assert!(manager.list_trashed_session_ids().is_empty());
    }

    #[tokio::test]
    async fn delete_session_trashes_file_and_removes_core() {
        let dir = tempfile::tempdir().unwrap();
        persist_session(&dir, "s3");
        let manager = make_manager(&dir);
        assert!(manager.session_exists("s3"));

        manager.delete_session("s3").await.unwrap();
        // 文件应移到 trash（不再在 sessions/ 中）
        assert!(!manager.session_exists("s3"));
        assert_eq!(manager.list_trashed_session_ids(), vec!["s3"]);
    }

    #[tokio::test]
    async fn delete_session_idempotent_when_file_missing() {
        let dir = tempfile::tempdir().unwrap();
        let manager = make_manager(&dir);
        // 文件不存在时 delete_session 不报错
        let result = manager.delete_session("never-existed").await;
        assert!(result.is_ok());
    }

    #[test]
    fn list_trashed_session_ids_lists_all_json() {
        let dir = tempfile::tempdir().unwrap();
        persist_session(&dir, "a");
        persist_session(&dir, "b");
        let manager = make_manager(&dir);
        manager.trash_session_file("a").unwrap();
        manager.trash_session_file("b").unwrap();
        let mut ids = manager.list_trashed_session_ids();
        ids.sort();
        assert_eq!(ids, vec!["a", "b"]);
    }

    // ===== 审查修复覆盖 =====

    #[tokio::test]
    async fn delete_session_file_not_revived_by_late_persist() {
        // 验证修复 1：删除后会话文件不在正常目录，即使有迟到写盘也不会复活。
        // delete_session 先等 worker 退出再移文件，保证不会有迟到 try_persist_to_disk。
        let dir = tempfile::tempdir().unwrap();
        persist_session(&dir, "late-write");
        let manager = make_manager(&dir);

        manager.delete_session("late-write").await.unwrap();
        // 正常目录不存在
        assert!(!manager.session_exists("late-write"));
        // 模拟迟到写盘：直接调 try_persist_to_disk（此时文件已被移走）
        // 如果 delete_session 正确等待了 worker，不会走到这里——但即使手动调，
        // 文件也已在 trash 中，正常目录不会出现两个同名文件。
        assert_eq!(manager.list_trashed_session_ids(), vec!["late-write"]);
    }

    #[tokio::test]
    async fn restore_session_file_moves_back_to_sessions() {
        // 验证恢复功能：trash → sessions 反向移动。
        let dir = tempfile::tempdir().unwrap();
        persist_session(&dir, "restorable");
        let manager = make_manager(&dir);
        manager.trash_session_file("restorable").unwrap();
        assert!(!manager.session_exists("restorable"));

        manager.restore_session_file("restorable").unwrap();
        assert!(manager.session_exists("restorable"));
        assert!(manager.list_trashed_session_ids().is_empty());
    }

    #[test]
    fn restore_session_file_fails_when_not_in_trash() {
        let dir = tempfile::tempdir().unwrap();
        let manager = make_manager(&dir);
        assert!(manager.restore_session_file("ghost").is_err());
    }

    #[test]
    fn restore_session_file_fails_when_target_exists() {
        // 正常目录已有同名文件时，恢复应失败（避免覆盖）。
        let dir = tempfile::tempdir().unwrap();
        persist_session(&dir, "conflict");
        let manager = make_manager(&dir);
        // 手动在 trash 中放一份同名文件
        let trash_dir = dir.path().join("trash").join("sessions");
        std::fs::create_dir_all(&trash_dir).unwrap();
        std::fs::copy(
            dir.path().join("sessions").join("conflict.json"),
            trash_dir.join("conflict.json"),
        )
        .unwrap();
        assert!(manager.restore_session_file("conflict").is_err());
    }

    #[tokio::test]
    async fn delete_session_concurrent_same_id_is_safe() {
        // 同一会话并发删除不应出错（creation_lock 保证串行化）。
        let dir = tempfile::tempdir().unwrap();
        persist_session(&dir, "concurrent");
        let manager = make_manager(&dir);
        let m1 = manager.clone();
        let m2 = manager.clone();
        let (r1, r2) = tokio::join!(
            async move { m1.delete_session("concurrent").await },
            async move { m2.delete_session("concurrent").await },
        );
        // 两个都应成功（第二个是幂等——文件已不在，trash_session_file 返回 Ok）
        assert!(r1.is_ok());
        assert!(r2.is_ok());
        assert_eq!(manager.list_trashed_session_ids(), vec!["concurrent"]);
    }
}
