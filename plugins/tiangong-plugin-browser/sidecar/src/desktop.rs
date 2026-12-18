use std::{collections::HashMap, sync::Arc, time::Duration};

use anyhow::{Context, Result, bail, ensure};
#[cfg(target_os = "macos")]
use objc2::{MainThreadMarker, rc::Retained};
#[cfg(target_os = "macos")]
use objc2_web_kit::{WKWebViewConfiguration, WKWebsiteDataStore};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
#[cfg(target_os = "macos")]
use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
use tao::{
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    window::{Window, WindowBuilder, WindowId},
};
#[cfg(target_os = "macos")]
use wry::{WebViewBuilderExtDarwin, WebViewBuilderExtMacos, WebViewExtMacOS};
#[cfg(not(target_os = "macos"))]
#[path = "standalone.rs"]
mod standalone;
#[cfg(not(target_os = "macos"))]
use standalone::{Anchor, DockContent, DockWindow, Mode, Presentation};
#[cfg(any(not(target_os = "macos"), test))]
#[path = "placement.rs"]
mod placement;
#[cfg(any(not(target_os = "macos"), test))]
#[path = "visibility.rs"]
mod visibility;
#[cfg(target_os = "macos")]
use tiangong_plugin_sidecar::docking::{
    Anchor, DockContent, DockDriver, DockWindow, LayoutOrigin, Mode, Presentation,
};
use tiangong_plugin_sidecar::{
    SidecarService,
    protocol::{ErrorCode, Request, Response},
};
use tokio::sync::oneshot;
use url::Url;
#[cfg(not(target_os = "macos"))]
use visibility::LayoutOrigin;
use wry::{
    NewWindowResponse, PageLoadEvent, PermissionResponse, Rect, WebView, WebViewBuilder,
    dpi::{LogicalPosition, LogicalSize},
};
#[cfg(all(target_os = "macos", feature = "dev-preview"))]
use {
    objc2_app_kit::NSWindow, tao::platform::macos::WindowExtMacOS,
    tiangong_plugin_sidecar::docking::Frame,
};

use crate::protocol::{InstanceKey, allowed_page_url, normalize_url};

#[path = "history.rs"]
mod history;
#[cfg(feature = "dev-preview")]
#[path = "preview.rs"]
mod preview;
#[path = "profile.rs"]
mod profile;
#[cfg(target_os = "macos")]
#[path = "shortcuts.rs"]
mod shortcuts;
#[path = "tools.rs"]
mod tools;
#[cfg(feature = "dev-preview")]
pub use preview::run as run_preview;

const PAGE_SCRIPT: &str = include_str!("page-bridge.js");
const TOOLBAR: &str = include_str!("toolbar.html");
const DEFAULT_TOOLBAR_HEIGHT: f64 = 43.0;

#[derive(Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Theme {
    Light,
    Dark,
}

type Reply = oneshot::Sender<Result<Value>>;

