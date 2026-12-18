//! Host-owned desktop windows for extension.tab instances.
use std::{
    cell::RefCell,
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{
    AppHandle, Emitter, Manager, PhysicalPosition, Webview, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, Window,
};
use tiangong_plugin_runtime::SandboxKind;

const PREFIX: &str = "plugin-popout-";
const RETURNED: &str = "plugin_popout_returned";
const CLOSED: &str = "plugin_popout_closed";
const CHANGED: &str = "plugin_popout_changed";
const MOVED: &str = "plugin_popout_moved";
const DRAG_TARGET: &str = "plugin_popout_drag_target";
const THEME_CHANGED: &str = "plugin_popout_theme";
const DEFAULT_WIDTH: f64 = 1000.0;
const DEFAULT_HEIGHT: f64 = 720.0;
const MIN_WIDTH: f64 = 360.0;
const MIN_HEIGHT: f64 = 260.0;
const MAX_WINDOWS: usize = 32;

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
            .or_else(|| self.tabs.first())
    }

    fn session_id(&self) -> Option<&str> {
        self.tabs
            .first()
            .map(|tab| tab.context.key.session_id.as_str())
    }

    fn has_returning(&self) -> bool {
        self.tabs.iter().any(|tab| tab.returning)
    }

    fn window_title(&self) -> String {
        let Some(active) = self.active() else {
            return "天工 App".into();
        };
        format_window_title(&active.context.title, self.tabs.len())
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

    fn reorder(&mut self, id: &str, target_index: usize) -> bool {
        let Some(from) = self
            .tabs
            .iter()
            .position(|tab| tab.context.key.instance_id == id)
        else {
            return false;
        };
        let to = target_index.min(self.tabs.len().saturating_sub(1));
        if from == to {
            return false;
        }
        let entry = self.tabs.remove(from);
        self.tabs.insert(to, entry);
        true
    }
}

#[derive(Default)]
struct Registry {
    groups: HashMap<String, Group>,
    order: Vec<String>,
    last_active: HashMap<String, String>,
    drag_highlighted: Option<String>,
}

impl Registry {
    fn touch(&mut self, label: &str) {
        if let Some(session_id) = self
            .groups
            .get(label)
            .filter(|group| !group.tabs.is_empty() && !group.has_returning())
            .and_then(|group| group.session_id().map(str::to_owned))
        {
            self.last_active.insert(session_id, label.to_owned());
        }
    }

    fn insert_group(&mut self, label: String, group: Group) {
        let session_id = group.session_id().map(str::to_owned);
        self.groups.insert(label.clone(), group);
        if !self.order.iter().any(|item| item == &label) {
            self.order.push(label.clone());
        }
        if let Some(session_id) = session_id {
            self.last_active.insert(session_id, label);
        }
    }

    fn remove_group(&mut self, label: &str) -> Option<Group> {
        let group = self.groups.remove(label)?;
        self.order.retain(|item| item != label);
        let affected_sessions = self
            .last_active
            .iter()
            .filter(|(_, active_label)| active_label.as_str() == label)
            .map(|(session_id, _)| session_id.clone())
            .collect::<Vec<_>>();
        for session_id in affected_sessions {
            let fallback = self
                .order
                .iter()
                .rev()
                .find(|candidate| {
                    self.groups.get(*candidate).is_some_and(|other| {
                        !other.tabs.is_empty()
                            && !other.has_returning()
                            && other.session_id() == Some(session_id.as_str())
                    })
                })
                .cloned();
            if let Some(next_label) = fallback {
                self.last_active.insert(session_id, next_label);
            } else {
                self.last_active.remove(&session_id);
            }
        }
        Some(group)
    }

    fn preferred_target(&self, session_id: &str, exclude: Option<&str>) -> Option<String> {
        let usable = |label: &str| -> bool {
            if exclude == Some(label) {
                return false;
            }
            self.groups.get(label).is_some_and(|group| {
                !group.tabs.is_empty()
                    && !group.has_returning()
                    && group.session_id() == Some(session_id)
            })
        };
        if let Some(label) = self.last_active.get(session_id) {
            if usable(label) {
                return Some(label.clone());
            }
        }
        self.order.iter().rev().find(|label| usable(label)).cloned()
    }

