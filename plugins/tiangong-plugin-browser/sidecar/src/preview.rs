//! Developer-only window and tool harness. No host config, stdio authentication or installation.
use std::{
    io::{BufRead, BufReader, Write},
    net::{Ipv4Addr, TcpListener},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

use super::*;

#[cfg(not(target_os = "macos"))]
#[path = "dock_probe.rs"]
mod dock_probe;
const SESSION: &str = "browser-preview";
const SMOKE_SESSION: &str = "browser-tool-smoke";
const FIXTURE: &str = include_str!("preview-fixture.html");
const USAGE: &str = "browser-preview [--dock] [--url URL]\nbrowser-preview --tools";

pub(super) struct Preview {
    window: Option<Window>,
    key: Option<InstanceKey>,
    url: String,
    #[cfg(not(target_os = "macos"))]
    probe: Option<dock_probe::Probe>,
    _fixture: Option<Fixture>,
}

impl Preview {
    pub(super) fn handle(
        &self,
        event: &Event<'_, Message>,
        target: &EventLoopWindowTarget<Message>,
        state: &mut State,
        flow: &mut ControlFlow,
    ) -> bool {
        let Some(key) = &self.key else {
            return false;
        };
        match event {
            Event::NewEvents(tao::event::StartCause::Init) => {
                let docked = self.window.is_some();
                let init = (|| -> Result<()> {
                    let host_pid = state.host_pid;
                    let tab = state.ensure_tab(key, target)?;
                    tab.content.preview_dock = docked;
                    if self.url != "about:blank" {
                        tab.content.navigate(&self.url)?;
                    }
                    if !docked {
                        tab.set_presentation(Presentation::Window, host_pid)?;
                    }
                    self.sync(state);
                    Ok(())
                })();
                if let Err(error) = init {
                    eprintln!("无法打开浏览器预览：{error:#}");
                    *flow = ControlFlow::ExitWithCode(1);
                }
            }
            #[cfg(not(target_os = "macos"))]
            Event::UserEvent(Message::Probe) => {
                if let (Some(probe), Some(host), Some(tab)) =
                    (&self.probe, &self.window, state.tabs.get_mut(key))
                {
                    match probe.tick(host, tab, state.host_pid) {
                        Ok(false) => {}
                        Ok(true) => {
                            *flow = ControlFlow::Exit;
                            return true;
                        }
                        Err(err) => {
                            eprintln!("停靠验证失败：{err:#}");
                            *flow = ControlFlow::ExitWithCode(1);
                            return true;
                        }
                    }
                }
            }
            Event::MainEventsCleared => self.sync(state),
            Event::WindowEvent {
                window_id,
                event: WindowEvent::CloseRequested,
                ..
            } if self
                .window
                .as_ref()
                .is_some_and(|window| window.id() == *window_id)
                || (self.window.is_none()
                    && state.key_for_window(*window_id).as_ref() == Some(key)) =>
            {
                state.tabs.clear();
                *flow = ControlFlow::Exit;
                return true;
            }
            _ => {}
        }
        false
    }

    #[cfg(not(target_os = "macos"))]
    fn sync(&self, state: &mut State) {
        let (Some(host), Some(key)) = (&self.window, &self.key) else {
            return;
        };
        if self.probe.as_ref().is_some_and(|p| p.pause_renewal()) {
            return;
        }
        if let Some(tab) = state.tabs.get_mut(key) {
            let _ = tab.update_anchor(preview_anchor(host), state.host_pid);
        }
    }
    #[cfg(target_os = "macos")]
    fn sync(&self, state: &mut State) {
        let (Some(window), Some(key)) = (&self.window, &self.key) else {
            return;
        };
        let Some(tab) = state.tabs.get_mut(key) else {
            return;
        };
        // Same-process synthetic anchor. It deliberately does not claim to test
        // cross-process WindowServer ordering or the host's DOM measurements.
        let native = unsafe { &*window.ns_window().cast::<NSWindow>() };
        let content = native.contentRectForFrameRect(native.frame());
        let tracked = native.isVisible()
            && !native.isMiniaturized()
            && native.isOnActiveSpace()
            && content.size.width > 16.0
            && content.size.height > 48.0;
        let anchor = if tracked {
            Anchor::Tracked {
                window_number: native.windowNumber(),
                host_pid: state.host_pid,
                // Preview follows the local AppKit anchor directly.
                host_frame: None,
                rect: Frame {
                    x: content.origin.x + 8.0,
                    y: content.origin.y + 8.0,
                    width: content.size.width - 16.0,
                    height: content.size.height - 16.0,
                },
            }
        } else {
            Anchor::Hidden
        };
        let _ = tab.update_anchor(anchor, state.host_pid);
    }
}

#[cfg(not(target_os = "macos"))]
fn preview_anchor(host: &Window) -> Anchor {
    use placement::Rect;
    use wry::raw_window_handle::{HasWindowHandle, RawWindowHandle};
    if !host.is_visible() || host.is_minimized() {
        return Anchor::Hidden;
    }
    let window_number = match host.window_handle().map(|h| h.as_raw()) {
        Ok(RawWindowHandle::Win32(h)) => h.hwnd.get(),
        Ok(RawWindowHandle::Xlib(h)) => h.window as isize,
        _ => return Anchor::Unavailable,
    };
    let size = host.inner_size();
    let width = size.width as i32;
    let height = size.height as i32;
    if width < 32 || height < 32 {
        return Anchor::Hidden;
    }
    Anchor::Tracked {
        window_number,
        host_pid: std::process::id(),
        host_frame: Rect {
            x: 0,
            y: 0,
            width,
            height,
        },
        rect: Rect {
            x: 8,
            y: 8,
            width: width - 16,
            height: height - 16,
        },
    }
}

pub fn run() -> Result<()> {
    let mut args = std::env::args().skip(1);
    #[cfg(not(target_os = "macos"))]
    let mut probe = false;
    let mut dock = false;
    let mut tools = false;
    let mut url = None;
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--help" | "-h" => {
                println!("{USAGE}");
                #[cfg(not(target_os = "macos"))]
                println!("browser-preview --dock-test (Windows / X11)");
                return Ok(());
            }
            #[cfg(not(target_os = "macos"))]
            "--dock-test" if !dock => {
                probe = true;
                dock = true;
            }
            "--dock" if !dock => dock = true,
            "--tools" if !tools => tools = true,
            "--url" if url.is_none() => {
                url = Some(normalize_url(&args.next().context("--url 需要一个地址")?)?.to_string())
            }
            _ => bail!("不支持的参数：{arg}\n{USAGE}"),
        }
    }
    ensure!(
        !tools || (!dock && url.is_none()),
        "--tools 只使用内置测试页，不能与 --dock 或 --url 同用"
    );

    // Bind before initializing the event loop: report sandbox or networking errors cleanly.
    let mut fixture = if tools || url.is_none() {
        Some(Fixture::start()?)
    } else {
        None
    };
    let url = url
        .or_else(|| fixture.as_ref().map(|f| f.url.clone()))
        .unwrap_or_else(|| "about:blank".into());
    let event_loop = EventLoopBuilder::<Message>::with_user_event().build();
    #[cfg(target_os = "macos")]
    let event_loop = {
        let mut el = event_loop;
        el.set_activation_policy(ActivationPolicy::Regular);
        el
    };
    let window = if dock {
        Some(
            WindowBuilder::new()
                .with_title("浏览器预览 · 模拟停靠区域")
                .with_inner_size(LogicalSize::new(900.0, 660.0))
                .with_min_inner_size(LogicalSize::new(480.0, 280.0))
                .build(&event_loop)?,
        )
    } else {
        None
    };
    let key = if tools {
        let proxy = event_loop.create_proxy();
        let tool_url = url.clone();
        let fixture = fixture.take().context("缺少测试页")?;
        thread::Builder::new()
            .name("browser-tool-smoke".into())
            .spawn(move || {
                let service = Service(proxy.clone());
                let result = tokio::runtime::Builder::new_current_thread()
                    .enable_time()
                    .build()
                    .map_err(anyhow::Error::from)
                    .and_then(|runtime| {
                        runtime.block_on(async {
                            tokio::time::timeout(
                                Duration::from_secs(45),
                                smoke(&service, &tool_url),
                            )
                            .await
                            .context("工具冒烟总超时（45 秒）")?
                        })
                    });
                drop(fixture);
                let code = if let Err(error) = result {
                    eprintln!("工具冒烟失败：{error:#}");
                    1
                } else {
                    0
                };
                let _ = proxy.send_event(Message::Stop(code));
            })?;
        None
    } else {
        Some(InstanceKey {
            session_id: SESSION.into(),
            instance_id: scru128::new().to_string(),
        })
    };
    #[cfg(not(target_os = "macos"))]
    let probe_driver = if probe {
        Some(dock_probe::Probe::start(event_loop.create_proxy())?)
    } else {
        None
    };
    // The fixture guard keeps the local page available for manual reloads until the preview exits.
    // For --tools it is owned by the worker and closed before the exit event.
    run_loop(
        event_loop,
        LoopOptions {
            host_pid: std::process::id(),
            preview: Some(Preview {
                window,
                key,
                url,
                #[cfg(not(target_os = "macos"))]
                probe: probe_driver,
                _fixture: fixture,
            }),
        },
    )
}