enum Message {
    Request(Request, Reply),
    Toolbar(WindowId, String),
    Loaded(WindowId, bool, String),
    Title(WindowId, String),
    Navigate(WindowId, String),
    #[cfg(target_os = "macos")]
    Zoom(&'static str),
    Annotation(WindowId, u64, u64, String),
    #[cfg(all(feature = "dev-preview", not(target_os = "macos")))]
    Probe,
    Stop(i32),
}

#[cfg(target_os = "macos")]
type Store = Retained<WKWebsiteDataStore>;
#[cfg(not(target_os = "macos"))]
type Store = wry::WebContext;
type Tab = DockWindow<Browser>;
struct Browser {
    toolbar: WebView,
    page: WebView,
    // WebView2 otherwise writes beside the executable, including in private mode.
    #[cfg(windows)]
    _private_dir: tempfile::TempDir,
    preview_dock: bool,
    #[cfg(target_os = "linux")]
    gtk_layout: std::rc::Rc<std::cell::Cell<(i32, bool)>>,
    toolbar_height: f64,
    history_open: bool,
    request_new: bool,
    annotating: bool,
    annotation_epoch: u64,
    background: bool,
    last_layout: Option<(f64, f64, f64, f64)>,
    theme: Option<Theme>,
    url: String,
    title: String,
    zoom: f64,
    loaded: bool,
    navigation: u64,
    status: String,
}

impl DockContent for Browser {
    fn layout(&mut self, window: &Window) {
        let size = window.inner_size().to_logical::<f64>(window.scale_factor());
        if size.width < 1.0 || size.height < 2.0 {
            return;
        }
        let top = self.toolbar_height.min(size.height - 1.0);
        let bar = if self.history_open { size.height } else { top };
        #[cfg(target_os = "linux")]
        self.gtk_layout
            .set((self.toolbar_height as i32, self.history_open));
        let layout = (size.width, size.height, bar, window.scale_factor());
        if self.last_layout == Some(layout) {
            return;
        }
        self.last_layout = None;
        if self
            .toolbar
            .set_bounds(bounds(0.0, size.width, bar))
            .is_ok()
            && self
                .page
                .set_bounds(bounds(top, size.width, size.height - top))
                .is_ok()
        {
            self.last_layout = Some(layout);
        }
    }
}
impl Browser {
    fn create_tab(
        event_loop: &EventLoopWindowTarget<Message>,
        proxy: &EventLoopProxy<Message>,
        #[cfg(target_os = "macos")] profile_id: Option<[u8; 16]>,
        store: &mut Option<Store>,
    ) -> Result<Tab> {
        let builder = WindowBuilder::new();
        #[cfg(windows)]
        let builder = {
            use tao::platform::windows::WindowBuilderExtWindows;
            // SetWindowPos sizes the outer frame. Tao's undecorated shadow adds
            // DPI-dependent non-client insets, shrinking the docked WebView.
            builder.with_focused(false).with_undecorated_shadow(false)
        };
        let window = builder
            .with_title("天工 · 浏览器")
            .with_visible(false)
            .with_inner_size(LogicalSize::new(1000.0, 730.0))
            .build(event_loop)?;
        let id = window.id();
        let send = proxy.clone();
        #[cfg(target_os = "linux")]
        let fixed = {
            use gtk::prelude::*;
            use tao::platform::unix::WindowExtUnix;
            let fixed = gtk::Fixed::new();
            window
                .default_vbox()
                .context("缺少 GTK 窗口容器")?
                .pack_start(&fixed, true, true, 0);
            fixed.show();
            fixed
        };
        let build = |builder: WebViewBuilder<'_>| {
            #[cfg(target_os = "linux")]
            {
                use wry::WebViewBuilderExtUnix;
                builder.build_gtk(&fixed)
            }
            #[cfg(not(target_os = "linux"))]
            {
                builder.build_as_child(&window)
            }
        };
        #[cfg(windows)]
        let private_dir = tempfile::tempdir()?;
        #[cfg(windows)]
        let mut private_context = wry::WebContext::new(Some(private_dir.path().join("toolbar")));
        #[cfg(windows)]
        let toolbar = WebViewBuilder::new_with_web_context(&mut private_context);
        #[cfg(not(windows))]
        let toolbar = WebViewBuilder::new();
        #[cfg(target_os = "macos")]
        let toolbar = toolbar.with_accept_first_mouse(true);
        let toolbar = build(
            toolbar
                .with_html(TOOLBAR)
                .with_incognito(true)
                .with_focused(false)
                .with_bounds(bounds(0.0, 1000.0, DEFAULT_TOOLBAR_HEIGHT))
                // Only bundled toolbar HTML can send native commands. It cannot navigate to a site.
                .with_navigation_handler(|url| url == "about:blank")
                .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
                .with_ipc_handler(move |request| {
                    let _ = send.send_event(Message::Toolbar(id, request.body().clone()));
                }),
        )?;
        let load = proxy.clone();
        let title = proxy.clone();
        let navigate = proxy.clone();
        // No IPC handler or host bridge is exposed to arbitrary web pages.
        #[cfg(target_os = "macos")]
        let builder = WebViewBuilder::new().with_accept_first_mouse(true);
        // Keep the native store alive even with zero tabs. A UUID alone does not
        // keep WebKit's network session alive. Never share the script controller.
        #[cfg(target_os = "macos")]
        let page = match (store.as_deref(), profile_id) {
            (Some(shared), _) => {
                let mtm = MainThreadMarker::new().context("浏览器必须在主线程创建")?;
                // SAFETY: a fresh configuration and a live store on the AppKit thread.
                let config = unsafe {
                    let config = WKWebViewConfiguration::new(mtm);
                    config.setWebsiteDataStore(shared);
                    config
                };
                builder.with_webview_configuration(config)
            }
            (None, Some(id)) => builder.with_data_store_identifier(id),
            (None, None) => builder.with_incognito(true),
        };
        #[cfg(windows)]
        let mut preview_context;
        #[cfg(not(target_os = "macos"))]
        let page = match store.as_mut() {
            Some(context) => WebViewBuilder::new_with_web_context(context),
            #[cfg(windows)]
            None => {
                preview_context = wry::WebContext::new(Some(private_dir.path().join("preview")));
                WebViewBuilder::new_with_web_context(&mut preview_context).with_incognito(true)
            }
            #[cfg(not(windows))]
            None => WebViewBuilder::new().with_incognito(true),
        };
        let page = build(
            page.with_url("about:blank")
                .with_focused(false)
                .with_bounds(bounds(
                    DEFAULT_TOOLBAR_HEIGHT,
                    1000.0,
                    730.0 - DEFAULT_TOOLBAR_HEIGHT,
                ))
                .with_initialization_script(PAGE_SCRIPT)
                .with_navigation_handler(|url| {
                    Url::parse(&url).is_ok_and(|url| allowed_page_url(&url))
                })
                .with_permission_handler(|_| PermissionResponse::Deny)
                .with_download_started_handler(|_, _| false)
                .with_document_title_changed_handler(move |value| {
                    let _ = title.send_event(Message::Title(id, value));
                })
                .with_on_page_load_handler(move |event, url| {
                    let _ = load.send_event(Message::Loaded(
                        id,
                        matches!(event, PageLoadEvent::Finished),
                        url,
                    ));
                })
                .with_new_window_req_handler(move |url, _| {
                    let _ = navigate.send_event(Message::Navigate(id, url));
                    NewWindowResponse::Deny
                }),
        )?;
        #[cfg(target_os = "macos")]
        if let Some(expected) = profile_id {
            // SAFETY: only macOS 14+ produces a profile ID. Read the configuration
            // actually bound by WebKit, not a new store looked up by identifier.
            let bound = unsafe { page.webview().configuration().websiteDataStore() };
            ensure!(
                unsafe {
                    bound.isPersistent()
                        && bound
                            .identifier()
                            .is_some_and(|id| id.as_bytes() == expected)
                },
                "浏览器未绑定预期的持久化数据仓"
            );
            store.get_or_insert(bound);
        }
        #[cfg(target_os = "linux")]
        let gtk_layout = {
            // Wry sets GtkFixed child minimums to the initial 1000x730 bounds.
            // A narrow dock must be able to shrink below the preview's initial size.
            use gtk::prelude::*;
            use wry::WebViewExtUnix;
            for view in [&toolbar, &page] {
                let widget = view.webview();
                widget.set_size_request(1, 1);
                fixed.move_(&widget, 0, 0);
            }
            // GtkFixed may allocate again after Wry sets bounds (e.g. after mapping).
            let layout =
                std::rc::Rc::new(std::cell::Cell::new((DEFAULT_TOOLBAR_HEIGHT as i32, false)));
            let state = layout.clone();
            let bar = toolbar.webview().downgrade();
            let content = page.webview().downgrade();
            fixed.connect_size_allocate(move |_, a| {
                let (Some(bar), Some(content)) = (bar.upgrade(), content.upgrade()) else {
                    return;
                };
                let (height, open) = state.get();
                let w = a.width();
                let h = a.height();
                if w < 1 || h < 2 {
                    return;
                }
                let top = height.min(h - 1);
                bar.size_allocate(&gtk::Allocation::new(0, 0, w, if open { h } else { top }));
                content.size_allocate(&gtk::Allocation::new(0, top, w, h - top));
            });
            layout
        };
        Ok(DockWindow::new(
            window,
            Self {
                toolbar,
                page,
                #[cfg(windows)]
                _private_dir: private_dir,
                preview_dock: false,
                #[cfg(target_os = "linux")]
                gtk_layout,
                toolbar_height: DEFAULT_TOOLBAR_HEIGHT,
                history_open: false,
                request_new: false,
                annotating: false,
                annotation_epoch: 0,
                background: false,
                last_layout: None,
                theme: None,
                url: "about:blank".into(),
                title: String::new(),
                zoom: 1.0,
                loaded: true,
                navigation: 0,
                status: String::new(),
            },
        ))
    }
    fn toolbar(&self, follow: bool) {
        let back = self.page.can_go_back().unwrap_or(false);
        let forward = self.page.can_go_forward().unwrap_or(false);
        let payload = json!({"url": self.url, "message": self.status, "zoom": self.zoom,
            "title": self.title, "loading": !self.loaded, "annotating": self.annotating, "back": back, "forward": forward,
            "follow": follow, "previewDock": self.preview_dock, "theme": self.theme});
        let _ = self
            .toolbar
            .evaluate_script(&format!("window.updateToolbar?.({payload})"));
    }

