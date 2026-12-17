use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail, ensure};
use objc2_app_kit::{NSEvent, NSWindow, NSWindowOrderingMode, NSWindowStyleMask, NSWorkspace};
use objc2_foundation::{NSPoint, NSRect, NSSize};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tao::{
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    platform::macos::{ActivationPolicy, EventLoopExtMacOS, WindowExtMacOS},
    window::{Window, WindowBuilder, WindowId},
};
use tiangong_plugin_sidecar::{
    SidecarService,
    protocol::{ErrorCode, Request, Response},
};
use tokio::sync::oneshot;
use url::Url;
use wry::{
    NewWindowResponse, PageLoadEvent, PermissionResponse, Rect, WebView, WebViewBuilder,
    WebViewExtMacOS,
    dpi::{LogicalPosition, LogicalSize},
};

use crate::protocol::{InstanceKey, allowed_page_url, normalize_url};
#[path = "display_clock.rs"]
mod display_clock;
use display_clock::{DisplayClock, FrameTick};

#[cfg(feature = "dev-preview")]
#[path = "preview.rs"]
mod preview;
#[path = "tools.rs"]
mod tools;
#[path = "window_tracking.rs"]
mod window_tracking;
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

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Presentation {
    Docked,
    Window,
}

const LEASE: Duration = Duration::from_millis(1800);
const TICK: Duration = Duration::from_millis(100);
const TRACKING_TICK: Duration = Duration::from_millis(16);
const DRAG_TRACKING_TICK: Duration = Duration::from_millis(8);

fn tracking_interval(native_follow: bool, left_button_down: impl FnOnce() -> bool) -> Duration {
    if !native_follow {
        TICK
    } else if left_button_down() {
        DRAG_TRACKING_TICK
    } else {
        TRACKING_TICK
    }
}

type Reply = oneshot::Sender<Result<Value>>;

enum Message {
    Request(Request, Reply),
    Toolbar(WindowId, String),
    Loaded(WindowId, bool, String),
    Title(WindowId, String),
    Navigate(WindowId, String),
    Stop(i32),
}

#[derive(Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
enum Anchor {
    Hidden,
    Unavailable,
    Tracked {
        window_number: isize,
        host_pid: u32,
        rect: Frame,
        // Older hosts send an absolute slot only.
        #[serde(default)]
        host_frame: Option<Frame>,
    },
}

