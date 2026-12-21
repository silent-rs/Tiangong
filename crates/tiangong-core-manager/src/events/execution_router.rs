//! 执行路由器：按 `execution_id` 路由 Worker turn 终态（R1，方案 §5.2）。
//!
//! 取代 POC 的 `central_watch_slots`（session 级回调槽）。旧机制的两类
//! 缺陷在此消除：
//!
//! 1. **归属靠猜**：流终态事件不携带 work 标识，fire 侧触发该会话全部
//!    已挂回调，靠回调侧查「registry 当前条目」过滤（review T6）——
//!    同会话快速完成 / 迟到回调都可能错挂。本路由器维护
//!    *session → active execution* 映射，fire 只交给活跃执行的回调。
//!
//! 2. **先挂后投的两难**：先挂回调再投递，投递失败会残留回调（下次
//!    终态重复回报）；后挂回调，投递后瞬间完成的 turn 会丢失终态
//!    （回调无人再触发，工作永挂 running）。本路由器以
//!    *暂存终态 + attach 补发 + 投递失败显式取消* 闭合竞态：
//!
//! ```text
//! register(session, exec)   投递前声明活跃执行
//! fire(session, done, …)    有活跃回调 → 触发；无 → 暂存 (exec, done, …)
//! attach(session, exec, h)  挂载；暂存匹配本执行 → 立即补发并清除
//! cancel(session, exec)     投递失败：清活跃声明与残留回调/暂存
//! ```
//!
//! 一个会话同时至多一个在途 turn（会话维度 upsert、引导并入当前轮），
//! 因此 session → 单活跃执行成立；引导（steer 并入）不换活跃执行，
//! 终态仍路由到原执行——与 POC「归属保持原工作」语义一致。

use std::collections::HashMap;
use std::sync::Mutex;

pub type StreamFinishedHandler = Box<dyn Fn(bool, String) + Send>;

/// 每次执行最多接受一个回调。终态与回调谁先到达都只交付一次。
struct SessionWatch {
    execution: String,
    handler: Option<StreamFinishedHandler>,
    buffered: Option<(bool, String)>,
}

#[derive(Default)]
pub struct ExecutionRouter {
    sessions: Mutex<HashMap<String, SessionWatch>>,
}