    fn annotation(
        &mut self,
        id: WindowId,
        proxy: EventLoopProxy<Message>,
        extract: bool,
    ) -> Result<()> {
        let script = if extract {
            r#"(() => {
                const a = window.__tiangong_bridge.annotation;
                const groups = a.extractAnnotatedElements().elements;
                const rows = groups.flatMap(g => g.elements || []).slice(0, 200);
                return {ok: true, active: true, rows: rows.map(e => ({
                    tag: String(e.tag || '').slice(0, 80),
                    text: String(e.text || '').slice(0, 500),
                    selector: String(e.selector || '').slice(0, 1000)
                }))};
            })()"#
        } else if self.annotating {
            "({ok:window.__tiangong_bridge.annotation.stop().ok, active:false})"
        } else {
            "({ok:window.__tiangong_bridge.annotation.start('rect').ok, active:true})"
        };
        self.annotation_epoch = self.annotation_epoch.wrapping_add(1);
        let epoch = self.annotation_epoch;
        let navigation = self.navigation;
        self.page
            .evaluate_script_with_callback(script, move |raw| {
                let _ = proxy.send_event(Message::Annotation(id, navigation, epoch, raw));
            })?;
        Ok(())
    }

    fn navigate(&mut self, raw: &str) -> Result<()> {
        let url = normalize_url(raw)?;
        self.page.load_url(url.as_str())?;
        self.url = url.to_string();
        self.title.clear();
        self.loaded = false;
        self.navigation = self.navigation.wrapping_add(1);
        self.status.clear();

        Ok(())
    }
}
fn close_history(tab: &mut Tab) {
    if !tab.content.history_open {
        return;
    }
    tab.content.history_open = false;
    tab.layout();
    let _ = tab.content.page.set_visible(true);
    let _ = tab
        .content
        .toolbar
        .evaluate_script("window.closeHistory?.()");
}

