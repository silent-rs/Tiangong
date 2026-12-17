//! Shared browser engine for the production sidecar and the source-only preview.
#[cfg(target_os = "macos")]
mod desktop;
#[cfg(any(target_os = "macos", test))]
mod protocol;

#[cfg(target_os = "macos")]
pub use desktop::run;
#[cfg(all(target_os = "macos", feature = "dev-preview"))]
pub use desktop::run_preview;
