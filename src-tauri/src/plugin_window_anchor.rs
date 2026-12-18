//! Converts a plugin's Tab rectangle to a desktop window anchor. Never renders plugin content.
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct TabRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
struct AnchorRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Serialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum Anchor {
    Hidden,
    Unavailable,
    Tracked {
        window_number: isize,
        host_pid: u32,
        rect: AnchorRect,
        host_frame: AnchorRect,
    },
}

fn clip(rect: TabRect, width: f64, height: f64) -> Option<AnchorRect> {
    if ![rect.x, rect.y, rect.width, rect.height, width, height]
        .into_iter()
        .all(f64::is_finite)
        || rect.width <= 0.0
        || rect.height <= 0.0
    {
        return None;
    }
    let left = rect.x.max(0.0);
    let top = rect.y.max(0.0);
    let right = (rect.x + rect.width).min(width);
    let bottom = (rect.y + rect.height).min(height);
    (right - left >= 1.0 && bottom - top >= 1.0).then_some(AnchorRect {
        x: left,
        y: top,
        width: right - left,
        height: bottom - top,
    })
}

pub fn sample(app: &tauri::AppHandle, payload: &str) -> anyhow::Result<String> {
    let rect: Option<TabRect> = serde_json::from_str(payload)?;
    let Some(rect) = rect else {
        return Ok(serde_json::to_string(&Anchor::Hidden)?);
    };
    // Validate even on platforms without a tracking implementation.
    if clip(TabRect { ..rect }, 1e5, 1e5).is_none() {
        return Ok(serde_json::to_string(&Anchor::Hidden)?);
    }
    #[cfg(target_os = "macos")]
    let anchor = macos_sample(app, rect)?;
    #[cfg(not(target_os = "macos"))]
    let anchor = desktop_sample(app, rect)?;
    Ok(serde_json::to_string(&anchor)?)
}

// Win32 and X11 use physical pixels, top-left origin. Send both rectangles so
// the sidecar can follow moves without waiting for another WebView heartbeat.
#[cfg(any(not(target_os = "macos"), test))]
fn physical_slot(rect: TabRect, host: AnchorRect, scale: f64) -> Option<AnchorRect> {
    if !scale.is_finite() || scale <= 0. {
        return None;
    }
    let local = clip(rect, host.width / scale, host.height / scale)?;
    let x = (local.x * scale).round();
    let y = (local.y * scale).round();
    let width = ((local.x + local.width) * scale).round() - x;
    let height = ((local.y + local.height) * scale).round() - y;
    (width >= 1. && height >= 1.).then_some(AnchorRect {
        x: host.x + x,
        y: host.y + y,
        width,
        height,
    })
}

#[cfg(any(not(target_os = "macos"), test))]
fn desktop_sample(app: &tauri::AppHandle, rect: TabRect) -> anyhow::Result<Anchor> {
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use tauri::Manager;
    let Some(window) =
        crate::plugin_popout::layout_window().and_then(|label| app.get_window(&label))
    else {
        return Ok(Anchor::Hidden);
    };
    if window.is_minimized()? || !window.is_visible()? {
        return Ok(Anchor::Hidden);
    }
    let window_number = match window.window_handle().map(|h| h.as_raw()) {
        Ok(RawWindowHandle::Win32(h)) => h.hwnd.get(),
        Ok(RawWindowHandle::Xlib(h)) => h.window as isize,
        // Wayland does not grant cross-client global positioning.
        _ => return Ok(Anchor::Unavailable),
    };
    if window_number == 0 {
        return Ok(Anchor::Hidden);
    }
    let pos = window.inner_position()?;
    let size = window.inner_size()?;
    let host_frame = AnchorRect {
        x: pos.x.into(),
        y: pos.y.into(),
        width: size.width.into(),
        height: size.height.into(),
    };
    let Some(rect) = physical_slot(rect, host_frame, window.scale_factor()?) else {
        return Ok(Anchor::Hidden);
    };
    Ok(Anchor::Tracked {
        window_number,
        host_pid: std::process::id(),
        rect,
        host_frame,
    })
}