fn bounds(y: f64, width: f64, height: f64) -> Rect {
    Rect {
        position: LogicalPosition::new(0.0, y).into(),
        size: LogicalSize::new(width, height).into(),
    }
}

struct State {
    history: history::History,
    initialized: bool,
    #[cfg(target_os = "macos")]
    profile_id: Option<[u8; 16]>,
    zoom: f64,
    data_dir: Option<std::path::PathBuf>,
    tabs: HashMap<InstanceKey, Tab>,
    // Keep the native context alive until every page is dropped.
    store: Option<Store>,
    active: HashMap<String, String>,
    host_pid: u32,
    proxy: EventLoopProxy<Message>,
}

impl State {
    // listInstances and handshake only inspect live resources. Do not reopen
    // URLs or touch browser storage until a caller actually needs a page.
    fn open_data(&mut self) -> Result<()> {
        if self.initialized {
            return Ok(());
        }
        if let Some(dir) = self.data_dir.as_deref() {
            #[cfg(target_os = "macos")]
            {
                self.profile_id = profile::store(Some(dir), objc2::available!(macos = 14.0))?;
            }
            #[cfg(not(target_os = "macos"))]
            {
                let id = profile::store(Some(dir), true)?.context("缺少站点数据仓标识")?;
                let path = dir
                    .join(std::env::consts::OS)
                    .join(uuid::Uuid::from_bytes(id).to_string());
                std::fs::create_dir_all(&path)?;
                self.store = Some(wry::WebContext::new(Some(path)));
            }
            let root = tiangong_plugin_sidecar::storage::storage_root();
            self.zoom = profile::zoom(dir, &root.join("browser-zoom.json"));
            self.history = history::History::open(dir, &root.join("browser-history.json"))
                .unwrap_or_else(|err| {
                    eprintln!("浏览历史不可用，仅保留本次记录：{err}");
                    history::History::default()
                });
        }
        self.initialized = true;
        Ok(())
    }
    fn key_for_window(&self, id: WindowId) -> Option<InstanceKey> {
        self.tabs
            .iter()
            .find(|(_, tab)| tab.id() == id)
            .map(|(key, _)| key.clone())
    }

    fn ensure_tab(
        &mut self,
        key: &InstanceKey,
        target: &EventLoopWindowTarget<Message>,
    ) -> Result<&mut Tab> {
        key.check()?;
        if !self.tabs.contains_key(key) {
            ensure!(self.tabs.len() < 48, "浏览器标签数已达上限");
            self.open_data()?;
            let mut tab = Browser::create_tab(
                target,
                &self.proxy,
                #[cfg(target_os = "macos")]
                self.profile_id,
                &mut self.store,
            )?;
            if self.zoom != 1.0 {
                tab.content.page.zoom(self.zoom)?;
                tab.content.zoom = self.zoom;
            }
            self.tabs.insert(key.clone(), tab);
        }
        Ok(self.tabs.get_mut(key).expect("tab exists"))
    }

    fn status(tab: &Tab) -> Value {
        let mode = match tab.mode() {
            Mode::Tracked => "tracked",
            Mode::Floating => "window",
            Mode::Hidden => "hidden",
        };
        json!({"url": tab.content.url, "title": tab.content.title, "loaded": tab.content.loaded,
            "navigation": tab.content.navigation, "follow": tab.follows_host(), "mode":mode})
    }

    fn remove(&mut self, key: &InstanceKey) {
        self.tabs.remove(key);
        if self.active.get(&key.session_id) == Some(&key.instance_id) {
            self.active.remove(&key.session_id);
        }
    }

