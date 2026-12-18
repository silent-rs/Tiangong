use serde::Deserialize;
#[derive(Default, Deserialize)]
pub(super) struct LayoutOrigin {
    #[serde(default)]
    pub(super) layout_owner: String,
    #[serde(default)]
    layout_seq: u64,
}
#[derive(Default)]
pub(super) struct Visibility {
    pub(super) origin: LayoutOrigin,
    pub(super) active: bool,
    pub(super) detached: bool,
    pub(super) visible: bool,
}
impl Visibility {
    pub(super) fn occupies(&self, next: &LayoutOrigin) -> bool {
        self.active && next.layout_owner == self.origin.layout_owner
    }
    pub(super) fn accepts(&self, next: &LayoutOrigin) -> bool {
        next.layout_seq > self.origin.layout_seq
            || (next.layout_seq == 0 && self.origin.layout_seq == 0)
    }
    pub(super) fn anchor(&mut self, active: bool) {
        if !self.detached && active != self.active {
            self.visible = active;
        }
        self.active = active;
    }
    pub(super) fn close(&mut self) {
        self.visible = false;
        self.detached = false;
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn close_survives_renewal_and_reactivation_restores() {
        let mut s = Visibility::default();
        s.anchor(true);
        assert!(s.occupies(&LayoutOrigin::default()));
        assert!(s.visible);
        s.close();
        s.anchor(true);
        assert!(!s.visible);
        s.anchor(false);
        s.anchor(true);
        assert!(s.visible);
    }
    #[test]
    fn detached_survives_switch_and_rejects_stale_layout() {
        let mut s = Visibility {
            visible: true,
            detached: true,
            active: true,
            ..Default::default()
        };
        s.origin.layout_seq = 5;
        s.anchor(false);
        assert!(s.visible);
        assert!(!s.accepts(&LayoutOrigin {
            layout_seq: 4,
            ..Default::default()
        }));
    }
}
