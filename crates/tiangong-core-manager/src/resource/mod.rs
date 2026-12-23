//! 会话创建互斥与派发资源占用。
mod keyed_locks;
pub mod workspace;
use keyed_locks::KeyedLocks;
#[derive(Default)]
pub struct ResourceManager {
    creation: KeyedLocks,
    session_gates: KeyedLocks,
    workspace_gates: KeyedLocks,
}
/// 派发准备期的资源占用，固定按 session → workspace 获取。与 Core 创建锁分离，
/// 宿主可在持有此凭证时调用 ensure_core。投递结束或取消时自动释放。
#[must_use]
#[derive(Debug)]
pub struct DispatchGuard {
    _session: tokio::sync::OwnedMutexGuard<()>,
    workspace_key: String,
    _workspace: tokio::sync::OwnedMutexGuard<()>,
}

impl DispatchGuard {
    pub fn workspace_key(&self) -> &str {
        &self.workspace_key
    }
}
impl ResourceManager {
    pub fn creation_lock(&self, session: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
        self.creation.get(session)
    }
    pub async fn reserve_dispatch(&self, session: &str, cwd: &str) -> DispatchGuard {
        let session = self.session_gates.get(session).lock_owned().await;
        let key = workspace::canonical_path_string(cwd);
        let workspace = self.workspace_gates.get(&key).lock_owned().await;
        DispatchGuard {
            _session: session,
            workspace_key: key,
            _workspace: workspace,
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn dispatch_reservations_serialize_only_conflicting_resources() {
        let dir = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        let work = ResourceManager::default();
        let cwd = dir.path().to_str().unwrap();
        let elsewhere = other.path().to_str().unwrap();
        let held = work.reserve_dispatch("s1", cwd).await;
        let alias = dir.path().join(".");
        let mut same_dir = std::pin::pin!(work.reserve_dispatch("s2", alias.to_str().unwrap()));
        let mut same_session = std::pin::pin!(work.reserve_dispatch("s1", elsewhere));
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(same_dir.as_mut().poll(&mut cx).is_pending());
        assert!(same_session.as_mut().poll(&mut cx).is_pending());
        let independent = std::pin::pin!(work.reserve_dispatch("s3", elsewhere)).poll(&mut cx);
        assert!(independent.is_ready());
        drop(independent);
        drop(held);
        assert!(same_dir.as_mut().poll(&mut cx).is_ready());
        assert!(same_session.as_mut().poll(&mut cx).is_ready());
    }
}
