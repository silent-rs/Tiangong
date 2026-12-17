//! Source-only preview; not the executable named in the plugin manifest.
fn main() -> anyhow::Result<()> {
    #[cfg(target_os = "macos")]
    return tiangong_plugin_browser_sidecar::run_preview();
    #[cfg(not(target_os = "macos"))]
    anyhow::bail!("浏览器源码预览仅支持 macOS")
}