    fn session_candidates(&self, session_id: &str, exclude: &str) -> Vec<String> {
        let mut out = Vec::new();
        if let Some(preferred) = self.preferred_target(session_id, Some(exclude)) {
            out.push(preferred);
        }
        for label in self.order.iter().rev() {
            if label == exclude || out.iter().any(|existing| existing == label) {
                continue;
            }
            if self.groups.get(label).is_some_and(|group| {
                !group.tabs.is_empty()
                    && !group.has_returning()
                    && group.session_id() == Some(session_id)
            }) {
                out.push(label.clone());
            }
        }
        out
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
    focus: bool,
}

#[derive(Clone, Serialize)]
struct Closed {
    label: String,
    instance_ids: Vec<String>,
}

#[derive(Clone, Serialize)]
struct Moved {
    instance_id: String,
    from_label: String,
    to_label: String,
}

#[derive(Clone, Serialize)]
struct DragTargetEvent {
    active: bool,
    mode: Option<String>,
    title: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum DragTargetKind {
    Same,
    Popout,
    Main,
    Desktop,
}

#[derive(Clone, Debug, Serialize)]
pub struct DragHoverResult {
    pub kind: DragTargetKind,
    pub target_label: Option<String>,
    pub can_split: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct DropOutcome {
    pub action: String,
    pub target_label: Option<String>,
}

#[derive(Default)]
pub struct PluginPopouts(Mutex<Registry>);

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

fn sanitize_title(raw: Option<&str>, fallback: &str) -> String {
    let cleaned = raw
        .map(|value| {
            value
                .chars()
                .filter(|ch| !ch.is_control())
                .collect::<String>()
        })
        .map(|value| value.trim().chars().take(256).collect::<String>())
        .unwrap_or_default();
    if cleaned.is_empty() {
        fallback.to_owned()
    } else {
        cleaned
    }
}

fn format_window_title(active_title: &str, count: usize) -> String {
    let base = active_title.trim();
    if base.is_empty() {
        return "天工 App".into();
    }
    if count <= 1 {
        format!("{base} — 天工 App")
    } else {
        format!("{base} (+{}) — 天工 App", count - 1)
    }
}

fn sync_window_title(app: &AppHandle, label: &str, title: &str) {
    if let Some(window) = app.get_window(label) {
        let _ = window.set_title(title);
    }
}

fn focus_window(app: &AppHandle, label: &str) {
    if let Some(window) = app.get_window(label) {
        if window.is_minimized().unwrap_or(false) {
            let _ = window.unminimize();
        }
        let _ = window.set_focus();
    }
}

fn unsubscribe_all(plugin_id: &str, subscriptions: HashMap<String, usize>) {
    for (channel, count) in subscriptions {
        for _ in 0..count {
            let _ = tiangong_plugin_runtime::bridge_unsubscribe(plugin_id, &channel);
        }
    }
}

fn on_main_result<T: Send + 'static>(
    app: &AppHandle,
    f: impl FnOnce(&AppHandle) -> T + Send + 'static,
) -> Result<T, String> {
    let handle = app.clone();
    let (send, recv) = std::sync::mpsc::channel();
    app.run_on_main_thread(move || {
        let _ = send.send(f(&handle));
    })
    .map_err(|e| e.to_string())?;
    recv.recv_timeout(Duration::from_secs(2))
        .map_err(|e| format!("等待主线程窗口查询失败：{e}"))
}

struct WorkArea {
    position: PhysicalPosition<i32>,
    width: u32,
    height: u32,
    scale: f64,
}

fn clamp_position_in_area(
    cursor: PhysicalPosition<f64>,
    area: WorkArea,
    window_size: (f64, f64),
) -> PhysicalPosition<i32> {
    let scale = area.scale.max(1.0);
    let win_w = (window_size.0 * scale).round();
    let win_h = (window_size.1 * scale).round();
    let min_x = f64::from(area.position.x);
    let min_y = f64::from(area.position.y);
    let max_x = (min_x + f64::from(area.width) - win_w).max(min_x);
    let max_y = (min_y + f64::from(area.height) - win_h).max(min_y);
    let target_x = (cursor.x - 140.0 * scale).clamp(min_x, max_x).round() as i32;
    let target_y = (cursor.y - 20.0 * scale).clamp(min_y, max_y).round() as i32;
    PhysicalPosition::new(target_x, target_y)
}

fn clamp_window_position(
    app: &AppHandle,
    cursor: PhysicalPosition<f64>,
    width_logical: f64,
    height_logical: f64,
) -> Option<PhysicalPosition<i32>> {
    let monitors = app.available_monitors().ok()?;
    let monitor = monitors
        .into_iter()
        .find(|m| {
            let p = m.position();
            let s = m.size();
            cursor.x >= f64::from(p.x)
                && cursor.x < f64::from(p.x) + f64::from(s.width)
                && cursor.y >= f64::from(p.y)
                && cursor.y < f64::from(p.y) + f64::from(s.height)
        })
        .or_else(|| app.primary_monitor().ok().flatten())?;
    let area = monitor.work_area();
    Some(clamp_position_in_area(
        cursor,
        WorkArea {
            position: area.position,
            width: area.size.width,
            height: area.size.height,
            scale: monitor.scale_factor(),
        },
        (width_logical, height_logical),
    ))
}

#[cfg(target_os = "macos")]
fn hide_macos_traffic_lights_ptr(ns_window_ptr: *mut std::ffi::c_void) {
    use objc2_app_kit::{NSWindow, NSWindowButton};

    let ns_window = unsafe { &*ns_window_ptr.cast::<NSWindow>() };
    for kind in [
        NSWindowButton::CloseButton,
        NSWindowButton::MiniaturizeButton,
        NSWindowButton::ZoomButton,
    ] {
        if let Some(button) = ns_window.standardWindowButton(kind) {
            button.setHidden(true);
        }
    }
}

#[cfg(target_os = "macos")]
fn hide_macos_traffic_lights_on_window(app: &AppHandle, label: &str) {
    let label = label.to_owned();
    let app_clone = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(window) = app_clone.get_window(&label) {
            if let Ok(ptr) = window.ns_window() {
                hide_macos_traffic_lights_ptr(ptr);
            }
        }
    });
}

fn build_popout_window(
    app: &AppHandle,
    label: &str,
    allowed: url::Url,
    title: &str,
    cursor: Option<PhysicalPosition<f64>>,
) -> Result<WebviewWindow, String> {
    let target_pos =
        cursor.and_then(|pos| clamp_window_position(app, pos, DEFAULT_WIDTH, DEFAULT_HEIGHT));
    let mut builder =
        WebviewWindowBuilder::new(app, label, WebviewUrl::App("plugin-popout.html".into()))
            .on_navigation(move |url| {
                *url == allowed || matches!(url.as_str(), "about:srcdoc" | "about:blank")
            })
            .title(title)
            .inner_size(DEFAULT_WIDTH, DEFAULT_HEIGHT)
            .min_inner_size(MIN_WIDTH, MIN_HEIGHT)
            .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .transparent(true)
            .background_color(tauri::window::Color(0, 0, 0, 0))
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true)
            .accept_first_mouse(true);
    }
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.decorations(false).shadow(true);
    }
    if target_pos.is_some() {
        builder = builder.visible(false);
    }
    let window = builder
        .build()
        .map_err(|err| format!("打开插件窗口失败：{err}"))?;
    #[cfg(target_os = "macos")]
    hide_macos_traffic_lights_on_window(app, label);
    if let Some(pos) = target_pos {
        let _ = window.set_position(pos);
        let _ = window.show();
        let _ = window.set_focus();
    }
    Ok(window)
}

fn allowed_popout_url(webview: &Webview) -> Result<url::Url, String> {
    webview
        .url()
        .map_err(|err| err.to_string())?
        .join("/plugin-popout.html")
        .map_err(|err| err.to_string())
}

#[derive(Clone, Debug)]
enum ResolvedTarget {
    Same,
    Popout(String),
    Main,
    Desktop(Option<PhysicalPosition<f64>>),
}

#[cfg(target_os = "macos")]
fn hit_test_on_main(
    app: &AppHandle,
    source_label: &str,
    candidates: &[String],
    allow_main: bool,
) -> ResolvedTarget {
    use objc2_app_kit::{NSEvent, NSWindow};

    let cursor = app.cursor_position().ok();
    let Some(mtm) = objc2::MainThreadMarker::new() else {
        return ResolvedTarget::Desktop(cursor);
    };
    let mouse = NSEvent::mouseLocation();
    let top_num = NSWindow::windowNumberAtPoint_belowWindowWithWindowNumber(mouse, 0, mtm);

    let window_number = |label: &str| -> Option<isize> {
        let win = app.get_window(label)?;
        if !win.is_visible().unwrap_or(false) || win.is_minimized().unwrap_or(false) {
            return None;
        }
        let ptr = win.ns_window().ok()?;
        let ns_win = unsafe { &*ptr.cast::<NSWindow>() };
        Some(ns_win.windowNumber())
    };

    if window_number(source_label) == Some(top_num) {
        return ResolvedTarget::Same;
    }
    for label in candidates {
        if window_number(label) == Some(top_num) {
            return ResolvedTarget::Popout(label.clone());
        }
    }
    if allow_main && window_number("main") == Some(top_num) {
        return ResolvedTarget::Main;
    }
    ResolvedTarget::Desktop(cursor)
}

#[cfg(not(target_os = "macos"))]
fn hit_test_on_main(
    app: &AppHandle,
    source_label: &str,
    candidates: &[String],
    allow_main: bool,
) -> ResolvedTarget {
    let Ok(cursor) = app.cursor_position() else {
        return ResolvedTarget::Same;
    };
    let contains = |label: &str| -> bool {
        let Some(win) = app.get_window(label) else {
            return false;
        };
        if !win.is_visible().unwrap_or(false) || win.is_minimized().unwrap_or(false) {
            return false;
        }
        let (Ok(pos), Ok(size)) = (win.outer_position(), win.outer_size()) else {
            return false;
        };
        cursor.x >= f64::from(pos.x)
            && cursor.x <= f64::from(pos.x) + f64::from(size.width)
            && cursor.y >= f64::from(pos.y)
            && cursor.y <= f64::from(pos.y) + f64::from(size.height)
    };
    if contains(source_label) {
        return ResolvedTarget::Same;
    }
    for label in candidates {
        if contains(label) {
            return ResolvedTarget::Popout(label.clone());
        }
    }
    if allow_main && contains("main") {
        return ResolvedTarget::Main;
    }
    ResolvedTarget::Desktop(Some(cursor))
}

