//! A top-level sidecar window follows the leased host client area without reparenting WebViews.
use super::{
    placement::{Lease, Rect},
    visibility::{LayoutOrigin, Visibility},
};
use anyhow::{Context, Result};
use serde::Deserialize;
use std::time::{Duration, Instant};
use tao::window::{Window, WindowId};
#[cfg(windows)]
#[path = "dock_windows.rs"]
mod native;
#[cfg(target_os = "linux")]
#[path = "dock_linux.rs"]
mod native;

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(super) enum Anchor {
    Hidden,
    Unavailable,
    Tracked {
        window_number: isize,
        host_pid: u32,
        rect: Rect,
        host_frame: Rect,
    },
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
    Tracked,
}
pub(super) trait DockContent {
    fn layout(&mut self, window: &Window);
}
pub(super) struct DockWindow<T> {
    pub content: T,
    window: Window,
    state: Visibility,
    lease: Option<Lease>,
    owner: Option<isize>,
    applied: Option<Rect>,
    next: Instant,
}
impl<T: DockContent> DockWindow<T> {
    pub fn new(window: Window, content: T) -> Self {
        Self {
            content,
            window,
            state: Visibility::default(),
            lease: None,
            owner: None,
            applied: None,
            next: Instant::now(),
        }
    }
    #[cfg(feature = "dev-preview")]
    pub fn preview_window(&self) -> &Window {
        &self.window
    }
    pub fn id(&self) -> WindowId {
        self.window.id()
    }
    pub fn layout(&mut self) {
        self.content.layout(&self.window)
    }
    pub fn mode(&self) -> Mode {
        if !self.state.visible {
            Mode::Hidden
        } else if self.applied.is_some() {
            Mode::Tracked
        } else {
            Mode::Floating
        }
    }
    pub fn follows_host(&self) -> bool {
        self.lease.is_some() && !self.state.detached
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
    fn release(&mut self) {
        if self.owner.take().is_some() {
            native::detach(&self.window);
        }
        self.applied = None;
    }
    fn hide(&mut self) {
        if self.state.visible {
            self.window.set_visible(false);
            self.state.visible = false;
        }
        self.applied = None;
    }
    pub fn hide_window(&mut self) {
        self.hide();
        self.release();
        self.state.close();
        // Do not let a heartbeat immediately reopen a manually closed native window.
        self.state.detached = self.lease.is_some();
    }
    fn place(&mut self, owner: isize, r: Rect) -> bool {
        if self.owner != Some(owner) {
            self.hide();
            self.release();
            if !native::attach(&self.window, owner) {
                return false;
            }
            self.owner = Some(owner);
        }
        if self.applied != Some(r) {
            if !native::position(&self.window, r) {
                return false;
            }
            self.applied = Some(r);
        }
        if !self.state.visible {
            self.window.set_visible(true);
            self.state.visible = true;
            self.layout();
        }
        true
    }
    fn refresh(&mut self, now: Instant, lease: Lease) {
        if !lease.valid(now) {
            self.hide();
            self.release();
            self.lease = None;
            self.state.active = false;
            return;
        }
        let shown =
            native::sample(&self.window, lease).is_some_and(|rect| self.place(lease.owner, rect));
        if !shown {
            self.hide();
            self.release();
        }
        self.next = now + Duration::from_millis(if shown { 16 } else { 100 });
    }
    pub fn tick(&mut self, now: Instant) -> Option<Instant> {
        let lease = self.lease?;
        if self.state.detached || !self.state.active {
            return None;
        }
        if now >= self.next || !lease.valid(now) {
            self.refresh(now, lease);
        }
        self.lease.map(|l| self.next.min(l.until))
    }
    pub fn update_anchor(&mut self, anchor: Anchor, pid: u32) -> Result<()> {
        let now = Instant::now();
        match anchor {
            Anchor::Tracked {
                window_number,
                host_pid,
                rect,
                host_frame,
            } => {
                let lease = Lease::new(window_number, host_pid, pid, rect, host_frame, now)
                    .context("无效的宿主停靠锚点")?;
                self.lease = Some(lease);
                self.state.active = true;
                if !self.state.detached {
                    self.refresh(now, lease);
                }
            }
            Anchor::Hidden | Anchor::Unavailable => {
                if self.lease.take().is_some() && !self.state.detached {
                    self.hide();
                    self.release();
                    self.state.active = false;
                }
                let was = self.state.visible;
                self.state.anchor(matches!(anchor, Anchor::Unavailable));
                if was != self.state.visible {
                    self.window.set_visible(self.state.visible);
                    if self.state.visible {
                        self.layout();
                    }
                }
            }
        }
        Ok(())
    }
    pub fn set_presentation(&mut self, mode: Presentation, _pid: u32) -> Result<()> {
        match mode {
            Presentation::Window => {
                if self.owner.is_some() {
                    self.hide();
                    self.release();
                }
                self.state.detached = true;
                self.state.visible = true;
                self.window.set_visible(true);
                self.window.set_minimized(false);
                self.layout();
                self.window.set_focus();
            }
            Presentation::Docked => {
                let now = Instant::now();
                let lease = self
                    .lease
                    .filter(|l| l.valid(now))
                    .context("当前没有可用的宿主停靠区域")?;
                let rect = native::sample(&self.window, lease).context("宿主已隐藏或不可停靠")?;
                if !self.place(lease.owner, rect) {
                    self.release();
                    self.window.set_visible(true);
                    self.state.visible = true;
                    anyhow::bail!("无法建立窗口跟随");
                }
                self.state.detached = false;
                self.next = now;
            }
        }
        Ok(())
    }
}
