//! Host-owned desktop windows for extension.tab instances.
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{Arc, Mutex},
};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, Webview, WebviewUrl, WebviewWindowBuilder, Window};
use tiangong_plugin_runtime::SandboxKind;

const PREFIX: &str = "plugin-popout-";
const RETURNED: &str = "plugin_popout_returned";
const CHANGED: &str = "plugin_popout_changed";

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
        .all(|s| !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
    }
}

#[derive(Clone, Serialize)]
struct TabContext {
    key: PopoutKey,
    sandbox: SandboxKind,
    title: String,
    workspace: Option<String>,
}

struct Entry {
    context: TabContext,
    returning: bool,
    subscriptions: HashMap<String, usize>,
}

#[derive(Default)]
struct Group {
    tabs: Vec<Entry>,
    active: String,
    return_lock: Arc<Mutex<()>>,
}

impl Group {
    fn active(&self) -> Option<&Entry> {
        self.tabs
            .iter()
            .find(|tab| tab.context.key.instance_id == self.active)
    }

    fn remove(&mut self, id: &str) -> Option<Entry> {
        let index = self
            .tabs
            .iter()
            .position(|tab| tab.context.key.instance_id == id)?;
        let entry = self.tabs.remove(index);
        if self.active == id {
            self.active = self
                .tabs
                .get(index.min(self.tabs.len().saturating_sub(1)))
                .map(|tab| tab.context.key.instance_id.clone())
                .unwrap_or_default();
        }
        Some(entry)
    }
}

#[derive(Serialize)]
pub struct PopoutContext {
    tabs: Vec<TabContext>,
    active: String,
}

#[derive(Clone, Serialize)]
struct Returned {
    label: String,
    instance_ids: Vec<String>,
}

#[derive(Default)]
pub struct PluginPopouts(Mutex<HashMap<String, Group>>);

fn entries(app: &AppHandle) -> Result<tauri::State<'_, PluginPopouts>, String> {
    app.try_state()
        .ok_or_else(|| "插件窗口管理器未初始化".into())
}

fn require_main(webview: &Webview) -> Result<(), String> {
    if webview.label() == "main" && webview.window().label() == "main" {
        Ok(())
    } else {
        Err("只能从主窗口执行该操作".into())
    }
}

fn changed(app: &AppHandle, label: &str) {
    let _ = app.emit_to(label, CHANGED, ());
}

#[tauri::command]
pub async fn plugin_popout_open(
    webview: Webview,
    app: AppHandle,
    key: PopoutKey,
    workspace: Option<String>,
    target: Option<String>,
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
    let allowed = webview
        .url()
        .map_err(|err| err.to_string())?
        .join("/plugin-popout.html")
        .map_err(|err| err.to_string())?;
    let id = key.instance_id.clone();
    let state = entries(&app)?;
    let (label, create, previous) = {
        let mut groups = state.0.lock().map_err(|err| err.to_string())?;
        if let Some((label, group)) = groups
            .iter_mut()
            .find(|(_, group)| group.tabs.iter().any(|tab| tab.context.key == key))
        {
            if group.tabs.iter().any(|tab| tab.returning) {
                return Err("插件窗口正在收回".into());
            }
            let previous = group.active().map(|tab| tab.context.clone());
            group.active = id.clone();
            (label.clone(), false, previous)
        } else {
            let tab = Entry {
                context: TabContext {
                    key,
                    sandbox: contribution.sandbox,
                    title: contribution.title.clone(),
                    workspace,
                },
                returning: false,
                subscriptions: HashMap::new(),
            };
            if let Some(label) = target {
                let group = groups.get_mut(&label).ok_or("目标独立窗口已关闭")?;
                if group.tabs.is_empty()
                    || group.tabs.iter().any(|other| {
                        other.returning
                            || other.context.key.session_id != tab.context.key.session_id
                    })
                {
                    return Err("只能将标签加入同一会话下可用的独立窗口".into());
                }
                let previous = group.active().map(|entry| entry.context.clone());
                group.active = id.clone();
                group.tabs.push(tab);
                (label, false, previous)
            } else {
                if groups.len() >= 32 {
                    return Err("已达到插件独立窗口上限".into());
                }
                let label = format!("{PREFIX}{}", scru128::new());
                groups.insert(
                    label.clone(),
                    Group {
                        tabs: vec![tab],
                        active: id.clone(),
                        ..Group::default()
                    },
                );
                (label, true, None)
            }
        }
    };
    if !create {
        if let Some(tab) = previous.filter(|tab| tab.key.instance_id != id) {
            crate::webview_host::hide_popout_page(&app, &tab.key, &label);
        }
        changed(&app, &label);
        // Focus errors do not undo a successfully attached tab.
        if let Some(window) = app.get_window(&label) {
            if window.is_minimized().unwrap_or(false) {
                let _ = window.unminimize();
            }
            let _ = window.set_focus();
        }
        return Ok(label);
    }
    let result =
        WebviewWindowBuilder::new(&app, &label, WebviewUrl::App("plugin-popout.html".into()))
            .on_navigation(move |url| {
                *url == allowed || matches!(url.as_str(), "about:srcdoc" | "about:blank")
            })
            .title("天工 App")
            .decorations(false)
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
            forget_window(&app, &label);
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
    let groups = state.0.lock().map_err(|e| e.to_string())?;
    let group = groups
        .get(webview.label())
        .ok_or("当前窗口没有对应的插件实例")?;
    Ok(PopoutContext {
        tabs: group
            .tabs
            .iter()
            .map(|entry| entry.context.clone())
            .collect(),
        active: group.active.clone(),
    })
}

