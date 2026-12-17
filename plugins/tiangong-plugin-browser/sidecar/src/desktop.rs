use std::{collections::HashMap, sync::Arc, time::Duration};

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tao::{
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoop, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    platform::macos::{ActivationPolicy, EventLoopExtMacOS},
    window::{Window, WindowBuilder, WindowId},
};
use tiangong_plugin_sidecar::docking::{
    Anchor, DockContent, DockDriver, DockWindow, Mode, Presentation,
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
#[cfg(feature = "dev-preview")]
use {
    objc2_app_kit::NSWindow, tao::platform::macos::WindowExtMacOS,
    tiangong_plugin_sidecar::docking::Frame,
};

use crate::protocol::{InstanceKey, allowed_page_url, normalize_url};

#[cfg(feature = "dev-preview")]
#[path = "preview.rs"]
mod preview;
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
    Stop(i32),
}

type Tab = DockWindow<Browser>;
struct Browser {
    toolbar: WebView,
    page: WebView,
    preview_dock: bool,
    toolbar_height: f64,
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
        let layout = (size.width, size.height, top, window.scale_factor());
        if self.last_layout == Some(layout) {
            return;
        }
        self.last_layout = None;
        if self
            .toolbar
            .set_bounds(bounds(0.0, size.width, top))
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
    ) -> Result<Tab> {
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
        Ok(DockWindow::new(
            window,
            Self {
                toolbar,
                page,
                preview_dock: false,
                toolbar_height: DEFAULT_TOOLBAR_HEIGHT,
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
        let page = self.page.webview();
        // WKWebView is accessed only on the AppKit event-loop thread.
        let (back, forward) = unsafe { (page.canGoBack(), page.canGoForward()) };
        let payload = json!({"url": self.url, "message": self.status, "zoom": self.zoom,
            "title": self.title, "loading": !self.loaded, "back": back, "forward": forward,
            "follow": follow, "previewDock": self.preview_dock, "theme": self.theme});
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
        self.status.clear();

        Ok(())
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
            self.tabs
                .insert(key.clone(), Browser::create_tab(target, &self.proxy)?);
        }
        Ok(self.tabs.get_mut(key).expect("tab exists"))
    }

    fn status(tab: &Tab) -> Value {
        json!({"url": tab.content.url, "title": tab.content.title, "loaded": tab.content.loaded, "navigation": tab.content.navigation, "follow": tab.follows_host(),
            "mode": match tab.mode() { Mode::Tracked => "tracked", Mode::Floating => "window", Mode::Hidden => "hidden" }})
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
                let origin: tiangong_plugin_sidecar::docking::LayoutOrigin =
                    serde_json::from_value(value.clone())?;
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
                let activated = active && (!tab.occupies(&origin) || tab.mode() == Mode::Hidden);
                tab.sync_anchor(origin, anchor, host_pid)?;
                let theme = serde_json::from_value::<Theme>(value["theme"].clone()).ok();
                if theme != tab.content.theme {
                    tab.content.theme = theme;
                    tab.content.toolbar(tab.follows_host());
                }
                let state = Self::status(tab);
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

    fn toolbar(&mut self, key: &InstanceKey, body: &str) {
        let Ok(value) = serde_json::from_str::<Value>(body) else {
            return;
        };
        let Some(tab) = self.tabs.get_mut(key) else {
            return;
        };
        let result = match value["action"].as_str() {
            Some("ready") => Ok(()),
            Some("navigate") => tab
                .content
                .navigate(value["url"].as_str().unwrap_or_default()),
            Some("back" | "forward" | "reload") => {
                let page = tab.content.page.webview();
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
                tab.content.zoom = match value["action"].as_str() {
                    Some("zoomOut") => (tab.content.zoom - 0.1).max(0.25),
                    Some("zoomIn") => (tab.content.zoom + 0.1).min(5.0),
                    _ => 1.0,
                };
                tab.content.page.zoom(tab.content.zoom).map_err(Into::into)
            }
            Some("resize") => {
                if let Some(height) = value["height"]
                    .as_f64()
                    .filter(|height| (28.0..=140.0).contains(height))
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
    let mut driver = DockDriver::default();
    event_loop.run(move |event, target, flow| {
        *flow = ControlFlow::WaitUntil(driver.deadline());
        #[cfg(feature = "dev-preview")]
        if let Some(preview) = options.preview.as_ref()
            && preview.handle(&event, target, &mut state, flow)
        {
            return;
        }
        match event {
            Event::UserEvent(Message::Stop(code)) => {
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
                    tab.content.loaded = loaded;
                    tab.content.url = url;
                    tab.content.status.clear();
                    tab.content.toolbar(tab.follows_host());
                }
            }
            Event::UserEvent(Message::Title(id, title)) => {
                if let Some(tab) = state.tabs.values_mut().find(|tab| tab.id() == id) {
                    tab.content.title = title.chars().take(240).collect();
                    tab.content.toolbar(tab.follows_host());
                }
            }
            Event::UserEvent(Message::Navigate(id, url)) => {
                if let Some(tab) = state.tabs.values_mut().find(|tab| tab.id() == id) {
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
            Event::MainEventsCleared => {
                *flow = ControlFlow::WaitUntil(driver.update(host_pid, state.tabs.values_mut()));
            }
            _ => {}
        }
    });
}