    fn request(&mut self, request: Request, target: &EventLoopWindowTarget<Message>, reply: Reply) {
        if request.operation == "evaluatePage" {
            self.eval(request.payload, reply);
            return;
        }
        let _ = reply.send(self.apply(&request.operation, request.payload, target));
    }

    fn apply(
        &mut self,
        op: &str,
        value: Value,
        target: &EventLoopWindowTarget<Message>,
    ) -> Result<Value> {
        match op {
            "listInstances" => {
                let session = value["session_id"].as_str().context("缺少会话编号")?;
                return Ok(
                    json!({"instances": self.tabs.iter().filter(|(key, _)| key.session_id == session)
                    .map(|(key, tab)| json!({"instance_id": key.instance_id, "url": tab.content.url, "title": tab.content.title})).collect::<Vec<_>>() }),
                );
            }
            #[cfg(feature = "dev-preview")]
            "closeSession" => {
                let session = value["session_id"].as_str().context("缺少会话编号")?;
                self.tabs.retain(|key, _| key.session_id != session);
                self.active.remove(session);
                return Ok(json!({"ok":true}));
            }
            "activeInstance" => {
                let session = value["session_id"].as_str().context("缺少会话编号")?;
                return Ok(json!({"instance_id": self.active.get(session)}));
            }
            _ => {}
        }
        let key: InstanceKey = serde_json::from_value(value.clone())?;
        key.check()?;
        let host_pid = self.host_pid;
        match op {
            "instanceClosed" => self.remove(&key),
            "syncAnchor" => {
                let anchor: Anchor = serde_json::from_value(value["anchor"].clone())?;
                if matches!(anchor, Anchor::Hidden) && !self.tabs.contains_key(&key) {
                    return Ok(json!({"mode":"hidden", "follow":true}));
                }
                let active = !matches!(anchor, Anchor::Hidden);
                let origin: LayoutOrigin = serde_json::from_value(value.clone())?;
                if let Some(tab) = self.tabs.get(&key)
                    && !tab.accepts(&origin)
                {
                    return Ok(Self::status(tab));
                }
                // A Pop and the main window can each have an active native tab.
                if active {
                    for (other, tab) in &mut self.tabs {
                        if *other != key && tab.occupies(&origin) {
                            if !tab.accepts(&origin) {
                                return Ok(json!({"mode":"hidden", "follow":true}));
                            }
                            tab.update_anchor(Anchor::Hidden, host_pid)?;
                        }
                    }
                }
                let tab = self.ensure_tab(&key, target)?;
                let activated = active
                    && (!tab.occupies(&origin)
                        || (tab.mode() == Mode::Hidden && tab.follows_host()));
                tab.sync_anchor(origin, anchor, host_pid)?;
                if active {
                    tab.content.background = false;
                }
                let theme = serde_json::from_value::<Theme>(value["theme"].clone()).ok();
                if theme != tab.content.theme {
                    tab.content.theme = theme;
                    tab.content.toolbar(tab.follows_host());
                }
                let mut state = Self::status(tab);
                if std::mem::take(&mut tab.content.request_new) && active {
                    state["request_new"] = json!(true);
                }
                // A lease renewal in another Pop must not steal the tool target.
                if activated {
                    self.active.insert(key.session_id, key.instance_id);
                }
                return Ok(state);
            }
            "setPresentation" => {
                let presentation = serde_json::from_value(value["presentation"].clone())
                    .context("无效的标签呈现方式")?;
                let tab = self.tabs.get_mut(&key).context("浏览器标签不存在")?;
                tab.set_presentation(presentation, host_pid)?;
                tab.content.toolbar(tab.follows_host());
                self.active.insert(key.session_id, key.instance_id);
                return Ok(Self::status(tab));
            }
            "navigateTab" => {
                let tab = self.ensure_tab(&key, target)?;
                close_history(tab);
                tab.content.background = value["background"].as_bool().unwrap_or(false);
                tab.content
                    .navigate(value["url"].as_str().context("缺少网址")?)?;
                tab.content.toolbar(tab.follows_host());
                if value["show"].as_bool() == Some(true) {
                    tab.set_presentation(Presentation::Window, host_pid)?;
                }
                let state = Self::status(tab);
                if value["background"].as_bool() != Some(true) {
                    self.active.insert(key.session_id, key.instance_id);
                }
                return Ok(state);
            }
            "tabStatus" => {
                return self
                    .tabs
                    .get(&key)
                    .map(Self::status)
                    .context("浏览器标签不存在");
            }
            _ => bail!("不支持的浏览器操作 {op}"),
        }
        Ok(json!({"ok":true}))
    }