#[derive(Clone, Copy, Deserialize)]
struct Frame {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Frame {
    fn native(self) -> Result<NSRect> {
        let Self {
            x,
            y,
            width,
            height,
        } = self;
        ensure!(
            [x, y, width, height]
                .into_iter()
                .all(|v| v.is_finite() && v.abs() < 100_000.0),
            "停靠坐标无效"
        );
        ensure!(width >= 1.0 && height >= 1.0, "停靠区域过小");
        Ok(NSRect::new(NSPoint::new(x, y), NSSize::new(width, height)))
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Mode {
    Tracked,
    Floating,
    Hidden,
}

enum Placement {
    Tracked {
        number: isize,
        frame: NSRect,
        reorder: bool,
    },
    Floating {
        focus: bool,
    },
    Hidden,
}
impl Placement {
    fn mode(&self) -> Mode {
        match self {
            Self::Tracked { .. } => Mode::Tracked,
            Self::Floating { .. } => Mode::Floating,
            Self::Hidden => Mode::Hidden,
        }
    }
}
fn tracking_foreground(host_pid: u32) -> bool {
    NSWorkspace::sharedWorkspace()
        .frontmostApplication()
        .and_then(|app| u32::try_from(app.processIdentifier()).ok())
        .is_some_and(|pid| pid == host_pid || pid == std::process::id())
}
fn tracking_placement(
    expired: bool,
    foreground: bool,
    already_tracked: bool,
    target: Option<TrackedAnchor>,
    foreground_placement: impl FnOnce(TrackedAnchor) -> Option<Placement>,
    background_placement: impl FnOnce(TrackedAnchor) -> Option<Placement>,
) -> Placement {
    if expired {
        return Placement::Hidden;
    }
    match (foreground, already_tracked, target) {
        (true, _, Some(target)) => foreground_placement(target).unwrap_or(Placement::Hidden),
        (true, _, None) => Placement::Floating { focus: false },
        // In the background only retain an existing, verified ordering. Never
        // show (or raise) a hidden window after a focus or layout change.
        (false, true, Some(target)) => background_placement(target).unwrap_or(Placement::Hidden),
        _ => Placement::Hidden,
    }
}
#[derive(Clone, Copy)]
struct TrackedAnchor {
    number: isize,
    rect: NSRect,
    host_frame: Option<NSRect>,
}
impl TrackedAnchor {
    fn placement(self, host_pid: u32, reorder: bool) -> Option<Placement> {
        Some(Placement::Tracked {
            number: self.number,
            frame: self.frame(|number| window_tracking::host_frame(number, host_pid))?,
            reorder,
        })
    }

    fn background_placement(self, host_pid: u32, browser_window: isize) -> Option<Placement> {
        let frame = self.background_frame(
            |number| window_tracking::host_frame(number, host_pid),
            |number| window_tracking::immediately_above(browser_window, number),
        )?;
        Some(Placement::Tracked {
            number: self.number,
            frame,
            reorder: false,
        })
    }

    fn background_frame(
        self,
        sample: impl FnOnce(isize) -> Option<NSRect>,
        stack_matches: impl FnOnce(isize) -> bool,
    ) -> Option<NSRect> {
        let sampled = self.host_frame?;
        let current = sample(self.number)?;
        // Don't use stale absolute coordinates after a background resize.
        let frame = window_tracking::translate(self.rect, sampled, current)?;
        (window_tracking::contains(current, frame) && stack_matches(self.number)).then_some(frame)
    }

    fn frame(self, sample: impl FnOnce(isize) -> Option<NSRect>) -> Option<NSRect> {
        let Some(sampled) = self.host_frame else {
            return Some(self.rect);
        };
        let current = sample(self.number)?;
        // After a resize, the host still supplies the authoritative layout.
        Some(window_tracking::translate(self.rect, sampled, current).unwrap_or(self.rect))
    }
}
#[derive(Clone, Copy)]
struct AnchorLease {
    target: Option<TrackedAnchor>,
    until: Instant,
}

struct Tab {
    // Drop the child views before the window.
    toolbar: WebView,
    page: WebView,
    window: Window,
    mode: Mode,
    follow: bool,
    preview_dock: bool,
    toolbar_height: f64,
    theme: Option<Theme>,
    anchor: Option<AnchorLease>,
    floating_frame: NSRect,
    floating_style: NSWindowStyleMask,
    url: String,
    title: String,
    zoom: f64,
    loaded: bool,
    navigation: u64,
    status: String,
}

impl Tab {
    fn native(&self) -> &NSWindow {
        // Used only on the event-loop thread while self.window still retains the object.
        unsafe { &*self.window.ns_window().cast::<NSWindow>() }
    }

    fn new(
        event_loop: &EventLoopWindowTarget<Message>,
        proxy: &EventLoopProxy<Message>,
    ) -> Result<Self> {
        let window = WindowBuilder::new()
            .with_title("天工 · 浏览器")
            .with_visible(false)
            .with_inner_size(LogicalSize::new(1000.0, 730.0))
            .build(event_loop)?;
        let id = window.id();
        let send = proxy.clone();
        let toolbar = WebViewBuilder::new()
            .with_html(TOOLBAR)
            .with_focused(false)
            .with_bounds(bounds(0.0, 1000.0, DEFAULT_TOOLBAR_HEIGHT))
            .with_accept_first_mouse(true)
            // Only bundled toolbar HTML can send native commands. It cannot navigate to a site.
            .with_navigation_handler(|url| url == "about:blank")
            .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
            .with_ipc_handler(move |request| {
                let _ = send.send_event(Message::Toolbar(id, request.body().clone()));
            })
            .build_as_child(&window)?;
        let load = proxy.clone();
        let title = proxy.clone();
        let navigate = proxy.clone();
        // No IPC handler or host bridge is exposed to arbitrary web pages.
        let page = WebViewBuilder::new()
            .with_url("about:blank")
            .with_incognito(true)
            .with_focused(false)
            .with_bounds(bounds(
                DEFAULT_TOOLBAR_HEIGHT,
                1000.0,
                730.0 - DEFAULT_TOOLBAR_HEIGHT,
            ))
            .with_accept_first_mouse(true)
            .with_initialization_script(PAGE_SCRIPT)
            .with_navigation_handler(|url| Url::parse(&url).is_ok_and(|url| allowed_page_url(&url)))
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
            })
            .build_as_child(&window)?;
        // Read the initial native frame before the window is ever shown or re-styled.
        let native = unsafe { &*window.ns_window().cast::<NSWindow>() };
        let floating_frame = native.frame();
        let floating_style = native.styleMask();
        Ok(Self {
            toolbar,
            page,
            window,
            mode: Mode::Hidden,
            follow: true,
            preview_dock: false,
            toolbar_height: DEFAULT_TOOLBAR_HEIGHT,
            theme: None,
            anchor: None,
            floating_frame,
            floating_style,
            url: "about:blank".into(),
            title: String::new(),
            zoom: 1.0,
            loaded: true,
            navigation: 0,
            status: String::new(),
        })
    }

