//! Host-owned desktop windows for extension.tab instances. No plugin bridge operation.
use std::{collections::HashMap, sync::Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Webview, WebviewUrl, WebviewWindowBuilder, Window};
use tiangong_plugin_runtime::SandboxKind;

const PREFIX: &str = "plugin-popout-";
const RETURNED: &str = "plugin_popout_returned";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct PopoutKey {
    pub plugin_id: String,
    pub contribution_id: String,
    pub session_id: String,
    pub instance_id: String,
}

impl PopoutKey {
    fn valid(&self) -> bool {
        [
            &self.plugin_id,
            &self.contribution_id,
            &self.session_id,
            &self.instance_id,
        ]
        .into_iter()
        .all(|value| {
            !value.trim().is_empty() && value.len() <= 256 && !value.chars().any(char::is_control)
        })
    }
}

#[derive(Clone, Serialize)]
pub struct PopoutContext {
    key: PopoutKey,
    sandbox: SandboxKind,
    title: String,
    workspace: Option<String>,
}

#[derive(Clone)]
struct Entry {
    context: PopoutContext,
    returning: bool,
    subscriptions: HashMap<String, usize>,
}

#[derive(Default)]
pub struct PluginPopouts(Mutex<HashMap<String, Entry>>);

fn entries(app: &AppHandle) -> Result<tauri::State<'_, PluginPopouts>, String> {
    app.try_state()
        .ok_or_else(|| "插件窗口管理器未初始化".to_owned())
}

fn require_main(webview: &Webview) -> Result<(), String> {
    if webview.label() == "main" && webview.window().label() == "main" {
        Ok(())
    } else {
        Err("只能从主窗口执行该操作".into())
    }
}

#[tauri::command]
pub async fn plugin_popout_open(
    webview: Webview,
    app: AppHandle,
    key: PopoutKey,
    workspace: Option<String>,
) -> Result<String, String> {
    require_main(&webview)?;
    if !key.valid() {
        return Err("插件实例标识无效".into());
    }
    let contribution = tiangong_plugin_runtime::registry::list_extension_apps()
        .into_iter()
        .find(|entry| {
            entry.plugin_id == key.plugin_id && entry.contribution_id == key.contribution_id
        })
        .ok_or("插件 App 未启用或不存在")?;
    let source = webview.url().map_err(|err| err.to_string())?;
    let allowed = source
        .join("/plugin-popout.html")
        .map_err(|err| err.to_string())?;
    let state = entries(&app)?;
    let label = {
        let mut windows = state.0.lock().map_err(|err| err.to_string())?;
        if let Some((label, entry)) = windows.iter().find(|(_, entry)| entry.context.key == key) {
            if entry.returning {
                return Err("插件窗口正在收回".into());
            }
            let label = label.clone();
            drop(windows);
            let window = app.get_window(&label).ok_or("插件窗口正在创建")?;
            window.set_focus().map_err(|err| err.to_string())?;
            return Ok(label);
        }
        if windows.len() >= 32 {
            return Err("已达到插件独立窗口上限".into());
        }
        let label = format!("{PREFIX}{}", scru128::new());
        windows.insert(
            label.clone(),
            Entry {
                context: PopoutContext {
                    key,
                    sandbox: contribution.sandbox,
                    title: contribution.title.clone(),
                    workspace,
                },
                returning: false,
                subscriptions: HashMap::new(),
            },
        );
        label
    };
    // Use the bundled host page, never a URL supplied by a plugin.
    let result =
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("plugin-popout.html".into()))
            // WKWebView also asks about the sandboxed iframe's local srcdoc navigation.
            .on_navigation(move |url| {
                *url == allowed || matches!(url.as_str(), "about:srcdoc" | "about:blank")
            })
            .title(if contribution.title.is_empty() {
                &contribution.plugin_id
            } else {
                &contribution.title
            })
            .inner_size(1000.0, 720.0)
            .min_inner_size(360.0, 260.0)
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
            .build();
    match result {
        Ok(window) => {
            if !state
                .0
                .lock()
                .map_err(|err| err.to_string())?
                .contains_key(&label)
            {
                let _ = window.destroy();
                return Err("插件窗口已取消".into());
            }
            Ok(label)
        }
        Err(err) => {
            state
                .0
                .lock()
                .map_err(|err| err.to_string())?
                .remove(&label);
            Err(format!("打开插件窗口失败：{err}"))
        }
    }
}

#[tauri::command]
pub async fn plugin_popout_context(
    webview: Webview,
    app: AppHandle,
) -> Result<PopoutContext, String> {
    let state = entries(&app)?;
    let windows = state.0.lock().map_err(|err| err.to_string())?;
    windows
        .get(webview.label())
        .filter(|entry| !entry.returning)
        .map(|entry| entry.context.clone())
        .ok_or_else(|| "当前窗口没有对应的插件实例".into())
}

#[tauri::command]
pub async fn plugin_popout_return(
    webview: Webview,
    app: AppHandle,
    label: String,
) -> Result<(), String> {
    if webview.label() != label {
        require_main(&webview)?;
    }
    tauri::async_runtime::spawn_blocking(move || return_window(&app, &label))
        .await
        .map_err(|err| err.to_string())?
}

