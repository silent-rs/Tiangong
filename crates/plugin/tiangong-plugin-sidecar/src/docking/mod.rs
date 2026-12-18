//! macOS 原生 Tab 停靠执行端。宿主决定布局、显隐和实例，持窗进程只执行已授权的锚点。
//! 在 Tao 主线程创建 DockWindow，在 MainEventsCleared 调用 DockDriver::update。
use anyhow::{Context, Result, ensure};
use objc2_app_kit::{NSEvent, NSWindow, NSWindowOrderingMode, NSWindowStyleMask, NSWorkspace};
use objc2_foundation::{NSPoint, NSRect, NSSize};
use serde::Deserialize;
use std::time::{Duration, Instant};
use tao::{
    platform::macos::WindowExtMacOS,
    window::{Window, WindowId},
};
mod display_clock;
mod hints;
mod window_tracking;
use display_clock::{DisplayClock, FrameTick};

/// 插件只负责客户区布局。窗口移动不触发内容重新布局。
pub trait DockContent {
    fn layout(&mut self, window: &Window);
}
#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Presentation {
    Docked,
    Window,
}

const LEASE: Duration = Duration::from_millis(1800);
const IDLE_TICK: Duration = Duration::from_millis(100);
const TRACKING_TICK: Duration = Duration::from_millis(16);
const DRAG_TRACKING_TICK: Duration = Duration::from_millis(8);
/// 隐藏宽限：应用激活切换与锚点采样的瞬时失败都会让前后台判定闪一下，
/// 一帧误判就 `orderOut` 再 `orderFront` 正是用户看到的屏闪，因此仅瞬时失效延后隐藏。
const HIDE_GRACE: Duration = Duration::from_millis(180);

fn tracking_interval(native_follow: bool, left_button_down: impl FnOnce() -> bool) -> Duration {
    if !native_follow {
        IDLE_TICK
    } else if left_button_down() {
        DRAG_TRACKING_TICK
    } else {
        TRACKING_TICK
    }
}

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Anchor {
    Hidden,
    Unavailable,
    Tracked {
        window_number: isize,
        host_pid: u32,
        rect: Frame,
        // Older hosts send an absolute slot only.
        #[serde(default)]
        host_frame: Option<Frame>,
    },
}

#[derive(Clone, Copy, Deserialize)]
pub struct Frame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl Frame {
    fn native(self) -> Result<NSRect> {
        let Self {
            x,
            y,
            width,
            height,
        } = self;
        ensure!(
            [x, y, width, height]
                .into_iter()
                .all(|v| v.is_finite() && v.abs() < 100_000.0),
            "停靠坐标无效"
        );
        ensure!(width >= 1.0 && height >= 1.0, "停靠区域过小");
        Ok(NSRect::new(NSPoint::new(x, y), NSSize::new(width, height)))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    Tracked,
    Floating,
    Hidden,
}

enum Placement {
    Tracked {
        number: isize,
        frame: NSRect,
        reorder: bool,
    },
    Floating {
        focus: bool,
    },
    Hidden,
}
impl Placement {
    fn mode(&self) -> Mode {
        match self {
            Self::Tracked { .. } => Mode::Tracked,
            Self::Floating { .. } => Mode::Floating,
            Self::Hidden => Mode::Hidden,
        }
    }
}
fn diagnostics() -> bool {
    static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ENABLED.get_or_init(|| std::env::var("TIANGONG_DOCK_TRACE").as_deref() == Ok("1"))
}

fn tracking_foreground(host_pid: u32) -> bool {
    NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .and_then(|app| u32::try_from(app.processIdentifier()).ok())
        .is_some_and(|pid| pid == host_pid || pid == std::process::id())
}

fn tracking_placement(
    expired: bool,
    foreground: bool,
    already_tracked: bool,
    target: Option<TrackedAnchor>,
    foreground_placement: impl FnOnce(TrackedAnchor) -> Option<Placement>,
    background_placement: impl FnOnce(TrackedAnchor) -> Option<Placement>,
) -> Placement {
    if expired {
        return Placement::Hidden;
    }
    match (foreground, already_tracked, target) {
        (true, _, Some(target)) => foreground_placement(target).unwrap_or(Placement::Hidden),
        (true, _, None) => Placement::Floating { focus: false },
        // In the background only retain an existing, verified ordering. Never
        // show (or raise) a hidden window after a focus or layout change.
        (false, true, Some(target)) => background_placement(target).unwrap_or(Placement::Hidden),
        _ => Placement::Hidden,
    }
}
#[derive(Clone, Copy)]
struct TrackedAnchor {
    number: isize,
    rect: NSRect,
    host_frame: Option<NSRect>,
}
/// 隐藏宽限期：返回 true 表示现在还不能隐藏，到点后需要再检查一次。
///
/// 激活切换、锚点采样瞬时失败、窗口服务器读数整点量化都会让单帧得到 Hidden；
/// 立刻 `orderOut` 再 `orderFront` 正是屏闪。只有持续超过 `HIDE_GRACE` 才真正隐藏。
fn suppress_hide(pending: &mut bool, until: &mut Option<Instant>, now: Instant) -> bool {
    if !*pending {
        *pending = true;
        *until = Some(now + HIDE_GRACE);
        return true;
    }
    now < until.unwrap_or(now)
}

impl TrackedAnchor {
    fn same_layout(self, next: Self) -> bool {
        let (Some(old), Some(new)) = (self.host_frame, next.host_frame) else {
            return false;
        };
        let offset = |slot: NSRect, host: NSRect| {
            NSPoint::new(slot.origin.x - host.origin.x, slot.origin.y - host.origin.y)
        };
        self.number == next.number
            && same_size(old.size, new.size)
            && same_size(self.rect.size, next.rect.size)
            && same_origin(offset(self.rect, old), offset(next.rect, new))
    }

