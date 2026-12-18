//! Shared browser engine for the production sidecar and the source-only preview.
mod desktop;
mod protocol;

pub use desktop::run;
#[cfg(feature = "dev-preview")]
pub use desktop::run_preview;