fn return_window(app: &AppHandle, label: &str) -> Result<(), String> {
    let state = entries(app)?;
    let context = {
        let mut windows = state.0.lock().map_err(|err| err.to_string())?;
        let Some(entry) = windows.get_mut(label) else {
            return Ok(());
        };
        if entry.returning {
            return Err("插件窗口正在收回".into());
        }
        entry.returning = true;
        entry.context.clone()
    };
    if context.sandbox == SandboxKind::Webview {
        if let Err(err) = crate::webview_host::return_popout_page(app, &context.key, label) {
            if let Some(entry) = state
                .0
                .lock()
                .map_err(|err| err.to_string())?
                .get_mut(label)
            {
                entry.returning = false;
            }
            return Err(err);
        }
    }
    if let Some(window) = app.get_window(label) {
        if let Err(error) = window.destroy() {
            if let Some(entry) = state
                .0
                .lock()
                .map_err(|err| err.to_string())?
                .get_mut(label)
            {
                entry.returning = false;
            }
            return Err(error.to_string());
        }
    }
    forget_window(app, label);
    Ok(())
}

fn forget_window(app: &AppHandle, label: &str) {
    let entry = entries(app)
        .ok()
        .and_then(|state| state.0.lock().ok()?.remove(label));
    if let Some(entry) = entry {
        for (channel, count) in entry.subscriptions {
            for _ in 0..count {
                let _ = tiangong_plugin_runtime::bridge_unsubscribe(
                    &entry.context.key.plugin_id,
                    &channel,
                );
            }
        }
        let _ = app.emit_to("main", RETURNED, label);
    }
}

pub fn handle_window_event(window: &Window, event: &tauri::WindowEvent) -> bool {
    if !window.label().starts_with(PREFIX) {
        return false;
    }
    match event {
        tauri::WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let app = window.app_handle().clone();
            let label = window.label().to_owned();
            drop(tauri::async_runtime::spawn_blocking(move || {
                if let Err(error) = return_window(&app, &label) {
                    tracing::warn!(%label, %error, "收回插件窗口失败");
                }
            }));
        }
        tauri::WindowEvent::Destroyed => forget_window(window.app_handle(), window.label()),
        _ => {}
    }
    true
}

pub(crate) fn accepts_layout(app: &AppHandle, label: &str, key: &PopoutKey) -> bool {
    entries(app)
        .ok()
        .and_then(|state| {
            state
                .0
                .lock()
                .ok()?
                .get(label)
                .map(|entry| !entry.returning && entry.context.key == *key)
        })
        .unwrap_or(false)
}

#[tauri::command]
pub async fn plugin_popout_new_tab(webview: Webview, app: AppHandle) -> Result<(), String> {
    let context = plugin_popout_context(webview, app.clone()).await?;
    let key = context.key;
    let contribution = tiangong_plugin_runtime::registry::list_extension_apps()
        .into_iter()
        .find(|entry| {
            entry.plugin_id == key.plugin_id && entry.contribution_id == key.contribution_id
        })
        .ok_or("插件 App 未启用或不存在")?;
    app.emit_to("main", "app:open_plugin", serde_json::json!({
        "plugin_id": key.plugin_id, "contribution_id": key.contribution_id,
        "session_id": key.session_id, "title": contribution.title, "sandbox": contribution.sandbox,
        "multi": contribution.open_mode == tiangong_plugin_runtime::OpenMode::Multi,
        "instance_resources": contribution.instance_resources, "new_instance": true
    })).map_err(|err| err.to_string())
}

pub(crate) fn page_destination(
    app: &AppHandle,
    plugin_id: &str,
    session_id: &str,
    instance_id: &str,
) -> Option<(String, PopoutKey)> {
    let state = entries(app).ok()?;
    let windows = state.0.lock().ok()?;
    windows
        .iter()
        .find(|(_, entry)| {
            let key = &entry.context.key;
            entry.context.sandbox == SandboxKind::Webview
                && key.plugin_id == plugin_id
                && key.session_id == session_id
                && key.instance_id == instance_id
        })
        .map(|(label, entry)| (label.clone(), entry.context.key.clone()))
}

pub fn return_matching(app: &AppHandle, matches: impl Fn(&PopoutKey) -> bool) {
    let Ok(state) = entries(app) else {
        return;
    };
    let labels = match state.0.lock() {
        Ok(windows) => windows
            .iter()
            .filter(|(_, entry)| matches(&entry.context.key))
            .map(|(label, _)| label.clone())
            .collect::<Vec<_>>(),
        Err(_) => return,
    };
    for label in labels {
        if let Err(error) = return_window(app, &label) {
            tracing::warn!(%label, %error, "清理插件窗口失败");
        }
    }
}