    /// 层级校验与位置采样解耦，仅在相对层级损坏时重排。
    fn placement(self, host_pid: u32, child_window: isize, check_stack: bool) -> Option<Placement> {
        let reorder = check_stack && !window_tracking::immediately_above(child_window, self.number);
        let frame = self.frame(|number| window_tracking::host_frame(number, host_pid))?;
        Some(Placement::Tracked {
            number: self.number,
            frame,
            reorder,
        })
    }

    fn background_placement(self, host_pid: u32, child_window: isize) -> Option<Placement> {
        let frame = self.background_frame(
            |number| window_tracking::host_frame(number, host_pid),
            |number| window_tracking::immediately_above(child_window, number),
        )?;
        Some(Placement::Tracked {
            number: self.number,
            frame,
            reorder: false,
        })
    }

    fn background_frame(
        self,
        sample: impl FnOnce(isize) -> Option<NSRect>,
        stack_matches: impl FnOnce(isize) -> bool,
    ) -> Option<NSRect> {
        let sampled = self.host_frame?;
        let current = sample(self.number)?;
        // Don't use stale absolute coordinates after a background resize.
        let frame = window_tracking::translate(self.rect, sampled, current)?;
        (window_tracking::contains(current, frame) && stack_matches(self.number)).then_some(frame)
    }

    fn frame(self, sample: impl FnOnce(isize) -> Option<NSRect>) -> Option<NSRect> {
        let Some(sampled) = self.host_frame else {
            return Some(self.rect);
        };
        let current = sample(self.number)?;
        // 宿主缩放期间旧布局不再适用，但也不能跳回陈旧的绝对矩形：继续按平移
        // 跟随，等新锚点到达再对齐尺寸。
        Some(window_tracking::translate_unchecked(
            self.rect, sampled, current,
        ))
    }
}
#[derive(Clone, Copy)]
struct AnchorLease {
    target: Option<TrackedAnchor>,
    until: Instant,
}

/// Host-stamped layout identity. A new shell can take over the same window;
/// late teardown from the old shell cannot revoke the new lease.
#[derive(Default, Deserialize)]
pub struct LayoutOrigin {
    #[serde(default)]
    layout_owner: String,
    #[serde(default)]
    layout_seq: u64,
}
impl LayoutOrigin {
    fn supersedes(&self, previous: &Self) -> bool {
        self.layout_seq > previous.layout_seq || (self.layout_seq == 0 && previous.layout_seq == 0)
    }
    fn same_shell(&self, other: &Self) -> bool {
        self.layout_owner == other.layout_owner
    }
}

/// 持有窗口并保证内部视图先释放。只能在创建窗口的主线程使用。
pub struct DockWindow<T> {
    pub content: T,
    timing: WindowTiming,
    origin: LayoutOrigin,
    motion: window_tracking::Motion,
    _main: objc2::MainThreadMarker,
    window: Window,
    mode: Mode,
    follow: bool,
    anchor: Option<AnchorLease>,
    pending_hide: bool,
    hide_after: Option<Instant>,
    floating_frame: NSRect,
    floating_style: NSWindowStyleMask,
}

impl<T: DockContent> DockWindow<T> {
    pub fn new(window: Window, content: T) -> Self {
        let main = objc2::MainThreadMarker::new().expect("原生窗口必须在主线程创建");
        // SAFETY: the owning Tao window remains alive throughout the main-thread borrow.
        let native = unsafe { &*window.ns_window().cast::<NSWindow>() };
        let floating_frame = native.frame();
        let floating_style = native.styleMask();
        Self {
            content,
            timing: WindowTiming::default(),
            origin: LayoutOrigin::default(),
            motion: window_tracking::Motion::default(),
            _main: main,
            window,
            floating_frame,
            floating_style,
            mode: Mode::Hidden,
            follow: true,
            anchor: None,
            pending_hide: false,
            hide_after: None,
        }
    }
    pub fn id(&self) -> WindowId {
        self.window.id()
    }
    pub fn mode(&self) -> Mode {
        self.mode
    }
    pub fn follows_host(&self) -> bool {
        self.follow
    }
    pub fn accepts(&self, incoming: &LayoutOrigin) -> bool {
        incoming.supersedes(&self.origin)
    }
    pub fn occupies(&self, incoming: &LayoutOrigin) -> bool {
        self.anchor.is_some() && self.origin.same_shell(incoming)
    }
    pub fn sync_anchor(
        &mut self,
        origin: LayoutOrigin,
        anchor: Anchor,
        host_pid: u32,
    ) -> Result<()> {
        if !self.accepts(&origin) {
            return Ok(());
        }
        if !self.origin.same_shell(&origin) {
            self.motion = window_tracking::Motion::default();
            self.timing = WindowTiming::default();
        }
        self.update_anchor(anchor, host_pid)?;
        self.origin = origin;
        Ok(())
    }
    pub fn hide_window(&mut self) {
        self.follow = false;
        self.present(Placement::Hidden);
    }
    pub fn layout(&mut self) {
        self.content.layout(&self.window);
    }
    fn native(&self) -> &NSWindow {
        // Used only on the event-loop thread while self.window still retains the object.
        unsafe { &*self.window.ns_window().cast::<NSWindow>() }
    }

