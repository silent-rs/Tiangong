//! Main-thread display timing for one docked browser window.
use std::{
    cell::Cell,
    time::{Duration, Instant},
};

use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained, sel,
};
use objc2_app_kit::NSWindow;
use objc2_foundation::{NSObject, NSObjectProtocol, NSRunLoop, NSRunLoopCommonModes};
use objc2_quartz_core::CADisplayLink;

const FRAME_TIMEOUT: Duration = Duration::from_millis(50);

#[derive(Default)]
struct FrameSignal {
    latest: Option<Instant>,
    pending: bool,
}

impl FrameSignal {
    fn record(&mut self, now: Instant) {
        self.latest = Some(now);
        self.pending = true;
    }

    fn take(&mut self, now: Instant) -> FrameTick {
        let pending = std::mem::take(&mut self.pending);
        let deadline = self
            .latest
            .map(|last| last + FRAME_TIMEOUT)
            .filter(|deadline| now < *deadline);
        FrameTick {
            ready: pending && deadline.is_some(),
            deadline,
        }
    }
}

#[derive(Default)]
pub(super) struct FrameTick {
    pub ready: bool,
    pub deadline: Option<Instant>,
}

define_class!(
    // SAFETY: only NSObject's initialization is used; all calls are on the main thread.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "TiangongBrowserDisplayTarget"]
    #[ivars = Cell<FrameSignal>]
    struct DisplayTarget;

    impl DisplayTarget {
        #[unsafe(method(tiangongDisplayFrame:))]
        fn on_frame(&self, _link: &CADisplayLink) {
            // Do not mutate Tao state here. The run-loop observer consumes the most recent
            // signal before waiting, without a queued event or a second dispatch hop.
            let mut signal = self.ivars().take();
            signal.record(Instant::now());
            self.ivars().set(signal);
        }
    }
);

pub(super) struct DisplayClock {
    link: Retained<CADisplayLink>,
    target: Retained<DisplayTarget>,
}

impl DisplayClock {
    pub fn new(window: &NSWindow) -> Option<Self> {
        let selector = sel!(tiangongDisplayFrame:);
        // NSWindow's display-link API was introduced in macOS 14. Avoid messaging
        // an unavailable selector so the timer continues to work on older systems.
        if !window.respondsToSelector(sel!(displayLinkWithTarget:selector:)) {
            return None;
        }
        let target = DisplayTarget::alloc(MainThreadMarker::new()?).set_ivars(Cell::default());
        // SAFETY: NSObject initializes the allocated subclass; the selector matches
        // CADisplayLink's callback signature. Register on this same AppKit main thread.
        let (link, target) = unsafe {
            let target: Retained<DisplayTarget> = msg_send![super(target), init];
            let link = window.displayLinkWithTarget_selector(&target, selector);
            link.addToRunLoop_forMode(&NSRunLoop::mainRunLoop(), NSRunLoopCommonModes);
            (link, target)
        };
        Some(Self { link, target })
    }

    pub fn take(&self, now: Instant) -> FrameTick {
        let mut signal = self.target.ivars().take();
        let tick = signal.take(now);
        self.target.ivars().set(signal);
        tick
    }
}

impl Drop for DisplayClock {
    fn drop(&mut self) {
        self.link.invalidate();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frame_signals_coalesce_and_watchdog_uses_the_newest_callback() {
        let mut signal = FrameSignal::default();
        let start = Instant::now();
        assert!(signal.take(start).deadline.is_none());
        signal.record(start);
        let latest = start + Duration::from_millis(8);
        signal.record(latest);
        let tick = signal.take(latest);
        assert!(tick.ready);
        assert_eq!(tick.deadline, Some(latest + FRAME_TIMEOUT));
        assert!(!signal.take(latest).ready);
        assert!(signal.take(latest + FRAME_TIMEOUT).deadline.is_none());
        signal.record(latest + FRAME_TIMEOUT);
        assert!(signal.take(latest + FRAME_TIMEOUT).ready);
    }

    #[test]
    fn an_old_unconsumed_callback_does_not_replace_the_timer() {
        let mut signal = FrameSignal::default();
        let start = Instant::now();
        signal.record(start);
        let tick = signal.take(start + FRAME_TIMEOUT);
        assert!(!tick.ready);
        assert!(tick.deadline.is_none());
    }
}