impl ExecutionRouter {
    pub fn new() -> Self {
        Self::default()
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, SessionWatch>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub fn register(&self, session_id: &str, execution_id: &str) {
        let previous = self.lock().insert(
            session_id.into(),
            SessionWatch {
                execution: execution_id.into(),
                handler: None,
                buffered: None,
            },
        );
        drop(previous);
    }
    pub fn attach(&self, session_id: &str, execution_id: &str, handler: StreamFinishedHandler) {
        let mut sessions = self.lock();
        let Some(watch) = sessions.get_mut(session_id) else {
            return;
        };
        if watch.execution != execution_id || watch.handler.is_some() {
            return;
        }
        let Some((done, reason)) = watch.buffered.take() else {
            watch.handler = Some(handler);
            return;
        };
        sessions.remove(session_id);
        drop(sessions);
        handler(done, reason);
    }
    /// 兼容仅携带 session_id 的旧流消费者。
    pub fn fire(&self, session_id: &str, done: bool, reason: String) {
        self.finish(session_id, None, done, reason);
    }
    /// 带执行标识的调用方应走此入口，旧执行的迟到通知不会消耗新回调。
    pub fn fire_execution(&self, session_id: &str, execution_id: &str, done: bool, reason: String) {
        self.finish(session_id, Some(execution_id), done, reason);
    }
    fn finish(&self, session_id: &str, execution_id: Option<&str>, done: bool, reason: String) {
        let mut sessions = self.lock();
        let Some(watch) = sessions.get_mut(session_id) else {
            return;
        };
        if execution_id.is_some_and(|id| id != watch.execution) {
            return;
        }
        let Some(handler) = watch.handler.take() else {
            watch.buffered = Some((done, reason));
            return;
        };
        sessions.remove(session_id);
        drop(sessions);
        handler(done, reason);
    }
    pub fn cancel(&self, session_id: &str, execution_id: &str) {
        let mut sessions = self.lock();
        if sessions
            .get(session_id)
            .is_some_and(|w| w.execution == execution_id)
        {
            let removed = sessions.remove(session_id);
            drop(sessions);
            drop(removed);
        }
    }
    pub fn pending_handler_count(&self, session_id: &str) -> usize {
        usize::from(
            self.lock()
                .get(session_id)
                .is_some_and(|w| w.handler.is_some()),
        )
    }
    pub fn active_execution(&self, session_id: &str) -> Option<String> {
        self.lock()
            .get(session_id)
            .map(|watch| watch.execution.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn recorder() -> (Arc<AtomicUsize>, Arc<AtomicUsize>, StreamFinishedHandler) {
        let done_count = Arc::new(AtomicUsize::new(0));
        let reason_last = Arc::new(AtomicUsize::new(0));
        let d = Arc::clone(&done_count);
        let r = Arc::clone(&reason_last);
        (
            done_count,
            reason_last,
            Box::new(move |done: bool, _reason: String| {
                d.fetch_add(1, Ordering::SeqCst);
                r.store(if done { 1 } else { 0 }, Ordering::SeqCst);
            }),
        )
    }

    #[test]
    fn stale_finish_and_duplicate_attach_never_take_over() {
        let router = Arc::new(ExecutionRouter::new());
        router.register("s", "current");
        router.fire_execution("s", "old", false, "late".into());
        let handle = router.clone();
        router.attach(
            "s",
            "current",
            Box::new(move |ok, _| {
                assert!(ok);
                assert_eq!(handle.active_execution("s"), None);
                handle.register("s", "next");
            }),
        );
        router.attach("s", "current", Box::new(|_, _| panic!("duplicate")));
        router.fire_execution("s", "current", true, String::new());
        router.cancel("s", "current");
        assert_eq!(router.active_execution("s").as_deref(), Some("next"));
    }

    #[test]
    fn concurrent_attach_and_finish_release_registration() {
        let router = ExecutionRouter::new();
        for _ in 0..32 {
            let (count, _, handler) = recorder();
            router.register("session", "exec");
            let barrier = std::sync::Barrier::new(2);
            std::thread::scope(|scope| {
                scope.spawn(|| {
                    barrier.wait();
                    router.attach("session", "exec", handler);
                });
                barrier.wait();
                router.fire_execution("session", "exec", true, String::new());
            });
            router.fire("session", false, String::new());
            assert_eq!(count.load(Ordering::SeqCst), 1);
            assert_eq!(router.active_execution("session"), None);
        }
    }

    /// 基本链路：register → attach → fire，回调恰好触发一次。
    #[test]
    fn routes_terminal_to_active_execution() {
        let router = ExecutionRouter::new();
        let (count, done_flag, handler) = recorder();
        router.register("s1", "exec-a");
        router.attach("s1", "exec-a", handler);
        router.fire("s1", true, "ok".into());
        assert_eq!(count.load(Ordering::SeqCst), 1);
        assert_eq!(done_flag.load(Ordering::SeqCst), 1);
        assert_eq!(router.pending_handler_count("s1"), 0, "触发后清空");
    }

    /// 快速完成竞态：fire 先于 attach（暂存 → attach 补发，不丢终态）。
    #[test]
    fn fire_before_attach_buffers_and_replays() {
        let router = ExecutionRouter::new();
        router.register("s1", "exec-fast");
        router.fire("s1", false, "model error".into());
        let (count, done_flag, handler) = recorder();
        router.attach("s1", "exec-fast", handler);
        assert_eq!(count.load(Ordering::SeqCst), 1, "attach 应立即补发暂存终态");
        assert_eq!(done_flag.load(Ordering::SeqCst), 0, "失败终态 done=false");
        // 补发只一次：再次 fire 无回调（新 turn 前无活跃声明外的挂载），
        // 老回调不得重复触发。
        router.fire("s1", true, "again".into());
        assert_eq!(count.load(Ordering::SeqCst), 1, "回调一次性");
    }

    /// 投递失败残留：cancel 清除活跃声明与回调，后续终态不误路由。
    #[test]
    fn cancel_removes_pending_callback_and_active() {
        let router = ExecutionRouter::new();
        let (count, _done, handler) = recorder();
        router.register("s1", "exec-x");
        router.attach("s1", "exec-x", handler);
        router.cancel("s1", "exec-x");
        assert_eq!(router.pending_handler_count("s1"), 0);
        assert_eq!(router.active_execution("s1"), None);
        router.fire("s1", true, "late".into());
        assert_eq!(count.load(Ordering::SeqCst), 0, "取消后终态不得触发回调");
    }

    /// 旧执行残留回调不得接收新执行终态：register 新执行时清残留。
    #[test]
    fn stale_callback_from_old_execution_is_dropped() {
        let router = ExecutionRouter::new();
        let (old_count, _, old_handler) = recorder();
        router.register("s1", "exec-old");
        router.attach("s1", "exec-old", old_handler);
        // 未 fire（旧 turn 永未完成）；新执行到来
        router.register("s1", "exec-new");
        let (new_count, _, new_handler) = recorder();
        router.attach("s1", "exec-new", new_handler);
        router.fire("s1", true, "done".into());
        assert_eq!(old_count.load(Ordering::SeqCst), 0, "旧执行回调必须被清理");
        assert_eq!(new_count.load(Ordering::SeqCst), 1, "新执行接收终态");
    }

    /// 同一执行重复 fire：第二次暂存（无回调），attach 不存在——不触发。
    #[test]
    fn duplicate_fire_without_handler_is_harmless() {
        let router = ExecutionRouter::new();
        router.register("s1", "exec-d");
        router.fire("s1", true, "first".into());
        router.fire("s1", true, "second".into());
        let (count, _, handler) = recorder();
        router.attach("s1", "exec-d", handler);
        assert_eq!(count.load(Ordering::SeqCst), 1, "重复 fire 只补发最后一次");
    }

    /// 未注册会话的 fire（普通会话）静默丢弃。
    #[test]
    fn fire_on_unknown_session_is_noop() {
        let router = ExecutionRouter::new();
        router.fire("s-other", true, "ignored".into());
        assert_eq!(router.pending_handler_count("s-other"), 0);
    }
}
