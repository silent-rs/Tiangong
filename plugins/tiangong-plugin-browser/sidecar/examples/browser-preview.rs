//! Source-only preview; not the executable named in the plugin manifest.
fn main() -> anyhow::Result<()> {
    tiangong_plugin_browser_sidecar::run_preview()
}