    fn apply(&mut self, placement: Placement) {
        if matches!(placement, Placement::Hidden) {
            if self.mode == Mode::Hidden {
                self.pending_hide = false;
                self.hide_after = None;
                return;
            }
            if suppress_hide(&mut self.pending_hide, &mut self.hide_after, Instant::now()) {
                return;
            }
        }
        self.present(placement);
    }

    /// 宽限期内仍需一次唤醒，否则窗口会一直停在“已决定隐藏”却不上不下。
    fn hide_deadline(&self) -> Option<Instant> {
        self.hide_after.filter(|_| self.pending_hide)
    }

    fn present(&mut self, placement: Placement) {
        self.pending_hide = false;
        self.hide_after = None;
        let mode = placement.mode();
        let previous = self.mode;
        if previous == Mode::Floating && mode != Mode::Floating {
            self.floating_frame = self.native().frame();
        }
        self.mode = mode;
        match placement {
            Placement::Hidden if previous != mode => self.native().orderOut(None),
            Placement::Hidden => {}
            Placement::Floating { focus } => {
                if previous != mode {
                    let native = self.native();
                    native.setStyleMask(self.floating_style);
                    native.setHasShadow(true);
                    native.setFrame_display(self.floating_frame, true);
                    self.layout();
                }
                if focus {
                    self.window.set_visible(true);
                    self.window.set_focus();
                } else if previous != mode {
                    self.native().orderFront(None);
                }
            }
            Placement::Tracked {
                number,
                frame,
                reorder,
            } => {
                let native = self.native();
                let entered = previous != mode;
                if entered {
                    native.setStyleMask(NSWindowStyleMask::Borderless);
                    native.setHasShadow(false);
                }
                let current = native.frame();
                let resized = !same_size(current.size, frame.size);
                if previous == Mode::Hidden {
                    // 隐藏态定帧不会上屏，先落到目标位置再抬起，省掉旧位置的一帧。
                    move_tracked(native, current, frame, resized);
                    if resized || entered {
                        self.layout();
                    }
                    self.native()
                        .orderWindow_relativeTo(NSWindowOrderingMode::Above, number);
                } else {
                    // 先插进宿主上方的层级再挪位置。顺序反过来时新位置的首帧
                    // 会画在旧层级上，被宿主内容盖住再抬起，就是拖动时的闪烁。
                    if reorder || entered {
                        native.orderWindow_relativeTo(NSWindowOrderingMode::Above, number);
                    }
                    move_tracked(native, current, frame, resized);
                    if resized || entered {
                        self.layout();
                    }
                }
            }
        }
    }

    pub fn set_presentation(&mut self, presentation: Presentation, host_pid: u32) -> Result<()> {
        let child = self.native().windowNumber();
        match presentation {
            Presentation::Window => {
                self.follow = false;
                self.apply(Placement::Floating { focus: true });
            }
            Presentation::Docked => {
                let placement = self
                    .anchor
                    .filter(|lease| lease.until > Instant::now() && tracking_foreground(host_pid))
                    .and_then(|lease| lease.target)
                    .and_then(|target| target.placement(host_pid, child, true))
                    .context("当前拓展区不能停靠，请回到可见的普通天工窗口后重试")?;
                self.follow = true;
                self.apply(placement);
            }
        }
        Ok(())
    }