fn resolve_drop_target(
    app: &AppHandle,
    source_label: &str,
    candidates: Vec<String>,
    allow_main: bool,
) -> Result<ResolvedTarget, String> {
    let source = source_label.to_owned();
    on_main_result(app, move |app| {
        hit_test_on_main(app, &source, &candidates, allow_main)
    })
}

fn set_drag_highlight(
    app: &AppHandle,
    next_target: Option<(String, &'static str, Option<String>)>,
) {
    let Ok(state) = entries(app) else {
        return;
    };
    let next_label = next_target.as_ref().map(|(label, _, _)| label.clone());
    let prev_label = {
        let Ok(mut registry) = state.0.lock() else {
            return;
        };
        if registry.drag_highlighted == next_label {
            if let Some((label, mode, title)) = next_target {
                drop(registry);
                let _ = app.emit_to(
                    &label,
                    DRAG_TARGET,
                    DragTargetEvent {
                        active: true,
                        mode: Some(mode.into()),
                        title,
                    },
                );
            }
            return;
        }
        std::mem::replace(&mut registry.drag_highlighted, next_label)
    };
    if let Some(prev) = prev_label {
        let _ = app.emit_to(
            &prev,
            DRAG_TARGET,
            DragTargetEvent {
                active: false,
                mode: None,
                title: None,
            },
        );
    }
    if let Some((label, mode, title)) = next_target {
        let _ = app.emit_to(
            &label,
            DRAG_TARGET,
            DragTargetEvent {
                active: true,
                mode: Some(mode.into()),
                title,
            },
        );
    }
}

struct OpenRequest {
    key: PopoutKey,
    workspace: Option<String>,
    target: Option<String>,
    title: Option<String>,
    new_window: bool,
    cursor: Option<PhysicalPosition<f64>>,
}

fn open_or_attach_from_main(
    app: &AppHandle,
    allowed: url::Url,
    request: OpenRequest,
) -> Result<String, String> {
    let OpenRequest {
        key,
        workspace,
        target,
        title,
        new_window,
        cursor,
    } = request;
    if !key.valid() {
        return Err("插件实例标识无效".into());
    }
    let contribution = tiangong_plugin_runtime::registry::list_extension_apps()
        .into_iter()
        .find(|entry| {
            entry.plugin_id == key.plugin_id && entry.contribution_id == key.contribution_id
        })
        .ok_or("插件 App 未启用或不存在")?;
    let resolved_title = sanitize_title(title.as_deref(), &contribution.title);
    let id = key.instance_id.clone();
    let state = entries(app)?;
    let (label, create, previous, window_title) = {
        let mut registry = state.0.lock().map_err(|err| err.to_string())?;
        if let Some((label, group)) = registry
            .groups
            .iter_mut()
            .find(|(_, group)| group.tabs.iter().any(|tab| tab.context.key == key))
        {
            if group.has_returning() {
                return Err("插件窗口正在收回".into());
            }
            let previous = group.active().map(|tab| tab.context.clone());
            if let Some(existing) = group.tabs.iter_mut().find(|tab| tab.context.key == key) {
                if title.as_deref().is_some_and(|raw| !raw.trim().is_empty()) {
                    existing.context.title = resolved_title;
                }
                existing.context.workspace = workspace;
            }
            group.active = id.clone();
            let window_title = group.window_title();
            let label = label.clone();
            registry.touch(&label);
            (label, false, previous, window_title)
        } else {
            let tab = Entry {
                context: TabContext {
                    key: key.clone(),
                    sandbox: contribution.sandbox,
                    title: resolved_title,
                    workspace,
                },
                returning: false,
                subscriptions: HashMap::new(),
            };
            let effective_target = if target.is_some() {
                target
            } else if new_window {
                None
            } else {
                registry.preferred_target(&key.session_id, None)
            };
            if let Some(label) = effective_target {
                let group = registry
                    .groups
                    .get_mut(&label)
                    .ok_or("目标独立窗口已关闭")?;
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
                let window_title = group.window_title();
                registry.touch(&label);
                (label, false, previous, window_title)
            } else {
                if registry.groups.len() >= MAX_WINDOWS {
                    return Err("已达到插件独立窗口上限".into());
                }
                let label = format!("{PREFIX}{}", scru128::new());
                let group = Group {
                    tabs: vec![tab],
                    active: id.clone(),
                    ..Group::default()
                };
                let window_title = group.window_title();
                registry.insert_group(label.clone(), group);
                (label, true, None, window_title)
            }
        }
    };
    if !create {
        if let Some(tab) = previous.filter(|tab| tab.key.instance_id != id) {
            crate::webview_host::hide_popout_page(app, &tab.key, &label);
        }
        sync_window_title(app, &label, &window_title);
        changed(app, &label);
        // Focus errors do not undo a successfully attached tab.
        focus_window(app, &label);
        return Ok(label);
    }
    match build_popout_window(app, &label, allowed, &window_title, cursor) {
        Ok(window) => {
            if !state
                .0
                .lock()
                .map_err(|err| err.to_string())?
                .groups
                .contains_key(&label)
            {
                let _ = window.destroy();
                return Err("插件窗口已取消".into());
            }
            Ok(label)
        }
        Err(err) => {
            forget_window(app, &label);
            Err(err)
        }
    }
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn plugin_popout_open(
    webview: Webview,
    app: AppHandle,
    key: PopoutKey,
    workspace: Option<String>,
    target: Option<String>,
    title: Option<String>,
    new_window: Option<bool>,
) -> Result<String, String> {
    require_main(&webview)?;
    let allowed = allowed_popout_url(&webview)?;
    open_or_attach_from_main(
        &app,
        allowed,
        OpenRequest {
            key,
            workspace,
            target,
            title,
            new_window: new_window.unwrap_or(false),
            cursor: None,
        },
    )
}

#[tauri::command]
pub async fn plugin_popout_drop_from_main(
    webview: Webview,
    app: AppHandle,
    key: PopoutKey,
    workspace: Option<String>,
    title: Option<String>,
) -> Result<Option<String>, String> {
    require_main(&webview)?;
    if !key.valid() {
        return Err("插件实例标识无效".into());
    }
    let allowed = allowed_popout_url(&webview)?;
    set_drag_highlight(&app, None);
    let candidates = {
        let state = entries(&app)?;
        let registry = state.0.lock().map_err(|err| err.to_string())?;
        registry.session_candidates(&key.session_id, "main")
    };
    let resolved = resolve_drop_target(&app, "main", candidates, false)?;
    match resolved {
        ResolvedTarget::Same | ResolvedTarget::Main => Ok(None),
        ResolvedTarget::Popout(target_label) => open_or_attach_from_main(
            &app,
            allowed,
            OpenRequest {
                key,
                workspace,
                target: Some(target_label),
                title,
                new_window: false,
                cursor: None,
            },
        )
        .map(Some),
        ResolvedTarget::Desktop(cursor) => open_or_attach_from_main(
            &app,
            allowed,
            OpenRequest {
                key,
                workspace,
                target: None,
                title,
                new_window: true,
                cursor,
            },
        )
        .map(Some),
    }
}

#[tauri::command]
pub async fn plugin_popout_context(
    webview: Webview,
    app: AppHandle,
) -> Result<PopoutContext, String> {
    let state = entries(&app)?;
    let registry = state.0.lock().map_err(|e| e.to_string())?;
    let group = registry
        .groups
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
    let (previous, window_title) = {
        let mut registry = state.0.lock().map_err(|e| e.to_string())?;
        let group = registry.groups.get_mut(label).ok_or("插件独立窗口不存在")?;
        if group.active == instance_id {
            registry.touch(label);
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
        let window_title = group.window_title();
        registry.touch(label);
        (previous, window_title)
    };
    if let Some(tab) = previous {
        crate::webview_host::hide_popout_page(&app, &tab.key, label);
    }
    sync_window_title(&app, label, &window_title);
    changed(&app, label);
    Ok(())
}

#[tauri::command]
pub async fn plugin_popout_reorder(
    webview: Webview,
    app: AppHandle,
    instance_id: String,
    target_index: usize,
) -> Result<(), String> {
    let label = webview.label();
    let state = entries(&app)?;
    let moved = {
        let mut registry = state.0.lock().map_err(|e| e.to_string())?;
        let group = registry.groups.get_mut(label).ok_or("插件独立窗口不存在")?;
        group.reorder(&instance_id, target_index)
    };
    if moved {
        changed(&app, label);
    }
    Ok(())
}

#[tauri::command]
pub async fn plugin_popout_drag_hover(
    webview: Webview,
    app: AppHandle,
    session_id: Option<String>,
    instance_id: String,
    title: Option<String>,
) -> Result<DragHoverResult, String> {
    let source_label = webview.label().to_owned();
    let is_main = source_label == "main";
    let state = entries(&app)?;
    let (candidates, can_split, display_title) = {
        let registry = state.0.lock().map_err(|e| e.to_string())?;
        if is_main {
            let sid = session_id.unwrap_or_default();
            if sid.trim().is_empty() {
                return Err("会话标识无效".into());
            }
            (
                registry.session_candidates(&sid, "main"),
                true,
                title.filter(|t| !t.trim().is_empty()),
            )
        } else {
            let group = registry
                .groups
                .get(&source_label)
                .ok_or("插件独立窗口不存在")?;
            let tab = group
                .tabs
                .iter()
                .find(|tab| !tab.returning && tab.context.key.instance_id == instance_id)
                .ok_or("标签已收回")?;
            let sid = tab.context.key.session_id.clone();
            let title = tab.context.title.clone();
            let can_split = group.tabs.len() > 1;
            (
                registry.session_candidates(&sid, &source_label),
                can_split,
                Some(title),
            )
        }
    };
    let resolved = resolve_drop_target(&app, &source_label, candidates, !is_main)?;
    let result = match resolved {
        ResolvedTarget::Same => {
            set_drag_highlight(&app, None);
            DragHoverResult {
                kind: DragTargetKind::Same,
                target_label: None,
                can_split,
            }
        }
        ResolvedTarget::Popout(target_label) => {
            set_drag_highlight(&app, Some((target_label.clone(), "merge", display_title)));
            DragHoverResult {
                kind: DragTargetKind::Popout,
                target_label: Some(target_label),
                can_split,
            }
        }
        ResolvedTarget::Main => {
            set_drag_highlight(&app, Some(("main".into(), "return", display_title)));
            DragHoverResult {
                kind: DragTargetKind::Main,
                target_label: Some("main".into()),
                can_split,
            }
        }
        ResolvedTarget::Desktop(_) => {
            set_drag_highlight(&app, None);
            DragHoverResult {
                kind: DragTargetKind::Desktop,
                target_label: None,
                can_split,
            }
        }
    };
    Ok(result)
}

#[tauri::command]
pub async fn plugin_popout_drag_cancel(_webview: Webview, app: AppHandle) -> Result<(), String> {
    set_drag_highlight(&app, None);
    Ok(())
}

#[tauri::command]
pub async fn plugin_popout_drop_tab(
    webview: Webview,
    app: AppHandle,
    instance_id: String,
) -> Result<DropOutcome, String> {
    let source_label = webview.label().to_owned();
    if !source_label.starts_with(PREFIX) {
        return Err("只能从独立窗口拖出标签".into());
    }
    let allowed = allowed_popout_url(&webview)?;
    set_drag_highlight(&app, None);
    tauri::async_runtime::spawn_blocking(move || {
        drop_tab_from_popout(&app, allowed, &source_label, &instance_id)
    })
    .await
    .map_err(|err| err.to_string())?
}

fn drop_tab_from_popout(
    app: &AppHandle,
    allowed: url::Url,
    source_label: &str,
    instance_id: &str,
) -> Result<DropOutcome, String> {
    let (candidates, tab_count) = {
        let state = entries(app)?;
        let registry = state.0.lock().map_err(|e| e.to_string())?;
        let group = registry
            .groups
            .get(source_label)
            .ok_or("插件独立窗口不存在")?;
        let tab = group
            .tabs
            .iter()
            .find(|tab| !tab.returning && tab.context.key.instance_id == instance_id)
            .ok_or("标签已收回")?;
        let sid = tab.context.key.session_id.clone();
        (
            registry.session_candidates(&sid, source_label),
            group.tabs.len(),
        )
    };
    match resolve_drop_target(app, source_label, candidates, true)? {
        ResolvedTarget::Same => Ok(DropOutcome {
            action: "none".into(),
            target_label: None,
        }),
        ResolvedTarget::Main => {
            return_window(
                app,
                source_label,
                |key| key.instance_id == instance_id,
                true,
            )?;
            focus_window(app, "main");
            Ok(DropOutcome {
                action: "returned".into(),
                target_label: Some("main".into()),
            })
        }
        ResolvedTarget::Popout(target_label) => {
            move_tab_between_popouts(app, source_label, &target_label, instance_id)?;
            Ok(DropOutcome {
                action: "merged".into(),
                target_label: Some(target_label),
            })
        }
        ResolvedTarget::Desktop(cursor) => {
            if tab_count <= 1 {
                if let Some(cursor) = cursor {
                    if let Some(window) = app.get_window(source_label) {
                        let scale = window.scale_factor().unwrap_or(1.0).max(1.0);
                        let (w, h) = window
                            .outer_size()
                            .map(|size| {
                                (
                                    f64::from(size.width) / scale,
                                    f64::from(size.height) / scale,
                                )
                            })
                            .unwrap_or((DEFAULT_WIDTH, DEFAULT_HEIGHT));
                        if let Some(pos) = clamp_window_position(app, cursor, w, h) {
                            let _ = window.set_position(pos);
                            let _ = window.set_focus();
                        }
                    }
                }
                return Ok(DropOutcome {
                    action: "moved_window".into(),
                    target_label: Some(source_label.to_owned()),
                });
            }
            let new_label =
                split_tab_to_new_popout(app, allowed, source_label, instance_id, cursor)?;
            Ok(DropOutcome {
                action: "split".into(),
                target_label: Some(new_label),
            })
        }
    }
}

fn move_tab_between_popouts(
    app: &AppHandle,
    source_label: &str,
    target_label: &str,
    instance_id: &str,
) -> Result<(), String> {
    if source_label == target_label {
        return Ok(());
    }
    let state = entries(app)?;
    // Acquire return locks in deterministic order so concurrent opposite merges cannot deadlock.
    let (lock_a, lock_b) = {
        let registry = state.0.lock().map_err(|e| e.to_string())?;
        let source_lock = registry
            .groups
            .get(source_label)
            .ok_or("源插件窗口已关闭")?
            .return_lock
            .clone();
        let target_lock = registry
            .groups
            .get(target_label)
            .ok_or("目标独立窗口已关闭")?
            .return_lock
            .clone();
        if source_label < target_label {
            (source_lock, target_lock)
        } else {
            (target_lock, source_lock)
        }
    };
    let _guard_a = lock_a.lock().map_err(|e| e.to_string())?;
    let _guard_b = lock_b.lock().map_err(|e| e.to_string())?;

    let context = {
        let mut registry = state.0.lock().map_err(|e| e.to_string())?;
        let target_session = registry
            .groups
            .get(target_label)
            .filter(|group| !group.tabs.is_empty() && !group.has_returning())
            .and_then(|group| group.session_id().map(str::to_owned))
            .ok_or("目标独立窗口不可用")?;
        let source = registry
            .groups
            .get_mut(source_label)
            .ok_or("源插件窗口已关闭")?;
        let tab = source
            .tabs
            .iter_mut()
            .find(|tab| !tab.returning && tab.context.key.instance_id == instance_id)
            .ok_or("标签已收回")?;
        if tab.context.key.session_id != target_session {
            return Err("只能合并同一会话下的独立窗口".into());
        }
        tab.returning = true;
        tab.context.clone()
    };

    if context.sandbox == SandboxKind::Webview {
        if let Err(err) =
            crate::webview_host::move_popout_page(app, &context.key, source_label, target_label)
        {
            if let Ok(mut registry) = state.0.lock() {
                if let Some(tab) = registry.groups.get_mut(source_label).and_then(|g| {
                    g.tabs
                        .iter_mut()
                        .find(|t| t.context.key.instance_id == instance_id)
                }) {
                    tab.returning = false;
                }
            }
            return Err(err);
        }
    }

    let (old_subs, prev_target_active, source_title, target_title, source_empty) = {
        let mut registry = state.0.lock().map_err(|e| e.to_string())?;
        let (mut entry, source_title, source_empty) = {
            let source = registry
                .groups
                .get_mut(source_label)
                .ok_or("源插件窗口已关闭")?;
            let entry = source.remove(instance_id).ok_or("标签已收回")?;
            let empty = source.tabs.is_empty();
            let title = (!empty).then(|| source.window_title());
            (entry, title, empty)
        };
        if source_empty {
            registry.remove_group(source_label);
        }
        entry.returning = false;
        let old_subs = std::mem::take(&mut entry.subscriptions);
        let (prev_target_active, target_title) = {
            let target = registry
                .groups
                .get_mut(target_label)
                .ok_or("目标独立窗口已关闭")?;
            let prev = target.active().map(|tab| tab.context.clone());
            target.active = instance_id.to_owned();
            target.tabs.push(entry);
            (prev, target.window_title())
        };
        registry.touch(target_label);
        (
            old_subs,
            prev_target_active,
            source_title,
            target_title,
            source_empty,
        )
    };

    unsubscribe_all(&context.key.plugin_id, old_subs);
    if let Some(prev) = prev_target_active.filter(|tab| tab.key.instance_id != instance_id) {
        crate::webview_host::hide_popout_page(app, &prev.key, target_label);
    }
    let _ = app.emit_to(
        "main",
        MOVED,
        Moved {
            instance_id: instance_id.to_owned(),
            from_label: source_label.to_owned(),
            to_label: target_label.to_owned(),
        },
    );
    sync_window_title(app, target_label, &target_title);
    changed(app, target_label);
    focus_window(app, target_label);
    if source_empty {
        if let Some(window) = app.get_window(source_label) {
            let _ = window.destroy();
        }
    } else {
        if let Some(title) = source_title {
            sync_window_title(app, source_label, &title);
        }
        changed(app, source_label);
    }
    Ok(())
}

fn split_tab_to_new_popout(
    app: &AppHandle,
    allowed: url::Url,
    source_label: &str,
    instance_id: &str,
    cursor: Option<PhysicalPosition<f64>>,
) -> Result<String, String> {
    let state = entries(app)?;
    let source_lock = {
        let registry = state.0.lock().map_err(|e| e.to_string())?;
        registry
            .groups
            .get(source_label)
            .ok_or("源插件窗口已关闭")?
            .return_lock
            .clone()
    };
    let _guard = source_lock.lock().map_err(|e| e.to_string())?;

    let (context, new_label, new_window_title) = {
        let mut registry = state.0.lock().map_err(|e| e.to_string())?;
        if registry.groups.len() >= MAX_WINDOWS {
            return Err("已达到插件独立窗口上限".into());
        }
        let context = {
            let source = registry
                .groups
                .get_mut(source_label)
                .ok_or("源插件窗口已关闭")?;
            if source.tabs.len() <= 1 {
                return Err("当前窗口只有一个标签，无法继续拆分".into());
            }
            let tab = source
                .tabs
                .iter_mut()
                .find(|tab| !tab.returning && tab.context.key.instance_id == instance_id)
                .ok_or("标签已收回")?;
            tab.returning = true;
            tab.context.clone()
        };
        let new_label = format!("{PREFIX}{}", scru128::new());
        let new_group = Group {
            tabs: vec![Entry {
                context: context.clone(),
                returning: false,
                subscriptions: HashMap::new(),
            }],
            active: instance_id.to_owned(),
            ..Group::default()
        };
        let new_window_title = new_group.window_title();
        registry.insert_group(new_label.clone(), new_group);
        (context, new_label, new_window_title)
    };

    let rollback = |state: &tauri::State<'_, PluginPopouts>| {
        if let Ok(mut registry) = state.0.lock() {
            registry.remove_group(&new_label);
            if let Some(tab) = registry.groups.get_mut(source_label).and_then(|g| {
                g.tabs
                    .iter_mut()
                    .find(|t| t.context.key.instance_id == instance_id)
            }) {
                tab.returning = false;
            }
        }
    };

    let new_window = match build_popout_window(app, &new_label, allowed, &new_window_title, cursor)
    {
        Ok(window) => window,
        Err(err) => {
            rollback(&state);
            return Err(err);
        }
    };

    if context.sandbox == SandboxKind::Webview {
        if let Err(err) =
            crate::webview_host::move_popout_page(app, &context.key, source_label, &new_label)
        {
            rollback(&state);
            let _ = new_window.destroy();
            return Err(err);
        }
    }

    let (old_subs, source_title) = {
        let mut registry = state.0.lock().map_err(|e| e.to_string())?;
        let source = registry
            .groups
            .get_mut(source_label)
            .ok_or("源插件窗口已关闭")?;
        let old_entry = source.remove(instance_id).ok_or("标签已收回")?;
        let source_title = source.window_title();
        registry.touch(&new_label);
        (old_entry.subscriptions, source_title)
    };

    unsubscribe_all(&context.key.plugin_id, old_subs);
    let _ = app.emit_to(
        "main",
        MOVED,
        Moved {
            instance_id: instance_id.to_owned(),
            from_label: source_label.to_owned(),
            to_label: new_label.clone(),
        },
    );
    sync_window_title(app, source_label, &source_title);
    changed(app, source_label);
    let _ = new_window.set_focus();
    Ok(new_label)
}

#[tauri::command]
pub async fn plugin_popout_close(
    webview: Webview,
    app: AppHandle,
    label: String,
    instance_id: Option<String>,
) -> Result<(), String> {
    if webview.label() != label {
        require_main(&webview)?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        close_window(&app, &label, |key| {
            instance_id.as_ref().is_none_or(|id| key.instance_id == *id)
        })
    })
    .await
    .map_err(|err| err.to_string())?
}

fn close_window(
    app: &AppHandle,
    label: &str,
    matches: impl Fn(&PopoutKey) -> bool,
) -> Result<(), String> {
    let state = entries(app)?;
    let lock = {
        let registry = state.0.lock().map_err(|err| err.to_string())?;
        let Some(group) = registry.groups.get(label) else {
            return Ok(());
        };
        group.return_lock.clone()
    };
    let _close_guard = lock.lock().map_err(|err| err.to_string())?;
    let (removed, empty, remaining_title) = {
        let mut registry = state.0.lock().map_err(|err| err.to_string())?;
        let Some(group) = registry.groups.get_mut(label) else {
            return Ok(());
        };
        let ids = group
            .tabs
            .iter()
            .filter(|tab| matches(&tab.context.key))
            .map(|tab| tab.context.key.instance_id.clone())
            .collect::<Vec<_>>();
        let removed = ids
            .iter()
            .filter_map(|id| group.remove(id))
            .collect::<Vec<_>>();
        let empty = group.tabs.is_empty();
        let remaining_title = (!empty).then(|| group.window_title());
        if empty {
            if registry.drag_highlighted.as_deref() == Some(label) {
                registry.drag_highlighted = None;
            }
            registry.remove_group(label);
        }
        (removed, empty, remaining_title)
    };
    if !removed.is_empty() {
        let mut instance_ids = Vec::with_capacity(removed.len());
        for entry in removed {
            let key = entry.context.key;
            unsubscribe_all(&key.plugin_id, entry.subscriptions);
            if let Err(error) = crate::plugin_instances::release_instance_resources(
                app,
                &key.plugin_id,
                &key.session_id,
                &key.instance_id,
            ) {
                tracing::warn!(
                    plugin_id = %key.plugin_id,
                    session_id = %key.session_id,
                    instance_id = %key.instance_id,
                    %error,
                    "关闭独立窗口标签时释放实例资源失败"
                );
            }
            instance_ids.push(key.instance_id);
        }
        let _ = app.emit_to(
            "main",
            CLOSED,
            Closed {
                label: label.into(),
                instance_ids,
            },
        );
    }
    if empty {
        if let Some(window) = app.get_window(label) {
            window.destroy().map_err(|err| err.to_string())?;
        }
    } else {
        if let Some(title) = remaining_title {
            sync_window_title(app, label, &title);
        }
        changed(app, label);
    }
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
        return_window(
            &app,
            &label,
            |key| instance_id.as_ref().is_none_or(|id| key.instance_id == *id),
            false,
        )
    })
    .await
    .map_err(|err| err.to_string())?
}

