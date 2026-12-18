//! Plugin-owned browser executable, managed by the desktop sidecar runtime.
fn main() -> anyhow::Result<()> {
    #[cfg(target_os = "macos")]
    return tiangong_plugin_browser_sidecar::run();
    #[cfg(not(target_os = "macos"))]
    anyhow::bail!("当前平台不支持此浏览器插件窗体")
}