    fn eval(&self, value: Value, reply: Reply) {
        let result = (|| {
            let key: InstanceKey = serde_json::from_value(value.clone())?;
            key.check()?;
            let tab = self.tabs.get(&key).context("浏览器标签不存在")?;
            ensure!(tab.content.loaded, "网页正在加载");
            if let Some(expected) = value["navigation"].as_u64() {
                ensure!(tab.content.navigation == expected, "网页已被其他导航替换");
            }
            let script = value["js"].as_str().context("缺少页面脚本")?;
            ensure!(script.len() <= 256 * 1024, "页面脚本过长");
            Ok((tab, script))
        })();
        let (tab, script) = match result {
            Ok(pair) => pair,
            Err(error) => {
                let _ = reply.send(Err(error));
                return;
            }
        };
        if reply.is_closed() {
            return;
        }
        let reply = Arc::new(std::sync::Mutex::new(Some(reply)));
        let callback = Arc::clone(&reply);
        if let Err(error) = tab
            .content
            .page
            .evaluate_script_with_callback(script, move |raw| {
                if let Some(reply) = callback.lock().unwrap().take() {
                    let value = serde_json::from_str(&raw).unwrap_or(Value::String(raw));
                    let _ = reply.send(Ok(value));
                }
            })
            && let Some(reply) = reply.lock().unwrap().take()
        {
            let _ = reply.send(Err(error.into()));
        }
    }

    fn zoom_all(&mut self, action: &str) {
        let step = match action {
            "zoomIn" => 0.1,
            "zoomOut" => -0.1,
            _ => 0.0,
        };
        let next = if step == 0.0 {
            1.0
        } else {
            ((self.zoom + step) * 100.0).round().clamp(25., 500.) / 100.0
        };
        if next == self.zoom {
            return;
        }
        self.zoom = next;
        let failed = self
            .data_dir
            .as_deref()
            .is_some_and(|dir| profile::save_zoom(dir, next).is_err());
        for tab in self.tabs.values_mut() {
            if tab.content.page.zoom(next).is_ok() {
                tab.content.zoom = next;
                if failed {
                    tab.content.status = "缩放设置无法保存".into();
                }
            } else {
                tab.content.status = "页面缩放失败".into();
            }
            tab.content.toolbar(tab.follows_host());
        }
    }

    fn toolbar(&mut self, key: &InstanceKey, body: &str) {
        let Ok(value) = serde_json::from_str::<Value>(body) else {
            return;
        };
        let Some(tab) = self.tabs.get_mut(key) else {
            return;
        };
        let action = value["action"].as_str();
        if matches!(action, Some("history" | "historyRemove" | "historyClear")) {
            match action {
                Some("historyRemove") => self
                    .history
                    .remove(value["url"].as_str().unwrap_or_default()),
                Some("historyClear") => self.history.clear(),
                _ => {}
            }
            let query = value["query"].as_str().unwrap_or_default();
            let offset = value["offset"].as_u64().unwrap_or_default() as usize;
            let visits = self.history.page(query, offset);
            let response = json!({"visits": visits, "query": query, "offset": offset});
            if !tab.content.history_open {
                tab.content.history_open = true;
                let _ = tab.content.page.set_visible(false);
                tab.layout();
            }
            let _ = tab
                .content
                .toolbar
                .evaluate_script(&format!("window.showHistory?.({response})"));
            return;
        }
        if tab.content.history_open
            && matches!(
                action,
                Some("historyClose" | "navigate" | "back" | "forward" | "reload")
            )
        {
            close_history(tab);
        }
        let result = match action {
            Some("ready") => Ok(()),
            Some("navigate") => tab
                .content
                .navigate(value["url"].as_str().unwrap_or_default()),
            Some("back" | "forward" | "reload") => {
                let page = &tab.content.page;
                match action {
                    Some("back") => page.go_back(),
                    Some("forward") => page.go_forward(),
                    _ => page.reload(),
                }
                .map_err(Into::into)
            }
            Some(action @ ("zoomOut" | "zoomIn" | "zoomReset")) => {
                self.zoom_all(action);
                return;
            }
            Some("newTab") => {
                tab.content.request_new = true;
                return;
            }
            Some("dismiss") => {
                tab.content.status.clear();
                Ok(())
            }
            Some("annotate" | "extract")
                if tab.content.loaded && tab.content.url != "about:blank" =>
            {
                let id = tab.id();
                tab.content
                    .annotation(id, self.proxy.clone(), action == Some("extract"))
            }
            Some("resize") => {
                if let Some(height) = value["height"]
                    .as_f64()
                    .filter(|height| (28.0..=300.0).contains(height))
                    && tab.content.toolbar_height != height.ceil()
                {
                    tab.content.toolbar_height = height.ceil();
                    tab.layout();
                }
                return;
            }
            Some("toggleDock") if tab.content.preview_dock => {
                let presentation = if tab.follows_host() {
                    Presentation::Window
                } else {
                    Presentation::Docked
                };
                tab.set_presentation(presentation, self.host_pid)
            }
            _ => return,
        };
        if let Err(error) = result {
            tab.content.status = error.to_string();
        }
        tab.content.toolbar(tab.follows_host());
    }
}