    fn rects(&self) {
        let size = self
            .window
            .inner_size()
            .to_logical::<f64>(self.window.scale_factor());
        if size.width < 1.0 || size.height < 2.0 {
            return;
        }
        let top = self.toolbar_height.min(size.height - 1.0);
        let _ = self.toolbar.set_bounds(bounds(0.0, size.width, top));
        let _ = self
            .page
            .set_bounds(bounds(top, size.width, size.height - top));
    }

    fn toolbar(&self) {
        let page = self.page.webview();
        // WKWebView is accessed only on the AppKit event-loop thread.
        let (back, forward) = unsafe { (page.canGoBack(), page.canGoForward()) };
        let payload = json!({"url": self.url, "message": self.status, "zoom": self.zoom,
            "title": self.title, "loading": !self.loaded, "back": back, "forward": forward,
            "follow": self.follow, "previewDock": self.preview_dock, "theme": self.theme});
        let _ = self
            .toolbar
            .evaluate_script(&format!("window.updateToolbar?.({payload})"));
    }

    fn navigate(&mut self, raw: &str) -> Result<()> {
        let url = normalize_url(raw)?;
        self.page.load_url(url.as_str())?;
        self.url = url.to_string();
        self.loaded = false;
        self.navigation = self.navigation.wrapping_add(1);
        self.status = "正在加载…".into();
        self.toolbar();
        Ok(())
    }

    fn present(&mut self, placement: Placement) {
        let mode = placement.mode();
        let previous = self.mode;
        if previous == Mode::Floating && mode != Mode::Floating {
            self.floating_frame = self.native().frame();
        }
        self.mode = mode;
        match placement {
            Placement::Hidden if previous != mode => self.native().orderOut(None),
            Placement::Hidden => {}
            Placement::Floating { focus } => {
                if previous != mode {
                    let native = self.native();
                    native.setStyleMask(self.floating_style);
                    native.setHasShadow(true);
                    native.setFrame_display(self.floating_frame, true);
                    self.rects();
                }
                if focus {
                    self.window.set_visible(true);
                    self.window.set_focus();
                } else if previous != mode {
                    self.native().orderFront(None);
                }
            }
            Placement::Tracked {
                number,
                frame,
                reorder,
            } => {
                let native = self.native();
                if previous != mode {
                    native.setStyleMask(NSWindowStyleMask::Borderless);
                    native.setHasShadow(false);
                }
                let current = native.frame();
                let resized = current.size != frame.size;
                if resized {
                    native.setFrame_display(frame, true);
                } else if current.origin != frame.origin {
                    native.setFrameOrigin(frame.origin);
                }
                if resized || previous != mode {
                    self.rects();
                }
                // Normal window level, never orderFrontRegardless/always-on-top.
                if reorder || previous != mode {
                    native.orderWindow_relativeTo(NSWindowOrderingMode::Above, number);
                }
            }
        }
        if previous != mode {
            self.toolbar();
        }
    }