struct Fixture {
    url: String,
    stop: Arc<AtomicBool>,
}
impl Fixture {
    fn start() -> Result<Self> {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .context("无法在 127.0.0.1 启动浏览器测试页")?;
        let url = format!("http://{}/", listener.local_addr()?);
        listener.set_nonblocking(true)?;
        let stop = Arc::new(AtomicBool::new(false));
        let stopped = stop.clone();
        thread::Builder::new().name("browser-preview-fixture".into()).spawn(move || {
            while !stopped.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
                        let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
                        let mut reader = BufReader::new(stream);
                        let mut request = String::new();
                        if BufRead::read_line(&mut std::io::Read::take(&mut reader, 2048), &mut request).is_err() { continue; }
                        let (status, body) = match request.split_whitespace().nth(1) {
                            Some("/") => ("200 OK", FIXTURE),
                            Some("/second") => ("200 OK", "<!doctype html><title>Fixture 2</title><p>second page marker</p>"),
                            _ => ("404 Not Found", "Not found"),
                        };
                        let _ = write!(reader.get_mut(), "HTTP/1.0 {status}\r\nContent-Type: text/html; charset=utf-8\r\nConnection: close\r\nContent-Length: {}\r\nContent-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; form-action 'none'\r\n\r\n{body}", body.len());
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => thread::sleep(Duration::from_millis(20)),
                    Err(_) => break,
                }
            }
        })?;
        Ok(Self { url, stop })
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