fn return_window(
    app: &AppHandle,
    label: &str,
    matches: impl Fn(&PopoutKey) -> bool,
    focus_main: bool,
) -> Result<(), String> {
    let state = entries(app)?;
    // Wait without holding the registry lock: WebView migration runs on the UI thread.
    // Lifecycle cleanup must not skip a window if the user is already returning a tab.
    let lock = {
        let registry = state.0.lock().map_err(|err| err.to_string())?;
        let Some(group) = registry.groups.get(label) else {
            return Ok(());
        };
        group.return_lock.clone()
    };
    let _return_guard = lock.lock().map_err(|err| err.to_string())?;
    let contexts = {
        let mut registry = state.0.lock().map_err(|err| err.to_string())?;
        let Some(group) = registry.groups.get_mut(label) else {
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
    let (removed, empty, remaining_title) = {
        let mut registry = state.0.lock().map_err(|err| err.to_string())?;
        let Some(group) = registry.groups.get_mut(label) else {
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
        let remaining_title = (!empty).then(|| group.window_title());
        if empty {
            registry.remove_group(label);
        }
        (removed, empty, remaining_title)
    };
    notify_returned(app, label, removed, focus_main);
    if empty {
        if let Some(window) = app.get_window(label) {
            window.destroy().map_err(|err| err.to_string())?;
        }
    } else {
        if let Some(title) = remaining_title {
            sync_window_title(app, label, &title);
        }
        changed(app, label);
    }
    error.map_or(Ok(()), Err)
}

fn notify_returned(app: &AppHandle, label: &str, removed: Vec<Entry>, focus: bool) {
    if removed.is_empty() {
        return;
    }
    let mut instance_ids = Vec::with_capacity(removed.len());
    for entry in removed {
        unsubscribe_all(&entry.context.key.plugin_id, entry.subscriptions);
        instance_ids.push(entry.context.key.instance_id);
    }
    let _ = app.emit_to(
        "main",
        RETURNED,
        Returned {
            label: label.into(),
            instance_ids,
            focus,
        },
    );
}

fn forget_window(app: &AppHandle, label: &str) {
    let removed_group = entries(app).ok().and_then(|state| {
        let mut registry = state.0.lock().ok()?;
        if registry.drag_highlighted.as_deref() == Some(label) {
            registry.drag_highlighted = None;
        }
        registry.remove_group(label)
    });
    if let Some(group) = removed_group {
        notify_returned(app, label, group.tabs, false);
    }
}

fn touch_window(app: &AppHandle, label: &str) {
    if let Ok(state) = entries(app) {
        if let Ok(mut registry) = state.0.lock() {
            registry.touch(label);
        }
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
                if let Err(error) = close_window(&app, &label, |_| true) {
                    tracing::warn!(%label, %error, "关闭插件窗口失败");
                }
            }));
        }
        tauri::WindowEvent::Destroyed => forget_window(window.app_handle(), window.label()),
        tauri::WindowEvent::Focused(true) => {
            touch_window(window.app_handle(), window.label());
            #[cfg(target_os = "macos")]
            if let Ok(ptr) = window.ns_window() {
                hide_macos_traffic_lights_ptr(ptr);
            }
        }
        tauri::WindowEvent::Resized(_) =>
        {
            #[cfg(target_os = "macos")]
            if let Ok(ptr) = window.ns_window() {
                hide_macos_traffic_lights_ptr(ptr);
            }
        }
        _ => {}
    }
    true
}

