//! Best-effort wakeups, not an authority for geometry, visibility or lease renewal.
use block2::RcBlock;
use dispatch2::DispatchQueue;
use std::{
    ffi::{c_char, c_void},
    sync::{
        Arc,
        atomic::{AtomicU8, Ordering},
    },
};

unsafe extern "C" {
    fn notify_register_dispatch(
        name: *const c_char,
        token: *mut i32,
        queue: *const c_void,
        handler: *const c_void,
    ) -> u32;
    fn notify_cancel(token: i32) -> u32;
}

#[derive(Default)]
pub(super) struct Hints {
    source: Option<(u32, isize)>,
    tokens: Vec<i32>,
    pending: Arc<AtomicU8>,
}

impl Hints {
    pub fn listen(&mut self, source: Option<(u32, isize)>) {
        self.listen_on(source, DispatchQueue::main());
    }
    fn listen_on(&mut self, source: Option<(u32, isize)>, queue: &DispatchQueue) {
        if self.source == source {
            return;
        }
        // Fresh storage isolates already queued callbacks after a Pop handoff.
        *self = Self::default();
        self.source = source;
        let Some((pid, number)) = source else { return };
        for stack in [false, true] {
            let name = crate::protocol::dock_notification(pid, number, stack);
            let pending = self.pending.clone();
            let block = RcBlock::new(move |_: i32| {
                pending.fetch_max(if stack { 2 } else { 1 }, Ordering::Relaxed);
            });
            let mut token = -1;
            // SAFETY: notify.h's handler is void (^)(int); libnotify copies it.
            // Main queue delivery wakes Tao before its BeforeWaiting observer.
            let status = unsafe {
                notify_register_dispatch(
                    name.as_ptr(),
                    &mut token,
                    std::ptr::from_ref(queue).cast(),
                    RcBlock::as_ptr(&block).cast(),
                )
            };
            if status == 0 {
                self.tokens.push(token);
            }
        }
    }

    pub fn take(&self) -> Option<bool> {
        match self.pending.swap(0, Ordering::Relaxed) {
            0 => None,
            n => Some(n == 2),
        }
    }
}

impl Drop for Hints {
    fn drop(&mut self) {
        for token in self.tokens.drain(..) {
            // SAFETY: each successful registration is cancelled exactly once.
            unsafe { notify_cancel(token) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn native_cross_process_hints_and_detach() {
        use std::time::{Duration, Instant};
        let pid = std::process::id();
        let queue = DispatchQueue::new("dock.test", None);
        let mut hints = Hints::default();
        hints.listen_on(Some((pid, 42)), &queue);
        assert_eq!(hints.tokens.len(), 2);
        for stack in [false, true] {
            let key = crate::protocol::dock_notification(pid, 42, stack);
            assert!(
                std::process::Command::new("/usr/bin/notifyutil")
                    .arg("-p")
                    .arg(key.to_str().unwrap())
                    .status()
                    .unwrap()
                    .success()
            );
            let start = Instant::now();
            loop {
                if let Some(value) = hints.take() {
                    assert_eq!(value, stack);
                    break;
                }
                assert!(
                    start.elapsed() < Duration::from_secs(2),
                    "notification not delivered"
                );
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        hints.listen_on(None, &queue);
        assert!(hints.tokens.is_empty());
    }
    #[test]
    fn coalesces_and_discards_late_notifications_after_detach() {
        let mut hints = Hints::default();
        hints.source = Some((7, 42));
        let old = hints.pending.clone();
        old.fetch_max(2, Ordering::Relaxed);
        old.fetch_max(1, Ordering::Relaxed);
        assert_eq!(hints.take(), Some(true));
        assert_eq!(hints.take(), None);
        hints.listen(None);
        old.store(2, Ordering::Relaxed);
        assert_eq!(hints.take(), None);
    }
}