struct Smoke<'a> {
    service: &'a Service,
    completed: std::collections::BTreeSet<&'static str>,
}
impl Smoke<'_> {
    async fn check(
        &mut self,
        name: &'static str,
        args: Value,
        assert: impl FnOnce(&str) -> bool,
    ) -> Result<()> {
        let result = tools::execute_in_session(self.service, name, args, SMOKE_SESSION, true)
            .await
            .with_context(|| name)?;
        let summary = result["summary"].as_str().context("工具结果缺少 summary")?;
        ensure!(
            result["ok"] == true && result["exit_code"] == 0 && assert(summary),
            "{name} 返回不符合预期：{summary}"
        );
        self.completed.insert(name);
        println!("PASS {name}");
        Ok(())
    }
}

fn result_matches(summary: &str, predicate: impl FnOnce(&Value) -> bool) -> bool {
    serde_json::from_str::<Value>(summary).is_ok_and(|value| predicate(&value["result"]))
}

async fn ready(service: &Service, expected_url: &str) -> Result<String> {
    let active = service
        .call("activeInstance", json!({"session_id":SMOKE_SESSION}))
        .await?;
    let id = active["instance_id"]
        .as_str()
        .context("未建立活跃浏览器标签")?;
    let scope = json!({"session_id":SMOKE_SESSION,"instance_id":id});
    tokio::time::timeout(Duration::from_secs(8), async {
        loop {
            let status = service.call("tabStatus", scope.clone()).await?;
            if status["loaded"] == true && status["url"] == expected_url {
                return Ok::<_, anyhow::Error>(id.to_owned());
            }
            tokio::time::sleep(Duration::from_millis(70)).await;
        }
    })
    .await
    .context("本机测试页未加载完成")?
}