struct Service(EventLoopProxy<Message>);
impl Service {
    async fn call(&self, op: &str, args: Value) -> Result<Value> {
        let (tx, rx) = oneshot::channel();
        self.0
            .send_event(Message::Request(Request::new(op, args), tx))
            .map_err(|_| anyhow::anyhow!("浏览器窗口事件循环已结束"))?;
        tokio::time::timeout(Duration::from_secs(10), rx)
            .await
            .context("浏览器窗口操作超时")?
            .context("浏览器未返回结果")?
    }
}

#[async_trait::async_trait]
impl SidecarService for Service {
    async fn dispatch(&self, request: Request) -> Response {
        let result = if request.operation == tiangong_plugin_sidecar::protocol::HANDSHAKE_OPERATION
        {
            Ok(
                json!({"plugin_id":"browser", "plugin_version":env!("CARGO_PKG_VERSION"), "sidecar_version":env!("CARGO_PKG_VERSION"),
                "business_protocol":1, "protocol_version":tiangong_plugin_sidecar::protocol::PROTOCOL_VERSION,
                "capabilities":tools::NAMES.iter().map(|name|format!("tool:{name}")).collect::<Vec<_>>(),
                "instance_id":format!("browser-sidecar-{}",std::process::id()), "status":"ready"}),
            )
        } else if tools::NAMES.contains(&request.operation.as_str()) {
            tools::execute(self, &request.operation, request.payload).await
        } else if matches!(
            request.operation.as_str(),
            "syncAnchor" | "setPresentation" | "instanceClosed" | "listInstances"
        ) {
            self.call(&request.operation, request.payload).await
        } else {
            Err(anyhow::anyhow!("不支持的浏览器请求"))
        };
        match result {
            Ok(value) => Response::success(request.request_id, value),
            Err(error) => Response::error(
                request.request_id,
                ErrorCode::ServiceError,
                error.to_string(),
                false,
            ),
        }
    }
}

pub fn run() -> Result<()> {
    use tiangong_plugin_sidecar::{env::HOST_PID_ENV, stdio};
    ensure!(stdio::stdio_requested(), "浏览器窗体只由天工插件运行时启动");
    let host_pid = std::env::var(HOST_PID_ENV)?.parse::<u32>()?;
    let event_loop = EventLoopBuilder::<Message>::with_user_event().build();
    #[cfg(target_os = "macos")]
    let event_loop = {
        let mut el = event_loop;
        el.set_activation_policy(ActivationPolicy::Accessory);
        el
    };
    let proxy = event_loop.create_proxy();
    let service = Arc::new(Service(proxy.clone()));
    std::thread::Builder::new()
        .name("browser-ipc".into())
        .spawn(move || {
            let result = tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
                .map_err(anyhow::Error::from)
                .and_then(|rt| rt.block_on(stdio::run_stdio(|| Ok(service))));
            if let Err(error) = result {
                eprintln!("浏览器插件 IPC 结束：{error}");
            }
            let _ = proxy.send_event(Message::Stop(0));
        })?;
    run_loop(
        event_loop,
        LoopOptions {
            host_pid,
            #[cfg(feature = "dev-preview")]
            preview: None,
        },
    )
}

struct LoopOptions {
    host_pid: u32,
    #[cfg(feature = "dev-preview")]
    preview: Option<preview::Preview>,
}