#[cfg(target_os = "macos")]
fn macos_sample(app: &tauri::AppHandle, rect: TabRect) -> anyhow::Result<Anchor> {
    use objc2_app_kit::{NSView, NSWindow, NSWindowStyleMask};
    use objc2_foundation::{NSPoint, NSRect, NSSize};
    use tauri::Manager;
    let Some(view) =
        crate::plugin_popout::layout_window().and_then(|label| app.get_webview(&label))
    else {
        // A closing Pop must not fall back to the main window or a floating panel.
        return Ok(Anchor::Hidden);
    };
    let (send, receive) = std::sync::mpsc::sync_channel(1);
    view.with_webview(move |native| {
        let sample = || {
            // These pointers are retained by Tauri for the duration of this main-thread closure.
            let Some(window) = (unsafe { native.ns_window().cast::<NSWindow>().as_ref() }) else {
                return Anchor::Unavailable;
            };
            let Some(view) = (unsafe { native.inner().cast::<NSView>().as_ref() }) else {
                return Anchor::Unavailable;
            };
            if !window.isVisible()
                || window.isMiniaturized()
                || !window.isOnActiveSpace()
                || window.attachedSheet().is_some()
            {
                return Anchor::Hidden;
            }
            if window.styleMask().contains(NSWindowStyleMask::FullScreen) {
                return Anchor::Unavailable;
            }
            let bounds = view.bounds();
            let Some(rect) = clip(rect, bounds.size.width, bounds.size.height) else {
                return Anchor::Hidden;
            };
            let y = if view.isFlipped() {
                rect.y
            } else {
                bounds.size.height - rect.y - rect.height
            };
            let local = NSRect::new(
                NSPoint::new(bounds.origin.x + rect.x, bounds.origin.y + y),
                NSSize::new(rect.width, rect.height),
            );
            let screen = window.convertRectToScreen(view.convertRect_toView(local, None));
            let window_number = window.windowNumber();
            if window_number <= 0 {
                return Anchor::Unavailable;
            }
            let host_frame = window.frame();
            Anchor::Tracked {
                window_number,
                host_pid: std::process::id(),
                rect: AnchorRect {
                    x: screen.origin.x,
                    y: screen.origin.y,
                    width: screen.size.width,
                    height: screen.size.height,
                },
                host_frame: AnchorRect {
                    x: host_frame.origin.x,
                    y: host_frame.origin.y,
                    width: host_frame.size.width,
                    height: host_frame.size.height,
                },
            }
        };
        let _ = send.send(sample());
    })?;
    Ok(receive.recv_timeout(std::time::Duration::from_millis(300))?)
}

/// Install once for the desktop process. AppKit posts during live tracking too,
/// without waiting for the webview or Tauri's next event batch.
#[cfg(target_os = "macos")]
pub fn install_window_hints() {
    use objc2_app_kit::*;
    use objc2_foundation::{NSNotification, NSNotificationCenter};
    use std::ptr::NonNull;
    use tiangong_plugin_runtime::protocol::dock_notification;

    unsafe extern "C" {
        fn notify_post(name: *const std::ffi::c_char) -> u32;
    }
    let center = NSNotificationCenter::defaultCenter();
    // SAFETY: AppKit exports immutable notification names for the process lifetime.
    let events = unsafe {
        [
            (NSWindowDidBecomeKeyNotification, true),
            (NSWindowDidChangeOcclusionStateNotification, true),
            (NSWindowDidMiniaturizeNotification, true),
            (NSWindowDidDeminiaturizeNotification, true),
            (NSWindowWillCloseNotification, true),
            (NSWindowDidMoveNotification, false),
            (NSWindowDidResizeNotification, false),
        ]
    };
    for (name, stack) in events {
        let handler = block2::RcBlock::new(move |ptr: NonNull<NSNotification>| {
            if objc2::MainThreadMarker::new().is_none() {
                return;
            }
            // SAFETY: the notification is live throughout this synchronous callback.
            let Some(object) = (unsafe { ptr.as_ref() }).object() else {
                return;
            };
            let Some(window) = object.downcast_ref::<NSWindow>() else {
                return;
            };
            let number = window.windowNumber();
            if number > 0 {
                let key = dock_notification(std::process::id(), number, stack);
                // SAFETY: notify_post borrows this NUL-terminated name only for the call.
                // Hints are best effort; the consumer always retains its polling fallback.
                unsafe { notify_post(key.as_ptr()) };
            }
        });
        // SAFETY: the center retains these process-lifetime observers. Each block
        // captures only a boolean, not the application or any particular window.
        unsafe {
            let _observer =
                center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &handler);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn physical_slot_clips_at_fractional_dpi_on_negative_monitor() {
        let _sample: fn(&tauri::AppHandle, TabRect) -> anyhow::Result<Anchor> = desktop_sample;
        let host = AnchorRect {
            x: -1600.,
            y: -50.,
            width: 1500.,
            height: 900.,
        };
        let tab = || TabRect {
            x: 100.5,
            y: 20.,
            width: 1000.,
            height: 200.,
        };
        assert_eq!(
            physical_slot(tab(), host, 1.5),
            Some(AnchorRect {
                x: -1449.,
                y: -20.,
                width: 1349.,
                height: 300.
            })
        );
        assert!(physical_slot(tab(), host, 0.).is_none());
    }
    #[test]
    fn clips_to_viewport_and_rejects_hidden_or_invalid_geometry() {
        assert_eq!(
            clip(
                TabRect {
                    x: -20.0,
                    y: 80.0,
                    width: 80.0,
                    height: 40.0
                },
                100.0,
                100.0
            ),
            Some(AnchorRect {
                x: 0.0,
                y: 80.0,
                width: 60.0,
                height: 20.0
            })
        );
        for x in [100.0, f64::INFINITY, f64::NAN] {
            assert!(clip(
                TabRect {
                    x,
                    y: 0.0,
                    width: 20.0,
                    height: 20.0
                },
                100.0,
                100.0
            )
            .is_none());
        }
    }
}