    pub fn update_anchor(&mut self, anchor: Anchor, host_pid: u32) -> Result<()> {
        match anchor {
            Anchor::Hidden => {
                self.anchor = None;
                if self.follow {
                    // 明确撤销锚点（切换标签、菜单、关闭）不等瞬时采样宽限期。
                    self.present(Placement::Hidden);
                }
            }
            Anchor::Unavailable => {
                self.anchor = Some(AnchorLease {
                    target: None,
                    until: Instant::now() + LEASE,
                });
                if self.follow {
                    self.refresh_tracking(host_pid, true, false);
                }
            }
            Anchor::Tracked {
                window_number,
                host_pid: anchor_pid,
                rect,
                host_frame,
            } => {
                ensure!(
                    anchor_pid == host_pid && window_number > 0,
                    "锚点不属于当前宿主"
                );
                let target = TrackedAnchor {
                    number: window_number,
                    rect: rect.native()?,
                    host_frame: host_frame.map(Frame::native).transpose()?,
                };
                let now = Instant::now();
                // A heartbeat must not insert an unprojected move between display frames.
                if self.mode == Mode::Tracked
                    && self.follow
                    && let Some(lease) = &mut self.anchor
                    && lease.until > now
                    && lease.target.is_some_and(|old| old.same_layout(target))
                {
                    lease.until = now + LEASE;
                    return Ok(());
                }
                self.anchor = Some(AnchorLease {
                    target: Some(target),
                    until: now + LEASE,
                });
                if self.follow {
                    // 新布局立即生效，无需等待下一个显示帧。
                    self.refresh_tracking(host_pid, true, false);
                }
            }
        }
        Ok(())
    }

    fn tracks_native_position(&self) -> bool {
        self.follow
            && self.mode == Mode::Tracked
            && self
                .anchor
                .and_then(|lease| lease.target)
                .is_some_and(|target| target.host_frame.is_some())
    }
    /// 拖动时逐帧平移，按键边沿及周期检查时才额外校验前台层级。
    fn refresh_tracking(&mut self, host_pid: u32, check_stack: bool, dragging: bool) {
        if !self.follow {
            return;
        }
        let Some(lease) = self.anchor else {
            return;
        };
        let expired = lease.until <= Instant::now();
        let front = tracking_foreground(host_pid);
        if expired {
            self.anchor = None;
            self.present(Placement::Hidden);
            return;
        }
        let child = self.native().windowNumber();
        let mut placement = tracking_placement(
            expired,
            front,
            self.mode == Mode::Tracked,
            lease.target,
            |target| target.placement(host_pid, child, check_stack),
            |target| target.background_placement(host_pid, child),
        );
        match &mut placement {
            Placement::Tracked { frame, .. }
                if front && dragging && lease.target.is_some_and(|t| t.host_frame.is_some()) =>
            {
                *frame = self.motion.project(*frame, Instant::now());
            }
            _ => self.motion = window_tracking::Motion::default(),
        }
        self.apply(placement);
    }
}

/// 只在按键期间持有一个与当前停靠窗口绑定的显示时钟。
struct DragClock {
    window: Option<WindowId>,
    clock: Option<DisplayClock>,
}

impl DragClock {
    fn tick(&self, window: Option<WindowId>, dragging: bool, now: Instant) -> FrameTick {
        if !dragging || self.window != window {
            return FrameTick::default();
        }
        match &self.clock {
            Some(clock) => clock.take(now),
            // 旧系统本次拖动只尝试创建一次，之后切换到定时器。
            None => FrameTick {
                retry: true,
                ..FrameTick::default()
            },
        }
    }

    fn retain(&mut self, window: &Window, dragging: bool) {
        let id = window.id();
        if !dragging {
            self.reset();
        } else if self.window != Some(id) {
            self.window = Some(id);
            // SAFETY: the owning DockWindow pins the Tao window to the main thread.
            self.clock = DisplayClock::new(unsafe { &*window.ns_window().cast::<NSWindow>() });
        }
    }