fn run_loop(event_loop: EventLoop<Message>, options: LoopOptions) -> ! {
    let host_pid = options.host_pid;
    #[cfg(feature = "dev-preview")]
    let production = options.preview.is_none();
    #[cfg(not(feature = "dev-preview"))]
    let production = true;
    let data_dir =
        production.then(|| tiangong_plugin_sidecar::storage::storage_data_dir("browser"));
    let mut state = State {
        history: history::History::default(),
        data_dir,
        initialized: false,
        #[cfg(target_os = "macos")]
        profile_id: None,
        store: None,
        zoom: 1.0,
        tabs: HashMap::new(),
        active: HashMap::new(),
        host_pid,
        proxy: event_loop.create_proxy(),
    };
    #[cfg(target_os = "macos")]
    let monitor = shortcuts::Monitor::install(state.proxy.clone());
    #[cfg(target_os = "macos")]
    let mut driver = DockDriver::default();
    #[cfg(not(target_os = "macos"))]
    let mut next_poll = None;
    event_loop.run(move |event, target, flow| {
        #[cfg(target_os = "macos")]
        let _keep_monitor = &monitor;
        #[cfg(target_os = "macos")]
        {
            *flow = ControlFlow::WaitUntil(driver.deadline());
        }
        #[cfg(not(target_os = "macos"))]
        {
            *flow = next_poll.map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
        }
        #[cfg(feature = "dev-preview")]
        if let Some(preview) = options.preview.as_ref()
            && preview.handle(&event, target, &mut state, flow)
        {
            return;
        }
        match event {
            Event::UserEvent(Message::Stop(code)) => {
                state.tabs.clear();
                state.history.flush();
                *flow = ControlFlow::ExitWithCode(code);
            }
            Event::UserEvent(Message::Request(request, reply)) if !reply.is_closed() => {
                state.request(request, target, reply)
            }
            #[cfg(target_os = "macos")]
            Event::UserEvent(Message::Zoom(action)) => state.zoom_all(action),
            Event::UserEvent(Message::Annotation(id, navigation, epoch, raw)) => {
                if let Some(tab) = state.tabs.values_mut().find(|tab| tab.id() == id)
                    && tab.content.navigation == navigation
                    && tab.content.annotation_epoch == epoch
                    && tab.content.loaded
                {
                    let result = serde_json::from_str::<Value>(&raw).unwrap_or_default();
                    if result["ok"] == true {
                        tab.content.annotating = result["active"] == true;
                        tab.content.status.clear();
                        if let Some(rows) = result["rows"].as_array() {
                            if rows.is_empty() {
                                tab.content.status = "没有提取到框选元素".into();
                            }
                            let _ = tab.content.toolbar.evaluate_script(&format!(
                                "window.showElements?.({})",
                                json!(rows)
                            ));
                        }
                    } else {
                        tab.content.status = "批注操作失败，请在页面加载完成后重试".into();
                    }
                    tab.content.toolbar(tab.follows_host());
                }
            }
            Event::UserEvent(Message::Toolbar(id, body)) => {
                if let Some(key) = state.key_for_window(id) {
                    state.toolbar(&key, &body);
                }
            }
            Event::UserEvent(Message::Loaded(id, loaded, url)) => {
                if let Some(tab) = state.tabs.values_mut().find(|tab| tab.id() == id) {
                    if url.is_empty()
                        || (url == "about:blank"
                            && tab.content.url != "about:blank"
                            && !tab.content.loaded)
                    {
                        return;
                    }
                    if !loaded && tab.content.loaded {
                        tab.content.navigation = tab.content.navigation.wrapping_add(1);
                    }
                    if !loaded {
                        tab.content.annotating = false;
                        tab.content.annotation_epoch = tab.content.annotation_epoch.wrapping_add(1);
                    }
                    if !loaded && tab.content.url != url {
                        tab.content.title.clear();
                    }
                    if loaded && !tab.content.background {
                        state.history.record(&url, &tab.content.title);
                    }
                    tab.content.loaded = loaded;
                    tab.content.url = url;
                    tab.content.status.clear();
                    tab.content.toolbar(tab.follows_host());
                }
            }
            Event::UserEvent(Message::Title(id, title)) => {
                if let Some(tab) = state.tabs.values_mut().find(|tab| tab.id() == id) {
                    tab.content.title = title.chars().take(240).collect();
                    if tab.content.loaded && !tab.content.background {
                        state
                            .history
                            .finish_title(&tab.content.url, &tab.content.title);
                    }
                    tab.content.toolbar(tab.follows_host());
                }
            }
            Event::UserEvent(Message::Navigate(id, url)) => {
                if let Some(tab) = state.tabs.values_mut().find(|tab| tab.id() == id) {
                    close_history(tab);
                    let _ = tab.content.navigate(&url);
                }
            }
            Event::WindowEvent {
                event, window_id, ..
            } => {
                if let Some(key) = state.key_for_window(window_id) {
                    let tab = state.tabs.get_mut(&key).expect("window belongs to tab");
                    match event {
                        WindowEvent::CloseRequested => {
                            // The native close hides the instance; closing its top Tab releases it.
                            tab.hide_window();
                        }
                        WindowEvent::Focused(true) => {
                            state.active.insert(key.session_id, key.instance_id);
                        }
                        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                            tab.layout()
                        }
                        _ => {}
                    }
                }
            }
            #[cfg(not(target_os = "macos"))]
            Event::MainEventsCleared => {
                let now = std::time::Instant::now();
                next_poll = state
                    .tabs
                    .values_mut()
                    .filter_map(|tab| tab.tick(now))
                    .min();
                *flow = next_poll.map_or(ControlFlow::Wait, ControlFlow::WaitUntil);
            }
            #[cfg(target_os = "macos")]
            Event::MainEventsCleared => {
                *flow = ControlFlow::WaitUntil(driver.update(host_pid, state.tabs.values_mut()));
            }
            _ => {}
        }
    });
}
