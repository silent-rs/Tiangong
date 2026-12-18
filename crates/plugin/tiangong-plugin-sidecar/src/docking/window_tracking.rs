//! Follow one leased AppKit host window using WindowServer geometry, not screen capture.
use core_foundation::{
    array::CFArray,
    base::{CFType, TCFType},
    boolean::CFBoolean,
    dictionary::CFDictionary,
    number::CFNumber,
    string::CFString,
};
use core_graphics::{display::CGDisplay, geometry::CGRect, window};
use objc2_foundation::{NSPoint, NSRect};

pub(super) fn host_frame(window_number: isize, host_pid: u32) -> Option<NSRect> {
    let id = u32::try_from(window_number).ok().filter(|id| *id > 0)?;
    // CGWindowListCreateDescriptionFromArray takes a CFArray of pointer-sized
    // integer IDs, not boxed CFNumbers. Query only the leased window.
    let ids = CFArray::from_copyable(&[id as usize]);
    let descriptions: CFArray<CFDictionary<CFString, CFType>> = unsafe {
        let raw = window::CGWindowListCreateDescriptionFromArray(ids.as_concrete_TypeRef());
        if raw.is_null() {
            return None;
        }
        CFArray::wrap_under_create_rule(raw)
    };
    let info = descriptions.get(0)?;
    // These keys are immutable Core Foundation constants owned by CoreGraphics.
    let (number_key, owner_key, onscreen_key, bounds_key) = unsafe {
        (
            CFString::wrap_under_get_rule(window::kCGWindowNumber),
            CFString::wrap_under_get_rule(window::kCGWindowOwnerPID),
            CFString::wrap_under_get_rule(window::kCGWindowIsOnscreen),
            CFString::wrap_under_get_rule(window::kCGWindowBounds),
        )
    };
    if info.find(&number_key)?.downcast::<CFNumber>()?.to_i64()? != i64::from(id)
        || info.find(&owner_key)?.downcast::<CFNumber>()?.to_i64()? != i64::from(host_pid)
        || !bool::from(info.find(&onscreen_key)?.downcast::<CFBoolean>()?)
    {
        return None;
    }
    let bounds = info.find(&bounds_key)?.downcast::<CFDictionary>()?;
    let rect = CGRect::from_dict_representation(&bounds)?;
    let primary = CGDisplay::main().bounds();
    appkit_frame(rect, primary.origin.y + primary.size.height)
}

/// On another app's activation, preserve only a verified existing stack.
/// Query window IDs, not images or details about other applications.
pub(super) fn immediately_above(child: isize, host: isize) -> bool {
    let (Ok(child), Ok(host)) = (u32::try_from(child), u32::try_from(host)) else {
        return false;
    };
    if child == 0 || host == 0 || child == host {
        return false;
    }
    let options =
        window::kCGWindowListOptionOnScreenAboveWindow | window::kCGWindowListOptionIncludingWindow;
    let Some(windows) = window::create_window_list(options, host) else {
        return false;
    };
    ends_with_pair(
        windows.len(),
        |index| windows.get(index).map(|id| *id),
        child,
        host,
    )
}

fn ends_with_pair(len: isize, id_at: impl Fn(isize) -> Option<u32>, child: u32, host: u32) -> bool {
    // CFArray::get requires a non-negative index.
    len >= 2 && id_at(len - 2) == Some(child) && id_at(len - 1) == Some(host)
}

pub(super) fn contains(outer: NSRect, inner: NSRect) -> bool {
    inner.origin.x >= outer.origin.x
        && inner.origin.y >= outer.origin.y
        && inner.origin.x + inner.size.width <= outer.origin.x + outer.size.width
        && inner.origin.y + inner.size.height <= outer.origin.y + outer.size.height
}

fn appkit_frame(rect: CGRect, primary_bottom: f64) -> Option<NSRect> {
    let x = rect.origin.x;
    let y = primary_bottom - rect.origin.y - rect.size.height;
    let width = rect.size.width;
    let height = rect.size.height;
    super::Frame {
        x,
        y,
        width,
        height,
    }
    .native()
    .ok()
}

