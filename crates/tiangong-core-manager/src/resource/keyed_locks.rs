//! 每个资源一把异步锁。只在查找时持有表锁；等待者和 OwnedMutexGuard 持有强引用。
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, Weak},
};
use tokio::sync::Mutex as AsyncMutex;

#[derive(Default)]
pub(crate) struct KeyedLocks(Mutex<HashMap<String, Weak<AsyncMutex<()>>>>);
impl KeyedLocks {
    pub(crate) fn get(&self, key: &str) -> Arc<AsyncMutex<()>> {
        let mut locks = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(lock) = locks.get(key).and_then(Weak::upgrade) {
            return lock;
        }
        if locks.len() >= 256 && locks.len().is_multiple_of(256) {
            locks.retain(|_, weak| weak.strong_count() != 0);
        }
        let lock = Arc::new(AsyncMutex::new(()));
        locks.insert(key.to_owned(), Arc::downgrade(&lock));
        lock
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn pruning_preserves_live_guards_and_waiters() {
        let locks = KeyedLocks::default();
        let guard = locks.get("live").lock_owned().await;
        let waiter = locks.get("live");
        for i in 0..1024 {
            drop(locks.get(&i.to_string()));
        }
        assert!(locks.0.lock().unwrap().len() <= 256);
        assert!(locks.get("live").try_lock_owned().is_err());
        drop(guard);
        assert!(Arc::ptr_eq(&locks.get("live"), &waiter));
        let weak = Arc::downgrade(&waiter);
        drop(waiter);
        assert!(weak.upgrade().is_none());
    }
}