pub(crate) fn update_tab_title(app: &AppHandle, scope: &str, instance_id: &str, title: &str) {
    let Some(rest) = scope.strip_prefix("webview:") else {
        return;
    };
    let mut parts = rest.splitn(2, ':');
    let Some(plugin_id) = parts.next().filter(|value| !value.is_empty()) else {
        return;
    };
    let session_id = parts.next().unwrap_or_default();
    let cleaned = sanitize_title(Some(title), "");
    if cleaned.is_empty() {
        return;
    }
    let Ok(state) = entries(app) else {
        return;
    };
    let updated = {
        let Ok(mut registry) = state.0.lock() else {
            return;
        };
        let mut dirty = Vec::new();
        for (label, group) in &mut registry.groups {
            let mut changed_here = false;
            for tab in &mut group.tabs {
                let key = &tab.context.key;
                if key.plugin_id == plugin_id
                    && key.session_id == session_id
                    && key.instance_id == instance_id
                    && tab.context.title != cleaned
                {
                    tab.context.title = cleaned.clone();
                    changed_here = true;
                }
            }
            if changed_here {
                dirty.push((label.clone(), group.window_title()));
            }
        }
        dirty
    };
    for (label, window_title) in updated {
        sync_window_title(app, &label, &window_title);
        changed(app, &label);
    }
}