/// Translate the last approved layout. A resize requires a new layout sample;
/// the old rectangle cannot safely be moved onto a differently sized window.
pub(super) fn translate(slot: NSRect, sampled: NSRect, current: NSRect) -> Option<NSRect> {
    // WindowServer reports integer bounds while AppKit can use fractional points.
    if (sampled.size.width - current.size.width).abs() > 1.0
        || (sampled.size.height - current.size.height).abs() > 1.0
    {
        return None;
    }
    Some(translate_unchecked(slot, sampled, current))
}

/// 忽略尺寸变化的平移，供宿主缩放后由新布局重新对齐前保持跟随。
///
/// 窗口服务器读数整点量化，而宿主给出的 `sampled` 是亚像素的 AppKit 采样。两者
/// 直接相减会得到每帧在 ±1pt 内来回跳的小数增量，浏览器窗口便跟着抖动闪烁。
/// 把增量取整后按整点平移：`slot` 自身的小数部分保持恒定，位移成为单调的整点。
pub(super) fn translate_unchecked(slot: NSRect, sampled: NSRect, current: NSRect) -> NSRect {
    let dx = (current.origin.x - sampled.origin.x).round();
    let dy = (current.origin.y - sampled.origin.y).round();
    NSRect::new(
        NSPoint::new(slot.origin.x + dx, slot.origin.y + dy),
        slot.size,
    )
}