    fn set_presentation(&mut self, presentation: Presentation, host_pid: u32) -> Result<()> {
        match presentation {
            Presentation::Window => {
                self.follow = false;
                self.present(Placement::Floating { focus: true });
            }
            Presentation::Docked => {
                let placement = self
                    .anchor
                    .filter(|lease| lease.until > Instant::now() && tracking_foreground(host_pid))
                    .and_then(|lease| lease.target)
                    .and_then(|target| target.placement(host_pid, true))
                    .context("当前拓展区不能停靠，请回到可见的普通天工窗口后重试")?;
                self.follow = true;
                self.present(placement);
            }
        }
        self.toolbar();
        Ok(())
    }

    fn update_anchor(&mut self, anchor: Anchor, host_pid: u32) -> Result<()> {
        match anchor {
            Anchor::Hidden => {
                self.anchor = None;
                if self.follow {
                    self.present(Placement::Hidden);
                }
            }
            Anchor::Unavailable => {
                self.anchor = Some(AnchorLease {
                    target: None,
                    until: Instant::now() + LEASE,
                });
                if self.follow {
                    self.refresh_tracking(host_pid, true);
                }
            }
            Anchor::Tracked {
                window_number,
                host_pid: anchor_pid,
                rect,
                host_frame,
            } => {
                ensure!(
                    anchor_pid == host_pid && window_number > 0,
                    "锚点不属于当前宿主"
                );
                self.anchor = Some(AnchorLease {
                    target: Some(TrackedAnchor {
                        number: window_number,
                        rect: rect.native()?,
                        host_frame: host_frame.map(Frame::native).transpose()?,
                    }),
                    until: Instant::now() + LEASE,
                });
                if self.follow {
                    self.refresh_tracking(host_pid, true);
                }
            }
        }
        Ok(())
    }

    fn tracks_native_position(&self) -> bool {
        self.follow
            && self.mode == Mode::Tracked
            && self
                .anchor
                .and_then(|lease| lease.target)
                .is_some_and(|target| target.host_frame.is_some())
    }
    fn refresh_tracking(&mut self, host_pid: u32, reorder: bool) {
        if !self.follow {
            return;
        }
        let Some(lease) = self.anchor else {
            return;
        };
        let expired = lease.until <= Instant::now();
        let front = tracking_foreground(host_pid);
        if expired {
            self.anchor = None;
        }
        let placement = tracking_placement(
            expired,
            front,
            self.mode == Mode::Tracked,
            lease.target,
            |target| target.placement(host_pid, reorder),
            |target| target.background_placement(host_pid, self.native().windowNumber()),
        );
        self.present(placement);
    }
}

fn bounds(y: f64, width: f64, height: f64) -> Rect {
    Rect {
        position: LogicalPosition::new(0.0, y).into(),
        size: LogicalSize::new(width, height).into(),
    }
}

struct State {
    tabs: HashMap<InstanceKey, Tab>,
    active: HashMap<String, String>,
    host_pid: u32,
    proxy: EventLoopProxy<Message>,
}

impl State {
    fn key_for_window(&self, id: WindowId) -> Option<InstanceKey> {
        self.tabs
            .iter()
            .find(|(_, tab)| tab.window.id() == id)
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
            self.tabs
                .insert(key.clone(), Tab::new(target, &self.proxy)?);
        }
        Ok(self.tabs.get_mut(key).expect("tab exists"))
    }