pub(crate) fn update_session_workspace(
    app: &AppHandle,
    session_id: &str,
    workspace: Option<String>,
) {
    if session_id.trim().is_empty() {
        return;
    }
    let normalized = workspace
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty());
    let Ok(state) = entries(app) else {
        return;
    };
    let dirty_labels = {
        let Ok(mut registry) = state.0.lock() else {
            return;
        };
        let mut dirty = Vec::new();
        for (label, group) in &mut registry.groups {
            let mut changed_here = false;
            for tab in &mut group.tabs {
                if tab.context.key.session_id == session_id && tab.context.workspace != normalized {
                    tab.context.workspace = normalized.clone();
                    changed_here = true;
                }
            }
            if changed_here {
                dirty.push(label.clone());
            }
        }
        dirty
    };
    for label in dirty_labels {
        changed(app, &label);
    }
}

#[tauri::command]
pub async fn plugin_popout_sync_workspace(
    webview: Webview,
    app: AppHandle,
    session_id: String,
    workspace: Option<String>,
) -> Result<(), String> {
    require_main(&webview)?;
    update_session_workspace(&app, &session_id, workspace);
    Ok(())
}

#[tauri::command]
pub async fn plugin_popout_sync_theme(
    webview: Webview,
    app: AppHandle,
    theme: String,
) -> Result<(), String> {
    require_main(&webview)?;
    if !matches!(theme.as_str(), "light" | "dark" | "system") {
        return Err("主题参数无效".into());
    }
    let labels = {
        let state = entries(&app)?;
        let registry = state.0.lock().map_err(|e| e.to_string())?;
        registry.order.clone()
    };
    for label in labels {
        let _ = app.emit_to(&label, THEME_CHANGED, &theme);
    }
    Ok(())
}