#[tauri::command]
pub async fn plugin_popout_activate(
    webview: Webview,
    app: AppHandle,
    instance_id: String,
) -> Result<(), String> {
    let label = webview.label();
    let state = entries(&app)?;
    let previous = {
        let mut groups = state.0.lock().map_err(|e| e.to_string())?;
        let group = groups.get_mut(label).ok_or("插件独立窗口不存在")?;
        if group.active == instance_id {
            return Ok(());
        }
        if !group
            .tabs
            .iter()
            .any(|tab| !tab.returning && tab.context.key.instance_id == instance_id)
        {
            return Err("标签已收回".into());
        }
        let previous = group.active().map(|entry| entry.context.clone());
        group.active = instance_id;
        previous
    };
    if let Some(tab) = previous {
        crate::webview_host::hide_popout_page(&app, &tab.key, label);
    }
    changed(&app, label);
    Ok(())
}

#[tauri::command]
pub async fn plugin_popout_return(
    webview: Webview,
    app: AppHandle,
    label: String,
    instance_id: Option<String>,
) -> Result<(), String> {
    if webview.label() != label {
        require_main(&webview)?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        return_window(&app, &label, |key| {
            instance_id.as_ref().is_none_or(|id| key.instance_id == *id)
        })
    })
    .await
    .map_err(|err| err.to_string())?
}

fn return_window(
    app: &AppHandle,
    label: &str,
    matches: impl Fn(&PopoutKey) -> bool,
) -> Result<(), String> {
    let state = entries(app)?;
    // Wait without holding the registry lock: WebView migration runs on the UI thread.
    // Lifecycle cleanup must not skip a window if the user is already returning a tab.
    let lock = {
        let groups = state.0.lock().map_err(|err| err.to_string())?;
        let Some(group) = groups.get(label) else {
            return Ok(());
        };
        group.return_lock.clone()
    };
    let _return_guard = lock.lock().map_err(|err| err.to_string())?;
    let contexts = {
        let mut groups = state.0.lock().map_err(|err| err.to_string())?;
        let Some(group) = groups.get_mut(label) else {
            return Ok(());
        };
        group
            .tabs
            .iter_mut()
            .filter(|tab| matches(&tab.context.key))
            .map(|tab| {
                tab.returning = true;
                tab.context.clone()
            })
            .collect::<Vec<_>>()
    };
    let mut error = None;
    let mut done = Vec::new();
    for context in contexts {
        if context.sandbox == SandboxKind::Webview {
            if let Err(cause) = crate::webview_host::return_popout_page(app, &context.key, label) {
                error = Some(cause);
                break;
            }
        }
        done.push(context.key.instance_id);
    }
    let (removed, empty) = {
        let mut groups = state.0.lock().map_err(|err| err.to_string())?;
        let Some(group) = groups.get_mut(label) else {
            return Ok(());
        };
        let removed = done
            .iter()
            .filter_map(|id| group.remove(id))
            .collect::<Vec<_>>();
        for tab in &mut group.tabs {
            tab.returning = false;
        }
        let empty = group.tabs.is_empty();
        if empty {
            groups.remove(label);
        }
        (removed, empty)
    };
    notify_returned(app, label, removed);
    if empty {
        if let Some(window) = app.get_window(label) {
            window.destroy().map_err(|err| err.to_string())?;
        }
    } else {
        changed(app, label);
    }
    error.map_or(Ok(()), Err)
}

fn notify_returned(app: &AppHandle, label: &str, removed: Vec<Entry>) {
    if removed.is_empty() {
        return;
    }
    let mut instance_ids = Vec::with_capacity(removed.len());
    for entry in removed {
        for (channel, count) in entry.subscriptions {
            for _ in 0..count {
                let _ = tiangong_plugin_runtime::bridge_unsubscribe(
                    &entry.context.key.plugin_id,
                    &channel,
                );
            }
        }
        instance_ids.push(entry.context.key.instance_id);
    }
    let _ = app.emit_to(
        "main",
        RETURNED,
        Returned {
            label: label.into(),
            instance_ids,
        },
    );
}