async fn smoke(service: &Service, url: &str) -> Result<()> {
    let mut test = Smoke {
        service,
        completed: Default::default(),
    };
    test.check("browser_open", json!({"url": url}), |text| {
        text.contains(url)
    })
    .await?;
    let id = ready(service, url).await?;
    test.check(
        "web_page_text",
        json!({"keyword":"preview marker"}),
        |text| result_matches(text, |v| v["match_count"].as_u64() == Some(1)),
    )
    .await?;
    test.check(
        "web_query_dom",
        json!({"selector":"#demo-action"}),
        |text| {
            result_matches(text, |v| {
                v["returned"] == 1 && v["elements"][0]["attributes"]["id"] == "demo-action"
            })
        },
    )
    .await?;
    test.check(
        "web_locate_element",
        json!({"query":"#demo-action"}),
        |text| result_matches(text, |v| v["ok"] == true && v["selector"] == "#demo-action"),
    )
    .await?;
    test.check("web_form_extract", json!({}), |text| {
        result_matches(text, |v| v["forms"][0]["fields"][0]["id"] == "demo-name")
    })
    .await?;
    test.check(
        "web_form_fill",
        json!({"selector":"#demo-name","value":"tool suite","strategy":"bridge"}),
        |text| {
            result_matches(text, |v| {
                v["ok"] == true && v["currentValue"] == "tool suite"
            })
        },
    )
    .await?;
    test.check("web_click", json!({"selector":"#demo-action"}), |text| {
        result_matches(text, |v| v["ok"] == true)
    })
    .await?;
    test.check(
        "browser_eval",
        json!({"js":"document.querySelector('#demo-result').textContent"}),
        |text| text == "clicked: tool suite",
    )
    .await?;
    let ambiguous = tools::execute_in_session(
        service,
        "web_locate_element",
        json!({"query":"form input, form button"}),
        SMOKE_SESSION,
        true,
    )
    .await?;
    ensure!(
        ambiguous["ok"] == false
            && ambiguous["exit_code"] == 1
            && ambiguous["summary"].as_str().is_some_and(|summary| {
                result_matches(summary, |v| {
                    v["ambiguous"] == true
                        && v["candidates"].as_array().is_some_and(|c| c.len() == 2)
                })
            }),
        "定位多个元素时应返回失败和候选列表"
    );
    let second = format!("{url}second");
    test.check("browser_navigate", json!({"url": &second}), |text| {
        text.contains(&second)
    })
    .await?;
    ensure!(ready(service, &second).await? == id, "导航不应创建新标签");
    test.check("web_fetch", json!({"url": &second,"open":false}), |text| {
        text.contains("second page marker")
    })
    .await?;
    let active = service
        .call("activeInstance", json!({"session_id":SMOKE_SESSION}))
        .await?;
    ensure!(active["instance_id"] == id, "后台抓取不应切换活跃标签");
    test.check("browser_close", json!({"tab_id": &id}), |_| true)
        .await?;
    let listed = service
        .call("listInstances", json!({"session_id":SMOKE_SESSION}))
        .await?;
    ensure!(
        listed["instances"]
            .as_array()
            .is_some_and(|tabs| tabs.len() == 1 && tabs[0]["instance_id"] != id),
        "关闭指定标签后应只剩后台抓取页"
    );
    tools::execute_in_session(service, "browser_close", json!({}), SMOKE_SESSION, true).await?;
    let listed = service
        .call("listInstances", json!({"session_id":SMOKE_SESSION}))
        .await?;
    ensure!(listed["instances"] == json!([]), "关闭会话后仍有浏览器标签");
    ensure!(
        test.completed == tools::NAMES.iter().copied().collect(),
        "存在未覆盖的浏览器工具"
    );
    println!(
        "浏览器工具冒烟：{} 项通过（真实 WKWebView、本机测试页）",
        test.completed.len()
    );
    Ok(())
}
