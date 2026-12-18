//! Local AppKit key equivalents reach both WKWebViews without exposing page IPC.
use super::Message;
use block2::RcBlock;
use objc2::{rc::Retained, runtime::AnyObject};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventModifierFlags as Flags};
use std::ptr::NonNull;
use tao::event_loop::EventLoopProxy;

fn zoom_action(key: &str, flags: Flags) -> Option<&'static str> {
    if !flags.intersects(Flags::Command | Flags::Control) || flags.contains(Flags::Option) {
        return None;
    }
    match key {
        "=" | "+" => Some("zoomIn"),
        "-" => Some("zoomOut"),
        "0" => Some("zoomReset"),
        _ => None,
    }
}

pub(super) struct Monitor(Retained<AnyObject>);
impl Monitor {
    pub fn install(proxy: EventLoopProxy<Message>) -> Option<Self> {
        let handler = RcBlock::new(move |ptr: NonNull<NSEvent>| {
            // SAFETY: AppKit supplies a live event for the duration of this callback.
            let event = unsafe { ptr.as_ref() };
            let flags = event.modifierFlags();
            if flags.intersects(Flags::Command | Flags::Control)
                && let Some(key) = event.charactersIgnoringModifiers()
                && let Some(action) = zoom_action(&key.to_string(), flags)
                && proxy.send_event(Message::Zoom(action)).is_ok()
            {
                return std::ptr::null_mut();
            }
            ptr.as_ptr()
        });
        // SAFETY: pass back the original event or null only. AppKit copies the block.
        unsafe {
            NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &handler)
        }
        .map(Self)
    }
}
impl Drop for Monitor {
    fn drop(&mut self) {
        // SAFETY: this retained token was returned by addLocalMonitor above.
        unsafe { NSEvent::removeMonitor(&self.0) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_zoom_equivalents_are_consumed() {
        assert_eq!(zoom_action("=", Flags::Command), Some("zoomIn"));
        assert_eq!(zoom_action("-", Flags::Control), Some("zoomOut"));
        assert_eq!(zoom_action("0", Flags::Command), Some("zoomReset"));
        assert_eq!(zoom_action("0", Flags::empty()), None);
        assert_eq!(zoom_action("+", Flags::Command | Flags::Option), None);
        assert_eq!(zoom_action("c", Flags::Command), None);
    }
}