fn forget_window(app: &AppHandle, label: &str) {
    if let Some(group) = entries(app)
        .ok()
        .and_then(|state| state.0.lock().ok()?.remove(label))
    {
        notify_returned(app, label, group.tabs);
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
                if let Err(error) = return_window(&app, &label, |_| true) {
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
            let groups = state.0.lock().ok()?;
            groups
                .get(label)?
                .active()
                .map(|entry| !entry.returning && entry.context.key == *key)
        })
        .unwrap_or(false)
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WindowAction {
    Drag,
    Minimize,
    ToggleMaximize,
}

#[tauri::command]
pub async fn plugin_popout_window_action(
    webview: Webview,
    app: AppHandle,
    action: WindowAction,
) -> Result<(), String> {
    let label = webview.label();
    if !entries(&app)?
        .0
        .lock()
        .map_err(|e| e.to_string())?
        .contains_key(label)
    {
        return Err("插件独立窗口不存在".into());
    }
    let window = webview.window();
    match action {
        WindowAction::Drag => window.start_dragging(),
        WindowAction::Minimize => window.minimize(),
        WindowAction::ToggleMaximize if window.is_maximized().map_err(|e| e.to_string())? => {
            window.unmaximize()
        }
        WindowAction::ToggleMaximize => window.maximize(),
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn plugin_popout_new_tab(webview: Webview, app: AppHandle) -> Result<(), String> {
    let label = webview.label().to_owned();
    let context = plugin_popout_context(webview, app.clone()).await?;
    let key = context
        .tabs
        .into_iter()
        .find(|tab| tab.key.instance_id == context.active)
        .ok_or("插件标签不存在")?
        .key;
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
        "instance_resources": contribution.instance_resources, "new_instance": true, "popout_target": label
    })).map_err(|err| err.to_string())
}

pub(crate) fn page_destination(
    app: &AppHandle,
    plugin: &str,
    session: &str,
    id: &str,
) -> Option<(String, PopoutKey)> {
    let state = entries(app).ok()?;
    let groups = state.0.lock().ok()?;
    groups.iter().find_map(|(label, group)| {
        group
            .tabs
            .iter()
            .find(|tab| {
                let key = &tab.context.key;
                tab.context.sandbox == SandboxKind::Webview
                    && key.plugin_id == plugin
                    && key.session_id == session
                    && key.instance_id == id
            })
            .map(|tab| (label.clone(), tab.context.key.clone()))
    })
}

pub fn return_matching(app: &AppHandle, matches: impl Fn(&PopoutKey) -> bool) {
    let Ok(state) = entries(app) else {
        return;
    };
    let targets = match state.0.lock() {
        Ok(groups) => groups
            .iter()
            .filter(|(_, group)| group.tabs.iter().any(|tab| matches(&tab.context.key)))
            .map(|(label, _)| label.clone())
            .collect::<Vec<_>>(),
        Err(_) => return,
    };
    for label in targets {
        if let Err(error) = return_window(app, &label, &matches) {
            tracing::warn!(%label, %error, "清理插件窗口失败");
        }
    }
}

thread_local! {
    static CALLER: RefCell<Option<(String, Option<String>)>> = const { RefCell::new(None) };
}

pub(crate) fn with_bridge_window<T>(
    label: String,
    instance: Option<String>,
    call: impl FnOnce() -> T,
) -> T {
    struct Guard(Option<(String, Option<String>)>);
    impl Drop for Guard {
        fn drop(&mut self) {
            CALLER.with(|caller| caller.replace(self.0.take()));
        }
    }
    let _guard = Guard(CALLER.with(|caller| caller.replace(Some((label, instance)))));
    call()
}

pub(crate) fn is_layout_caller(label: &str) -> bool {
    CALLER.with(|caller| {
        caller
            .borrow()
            .as_ref()
            .is_some_and(|(actual, _)| actual == label)
    })
}

pub(crate) fn bridge_instance(app: &AppHandle, plugin: &str, session: &str) -> Option<String> {
    let state = entries(app).ok()?;
    let groups = state.0.lock().ok()?;
    CALLER.with(|caller| {
        let caller = caller.borrow();
        let (label, id) = caller.as_ref()?;
        let tab = groups
            .get(label)?
            .tabs
            .iter()
            .find(|tab| Some(&tab.context.key.instance_id) == id.as_ref())?;
        let key = &tab.context.key;
        (!tab.returning
            && tab.context.sandbox == SandboxKind::Webview
            && key.plugin_id == plugin
            && key.session_id == session)
            .then(|| key.instance_id.clone())
    })
}

