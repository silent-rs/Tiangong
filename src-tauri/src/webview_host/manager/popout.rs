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
                page.set_bounds(tauri::Rect {
                    position: LogicalPosition::new(x, y).into(),
                    size: LogicalSize::new(width, height).into(),
                })
                .map_err(|e| e.to_string())?;
                page.show().map_err(|e| e.to_string())?;
            } else if page.window().label() == label {
                page.hide().map_err(|e| e.to_string())?;
            }
            Ok(())
        })
    }
}

pub(crate) fn return_popout_page(
    app: &AppHandle<Wry>,
    key: &PopoutKey,
    label: &str,
) -> Result<(), String> {
    let key = key.clone();
    let label = label.to_owned();
    on_main(app, move |app| {
        let host = app.state::<crate::webview_host::WebviewHostState>();
        let scope = format!("webview:{}:{}", key.plugin_id, key.session_id);
        let page = host
            .registry
            .existing_session_state(&scope)
            .and_then(|state| state.lock().ok()?.webviews.get(&key.instance_id).cloned());
        if let Some(page) = page.filter(|page| page.window().label() == label) {
            let main = app.get_window("main").ok_or("主窗口未找到")?;
            page.set_position(LogicalPosition::new(-10000, -10000))
                .map_err(|e| e.to_string())?;
            page.reparent(&main).map_err(|e| e.to_string())?;
            page.show().map_err(|e| e.to_string())?;
        }
        Ok(())
    })
}