thread_local! {
    static CALLER: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

// Carry trusted IPC origin through the existing synchronous permission-checked bridge.
pub(crate) fn with_bridge_window<T>(label: String, call: impl FnOnce() -> T) -> T {
    struct Guard(Option<String>);
    impl Drop for Guard {
        fn drop(&mut self) {
            CALLER.with(|caller| caller.replace(self.0.take()));
        }
    }
    let _guard = Guard(CALLER.with(|caller| caller.replace(Some(label))));
    call()
}

pub(crate) fn is_layout_caller(label: &str) -> bool {
    CALLER.with(|caller| caller.borrow().as_deref() == Some(label))
}

pub(crate) fn bridge_instance(app: &AppHandle, plugin: &str, session: &str) -> Option<String> {
    let state = entries(app).ok()?;
    let windows = state.0.lock().ok()?;
    CALLER.with(|caller| {
        let caller = caller.borrow();
        let entry = windows.get(caller.as_deref()?)?;
        let key = &entry.context.key;
        (!entry.returning
            && entry.context.sandbox == SandboxKind::Webview
            && key.plugin_id == plugin
            && key.session_id == session)
            .then(|| key.instance_id.clone())
    })
}

pub(crate) fn is_popout_caller() -> bool {
    CALLER.with(|caller| {
        caller
            .borrow()
            .as_deref()
            .is_some_and(|label| label.starts_with(PREFIX))
    })
}

pub fn guard_commands(
    dispatch: impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static,
) -> impl Fn(tauri::ipc::Invoke<tauri::Wry>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if !allows_app_command(
            invoke.message.webview_ref().label(),
            invoke.message.command(),
        ) {
            invoke.resolver.reject("此命令不适用于插件独立窗口");
            return true;
        }
        dispatch(invoke)
    }
}

/// Restrict the bundled Pop shell without changing the policy for existing WebViews.
fn allows_app_command(label: &str, command: &str) -> bool {
    !label.starts_with(PREFIX)
        || matches!(
            command,
            "plugin_popout_context"
                | "plugin_popout_new_tab"
                | "plugin_popout_return"
                | "plugin_open_entry"
                | "plugin_read_entry_resource"
                | "bridge_call"
                | "bridge_subscribe"
                | "bridge_unsubscribe"
        )
}

pub(crate) fn record_subscription(webview: &Webview, channel: &str) -> bool {
    if !webview.label().starts_with(PREFIX) {
        return true;
    }
    let Ok(state) = entries(webview.app_handle()) else {
        return false;
    };
    let Ok(mut windows) = state.0.lock() else {
        return false;
    };
    let Some(entry) = windows
        .get_mut(webview.label())
        .filter(|entry| !entry.returning)
    else {
        return false;
    };
    *entry.subscriptions.entry(channel.to_owned()).or_default() += 1;
    true
}

pub(crate) fn take_subscription(webview: &Webview, plugin_id: &str, channel: &str) -> bool {
    if !webview.label().starts_with(PREFIX) {
        return true;
    }
    let Ok(state) = entries(webview.app_handle()) else {
        return false;
    };
    let Ok(mut windows) = state.0.lock() else {
        return false;
    };
    let Some(entry) = windows
        .get_mut(webview.label())
        .filter(|entry| entry.context.key.plugin_id == plugin_id)
    else {
        return false;
    };
    let Some(count) = entry.subscriptions.get_mut(channel) else {
        return false;
    };
    *count -= 1;
    if *count == 0 {
        entry.subscriptions.remove(channel);
    }
    true
}

/// Bind the Pop shell's existing bridge to the contribution it was created for.
pub(crate) fn check_scope(
    webview: &Webview,
    plugin_id: &str,
    contribution_id: Option<&str>,
    session_id: Option<&str>,
) -> Result<(), String> {
    if !webview.label().starts_with(PREFIX) {
        return Ok(());
    }
    let state = entries(webview.app_handle())?;
    let windows = state.0.lock().map_err(|e| e.to_string())?;
    let entry = windows
        .get(webview.label())
        .filter(|e| !e.returning)
        .ok_or("插件窗口已收回")?;
    let key = &entry.context.key;
    if key.plugin_id != plugin_id
        || contribution_id.is_some_and(|id| id != key.contribution_id)
        || session_id.is_some_and(|id| id != key.session_id)
    {
        return Err("请求不属于当前插件窗口".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn popout_only_exposes_shell_commands() {
        for command in [
            "plugin_popout_context",
            "plugin_popout_return",
            "bridge_call",
        ] {
            assert!(allows_app_command("plugin-popout-1", command));
        }
        for command in [
            "plugin_popout_open",
            "delete_session",
            "reload_plugin",
            "plugin_instance_closed",
        ] {
            assert!(!allows_app_command("plugin-popout-1", command));
            assert!(allows_app_command("main", command));
        }
    }

    #[test]
    fn bridge_origin_is_restored_after_nested_calls() {
        assert!(!is_popout_caller());
        with_bridge_window("plugin-popout-one".into(), || {
            assert!(is_layout_caller("plugin-popout-one"));
            with_bridge_window("main".into(), || assert!(!is_popout_caller()));
            assert!(is_layout_caller("plugin-popout-one"));
            assert!(!is_layout_caller("plugin-popout-two"));
        });
        assert!(!is_popout_caller());
    }
}
