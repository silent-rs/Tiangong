//! Physical client coordinates, not outer (decorated) bounds. The host supplies
//! the slot once; the native loop supplies the live client origin on each tick.
use serde::Deserialize;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(try_from = "WireRect")]
pub(super) struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}
#[derive(Deserialize)]
struct WireRect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}
impl TryFrom<WireRect> for Rect {
    type Error = &'static str;
    fn try_from(v: WireRect) -> Result<Self, Self::Error> {
        if ![v.x, v.y, v.width, v.height]
            .into_iter()
            .all(|n| n.is_finite() && n.abs() <= 100_000.)
            || v.width < 1.
            || v.height < 1.
        {
            return Err("停靠区域无效");
        }
        Ok(Self {
            x: v.x.round() as i32,
            y: v.y.round() as i32,
            width: v.width.round() as i32,
            height: v.height.round() as i32,
        })
    }
}
#[derive(Clone, Copy)]
pub(super) struct Lease {
    pub owner: isize,
    pub pid: u32,
    local: Rect,
    pub until: Instant,
}
impl Lease {
    pub fn new(
        owner: isize,
        pid: u32,
        expected: u32,
        slot: Rect,
        host: Rect,
        now: Instant,
    ) -> Option<Self> {
        let x = slot.x.checked_sub(host.x)?;
        let y = slot.y.checked_sub(host.y)?;
        if owner == 0
            || pid == 0
            || pid != expected
            || x < 0
            || y < 0
            || x.checked_add(slot.width)? > host.width
            || y.checked_add(slot.height)? > host.height
        {
            return None;
        }
        Some(Self {
            owner,
            pid,
            local: Rect { x, y, ..slot },
            until: now + Duration::from_millis(1800),
        })
    }
    pub fn valid(&self, now: Instant) -> bool {
        now < self.until
    }
    pub fn place(&self, host: Rect) -> Option<Rect> {
        let r = self.local;
        let width = r.width.min(host.width.checked_sub(r.x)?);
        let height = r.height.min(host.height.checked_sub(r.y)?);
        if width < 1 || height < 1 {
            return None;
        }
        Some(Rect {
            x: host.x.checked_add(r.x)?,
            y: host.y.checked_add(r.y)?,
            width,
            height,
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn moves_with_live_client_and_clips_while_resizing() {
        let now = Instant::now();
        let host = Rect {
            x: -500,
            y: 5,
            width: 500,
            height: 400,
        };
        let slot = Rect {
            x: -400,
            y: 55,
            width: 400,
            height: 350,
        };
        let l = Lease::new(12, 33, 33, slot, host, now).unwrap();
        assert_eq!((l.owner, l.pid), (12, 33));
        assert_eq!(
            l.place(Rect {
                x: 50,
                y: -150,
                width: 300,
                height: 200
            }),
            Some(Rect {
                x: 150,
                y: -100,
                width: 200,
                height: 150
            })
        );
        assert!(l.place(Rect { width: 100, ..host }).is_none());
        assert!(l.valid(now));
        assert!(!l.valid(now + Duration::from_millis(1800)));
        assert!(Lease::new(1, 33, 34, slot, host, now).is_none());
        assert!(Lease::new(1, 33, 33, Rect { width: 401, ..slot }, host, now).is_none());
    }
    #[test]
    fn rejects_invalid_wire_bounds() {
        for w in [-1., 0., 1e15] {
            assert!(
                serde_json::from_value::<Rect>(
                    serde_json::json!({"x":0,"y":0,"width":w,"height":10})
                )
                .is_err()
            );
        }
    }
}
