//! Docked window display timing. Consume coalesced frame signals in MainEventsCleared.
use std::{
    cell::Cell,
    time::{Duration, Instant},
};

use objc2::{
    DefinedClass, MainThreadMarker, MainThreadOnly, define_class, msg_send, rc::Retained, sel,
};
use objc2_app_kit::NSWindow;
use objc2_foundation::{NSObject, NSObjectProtocol, NSRunLoop, NSRunLoopCommonModes};
use objc2_quartz_core::{CACurrentMediaTime, CADisplayLink};

/// 超过这个时长仍未收到回调，说明帧信号已失效，改用定时器兜底。
const FRAME_TIMEOUT: Duration = Duration::from_millis(50);

#[derive(Default)]
struct FrameSignal {
    /// 最近一次回调携带的显示时间戳（秒）；0 表示还没收到过。
    latest: f64,
    pending: bool,
    received: Option<Instant>,
    period: f64,
}

impl FrameSignal {
    fn record(&mut self, timestamp: f64) {
        self.latest = timestamp;
        self.received = Some(Instant::now());
        self.pending = true;
    }

    fn take(&mut self, now: Instant, now_timestamp: f64) -> FrameTick {
        let pending = std::mem::take(&mut self.pending);
        // 用回调自带的显示时间戳判断新鲜度，避免积压的旧回调触发多余的布局。
        let age = now_timestamp - self.latest;
        let fresh =
            pending && self.latest > 0.0 && (0.0..=FRAME_TIMEOUT.as_secs_f64()).contains(&age);
        let delay = self
            .received
            .take()
            .map(|at| now.saturating_duration_since(at))
            .unwrap_or_default();
        if pending && super::diagnostics() {
            eprintln!("dock frame callback_us={} fresh={fresh}", delay.as_micros());
        }
        FrameTick {
            ready: fresh,
            // 按当前屏幕的实际周期等下一帧；晚半帧才由定时器接管。
            deadline: fresh.then(|| {
                let timeout = if self.period.is_finite() && self.period > 0.0 {
                    Duration::from_secs_f64((self.period * 1.5).clamp(0.006, 0.050))
                } else {
                    FRAME_TIMEOUT
                };
                now + timeout.saturating_sub(delay).max(Duration::from_millis(4))
            }),
            retry: false,
        }
    }
}

#[derive(Default)]
pub(super) struct FrameTick {
    pub ready: bool,
    pub deadline: Option<Instant>,
    /// 拖动中但没有可用的 display link：调用方需要节流重试，不能每帧新建。
    pub retry: bool,
}

define_class!(
    // SAFETY: only NSObject's initialization is used; all calls are on the main thread.
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "TiangongDockDisplayTarget"]
    #[ivars = Cell<FrameSignal>]
    struct DisplayTarget;

    impl DisplayTarget {
        #[unsafe(method(tiangongDisplayFrame:))]
        fn on_frame(&self, link: &CADisplayLink) {
            // Do not mutate Tao state here. The run-loop observer consumes the most recent
            // signal before waiting, without a queued event or a second dispatch hop.
            let mut signal = self.ivars().take();
            signal.record(link.timestamp());
            signal.period = link.targetTimestamp() - signal.latest;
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
        let tick = signal.take(now, CACurrentMediaTime());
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

    const T0: f64 = 1000.0;

    #[test]
    fn frame_signals_coalesce_and_stale_callbacks_do_not_trigger_layout() {
        let mut signal = FrameSignal::default();
        let start = Instant::now();
        assert!(!signal.take(start, T0).ready);
        // 只有最新一次回调生效。
        signal.record(T0);
        signal.record(T0 + 0.008);
        signal.received = Some(start + Duration::from_millis(8));
        let tick = signal.take(start + Duration::from_millis(8), T0 + 0.008);
        assert!(tick.ready);
        assert_eq!(
            tick.deadline,
            Some(start + Duration::from_millis(8) + FRAME_TIMEOUT)
        );
        // 已消费的信号不会重复触发。
        assert!(
            !signal
                .take(start + Duration::from_millis(8), T0 + 0.008)
                .ready
        );
        // 回调时间戳过旧（如窗口被遮挡后积压）时视为失效，交回定时器兜底。
        signal.record(T0);
        let stale = signal.take(
            start + Duration::from_millis(100),
            T0 + FRAME_TIMEOUT.as_secs_f64() + 0.001,
        );
        assert!(!stale.ready);
        assert!(stale.deadline.is_none());
    }

    #[test]
    fn callback_delay_does_not_push_the_fallback_out_another_frame() {
        let now = Instant::now();
        let mut signal = FrameSignal {
            period: 0.016,
            ..Default::default()
        };
        signal.record(T0);
        signal.received = Some(now);
        let tick = signal.take(now + Duration::from_millis(10), T0 + 0.010);
        assert_eq!(tick.deadline, Some(now + Duration::from_millis(24)));
    }
    #[test]
    fn fallback_follows_display_period_and_does_not_preempt_the_next_frame() {
        let now = Instant::now();
        let mut signal = FrameSignal::default();
        for hz in [60.0, 120.0, 90.0] {
            signal.period = 1.0 / hz;
            signal.record(T0);
            let tick = signal.take(now, T0);
            assert!(tick.ready);
            assert_eq!(tick.deadline, Some(now + Duration::from_secs_f64(1.5 / hz)));
        }
    }

    #[test]
    fn a_callback_without_a_timestamp_never_claims_a_frame() {
        let mut signal = FrameSignal::default();
        let start = Instant::now();
        signal.record(0.0);
        assert!(!signal.take(start, T0).ready);
    }
}