pub(crate) fn is_popout_caller() -> bool {
    CALLER.with(|caller| {
        caller
            .borrow()
            .as_ref()
            .is_some_and(|(label, _)| label.starts_with(PREFIX))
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

fn allows_app_command(label: &str, command: &str) -> bool {
    !label.starts_with(PREFIX)
        || matches!(
            command,
            "plugin_popout_context"
                | "plugin_popout_activate"
                | "plugin_popout_new_tab"
                | "plugin_popout_window_action"
                | "plugin_popout_return"
                | "plugin_open_entry"
                | "plugin_read_entry_resource"
                | "bridge_call"
                | "bridge_subscribe"
                | "bridge_unsubscribe"
        )
}

pub(crate) fn record_subscription(webview: &Webview, id: Option<&str>, channel: &str) -> bool {
    if !webview.label().starts_with(PREFIX) {
        return true;
    }
    let Ok(state) = entries(webview.app_handle()) else {
        return false;
    };
    let Ok(mut groups) = state.0.lock() else {
        return false;
    };
    let Some(tab) = groups.get_mut(webview.label()).and_then(|g| {
        g.tabs
            .iter_mut()
            .find(|tab| !tab.returning && Some(tab.context.key.instance_id.as_str()) == id)
    }) else {
        return false;
    };
    *tab.subscriptions.entry(channel.into()).or_default() += 1;
    true
}

pub(crate) fn take_subscription(
    webview: &Webview,
    plugin: &str,
    id: Option<&str>,
    channel: &str,
) -> bool {
    if !webview.label().starts_with(PREFIX) {
        return true;
    }
    let Ok(state) = entries(webview.app_handle()) else {
        return false;
    };
    let Ok(mut groups) = state.0.lock() else {
        return false;
    };
    let Some(tab) = groups.get_mut(webview.label()).and_then(|g| {
        g.tabs.iter_mut().find(|tab| {
            tab.context.key.plugin_id == plugin && Some(tab.context.key.instance_id.as_str()) == id
        })
    }) else {
        return false;
    };
    let Some(count) = tab.subscriptions.get_mut(channel) else {
        return false;
    };
    *count -= 1;
    if *count == 0 {
        tab.subscriptions.remove(channel);
    }
    true
}

pub(crate) fn check_scope(
    webview: &Webview,
    plugin: &str,
    contribution: Option<&str>,
    session: Option<&str>,
    instance: Option<&str>,
) -> Result<(), String> {
    if !webview.label().starts_with(PREFIX) {
        return Ok(());
    }
    let state = entries(webview.app_handle())?;
    let groups = state.0.lock().map_err(|e| e.to_string())?;
    let group = groups.get(webview.label()).ok_or("插件窗口已收回")?;
    if group.tabs.iter().any(|tab| {
        let key = &tab.context.key;
        !tab.returning
            && key.plugin_id == plugin
            && Some(key.instance_id.as_str()) == instance
            && contribution.is_none_or(|id| id == key.contribution_id)
            && session.is_none_or(|id| id == key.session_id)
    }) {
        Ok(())
    } else {
        Err("请求不属于当前插件窗口".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn popout_only_exposes_shell_commands() {
        for command in [
            "plugin_popout_context",
            "plugin_popout_activate",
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
        with_bridge_window("plugin-popout-one".into(), Some("tab-a".into()), || {
            assert!(is_layout_caller("plugin-popout-one"));
            with_bridge_window("main".into(), None, || assert!(!is_popout_caller()));
            assert!(is_layout_caller("plugin-popout-one"));
            assert!(!is_layout_caller("plugin-popout-two"));
        });
        assert!(!is_popout_caller());
    }
    #[test]
    fn group_removes_only_requested_tab_and_selects_a_neighbor() {
        let mut group = Group::default();
        for id in ["a", "b", "c"] {
            group.tabs.push(Entry {
                context: TabContext {
                    key: PopoutKey {
                        plugin_id: id.into(),
                        contribution_id: "app".into(),
                        session_id: "s".into(),
                        instance_id: id.into(),
                    },
                    sandbox: SandboxKind::Shadow,
                    title: id.into(),
                    workspace: None,
                },
                returning: false,
                subscriptions: HashMap::new(),
            });
        }
        group.active = "b".into();
        assert!(group.remove("unknown").is_none());
        assert_eq!(group.remove("b").unwrap().context.key.instance_id, "b");
        assert_eq!(group.active, "c");
        group.remove("c");
        assert_eq!(group.active, "a");
    }
}