    fn status(tab: &Tab) -> Value {
        json!({"url": tab.url, "title": tab.title, "loaded": tab.loaded, "navigation": tab.navigation, "follow": tab.follow,
            "mode": match tab.mode { Mode::Tracked => "tracked", Mode::Floating => "window", Mode::Hidden => "hidden" }})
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
                    .map(|(key, tab)| json!({"instance_id": key.instance_id, "url": tab.url, "title": tab.title})).collect::<Vec<_>>() }),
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
                if active {
                    for (other, tab) in &mut self.tabs {
                        if *other != key && tab.anchor.is_some() {
                            tab.update_anchor(Anchor::Hidden, host_pid)?;
                        }
                    }
                }
                let tab = self.ensure_tab(&key, target)?;
                tab.update_anchor(anchor, host_pid)?;
                let theme = serde_json::from_value::<Theme>(value["theme"].clone()).ok();
                if theme != tab.theme {
                    tab.theme = theme;
                    tab.toolbar();
                }
                let state = Self::status(tab);
                if active {
                    self.active.insert(key.session_id, key.instance_id);
                }
                return Ok(state);
            }
            "setPresentation" => {
                let presentation = serde_json::from_value(value["presentation"].clone())
                    .context("无效的标签呈现方式")?;
                let tab = self.tabs.get_mut(&key).context("浏览器标签不存在")?;
                tab.set_presentation(presentation, host_pid)?;
                self.active.insert(key.session_id, key.instance_id);
                return Ok(Self::status(tab));
            }
            "navigateTab" => {
                let tab = self.ensure_tab(&key, target)?;
                tab.navigate(value["url"].as_str().context("缺少网址")?)?;
                if value["show"].as_bool() == Some(true) {
                    tab.follow = false;
                    tab.present(Placement::Floating { focus: true });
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
            ensure!(tab.loaded, "网页正在加载");
            if let Some(expected) = value["navigation"].as_u64() {
                ensure!(tab.navigation == expected, "网页已被其他导航替换");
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
        if let Err(error) = tab.page.evaluate_script_with_callback(script, move |raw| {
            if let Some(reply) = callback.lock().unwrap().take() {
                let value = serde_json::from_str(&raw).unwrap_or(Value::String(raw));
                let _ = reply.send(Ok(value));
            }
        }) && let Some(reply) = reply.lock().unwrap().take()
        {
            let _ = reply.send(Err(error.into()));
        }
    }

    fn toolbar(&mut self, key: &InstanceKey, body: &str) {
        let Ok(value) = serde_json::from_str::<Value>(body) else {
            return;
        };
        let Some(tab) = self.tabs.get_mut(key) else {
            return;
        };
        let result = match value["action"].as_str() {
            Some("ready") => Ok(()),
            Some("navigate") => tab.navigate(value["url"].as_str().unwrap_or_default()),
            Some("back" | "forward" | "reload") => {
                let page = tab.page.webview();
                // Use the same native navigation state that drives the toolbar buttons.
                unsafe {
                    match value["action"].as_str() {
                        Some("back") => page.goBack(),
                        Some("forward") => page.goForward(),
                        _ => page.reload(),
                    }
                };
                Ok(())
            }
            Some("zoomOut" | "zoomIn" | "zoomReset") => {
                tab.zoom = match value["action"].as_str() {
                    Some("zoomOut") => (tab.zoom - 0.1).max(0.25),
                    Some("zoomIn") => (tab.zoom + 0.1).min(5.0),
                    _ => 1.0,
                };
                tab.page.zoom(tab.zoom).map_err(Into::into)
            }
            Some("resize") => {
                if let Some(height) = value["height"]
                    .as_f64()
                    .filter(|height| (28.0..=140.0).contains(height))
                    && tab.toolbar_height != height.ceil()
                {
                    tab.toolbar_height = height.ceil();
                    tab.rects();
                }
                return;
            }
            Some("toggleDock") if tab.preview_dock => {
                let presentation = if tab.follow {
                    Presentation::Window
                } else {
                    Presentation::Docked
                };
                tab.set_presentation(presentation, self.host_pid)
            }
            _ => return,
        };
        if let Err(error) = result {
            tab.status = error.to_string();
        }
        tab.toolbar();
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
    let mut event_loop = EventLoopBuilder::<Message>::with_user_event().build();
    event_loop.set_activation_policy(ActivationPolicy::Accessory);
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
    let mut state = State {
        tabs: HashMap::new(),
        active: HashMap::new(),
        host_pid,
        proxy: event_loop.create_proxy(),
    };
    let mut next = Instant::now() + TICK;
    let mut next_order = next;
    let mut display_clock: Option<(WindowId, Option<DisplayClock>)> = None;
    event_loop.run(move |event, target, flow| {
        *flow = ControlFlow::WaitUntil(next);
        #[cfg(feature = "dev-preview")]
        if let Some(preview) = options.preview.as_ref()
            && preview.handle(&event, target, &mut state, flow)
        {
            display_clock = None;
            return;
        }
        match event {
            Event::UserEvent(Message::Stop(code)) => {
                display_clock = None;
                state.tabs.clear();
                *flow = ControlFlow::ExitWithCode(code);
            }
            Event::UserEvent(Message::Request(request, reply)) if !reply.is_closed() => {
                state.request(request, target, reply)
            }
            Event::UserEvent(Message::Toolbar(id, body)) => {
                if let Some(key) = state.key_for_window(id) {
                    state.toolbar(&key, &body);
                }
            }
            Event::UserEvent(Message::Loaded(id, loaded, url)) => {
                if let Some(tab) = state.tabs.values_mut().find(|tab| tab.window.id() == id) {
                    if url.is_empty()
                        || (url == "about:blank" && tab.url != "about:blank" && !tab.loaded)
                    {
                        return;
                    }
                    if !loaded && tab.loaded {
                        tab.navigation = tab.navigation.wrapping_add(1);
                    }
                    tab.loaded = loaded;
                    tab.url = url;
                    tab.status = if loaded {
                        String::new()
                    } else {
                        "正在加载…".into()
                    };
                    tab.toolbar();
                }
            }
            Event::UserEvent(Message::Title(id, title)) => {
                if let Some(tab) = state.tabs.values_mut().find(|tab| tab.window.id() == id) {
                    tab.title = title.chars().take(240).collect();
                    tab.toolbar();
                }
            }
            Event::UserEvent(Message::Navigate(id, url)) => {
                if let Some(tab) = state.tabs.values_mut().find(|tab| tab.window.id() == id) {
                    let _ = tab.navigate(&url);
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
                            tab.follow = false;
                            tab.present(Placement::Hidden);
                        }
                        WindowEvent::Focused(true) => {
                            state.active.insert(key.session_id, key.instance_id);
                        }
                        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                            tab.rects()
                        }
                        _ => {}
                    }
                }
            }
            Event::MainEventsCleared => {
                let now = Instant::now();
                let native_tab = state.tabs.values().find(|tab| tab.tracks_native_position());
                // Read only the current left-button bit; no global event monitor.
                let dragging = native_tab.is_some() && NSEvent::pressedMouseButtons() & 1 != 0;
                if let Some(tab) = native_tab.filter(|_| dragging) {
                    let id = tab.window.id();
                    if display_clock.as_ref().map(|(id, _)| *id) != Some(id) {
                        display_clock = Some((id, DisplayClock::new(tab.native())));
                    }
                } else {
                    display_clock = None;
                }
                let tick = display_clock
                    .as_ref()
                    .and_then(|(_, clock)| clock.as_ref())
                    .map_or_else(FrameTick::default, |clock| clock.take(now));
                let refresh = tick.ready || now >= next;
                if refresh {
                    let reorder = now >= next_order;
                    if reorder {
                        next_order = now + TICK;
                    }
                    for tab in state.tabs.values_mut() {
                        tab.refresh_tracking(host_pid, reorder);
                    }
                }
                let native_follow = state.tabs.values().any(Tab::tracks_native_position);
                if !native_follow {
                    display_clock = None;
                }
                if let Some(deadline) = tick.deadline.filter(|_| native_follow) {
                    // A live display link drives movement, not a second independent timer.
                    // Keep a deadline so an off-screen or stalled link cannot strand a lease.
                    next = deadline;
                } else {
                    let wake = now + tracking_interval(native_follow, || dragging);
                    next = if refresh { wake } else { next.min(wake) };
                }
                *flow = ControlFlow::WaitUntil(next);
            }
            Event::LoopDestroyed => display_clock = None,
            _ => {}
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drag_boost_only_applies_to_native_docking_while_left_button_is_down() {
        assert_eq!(
            tracking_interval(false, || panic!("idle windows do not read pointer state")),
            TICK
        );
        assert_eq!(tracking_interval(true, || false), TRACKING_TICK);
        assert_eq!(tracking_interval(true, || true), DRAG_TRACKING_TICK);
    }

    fn test_anchor() -> TrackedAnchor {
        TrackedAnchor {
            number: 42,
            rect: NSRect::new(NSPoint::new(200.0, 30.0), NSSize::new(600.0, 400.0)),
            host_frame: Some(NSRect::new(
                NSPoint::new(0.0, 0.0),
                NSSize::new(820.0, 480.0),
            )),
        }
    }

    #[test]
    fn background_only_retains_existing_verified_docks_without_reordering() {
        let target = test_anchor();
        let for_foreground = |_| panic!("must not raise a window in the background");
        let keep = |target: TrackedAnchor| {
            Some(Placement::Tracked {
                number: target.number,
                frame: target.rect,
                reorder: false,
            })
        };
        assert!(matches!(
            tracking_placement(false, false, true, Some(target), for_foreground, keep),
            Placement::Tracked {
                number: 42,
                reorder: false,
                ..
            },
        ));
        assert!(matches!(
            tracking_placement(false, false, true, Some(target), for_foreground, |_| None),
            Placement::Hidden,
        ));
        for (expired, tracked, anchor) in [
            (true, true, Some(target)),
            (false, false, Some(target)),
            (false, true, None),
        ] {
            assert!(matches!(
                tracking_placement(expired, false, tracked, anchor, for_foreground, |_| panic!(
                    "no eligible background window"
                )),
                Placement::Hidden
            ));
        }
    }

    #[test]
    fn foreground_restores_docking_and_retains_unavailable_fallback() {
        let target = test_anchor();
        let dock = |target: TrackedAnchor| {
            Some(Placement::Tracked {
                number: target.number,
                frame: target.rect,
                reorder: true,
            })
        };
        let for_background = |_| panic!("must use foreground policy");
        assert!(matches!(
            tracking_placement(false, true, false, Some(target), dock, for_background),
            Placement::Tracked { reorder: true, .. }
        ));
        assert!(matches!(
            tracking_placement(false, true, false, None, dock, for_background),
            Placement::Floating { focus: false }
        ));
        assert!(matches!(
            tracking_placement(true, true, true, Some(target), dock, for_background),
            Placement::Hidden
        ));
    }

    #[test]
    fn background_frame_requires_native_geometry_inside_the_host_and_verified_stack() {
        let anchor = test_anchor();
        let host = anchor.host_frame.unwrap();
        let moved = NSRect::new(NSPoint::new(-250.0, 100.0), host.size);
        assert_eq!(
            anchor.background_frame(
                |id| {
                    assert_eq!(id, 42);
                    Some(moved)
                },
                |id| id == 42
            ),
            Some(NSRect::new(NSPoint::new(-50.0, 130.0), anchor.rect.size))
        );
        assert_eq!(anchor.background_frame(|_| Some(host), |_| false), None);
        assert_eq!(
            anchor.background_frame(|_| None, |_| panic!("host is not on screen")),
            None
        );
        let resized = NSRect::new(host.origin, NSSize::new(900.0, 480.0));
        assert_eq!(
            anchor.background_frame(|_| Some(resized), |_| panic!("stale layout")),
            None
        );
        let overflows = TrackedAnchor {
            rect: NSRect::new(NSPoint::new(230.0, 30.0), anchor.rect.size),
            ..anchor
        };
        assert_eq!(
            overflows.background_frame(|_| Some(host), |_| panic!("outside host")),
            None
        );
        let legacy = TrackedAnchor {
            host_frame: None,
            ..anchor
        };
        assert_eq!(
            legacy.background_frame(|_| panic!("legacy anchor"), |_| true),
            None
        );
    }

    #[test]
    fn legacy_anchors_keep_absolute_position_without_native_sampling() {
        let wire = json!({
            "state": "tracked", "window_number": 42, "host_pid": 1,
            "rect": {"x": 200.0, "y": 30.0, "width": 600.0, "height": 400.0}
        });
        let Anchor::Tracked {
            window_number,
            rect,
            host_frame,
            ..
        } = serde_json::from_value(wire).unwrap()
        else {
            panic!("expected a tracked anchor");
        };
        assert!(host_frame.is_none());
        let rect = rect.native().unwrap();
        let anchor = TrackedAnchor {
            number: window_number,
            rect,
            host_frame: None,
        };
        assert_eq!(
            anchor.frame(|_| panic!("unexpected native query")),
            Some(rect)
        );
    }

    #[test]
    fn native_follow_uses_the_latest_layout_and_hides_if_the_host_disappears() {
        let wire = json!({
            "state": "tracked", "window_number": 42, "host_pid": 1,
            "rect": {"x": 200.0, "y": 30.0, "width": 600.0, "height": 400.0},
            "host_frame": {"x": 0.0, "y": 0.0, "width": 820.0, "height": 480.0}
        });
        let Anchor::Tracked {
            window_number,
            rect,
            host_frame,
            ..
        } = serde_json::from_value(wire).unwrap()
        else {
            panic!("expected a tracked anchor");
        };
        let rect = rect.native().unwrap();
        let host_frame = host_frame.unwrap().native().unwrap();
        let anchor = TrackedAnchor {
            number: window_number,
            rect,
            host_frame: Some(host_frame),
        };
        let moved = NSRect::new(NSPoint::new(-60.0, 100.0), host_frame.size);
        assert_eq!(
            anchor.frame(|number| {
                assert_eq!(number, 42);
                Some(moved)
            }),
            Some(NSRect::new(NSPoint::new(140.0, 130.0), rect.size))
        );
        let resized = NSRect::new(moved.origin, NSSize::new(900.0, 500.0));
        assert_eq!(anchor.frame(|_| Some(resized)), Some(rect));
        assert_eq!(anchor.frame(|_| None), None);
    }

    #[test]
    fn native_anchor_rejects_non_positive_dimensions_and_invalid_coordinates() {
        let anchor = Frame {
            x: -1440.0,
            y: 20.0,
            width: 500.0,
            height: 440.0,
        };
        assert!(anchor.native().is_ok());
        assert!(
            Frame {
                width: 0.0,
                ..anchor
            }
            .native()
            .is_err()
        );
        assert!(
            Frame {
                y: f64::INFINITY,
                ..anchor
            }
            .native()
            .is_err()
        );
    }
}
