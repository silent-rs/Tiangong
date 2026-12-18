//! Plugin-owned browser executable, managed by the desktop sidecar runtime.
fn main() -> anyhow::Result<()> {
    tiangong_plugin_browser_sidecar::run()
}