/// Estimate only the small translation between sampling and compositing. Use
/// measured frames, never predicted ones, so a correction cannot accumulate.
#[derive(Default)]
pub(super) struct Motion {
    last: Option<(NSRect, std::time::Instant)>,
    delta: NSPoint,
}
impl Motion {
    pub(super) fn project(&mut self, frame: NSRect, now: std::time::Instant) -> NSRect {
        let Some((previous, at)) = self.last.replace((frame, now)) else {
            return frame;
        };
        let dt = now.saturating_duration_since(at).as_secs_f64();
        if !(0.003..=0.035).contains(&dt) || !super::same_size(frame.size, previous.size) {
            self.delta = NSPoint::new(0.0, 0.0);
            return frame;
        }
        let delta = NSPoint::new(
            frame.origin.x - previous.origin.x,
            frame.origin.y - previous.origin.y,
        );
        let old = std::mem::replace(&mut self.delta, delta);
        let speed = delta.x.hypot(delta.y);
        let prior = old.x.hypot(old.y);
        if speed < 2.0
            || prior < 2.0
            || speed > 6000.0 * dt
            || delta.x * old.x + delta.y * old.y < 0.9 * speed * prior
        {
            return frame;
        }
        // At most half a sample, 8 ms or 12 pt. Stops, turns and stale samples
        // immediately use the measured frame instead of coasting.
        let lead = 0.5_f64.min(0.008 / dt).min(12.0 / speed);
        NSRect::new(
            NSPoint::new(
                frame.origin.x + delta.x * lead,
                frame.origin.y + delta.y * lead,
            ),
            frame.size,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core_graphics::geometry::{CGPoint, CGSize};
    use objc2_foundation::NSSize;

    fn ns(x: f64, y: f64, w: f64, h: f64) -> NSRect {
        NSRect::new(NSPoint::new(x, y), NSSize::new(w, h))
    }

    #[test]
    fn background_window_order_must_place_the_child_directly_above_the_host() {
        let matches = |stack: &[u32]| {
            ends_with_pair(
                stack.len() as isize,
                |i| stack.get(i as usize).copied(),
                7,
                42,
            )
        };
        // Other applications can be above the entire pair and occlude both windows.
        assert!(matches(&[11, 12, 7, 42]));
        assert!(matches(&[7, 42]));
        assert!(!matches(&[7, 11, 42]));
        assert!(!matches(&[42, 7]));
        assert!(!matches(&[11, 7]));
        assert!(!matches(&[42]));
        assert!(!matches(&[]));
    }

    #[test]
    fn converts_quartz_coordinates_on_displays_to_left_above_and_below() {
        for (x, quartz_y, appkit_y) in [
            (-1920.0, 200.0, 650.0),
            (200.0, -800.0, 1650.0),
            (0.0, 1080.0, -230.0),
        ] {
            let rect = CGRect::new(&CGPoint::new(x, quartz_y), &CGSize::new(600.0, 230.0));
            assert_eq!(
                appkit_frame(rect, 1080.0),
                Some(ns(x, appkit_y, 600.0, 230.0))
            );
        }
    }

    #[test]
    fn drag_lead_is_bounded_and_never_accumulates_or_coasts() {
        let t = std::time::Instant::now();
        let mut motion = Motion::default();
        let mut x = |ms, px| {
            motion
                .project(
                    ns(px, 0., 800., 600.),
                    t + std::time::Duration::from_millis(ms),
                )
                .origin
                .x
        };
        assert_eq!(x(0, 0.), 0.);
        assert_eq!(x(8, 32.), 32.);
        assert_eq!(x(16, 64.), 76.);
        assert_eq!(x(24, 96.), 108.);
        assert_eq!(x(32, 72.), 72.);
        assert_eq!(x(40, 72.), 72.);
        assert_eq!(x(48, 84.), 84.);
        assert_eq!(x(96, 120.), 120.);
    }

    #[test]
    fn dragging_translates_without_scaling_or_accumulating_offsets() {
        let sampled = ns(-800.0, 100.0, 900.0, 700.0);
        let slot = ns(-550.0, 120.0, 600.0, 640.0);
        assert_eq!(
            translate(slot, sampled, ns(400.0, -200.0, 900.0, 700.0)),
            Some(ns(650.0, -180.0, 600.0, 640.0))
        );
        assert_eq!(translate(slot, sampled, sampled), Some(slot));
        assert_eq!(
            translate(slot, sampled, ns(400.0, -200.0, 899.5, 700.0)),
            Some(ns(650.0, -180.0, 600.0, 640.0))
        );
        assert!(translate(slot, sampled, ns(400.0, -200.0, 890.0, 700.0)).is_none());
    }

    #[test]
    fn fractional_appkit_samples_never_shrink_the_offset_below_a_point() {
        // 宿主给出亚像素 AppKit 采样，窗口服务器只回报整点：差额不是真实位移。
        let sampled = ns(-800.4, 100.6, 900.0, 700.0);
        let slot = ns(-550.0, 120.0, 600.0, 640.0);
        let mut previous = f64::NEG_INFINITY;
        for current_x in [399.5, 400.0, 400.4, 400.6, 401.0, 401.4] {
            let current = ns(current_x, -200.0, 900.0, 700.0);
            let frame = translate_unchecked(slot, sampled, current);
            // 平移量为整点，`slot` 自身的小数部分不会逐帧漂移。
            assert_eq!(frame.origin.y.fract(), slot.origin.y.fract());
            assert_eq!(frame.origin.x.fract(), slot.origin.x.fract());
            // 采样单调前进时窗口位置也单调前进，不会来回跳。
            assert!(frame.origin.x >= previous, "current_x={current_x}");
            previous = frame.origin.x;
        }
    }

    #[test]
    fn unchecked_translation_keeps_following_while_the_host_resizes() {
        let sampled = ns(-800.0, 100.0, 900.0, 700.0);
        let slot = ns(-550.0, 120.0, 600.0, 640.0);
        let resized = ns(400.0, -200.0, 980.0, 700.0);
        assert_eq!(
            translate_unchecked(slot, sampled, resized),
            ns(650.0, -180.0, 600.0, 640.0)
        );
        // 高度变化同样只平移，不缩放，也不回退到旧绝对坐标。
        let taller = ns(400.0, -260.0, 900.0, 760.0);
        assert_eq!(
            translate_unchecked(slot, sampled, taller),
            ns(650.0, -240.0, 600.0, 640.0)
        );
    }
}
