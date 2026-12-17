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
pub(super) fn immediately_above(browser: isize, host: isize) -> bool {
    let (Ok(browser), Ok(host)) = (u32::try_from(browser), u32::try_from(host)) else {
        return false;
    };
    if browser == 0 || host == 0 || browser == host {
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
        browser,
        host,
    )
}

fn ends_with_pair(
    len: isize,
    id_at: impl Fn(isize) -> Option<u32>,
    browser: u32,
    host: u32,
) -> bool {
    // CFArray::get requires a non-negative index.
    len >= 2 && id_at(len - 2) == Some(browser) && id_at(len - 1) == Some(host)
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
    let x = slot.origin.x + current.origin.x - sampled.origin.x;
    let y = slot.origin.y + current.origin.y - sampled.origin.y;
    Some(NSRect::new(NSPoint::new(x, y), slot.size))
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
    fn background_window_order_must_place_the_browser_directly_above_the_host() {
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
}
