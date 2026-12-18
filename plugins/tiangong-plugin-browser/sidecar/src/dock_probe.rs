//! Manual desktop probe. Read back the OS client rectangle, not the cached placement.
use super::*;
use std::cell::Cell;
use tao::dpi::{PhysicalPosition, PhysicalSize};

#[derive(Clone, Copy, Default, Debug, PartialEq)]
enum Step {
    #[default]
    Initial,
    Moving(i32, i32),
    Resizing,
    Detached,
    Restored,
    Revoked,
}
#[derive(Default)]
pub(super) struct Probe {
    step: Cell<Step>,
    ticks: Cell<u32>,
}
impl Probe {
    pub(super) fn start(proxy: EventLoopProxy<Message>) -> Result<Self> {
        thread::Builder::new()
            .name("dock-probe".into())
            .spawn(move || {
                for _ in 0..200 {
                    thread::sleep(Duration::from_millis(100));
                    if proxy.send_event(Message::Probe).is_err() {
                        return;
                    }
                }
                eprintln!("原生停靠验证超时");
                let _ = proxy.send_event(Message::Stop(1));
            })?;
        Ok(Self::default())
    }
    pub(super) fn tick(&self, host: &Window, tab: &mut Tab, pid: u32) -> Result<bool> {
        let p = host.inner_position()?;
        let size = host.inner_size();
        let child = tab.preview_window();
        let at = child.inner_position()?;
        let actual = child.inner_size();
        let aligned = tab.mode() == Mode::Tracked
            && child.is_visible()
            && (at.x - p.x - 8).abs() <= 2
            && (at.y - p.y - 8).abs() <= 2
            && (actual.width as i32 - size.width as i32 + 16).abs() <= 2
            && (actual.height as i32 - size.height as i32 + 16).abs() <= 2;
        let step = self.step.get();
        let ticks = self.ticks.get();
        if ticks.is_multiple_of(20) {
            eprintln!(
                "dock-test step={step:?} host={p:?}/{size:?} child={at:?}/{actual:?} visible={} tracked={} loaded={} aligned={aligned}",
                child.is_visible(),
                tab.mode() == Mode::Tracked,
                tab.content.loaded
            );
        }
        match step {
            Step::Initial if aligned && tab.content.loaded => {
                host.set_outer_position(PhysicalPosition::new(
                    if p.x > 150 { 50 } else { 220 },
                    85,
                ));
                self.step.set(Step::Moving(p.x, p.y));
            }
            Step::Moving(x, y) if aligned && (p.x, p.y) != (x, y) => {
                host.set_inner_size(PhysicalSize::new(720u32, 510u32));
                self.step.set(Step::Resizing);
            }
            Step::Resizing if aligned && size.width == 720 && size.height == 510 => {
                tab.set_presentation(Presentation::Window, pid)?;
                self.step.set(Step::Detached);
            }
            Step::Detached if tab.mode() == Mode::Floating && child.is_visible() => {
                tab.set_presentation(Presentation::Docked, pid)?;
                self.step.set(Step::Restored);
            }
            Step::Restored if aligned => {
                tab.update_anchor(Anchor::Hidden, pid)?;
                self.step.set(Step::Revoked);
            }
            Step::Revoked if tab.mode() == Mode::Hidden && !child.is_visible() => {
                println!("停靠、移动、缩放、弹出、重新停靠、隐藏通过");
                return Ok(true);
            }
            _ => {}
        }
        self.ticks.set(if self.step.get() == step {
            ticks + 1
        } else {
            0
        });
        Ok(false)
    }
    pub(super) fn pause_renewal(&self) -> bool {
        // Moving must work from the live native frame, not repeated host samples.
        matches!(self.step.get(), Step::Moving(..) | Step::Revoked)
    }
}
