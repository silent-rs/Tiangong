use super::{Lease, Rect};
use tao::{platform::windows::WindowExtWindows, window::Window};
use windows_sys::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::Gdi::ClientToScreen,
    UI::WindowsAndMessaging::*,
};

pub(super) fn sample(child: &Window, l: Lease) -> Option<Rect> {
    let hwnd = l.owner as HWND;
    if child.hwnd() == l.owner {
        return None;
    }
    let mut pid = 0;
    let mut rect = RECT::default();
    let mut origin = POINT::default();
    // SAFETY: User32 validates opaque handles. Output pointers are stack locals.
    unsafe {
        if GetWindowThreadProcessId(hwnd, &mut pid) == 0
            || pid != l.pid
            || GetAncestor(hwnd, GA_ROOT) != hwnd
            || IsWindowVisible(hwnd) == 0
            || IsIconic(hwnd) != 0
            || GetClientRect(hwnd, &mut rect) == 0
            || ClientToScreen(hwnd, &mut origin) == 0
        {
            return None;
        }
    }
    l.place(Rect {
        x: origin.x,
        y: origin.y,
        width: rect.right,
        height: rect.bottom,
    })
}

pub(super) fn attach(window: &Window, owner: isize) -> bool {
    let hwnd = window.hwnd() as HWND;
    // SAFETY: change only our own top-level window's owner, never the parent
    // of a WebView. No global topmost flag or foreground activation.
    unsafe {
        SetWindowLongPtrW(hwnd, GWLP_HWNDPARENT, owner);
        if GetWindow(hwnd, GW_OWNER) as isize != owner {
            return false;
        }
    }
    window.set_resizable(false);
    window.set_decorations(false);
    let _ = window.set_skip_taskbar(true);
    true
}
pub(super) fn position(window: &Window, r: Rect) -> bool {
    // SAFETY: this handle belongs to the live Tao window on its UI thread.
    unsafe {
        SetWindowPos(
            window.hwnd() as HWND,
            std::ptr::null_mut(),
            r.x,
            r.y,
            r.width,
            r.height,
            SWP_NOACTIVATE | SWP_NOZORDER | SWP_NOOWNERZORDER,
        ) != 0
    }
}
pub(super) fn detach(window: &Window) {
    // SAFETY: clear only our own owner link.
    unsafe {
        SetWindowLongPtrW(window.hwnd() as HWND, GWLP_HWNDPARENT, 0);
    }
    window.set_decorations(true);
    window.set_resizable(true);
    let _ = window.set_skip_taskbar(false);
}