    fn reset(&mut self) {
        self.clock = None;
        self.window = None;
    }
}

fn move_tracked(native: &NSWindow, current: NSRect, frame: NSRect, resized: bool) {
    if resized {
        // 不要 display:YES：强制同步显示会让 WKWebView 内容来不及重绘而闪白，
        // 让 AppKit 按正常节拍重绘即可。
        native.setFrame_display(frame, false);
    } else if !same_origin(current.origin, frame.origin) {
        native.setFrameOrigin(frame.origin);
    }
}

/// AppKit 会把坐标换算成二进制小数，`600.0` 与 `600.0000000000001` 直接比较会
/// 判定为“尺寸变了”，于是每帧都强制重绘，表现为持续闪烁。统一用半像素容差。
fn same_size(a: NSSize, b: NSSize) -> bool {
    (a.width - b.width).abs() < 0.5 && (a.height - b.height).abs() < 0.5
}

fn same_origin(a: NSPoint, b: NSPoint) -> bool {
    (a.x - b.x).abs() < 0.5 && (a.y - b.y).abs() < 0.5
}

/// 原生变化提示和显示帧合并消费，定时器兜底。
#[derive(Default)]
struct Wake {
    hints: hints::Hints,
    earliest_move: Option<Instant>,
    retry_stack: Option<Instant>,
}

impl WindowTiming {
    fn wake_for_hint(&mut self, now: Instant, stack: bool) {
        if stack {
            // 激活提示可能早于 WindowServer 提交新层级，下一帧再核验一次。
            self.next_stack = now;
            self.next = now;
            self.wake.retry_stack = Some(now + TRACKING_TICK);
        } else {
            self.next = self.next.min(self.wake.earliest_move.unwrap_or(now));
        }
    }
}

pub struct DockDriver {
    next: Instant,
}
impl Default for DockDriver {
    fn default() -> Self {
        Self {
            next: Instant::now(),
        }
    }
}

struct WindowTiming {
    wake: Wake,
    next: Instant,
    next_stack: Instant,
    was_dragging: bool,
    drag: DragClock,
}
impl Default for WindowTiming {
    fn default() -> Self {
        let now = Instant::now();
        Self {
            next: now,
            wake: Wake::default(),
            next_stack: now,
            was_dragging: false,
            drag: DragClock {
                window: None,
                clock: None,
            },
        }
    }
}
impl WindowTiming {
    fn schedule(
        &mut self,
        now: Instant,
        native: bool,
        dragging: bool,
        tick: FrameTick,
    ) -> Option<bool> {
        let edge = dragging != self.was_dragging;
        self.was_dragging = dragging;
        // A display callback just after a move hint must not undo the projected
        // position with a second, identical measurement. Never defer button edges.
        let fresh_frame = tick.ready && self.wake.earliest_move.is_none_or(|at| now >= at);
        if !edge && !fresh_frame && now < self.next {
            if !dragging {
                self.next = self.next.min(now + tracking_interval(native, || false));
            }
            return None;
        }
        // Do not query the complete z-order on every display frame. Check at both
        // drag edges and periodically on a display tick; geometry still updates on every frame.
        if self.wake.retry_stack.is_some_and(|at| now >= at) {
            self.wake.retry_stack = None;
            self.next_stack = now;
        }
        let check_stack = edge || now >= self.next_stack;
        if check_stack {
            self.next_stack = now
                + if dragging {
                    Duration::from_millis(32)
                } else {
                    IDLE_TICK
                };
        }
        self.next = tick
            .deadline
            .unwrap_or_else(|| now + tracking_interval(native, || dragging && !tick.retry));
        self.wake.earliest_move = Some(now + Duration::from_millis(4));
        if let Some(at) = self.wake.retry_stack {
            self.next = self.next.min(at);
        }
        Some(check_stack)
    }
}
impl DockDriver {
    pub fn deadline(&self) -> Instant {
        self.next
    }
    pub fn update<'a, T: DockContent + 'a>(
        &mut self,
        host_pid: u32,
        windows: impl Iterator<Item = &'a mut DockWindow<T>>,
    ) -> Instant {
        let now = Instant::now();
        let mut pressed = None;
        self.next = now + IDLE_TICK;
        for window in windows {
            let source = window
                .anchor
                .filter(|lease| window.follow && lease.until > now)
                .and_then(|lease| lease.target)
                .map(|target| (host_pid, target.number));
            window.timing.wake.hints.listen(source);
            let hint = window.timing.wake.hints.take();
            if let Some(stack) = hint {
                window.timing.wake_for_hint(now, stack);
            }
            let native = window.tracks_native_position();
            let dragging =
                native && *pressed.get_or_insert_with(|| NSEvent::pressedMouseButtons() & 1 != 0);
            let tick = window.timing.drag.tick(Some(window.id()), dragging, now);
            let frame = tick.ready;
            if let Some(stack) = window.timing.schedule(now, native, dragging, tick) {
                let trace = (source.is_some() && diagnostics()).then(Instant::now);
                window.refresh_tracking(host_pid, stack, dragging);
                if let Some(start) = trace {
                    eprintln!(
                        "dock hint={hint:?} frame={frame} drag={dragging} stack={stack} mode={:?} refresh_us={}",
                        window.mode,
                        start.elapsed().as_micros()
                    );
                }
            }
            let retain = dragging && window.tracks_native_position();
            window.timing.drag.retain(&window.window, retain);
            if let Some(at) = window.hide_deadline() {
                window.timing.next = window.timing.next.min(at);
            }
            self.next = self.next.min(window.timing.next);
        }
        self.next
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn layout_handoff_rejects_delayed_cleanup_and_keeps_other_shells_separate() {
        let main = LayoutOrigin {
            layout_owner: "main".into(),
            layout_seq: 3,
        };
        let pop = LayoutOrigin {
            layout_owner: "plugin-popout-1".into(),
            layout_seq: 4,
        };
        assert!(!main.same_shell(&pop));
        assert!(pop.supersedes(&main));
        assert!(!main.supersedes(&pop));
        assert!(!pop.supersedes(&pop));
        assert!(LayoutOrigin::default().supersedes(&LayoutOrigin::default()));
    }

    #[test]
    fn renewals_ignore_only_pure_host_translation() {
        let original = test_anchor();
        let mut next = original;
        next.rect.origin.x += 200.0;
        next.host_frame.as_mut().unwrap().origin.x += 200.0;
        assert!(original.same_layout(next));
        next.number += 1;
        assert!(!original.same_layout(next));
        next.number = original.number;
        next.rect.size.width -= 1.0;
        assert!(!original.same_layout(next));
    }

    #[test]
    fn native_hints_preempt_polling_without_repeating_geometry_or_stack_queries() {
        let mut timing = WindowTiming::default();
        let start = Instant::now();
        let at = |ms| start + Duration::from_millis(ms);
        let tick = || FrameTick {
            ready: true,
            ..Default::default()
        };
        assert_eq!(timing.schedule(start, true, true, tick()), Some(true));
        timing.wake_for_hint(at(1), false);
        assert_eq!(
            timing.schedule(at(1), true, true, FrameTick::default()),
            None
        );
        assert_eq!(timing.next, at(4));
        assert_eq!(
            timing.schedule(at(4), true, true, FrameTick::default()),
            Some(false)
        );
        assert_eq!(timing.schedule(at(5), true, true, tick()), None);
        timing.wake_for_hint(at(6), true);
        assert_eq!(timing.schedule(at(6), true, true, tick()), Some(true));
        assert_eq!(timing.schedule(at(7), true, false, tick()), Some(true));
        assert_eq!(timing.next, at(22));
        assert_eq!(
            timing.schedule(at(22), true, false, FrameTick::default()),
            Some(true)
        );
        assert_eq!(
            timing.schedule(at(38), true, false, FrameTick::default()),
            Some(false)
        );
    }
    #[test]
    fn drag_moves_on_each_frame_but_coalesces_stack_queries() {
        let mut driver = WindowTiming::default();
        let now = Instant::now();
        assert_eq!(
            driver.schedule(now, true, true, FrameTick::default()),
            Some(true)
        );
        for ms in [16, 32, 40, 48] {
            let at = now + Duration::from_millis(ms);
            let deadline = at + Duration::from_millis(24);
            assert_eq!(
                driver.schedule(
                    at,
                    true,
                    true,
                    FrameTick {
                        ready: true,
                        deadline: Some(deadline),
                        retry: false
                    }
                ),
                Some(ms == 32)
            );
            assert_eq!(driver.next, deadline);
            assert_eq!(
                driver.schedule(
                    at + Duration::from_millis(7),
                    true,
                    true,
                    FrameTick::default()
                ),
                None
            );
        }
        assert_eq!(
            driver.schedule(driver.next, true, true, FrameTick::default()),
            Some(true)
        );
        assert_eq!(
            driver.schedule(
                now + Duration::from_millis(73),
                true,
                false,
                FrameTick::default()
            ),
            Some(true)
        );
    }
    #[test]
    fn drag_boost_only_applies_to_native_docking_while_left_button_is_down() {
        assert_eq!(
            tracking_interval(false, || panic!("idle windows do not read pointer state")),
            IDLE_TICK
        );
        assert_eq!(tracking_interval(true, || false), TRACKING_TICK);
        assert_eq!(tracking_interval(true, || true), DRAG_TRACKING_TICK);
    }

    fn test_anchor() -> TrackedAnchor {
        TrackedAnchor {
            number: 42,
            rect: NSRect::new(NSPoint::new(200.0, 30.0), NSSize::new(600.0, 400.0)),
            host_frame: Some(NSRect::new(
                NSPoint::new(0.0, 0.0),
                NSSize::new(820.0, 480.0),
            )),
        }
    }

    #[test]
    fn background_only_retains_existing_verified_docks_without_reordering() {
        let target = test_anchor();
        let for_foreground = |_| panic!("must not raise a window in the background");
        let keep = |target: TrackedAnchor| {
            Some(Placement::Tracked {
                number: target.number,
                frame: target.rect,
                reorder: false,
            })
        };
        assert!(matches!(
            tracking_placement(false, false, true, Some(target), for_foreground, keep),
            Placement::Tracked {
                number: 42,
                reorder: false,
                ..
            },
        ));
        assert!(matches!(
            tracking_placement(false, false, true, Some(target), for_foreground, |_| None),
            Placement::Hidden,
        ));
        for (expired, tracked, anchor) in [
            (true, true, Some(target)),
            (false, false, Some(target)),
            (false, true, None),
        ] {
            assert!(matches!(
                tracking_placement(expired, false, tracked, anchor, for_foreground, |_| panic!(
                    "no eligible background window"
                )),
                Placement::Hidden
            ));
        }
    }

    #[test]
    fn foreground_restores_docking_and_retains_unavailable_fallback() {
        let target = test_anchor();
        let dock = |target: TrackedAnchor| {
            Some(Placement::Tracked {
                number: target.number,
                frame: target.rect,
                reorder: true,
            })
        };
        let for_background = |_| panic!("must use foreground policy");
        assert!(matches!(
            tracking_placement(false, true, false, Some(target), dock, for_background),
            Placement::Tracked { reorder: true, .. }
        ));
        assert!(matches!(
            tracking_placement(false, true, false, None, dock, for_background),
            Placement::Floating { focus: false }
        ));
        assert!(matches!(
            tracking_placement(true, true, true, Some(target), dock, for_background),
            Placement::Hidden
        ));
    }

    #[test]
    fn background_frame_requires_native_geometry_inside_the_host_and_verified_stack() {
        let anchor = test_anchor();
        let host = anchor.host_frame.unwrap();
        let moved = NSRect::new(NSPoint::new(-250.0, 100.0), host.size);
        assert_eq!(
            anchor.background_frame(
                |id| {
                    assert_eq!(id, 42);
                    Some(moved)
                },
                |id| id == 42,
            ),
            Some(NSRect::new(NSPoint::new(-50.0, 130.0), anchor.rect.size))
        );
        assert_eq!(anchor.background_frame(|_| Some(host), |_| false), None);
        assert_eq!(
            anchor.background_frame(|_| None, |_| panic!("host is not on screen")),
            None
        );
        let resized = NSRect::new(host.origin, NSSize::new(900.0, 480.0));
        assert_eq!(
            anchor.background_frame(|_| Some(resized), |_| panic!("stale layout")),
            None
        );
        let overflows = TrackedAnchor {
            rect: NSRect::new(NSPoint::new(230.0, 30.0), anchor.rect.size),
            ..anchor
        };
        assert_eq!(
            overflows.background_frame(|_| Some(host), |_| panic!("outside host")),
            None
        );
        let legacy = TrackedAnchor {
            host_frame: None,
            ..anchor
        };
        assert_eq!(
            legacy.background_frame(|_| panic!("legacy anchor"), |_| true),
            None
        );
    }

    #[test]
    fn legacy_anchors_keep_absolute_position_without_native_sampling() {
        let wire = json!({
            "state": "tracked", "window_number": 42, "host_pid": 1,
            "rect": {"x": 200.0, "y": 30.0, "width": 600.0, "height": 400.0}
        });
        let Anchor::Tracked {
            window_number,
            rect,
            host_frame,
            ..
        } = serde_json::from_value(wire).unwrap()
        else {
            panic!("expected a tracked anchor");
        };
        assert!(host_frame.is_none());
        let rect = rect.native().unwrap();
        let anchor = TrackedAnchor {
            number: window_number,
            rect,
            host_frame: None,
        };
        assert_eq!(
            anchor.frame(|_| panic!("unexpected native query")),
            Some(rect)
        );
    }

    #[test]
    fn native_follow_uses_the_latest_layout_and_hides_if_the_host_disappears() {
        let wire = json!({
            "state": "tracked", "window_number": 42, "host_pid": 1,
            "rect": {"x": 200.0, "y": 30.0, "width": 600.0, "height": 400.0},
            "host_frame": {"x": 0.0, "y": 0.0, "width": 820.0, "height": 480.0}
        });
        let Anchor::Tracked {
            window_number,
            rect,
            host_frame,
            ..
        } = serde_json::from_value(wire).unwrap()
        else {
            panic!("expected a tracked anchor");
        };
        let rect = rect.native().unwrap();
        let host_frame = host_frame.unwrap().native().unwrap();
        let anchor = TrackedAnchor {
            number: window_number,
            rect,
            host_frame: Some(host_frame),
        };
        let moved = NSRect::new(NSPoint::new(-60.0, 100.0), host_frame.size);
        assert_eq!(
            anchor.frame(|number| {
                assert_eq!(number, 42);
                Some(moved)
            }),
            Some(NSRect::new(NSPoint::new(140.0, 130.0), rect.size))
        );
        // 宿主缩放期间没有新布局，仍按平移跟随，不再跳回旧的绝对位置。
        let resized = NSRect::new(moved.origin, NSSize::new(900.0, 500.0));
        assert_eq!(
            anchor.frame(|_| Some(resized)),
            Some(NSRect::new(NSPoint::new(140.0, 130.0), rect.size))
        );
        assert_eq!(anchor.frame(|_| None), None);
    }

    #[test]
    fn binary_fraction_noise_is_not_a_resize() {
        // AppKit 坐标换算会留下浮点噪声；把它当成 resize 会导致每帧强制重绘而闪烁。
        let exact = NSSize::new(600.0, 640.0);
        assert!(same_size(
            exact,
            NSSize::new(600.0000000000001, 639.9999999999999)
        ));
        assert!(same_size(exact, NSSize::new(600.4, 640.4)));
        assert!(!same_size(exact, NSSize::new(600.6, 640.0)));
        assert!(!same_size(exact, NSSize::new(600.0, 639.4)));
        let origin = NSPoint::new(140.0, 130.0);
        assert!(same_origin(
            origin,
            NSPoint::new(140.0000000000001, 129.9999999999999)
        ));
        assert!(same_origin(origin, NSPoint::new(140.4, 130.4)));
        assert!(!same_origin(origin, NSPoint::new(141.0, 130.0)));
    }

    #[test]
    fn dragging_without_a_display_link_falls_back_to_throttled_retries() {
        let drag = DragClock {
            window: None,
            clock: None,
        };
        let now = Instant::now();
        // 未拖动时既不刷新也不重试。
        let idle = drag.tick(None, false, now);
        assert!(!idle.ready && !idle.retry && idle.deadline.is_none());
        // 拖动中且没有 display link：交给节流重试，避免每帧新建。
        let fallback = drag.tick(None, true, now);
        assert!(!fallback.ready && fallback.retry && fallback.deadline.is_none());
    }

    #[test]
    fn idle_stack_checks_are_optional() {
        // 用旧锚点（无 host_frame）保证不采样，从而只观察开关语义。
        let anchor = TrackedAnchor {
            number: 42,
            rect: NSRect::new(NSPoint::new(200.0, 30.0), NSSize::new(600.0, 400.0)),
            host_frame: None,
        };
        // 关闭校验：无论叠放如何都不重排。
        assert!(matches!(
            anchor.placement(std::process::id(), 0, false),
            Some(Placement::Tracked { reorder: false, .. })
        ));
        // 开启校验：窗口号 0 无法通过叠放校验，因此要求重排。
        assert!(matches!(
            anchor.placement(std::process::id(), 0, true),
            Some(Placement::Tracked { reorder: true, .. })
        ));
    }

    #[test]
    fn a_single_hidden_frame_never_blinks_the_docked_window() {
        let start = Instant::now();
        let mut pending = false;
        let mut until = None;
        // 第一帧要求隐藏：先保留，并给出到点唤醒时间。
        assert!(suppress_hide(&mut pending, &mut until, start));
        assert_eq!(until, Some(start + HIDE_GRACE));
        assert!(suppress_hide(
            &mut pending,
            &mut until,
            start + HIDE_GRACE / 2
        ));
        // 持续超过宽限期才真正隐藏。
        assert!(!suppress_hide(&mut pending, &mut until, start + HIDE_GRACE));
        // 误判恢复后必须重置，否则下一次真实隐藏会被立刻执行。
        pending = false;
        until = None;
        assert!(suppress_hide(&mut pending, &mut until, start));
        assert_eq!(until, Some(start + HIDE_GRACE));
    }

    #[test]
    fn native_anchor_rejects_non_positive_dimensions_and_invalid_coordinates() {
        let anchor = Frame {
            x: -1440.0,
            y: 20.0,
            width: 500.0,
            height: 440.0,
        };
        assert!(anchor.native().is_ok());
        assert!(
            Frame {
                width: 0.0,
                ..anchor
            }
            .native()
            .is_err()
        );
        assert!(
            Frame {
                y: f64::INFINITY,
                ..anchor
            }
            .native()
            .is_err()
        );
    }
}
