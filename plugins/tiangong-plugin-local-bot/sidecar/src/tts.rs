//! Only the in-process 4-bit VoxCPM2 synthesizer is supported.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
mod native;
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub use native::Voice;
#[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
pub struct Voice;
#[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
impl Voice {
    pub fn load(_: &std::path::Path) -> anyhow::Result<Self> {
        anyhow::bail!("当前平台不支持 VoxCPM2 4bit")
    }
    pub fn feed(
        &mut self,
        _: &str,
        _: &std::sync::atomic::AtomicBool,
        _: impl FnMut(&[f32]) -> bool,
    ) -> anyhow::Result<()> {
        anyhow::bail!("当前平台不支持 VoxCPM2 4bit")
    }
}
