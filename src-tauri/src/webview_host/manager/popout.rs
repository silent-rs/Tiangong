use super::*;
use crate::plugin_popout::PopoutKey;

pub(super) fn docked(page: &&Webview<Wry>) -> bool {
    page.window().label() == "main"
}

fn on_main(
    app: &AppHandle<Wry>,
    f: impl FnOnce(&AppHandle<Wry>) -> Result<(), String> + Send + 'static,
) -> Result<(), String> {
    let handle = app.clone();
    let (send, recv) = std::sync::mpsc::channel();
    // A queued task may only start while the caller is still waiting. Once begun,
    // wait for its result so a late reparent cannot mutate an already-reported failure.
    let pending = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let task = pending.clone();
    use std::sync::atomic::Ordering::AcqRel;
    app.run_on_main_thread(move || {
        if task.swap(false, AcqRel) {
            let _ = send.send(f(&handle));
        }
    })
    .map_err(|e| e.to_string())?;
    match recv.recv_timeout(Duration::from_secs(2)) {
        Ok(result) => result,
        Err(std::sync::mpsc::RecvTimeoutError::Timeout) if !pending.swap(false, AcqRel) => {
            recv.recv().map_err(|e| e.to_string())?
        }
        Err(error) => Err(format!("等待插件窗口主线程失败：{error}")),
    }
}

impl BrowserManager {
    fn prepare_popout_page(&self, app: &AppHandle<Wry>, id: &str) -> Result<(), String> {
        let url = {
            let state = self.state.lock().map_err(|e| e.to_string())?;
            if state.webviews.contains_key(id) {
                return Ok(());
            }
            state
                .tabs
                .iter()
                .find(|tab| tab.id == id)
                .ok_or("页面实例已关闭")?
                .url
                .clone()
        };
        if url.starts_with("about:") {
            return Ok(());
        }
        let page = Self::create_webview_for_tab(
            app,
            self.state.clone(),
            id,
            &url,
            NavigationIntent::Restore,
            HEADLESS_RECT.0,
            HEADLESS_RECT.1,
            HEADLESS_RECT.2,
            HEADLESS_RECT.3,
        )?;
        {
            let mut state = self.state.lock().map_err(|e| e.to_string())?;
            if !state.tabs.iter().any(|tab| tab.id == id) {
                drop(state);
                let _ = page.close();
                return Err("页面实例已关闭".into());
            }
            state.webviews.insert(id.to_owned(), page);
        }
        self.start_url_poll(app, &url);
        self.start_event_poll(app);
        Ok(())
    }

