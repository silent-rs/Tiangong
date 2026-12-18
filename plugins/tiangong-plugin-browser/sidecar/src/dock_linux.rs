//! X11 only. WM_TRANSIENT_FOR keeps stacking local to the host; no global above hint.
use super::{Lease, Rect};
use gdkx11::{X11Display, X11Window};
use gtk::prelude::*;
use std::{ffi::c_ulong, sync::OnceLock};
use tao::{platform::unix::WindowExtUnix, window::Window};
use x11_dl::xlib::{self, Xlib};

// Use GTK's connection and trap BadWindow when a Pop disappears between requests.
fn with_x11<T>(
    window: &Window,
    op: impl FnOnce(&Xlib, *mut xlib::Display, c_ulong) -> Option<T>,
) -> Option<T> {
    static XLIB: OnceLock<Option<Xlib>> = OnceLock::new();
    let api = XLIB.get_or_init(|| Xlib::open().ok()).as_ref()?;
    let widget = window.gtk_window();
    if !widget.is_realized() {
        widget.realize();
    }
    let native = widget.window()?.downcast::<X11Window>().ok()?;
    let display = native
        .upcast_ref::<gtk::gdk::Window>()
        .display()
        .downcast::<X11Display>()
        .ok()?;
    // SAFETY: GDK owns the X11 display throughout this UI-thread call.
    let d = unsafe { gdkx11::ffi::gdk_x11_display_get_xdisplay(display.as_ptr()).cast() };
    display.error_trap_push();
    let result = op(api, d, native.xid());
    if display.error_trap_pop() != 0 {
        None
    } else {
        result
    }
}
pub(super) fn sample(window: &Window, l: Lease) -> Option<Rect> {
    with_x11(window, |api, d, child| {
        let owner = l.owner as c_ulong;
        if owner == child {
            return None;
        }
        // SAFETY: all output slots are local. A format-32 CARDINAL is returned by
        // Xlib as an unsigned long, and XFree releases even a mismatched property.
        unsafe {
            let atom = (api.XInternAtom)(d, c"_NET_WM_PID".as_ptr(), 1);
            if atom == 0 {
                return None;
            }
            let (mut ty, mut format, mut count, mut rest, mut data) =
                (0, 0, 0, 0, std::ptr::null_mut());
            let status = (api.XGetWindowProperty)(
                d,
                owner,
                atom,
                0,
                1,
                0,
                xlib::XA_CARDINAL,
                &mut ty,
                &mut format,
                &mut count,
                &mut rest,
                &mut data,
            );
            if data.is_null() {
                return None;
            }
            let matches = status == 0
                && ty == xlib::XA_CARDINAL
                && format == 32
                && count == 1
                && rest == 0
                && *data.cast::<c_ulong>() == l.pid as c_ulong;
            (api.XFree)(data.cast());
            if !matches {
                return None;
            }
            let mut attr = std::mem::MaybeUninit::uninit();
            if (api.XGetWindowAttributes)(d, owner, attr.as_mut_ptr()) == 0 {
                return None;
            }
            let attr = attr.assume_init();
            if attr.map_state != xlib::IsViewable {
                return None;
            }
            let (mut x, mut y, mut sub) = (0, 0, 0);
            if (api.XTranslateCoordinates)(d, owner, attr.root, 0, 0, &mut x, &mut y, &mut sub) == 0
            {
                return None;
            }
            l.place(Rect {
                x,
                y,
                width: attr.width,
                height: attr.height,
            })
        }
    })
}
pub(super) fn attach(window: &Window, owner: isize) -> bool {
    let gtk = window.gtk_window();
    let ok = with_x11(window, |api, d, child| {
        // SAFETY: change only our own window hint, using a validated host XID.
        unsafe {
            (api.XSetTransientForHint)(d, child, owner as c_ulong);
        }
        Some(())
    })
    .is_some();
    if ok {
        gtk.set_focus_on_map(false);
        gtk.set_skip_taskbar_hint(true);
        gtk.set_decorated(false);
    }
    ok
}
pub(super) fn position(window: &Window, r: Rect) -> bool {
    let gtk = window.gtk_window();
    let scale = window.scale_factor();
    let logical = |n: i32| (f64::from(n) / scale).round() as i32;
    gtk.move_(logical(r.x), logical(r.y));
    gtk.resize(logical(r.width).max(1), logical(r.height).max(1));
    true
}
pub(super) fn detach(window: &Window) {
    let _ = with_x11(window, |api, d, child| {
        // SAFETY: remove only the hint on our own window.
        unsafe {
            (api.XDeleteProperty)(d, child, xlib::XA_WM_TRANSIENT_FOR);
        }
        Some(())
    });
    let gtk = window.gtk_window();
    gtk.set_focus_on_map(true);
    gtk.set_skip_taskbar_hint(false);
    gtk.set_decorated(true);
}