pub(crate) fn accepts_layout(app: &AppHandle, label: &str, key: &PopoutKey) -> bool {
    entries(app)
        .ok()
        .and_then(|state| {
            let registry = state.0.lock().ok()?;
            registry
                .groups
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
        .groups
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
    app.emit_to(
        "main",
        "app:open_plugin",
        serde_json::json!({
            "plugin_id": key.plugin_id,
            "contribution_id": key.contribution_id,
            "session_id": key.session_id,
            "title": contribution.title,
            "sandbox": contribution.sandbox,
            "multi": contribution.open_mode == tiangong_plugin_runtime::OpenMode::Multi,
            "instance_resources": contribution.instance_resources,
            "new_instance": true,
            "popout_target": label
        }),
    )
    .map_err(|err| err.to_string())
}

pub(crate) fn page_destination(
    app: &AppHandle,
    plugin: &str,
    session: &str,
    id: &str,
) -> Option<(String, PopoutKey)> {
    let state = entries(app).ok()?;
    let registry = state.0.lock().ok()?;
    registry.groups.iter().find_map(|(label, group)| {
        group
            .tabs
            .iter()
            .find(|tab| {
                let key = &tab.context.key;
                !tab.returning
                    && tab.context.sandbox == SandboxKind::Webview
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
        Ok(registry) => registry
            .groups
            .iter()
            .filter(|(_, group)| group.tabs.iter().any(|tab| matches(&tab.context.key)))
            .map(|(label, _)| label.clone())
            .collect::<Vec<_>>(),
        Err(_) => return,
    };
    for label in targets {
        if let Err(error) = return_window(app, &label, &matches, false) {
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

/// Never take a layout destination from plugin JS. The bridge sets this on its worker.
#[cfg(target_os = "macos")]
pub(crate) fn layout_window() -> Option<String> {
    CALLER.with(|caller| {
        let origin = caller.borrow();
        let (label, _) = origin.as_ref()?;
        (label == "main" || label.starts_with(PREFIX)).then(|| label.clone())
    })
}

impl Registry {
    fn owns_native_tab(
        &self,
        label: &str,
        plugin: &str,
        session: &str,
        instance: &str,
        hidden: bool,
    ) -> bool {
        let owner = self.groups.iter().find(|(_, group)| {
            group.tabs.iter().any(|entry| {
                let key = &entry.context.key;
                key.plugin_id == plugin
                    && key.session_id == session
                    && key.instance_id == instance
                    && !entry.returning
            })
        });
        match owner {
            None => label == "main",
            Some((owner, group)) => {
                owner == label
                    && (hidden
                        || group
                            .active()
                            .is_some_and(|tab| tab.context.key.instance_id == instance))
            }
        }
    }
}

/// Check again at dispatch: the tab may have moved since sampling or unmount.
pub(crate) fn native_sync_payload(
    app: &AppHandle,
    label: &str,
    plugin: &str,
    session: &str,
    instance: &str,
    payload: &str,
) -> Result<Option<String>, String> {
    let mut data: serde_json::Value = serde_json::from_str(payload).map_err(|e| e.to_string())?;
    if data["instance_id"] != instance || data["session_id"] != session {
        return Err("原生窗口实例归属不匹配".into());
    }
    let hidden = data["anchor"]["state"] == "hidden";
    let state = entries(app)?;
    let registry = state.0.lock().map_err(|e| e.to_string())?;
    if !registry.owns_native_tab(label, plugin, session, instance, hidden) {
        return Ok(None);
    }
    // Serialize ownership decisions, not IPC. Delivery across main and Pop queues can reorder.
    static SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let seq = SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    drop(registry);
    data["layout_seq"] = seq.into();
    data["layout_owner"] = label.into();
    Ok(Some(data.to_string()))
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
    let registry = state.0.lock().ok()?;
    CALLER.with(|caller| {
        let caller = caller.borrow();
        let (label, id) = caller.as_ref()?;
        let tab = registry
            .groups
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
                | "plugin_popout_reorder"
                | "plugin_popout_drag_hover"
                | "plugin_popout_drag_cancel"
                | "plugin_popout_drop_tab"
                | "plugin_popout_new_tab"
                | "plugin_popout_window_action"
                | "plugin_popout_close"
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
    let Ok(mut registry) = state.0.lock() else {
        return false;
    };
    let Some(tab) = registry.groups.get_mut(webview.label()).and_then(|g| {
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
    let Ok(mut registry) = state.0.lock() else {
        return false;
    };
    let Some(tab) = registry.groups.get_mut(webview.label()).and_then(|g| {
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
    let registry = state.0.lock().map_err(|e| e.to_string())?;
    let group = registry
        .groups
        .get(webview.label())
        .ok_or("插件窗口已收回")?;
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

    fn sample_entry(session: &str, id: &str, title: &str) -> Entry {
        Entry {
            context: TabContext {
                key: PopoutKey {
                    plugin_id: id.into(),
                    contribution_id: "app".into(),
                    session_id: session.into(),
                    instance_id: id.into(),
                },
                sandbox: SandboxKind::Shadow,
                title: title.into(),
                workspace: None,
            },
            returning: false,
            subscriptions: HashMap::new(),
        }
    }

    #[test]
    fn popout_only_exposes_shell_commands() {
        for command in [
            "plugin_popout_context",
            "plugin_popout_activate",
            "plugin_popout_reorder",
            "plugin_popout_drag_hover",
            "plugin_popout_drag_cancel",
            "plugin_popout_drop_tab",
            "plugin_popout_close",
            "plugin_popout_return",
            "bridge_call",
        ] {
            assert!(allows_app_command("plugin-popout-1", command));
        }
        for command in [
            "plugin_popout_open",
            "plugin_popout_drop_from_main",
            "plugin_popout_sync_workspace",
            "plugin_popout_sync_theme",
            "delete_session",
            "reload_plugin",
            "plugin_instance_closed",
        ] {
            assert!(!allows_app_command("plugin-popout-1", command));
            assert!(allows_app_command("main", command));
        }
    }

    #[test]
    fn native_anchor_follows_only_its_current_window() {
        let mut registry = Registry::default();
        let owns =
            |r: &Registry, label: &str, hidden| r.owns_native_tab(label, "a", "s", "a", hidden);
        assert!(owns(&registry, "main", false));
        registry.insert_group(
            "plugin-popout-one".into(),
            Group {
                tabs: vec![sample_entry("s", "a", "A"), sample_entry("s", "b", "B")],
                active: "a".into(),
                ..Group::default()
            },
        );
        assert!(!owns(&registry, "main", true));
        assert!(owns(&registry, "plugin-popout-one", false));
        assert!(!owns(&registry, "plugin-popout-two", false));
        registry.groups.get_mut("plugin-popout-one").unwrap().active = "b".into();
        assert!(!owns(&registry, "plugin-popout-one", false));
        assert!(owns(&registry, "plugin-popout-one", true));
        registry.remove_group("plugin-popout-one");
        assert!(!owns(&registry, "plugin-popout-one", true));
        assert!(owns(&registry, "main", false));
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
            group.tabs.push(sample_entry("s", id, id));
        }
        group.active = "b".into();
        assert!(group.remove("unknown").is_none());
        assert_eq!(group.remove("b").unwrap().context.key.instance_id, "b");
        assert_eq!(group.active, "c");
        group.remove("c");
        assert_eq!(group.active, "a");
    }

    #[test]
    fn group_reorders_tabs_within_bounds() {
        let mut group = Group::default();
        for id in ["a", "b", "c"] {
            group.tabs.push(sample_entry("s", id, id));
        }
        assert!(group.reorder("a", 2));
        let ids: Vec<&str> = group
            .tabs
            .iter()
            .map(|t| t.context.key.instance_id.as_str())
            .collect();
        assert_eq!(ids, vec!["b", "c", "a"]);
        assert!(!group.reorder("a", 99));
        assert!(group.reorder("a", 0));
        let ids: Vec<&str> = group
            .tabs
            .iter()
            .map(|t| t.context.key.instance_id.as_str())
            .collect();
        assert_eq!(ids, vec!["a", "b", "c"]);
    }

    #[test]
    fn registry_prefers_last_active_popout_for_session_and_falls_back_on_remove() {
        let mut registry = Registry::default();
        registry.insert_group(
            "plugin-popout-1".into(),
            Group {
                tabs: vec![sample_entry("s1", "a", "A")],
                active: "a".into(),
                ..Group::default()
            },
        );
        registry.insert_group(
            "plugin-popout-2".into(),
            Group {
                tabs: vec![sample_entry("s1", "b", "B")],
                active: "b".into(),
                ..Group::default()
            },
        );
        registry.insert_group(
            "plugin-popout-other".into(),
            Group {
                tabs: vec![sample_entry("s2", "c", "C")],
                active: "c".into(),
                ..Group::default()
            },
        );
        assert_eq!(
            registry.preferred_target("s1", None).as_deref(),
            Some("plugin-popout-2")
        );
        registry.touch("plugin-popout-1");
        assert_eq!(
            registry.preferred_target("s1", None).as_deref(),
            Some("plugin-popout-1")
        );
        assert_eq!(
            registry.session_candidates("s1", "plugin-popout-1"),
            vec!["plugin-popout-2".to_string()]
        );
        registry.remove_group("plugin-popout-1");
        assert_eq!(
            registry.preferred_target("s1", None).as_deref(),
            Some("plugin-popout-2")
        );
        assert_eq!(
            registry.preferred_target("s2", None).as_deref(),
            Some("plugin-popout-other")
        );
    }

    #[test]
    fn window_title_and_sanitize_format_cleanly() {
        assert_eq!(sanitize_title(Some("  GitHub\n\t "), "浏览器"), "GitHub");
        assert_eq!(sanitize_title(Some("   "), "浏览器"), "浏览器");
        assert_eq!(format_window_title("GitHub", 1), "GitHub — 天工 App");
        assert_eq!(format_window_title("GitHub", 3), "GitHub (+2) — 天工 App");
        assert_eq!(format_window_title("", 1), "天工 App");
    }

    #[test]
    fn clamp_position_keeps_window_inside_work_area() {
        let area = WorkArea {
            position: PhysicalPosition::new(0, 25),
            width: 1920,
            height: 1055,
            scale: 1.0,
        };
        let pos = clamp_position_in_area(
            PhysicalPosition::new(2500.0, 1400.0),
            WorkArea {
                position: area.position,
                width: area.width,
                height: area.height,
                scale: area.scale,
            },
            (1000.0, 720.0),
        );
        assert_eq!(pos.x, 920);
        assert_eq!(pos.y, 360);
        let top_left =
            clamp_position_in_area(PhysicalPosition::new(10.0, 10.0), area, (1000.0, 720.0));
        assert_eq!(top_left.x, 0);
        assert_eq!(top_left.y, 25);
    }
}
