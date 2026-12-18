//! Native windows without a cross-process positioning API. Never steal focus on a heartbeat.
use anyhow::{Result, ensure};
use serde::Deserialize;
use tao::window::{Window, WindowId};

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(super) enum Anchor {
    Hidden,
    Unavailable,
}
#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Presentation {
    Window,
    Docked,
}
#[derive(PartialEq, Eq)]
pub(super) enum Mode {
    Floating,
    Hidden,
}
use super::visibility::{LayoutOrigin, Visibility};
pub(super) trait DockContent {
    fn layout(&mut self, window: &Window);
}
pub(super) struct DockWindow<T> {
    // Drop WebViews before their parent window.
    pub content: T,
    window: Window,
    state: Visibility,
}
impl<T: DockContent> DockWindow<T> {
    pub fn new(window: Window, content: T) -> Self {
        Self {
            content,
            window,
            state: Visibility::default(),
        }
    }
    pub fn id(&self) -> WindowId {
        self.window.id()
    }
    pub fn layout(&mut self) {
        self.content.layout(&self.window)
    }
    pub fn mode(&self) -> Mode {
        if self.state.visible {
            Mode::Floating
        } else {
            Mode::Hidden
        }
    }
    pub fn follows_host(&self) -> bool {
        false
    }
    pub fn accepts(&self, next: &LayoutOrigin) -> bool {
        self.state.accepts(next)
    }
    pub fn occupies(&self, next: &LayoutOrigin) -> bool {
        self.state.occupies(next)
    }
    pub fn sync_anchor(&mut self, origin: LayoutOrigin, anchor: Anchor, pid: u32) -> Result<()> {
        if self.accepts(&origin) {
            self.update_anchor(anchor, pid)?;
            self.state.origin = origin;
        }
        Ok(())
    }
    pub fn update_anchor(&mut self, anchor: Anchor, _pid: u32) -> Result<()> {
        let was = self.state.visible;
        self.state.anchor(matches!(anchor, Anchor::Unavailable));
        if was != self.state.visible {
            self.window.set_visible(self.state.visible);
            if self.state.visible {
                self.layout();
            }
        }
        Ok(())
    }
    pub fn hide_window(&mut self) {
        self.state.close();
        self.window.set_visible(false);
    }
    pub fn set_presentation(&mut self, mode: Presentation, _pid: u32) -> Result<()> {
        ensure!(
            matches!(mode, Presentation::Window),
            "此平台使用独立浏览器窗口，不支持停靠"
        );
        self.state.detached = true;
        self.state.visible = true;
        self.window.set_visible(true);
        self.window.set_minimized(false);
        self.layout();
        self.window.set_focus();
        Ok(())
    }
}