    pub(crate) fn layout_popout_page(
        &self,
        app: &AppHandle<Wry>,
        key: PopoutKey,
        label: String,
        rect: Option<(f64, f64, f64, f64)>,
    ) -> Result<(), String> {
        if rect.is_some() {
            self.prepare_popout_page(app, &key.instance_id)?;
        }
        let manager = self.clone();
        on_main(app, move |app| {
            if !crate::plugin_popout::accepts_layout(app, &label, &key) {
                return Ok(());
            }
            let Some(window) = app.get_window(&label) else {
                return Ok(());
            };
            let page = manager
                .state
                .lock()
                .map_err(|e| e.to_string())?
                .webviews
                .get(&key.instance_id)
                .cloned();
            // Blank or not yet loaded; the next layout after navigation can attach it.
            let Some(page) = page else {
                return Ok(());
            };
            if let Some((x, y, width, height)) = rect {
                if ![x, y, width, height]
                    .into_iter()
                    .all(|n| n.is_finite() && n.abs() < 100_000.0)
                    || width <= 0.0
                    || height <= 0.0
                {
                    return Err("插件页面布局无效".into());
                }
                if page.window().label() != label {
                    page.reparent(&window).map_err(|e| e.to_string())?;
                }
                set_popout_bounds(app, &label, &page, (x, y, width, height))?;
                page.show().map_err(|e| e.to_string())?;
            } else if page.window().label() == label {
                page.hide().map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    }
}

// CSS rectangles are relative to the host webview, not the NSWindow content view.
// Reparenting makes the page a sibling of the host (which can have a different
// origin and orientation). Convert through AppKit instead of guessing an inset.
#[cfg(target_os = "macos")]
fn set_popout_bounds(
    app: &AppHandle<Wry>,
    label: &str,
    page: &Webview<Wry>,
    (x, y, width, height): (f64, f64, f64, f64),
) -> Result<(), String> {
    use objc2_app_kit::NSView;

    let shell = app.get_webview(label).ok_or("插件窗口内容视图不存在")?;
    let frame = Arc::new(Mutex::new(None));
    let result = frame.clone();
    // on_main calls this function on the AppKit thread. Tauri dispatches the
    // platform callbacks inline on that thread, and no view pointer leaves it.
    shell
        .with_webview(move |platform| {
            let view = unsafe { &*platform.inner().cast::<NSView>() };
            let mut rect = view.bounds();
            rect.origin.x += x;
            rect.origin.y += if view.isFlipped() {
                y
            } else {
                rect.size.height - y - height
            };
            rect.size.width = width;
            rect.size.height = height;
            *result.lock().unwrap() = Some(view.convertRect_toView(rect, None));
        })
        .map_err(|e| e.to_string())?;
    let rect = frame
        .lock()
        .map_err(|e| e.to_string())?
        .take()
        .ok_or("无法读取插件窗口内容尺寸")?;
    page.with_webview(move |platform| {
        let view = unsafe { &*platform.inner().cast::<NSView>() };
        if let Some(parent) = unsafe { view.superview() } {
            view.setFrame(parent.convertRect_fromView(rect, None));
        }
    })
    .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
fn set_popout_bounds(
    _app: &AppHandle<Wry>,
    _label: &str,
    page: &Webview<Wry>,
    (x, y, width, height): (f64, f64, f64, f64),
) -> Result<(), String> {
    page.set_bounds(tauri::Rect {
        position: LogicalPosition::new(x, y).into(),
        size: LogicalSize::new(width, height).into(),
    })
    .map_err(|e| e.to_string())
}

fn page_in_window(app: &AppHandle<Wry>, key: &PopoutKey, label: &str) -> Option<Webview<Wry>> {
    let host = app.state::<crate::webview_host::WebviewHostState>();
    let scope = format!("webview:{}:{}", key.plugin_id, key.session_id);
    host.registry
        .existing_session_state(&scope)
        .and_then(|state| state.lock().ok()?.webviews.get(&key.instance_id).cloned())
        .filter(|page| page.window().label() == label)
}

pub(crate) fn hide_popout_page(app: &AppHandle<Wry>, key: &PopoutKey, label: &str) {
    let key = key.clone();
    let label = label.to_owned();
    if let Err(error) = on_main(app, move |app| {
        // Another selection may have reactivated this tab while the task was queued.
        if !crate::plugin_popout::accepts_layout(app, &label, &key) {
            if let Some(page) = page_in_window(app, &key, &label) {
                page.hide().map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }) {
        tracing::warn!(%error, "隐藏独立窗口中的插件页面失败");
    }
}

pub(crate) fn move_popout_page(
    app: &AppHandle<Wry>,
    key: &PopoutKey,
    from_label: &str,
    to_label: &str,
) -> Result<(), String> {
    let key = key.clone();
    let from_label = from_label.to_owned();
    let to_label = to_label.to_owned();
    on_main(app, move |app| {
        if let Some(page) = page_in_window(app, &key, &from_label) {
            let target = app.get_window(&to_label).ok_or("目标插件窗口未找到")?;
            page.hide().map_err(|e| e.to_string())?;
            page.reparent(&target).map_err(|e| e.to_string())?;
        }
        Ok(())
    })
}

pub(crate) fn return_popout_page(
    app: &AppHandle<Wry>,
    key: &PopoutKey,
    label: &str,
) -> Result<(), String> {
    let key = key.clone();
    let label = label.to_owned();
    on_main(app, move |app| {
        if let Some(page) = page_in_window(app, &key, &label) {
            let main = app.get_window("main").ok_or("主窗口未找到")?;
            page.set_position(LogicalPosition::new(-10000, -10000))
                .map_err(|e| e.to_string())?;
            page.reparent(&main).map_err(|e| e.to_string())?;
            page.show().map_err(|e| e.to_string())?;
        }
        Ok(())
    })
}
