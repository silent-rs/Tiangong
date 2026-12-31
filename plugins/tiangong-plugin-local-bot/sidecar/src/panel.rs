//! 同一二进制的独立 GUI 入口。仅交换本次通话的显示快照及有限控制命令。
use super::*;
use hetu::native::{self, Action, Component, Element as E, Runtime, Size, Styles};
use objc2::MainThreadMarker;
use objc2_app_kit::{NSApplication, NSEvent, NSFloatingWindowLevel, NSScreen, NSWindowButton};
use objc2_foundation::{NSPoint, NSRect, NSSize};
mod orb;
use std::io::{BufRead, Write};

const TITLE: &str = "天工 · 语音通话";
const FULL: Size = Size {
    width: 252.,
    height: 368.,
};
const MINI: Size = Size {
    width: 252.,
    height: 120.,
};
const INSET: f64 = 16.;
// AppKit 的坐标原点在主屏左下，副屏的任一坐标都可能为负。
fn contains(frame: NSRect, point: NSPoint) -> bool {
    (frame.origin.x..frame.origin.x + frame.size.width).contains(&point.x)
        && (frame.origin.y..frame.origin.y + frame.size.height).contains(&point.y)
}
fn position(visible: NSRect, size: NSSize, previous: Option<NSRect>) -> NSRect {
    let left = visible.origin.x;
    let bottom = visible.origin.y;
    let right = left + visible.size.width;
    let top = bottom + visible.size.height;
    let (x, y) = previous.map_or((right - INSET, top - INSET), |old| {
        (
            old.origin.x + old.size.width,
            old.origin.y + old.size.height,
        )
    });
    NSRect::new(
        NSPoint::new(
            (x - size.width).min(right - size.width).max(left),
            (y - size.height).min(top - size.height).max(bottom),
        ),
        size,
    )
}
#[derive(Default, Clone, serde::Serialize, serde::Deserialize, PartialEq)]
pub(super) struct Frame {
    pub name: String,
    pub mode: String,
    pub status: String,
    pub caption: String,
    pub elapsed: u64,
    pub mic_muted: bool,
    pub speaker_muted: bool,
    pub listen_only: bool,
    pub retry: bool,
    pub tts_disabled: bool,
    pub level: u8,
    pub focus: u64,
    pub device_options: Vec<String>,
    pub device_index: Option<usize>,
    pub device_generation: u64,
    pub voice_scope: String,
    pub device_error: bool,
}

fn emit(action: &str) {
    if writeln!(std::io::stdout().lock(), "call:{action}").is_err() {
        std::process::exit(0);
    }
}

// Makepad 在应用线程调用 Component；AppKit 操作须回到主线程。
fn window(mini: bool, resize: bool, raise: bool) {
    dispatch2::DispatchQueue::main().exec_async(move || {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let app = NSApplication::sharedApplication(mtm);
        for w in app.windows().iter() {
            if w.title().to_string() != TITLE {
                continue;
            }
            // 首个 Signal 可能早于 NSWindow 显示，直到真正可见才完成握手。
            static READY: AtomicBool = AtomicBool::new(false);
            let first = !READY.load(Ordering::Acquire);
            if first && !w.isVisible() {
                return;
            }
            w.setLevel(NSFloatingWindowLevel);
            if first {
                // 保留 Makepad 的全尺寸内容视图和系统圆角，只隐藏原生三键。
                for key in [
                    NSWindowButton::CloseButton,
                    NSWindowButton::MiniaturizeButton,
                    NSWindowButton::ZoomButton,
                ] {
                    if let Some(button) = w.standardWindowButton(key) {
                        button.setHidden(true);
                    }
                }
                w.setMovable(true);
            }
            if resize || first {
                let old = w.frame();
                let screen = if first {
                    let pointer = NSEvent::mouseLocation();
                    NSScreen::screens(mtm)
                        .iter()
                        .find(|s| contains(s.frame(), pointer))
                        .or_else(|| NSScreen::mainScreen(mtm))
                } else {
                    w.screen()
                };
                let size = if mini { MINI } else { FULL };
                let size = NSSize::new(size.width.into(), size.height.into());
                // 先解除旧下限，避免展开或收起时被上一次的窗口约束截断。
                w.setContentMinSize(NSSize::new(1., 1.));
                w.setContentMaxSize(size);
                w.setContentMinSize(size);
                if let Some(screen) = screen {
                    let extent = w
                        .frameRectForContentRect(NSRect::new(NSPoint::new(0., 0.), size))
                        .size;
                    w.setFrame_display(
                        position(screen.visibleFrame(), extent, (!first).then_some(old)),
                        true,
                    );
                } else {
                    w.setContentSize(size);
                }
            }
            if raise || first {
                if w.isMiniaturized() {
                    w.deminiaturize(None);
                }
                w.makeKeyAndOrderFront(None);
                w.orderFrontRegardless();
            }
            if first {
                READY.store(true, Ordering::Release);
                emit("ready");
            } else {
                emit("alive");
            }
            break;
        }
    });
}

#[derive(Default)]
struct Panel {
    latest: Arc<Lock<Option<Frame>>>,
    state: Frame,
    mini: bool,
    done: bool,
    choosing: bool,
    page: usize,
    levels: [u8; 5],
    heartbeat: Option<Instant>,
}
const DEVICE_ROWS: [&str; 4] = ["input0", "input1", "input2", "input3"];
const AUDIO_SETTINGS: &str = r#"<svg viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round"><path d="M4 4v5m0 4v7M12 4v10m0 4v2M20 4v2m0 4v10"/><circle cx="4" cy="11" r="2"/><circle cx="12" cy="16" r="2"/><circle cx="20" cy="8" r="2"/></svg>"#;
const COMPACT: &str = r#"<svg viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="3"/><rect x="11" y="11" width="8" height="6" rx="1" fill="black"/></svg>"#;
const EXPAND: &str = r#"<svg viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round"><path d="M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6"/></svg>"#;
fn icon(id: &'static str, svg: &'static str) -> E {
    E::button(id, "")
        .with_icon(svg)
        .icon_size(17.)
        .class("tool")
}
impl Panel {
    fn devices(&self, status: E) -> E {
        let s = &self.state;
        let count = s.device_options.len().div_ceil(DEVICE_ROWS.len());
        let mut rows = vec![];
        let start = self.page * DEVICE_ROWS.len();
        for (i, id) in DEVICE_ROWS.iter().enumerate() {
            let Some(name) = s.device_options.get(start + i) else {
                break;
            };
            let current = Some(start + i) == s.device_index;
            let text = if name.is_empty() {
                "跟随系统默认".into()
            } else if name.chars().count() > 12 {
                format!(
                    "{}…{}",
                    name.chars().take(7).collect::<String>(),
                    name.chars()
                        .skip(name.chars().count() - 4)
                        .collect::<String>()
                )
            } else {
                name.clone()
            };
            let label = if current {
                format!("当前 · {text}")
            } else {
                text
            };
            rows.push(E::button(id, label).class(if current {
                "option current"
            } else {
                "option"
            }));
        }
        if rows.is_empty() {
            rows.push(
                E::text(
                    "device_name",
                    if s.device_error {
                        "读取失败，请刷新"
                    } else {
                        "正在读取设备…"
                    },
                )
                .center_text(true),
            );
        }
        let mut body = vec![
            E::text("title", "麦克风设置")
                .class("title")
                .center_text(true),
            E::text("scope", &s.voice_scope)
                .class("mode")
                .center_text(true),
            E::container("inputs", rows).class("inputs"),
        ];
        if count > 1 {
            body.push(
                E::container(
                    "pages",
                    vec![
                        E::button("prev", "上一页"),
                        E::text("page", format!("{} / {count}", self.page + 1))
                            .class("page")
                            .center_text(true),
                        E::button("next", "下一页"),
                    ],
                )
                .class("row"),
            );
        }
        body.extend([
            E::container(
                "select_row",
                vec![
                    E::button("back", "返回"),
                    E::button("refresh", "刷新"),
                    E::button("retry_mic", "重试连接"),
                ],
            )
            .class("row"),
            status,
            self.controls(),
        ]);
        E::container("panel", body)
            .class("devices")
            .drag_region(true)
    }

    fn controls(&self) -> E {
        const MIC: &str = r#"<svg viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round"><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 18v4"/></svg>"#;
        const OFF: &str = r#"<svg viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round"><path d="M9 5a3 3 0 0 1 6 0v6M9 9v2a3 3 0 0 0 4 3M5 10a7 7 0 0 0 12 6M19 10v2M12 18v4M3 3l18 18"/></svg>"#;
        const END: &str = r#"<svg viewBox="0 0 24 24"><path d="M1 13C1 6 23 6 23 13v2a1.5 1.5 0 0 1-1.8 1.5l-4-.9A1.5 1.5 0 0 1 16 14v-2a14 14 0 0 0-8 0v2a1.5 1.5 0 0 1-1.2 1.6l-4 .9A1.5 1.5 0 0 1 1 15Z"/></svg>"#;
        const SPEAKER: &str = r#"<svg viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round"><path d="M3 9h4l5-4v14l-5-4H3ZM16 9a5 5 0 0 1 0 6m3-9a9 9 0 0 1 0 12"/></svg>"#;
        const SILENT: &str = r#"<svg viewBox="0 0 24 24" fill="none" stroke="black" stroke-width="1.8" stroke-linecap="round"><path d="M3 9h4l5-4v14l-5-4H3ZM16 10l5 5m0-5-5 5"/></svg>"#;
        let key = |id, label_id, stack, icon, label, class| {
            E::container(
                stack,
                vec![
                    E::button(id, "")
                        .with_icon(icon)
                        .icon_size(if id == "end" { 24. } else { 20. })
                        .class(class),
                    E::text(label_id, label).class("label").center_text(true),
                ],
            )
            .class("key")
        };
        let s = &self.state;
        let mut keys = vec![
            key(
                "mic",
                "mic_label",
                "input",
                if s.mic_muted { OFF } else { MIC },
                if s.mic_muted {
                    "取消静音"
                } else {
                    "静音"
                },
                if s.mic_muted { "round off" } else { "round" },
            ),
            key("end", "end_label", "hangup", END, "挂断", "round end"),
        ];
        if !s.listen_only && !s.tts_disabled {
            let off = s.retry || s.speaker_muted;
            keys.push(key(
                "speaker",
                "speaker_label",
                "output",
                if off { SILENT } else { SPEAKER },
                if s.retry {
                    "重试播放"
                } else if s.speaker_muted {
                    "开启外放"
                } else {
                    "扬声器"
                },
                if off { "round off" } else { "round" },
            ));
        }
        E::container("controls", keys).class("row")
    }
}
impl Component for Panel {
    fn view(&self) -> E {
        let s = &self.state;
        let time = format!("{:02}:{:02}", s.elapsed / 60, s.elapsed % 60);
        let status = E::text("status", &s.status)
            .class("status")
            .center_text(true);
        if self.mini {
            let header = E::container(
                "header",
                vec![
                    E::text("timer", format!("{time} · {}", s.status))
                        .class("timer")
                        .center_text(true),
                    icon("expand", EXPAND),
                ],
            )
            .class("row");
            return E::container("panel", vec![header, self.controls()])
                .class("mini")
                .drag_region(true);
        }
        if self.choosing {
            return self.devices(status);
        }
        let name = if s.name.is_empty() {
            "天工·中枢"
        } else {
            &s.name
        };
        let name = if name.chars().count() > 10 {
            format!("{}…", name.chars().take(9).collect::<String>())
        } else {
            name.into()
        };
        let caption = s
            .caption
            .chars()
            .rev()
            .take(17)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect::<String>();
        let header = E::container(
            "identity",
            vec![
                E::text("title", name).class("title").center_text(true),
                E::text("mode", format!("{}   ·   {time}", s.mode))
                    .class("mode")
                    .center_text(true),
            ],
        )
        .class("identity");
        let tools = E::container(
            "top",
            vec![icon("devices", AUDIO_SETTINGS), icon("compact", COMPACT)],
        )
        .class("tools");
        E::container(
            "panel",
            vec![
                tools,
                header,
                orb::view(s, &self.levels),
                E::container(
                    "feedback",
                    vec![
                        status,
                        E::text("caption", caption)
                            .class("caption")
                            .center_text(true),
                    ],
                )
                .class("feedback"),
                self.controls(),
            ],
        )
        .class("panel")
        .drag_region(true)
    }
    fn update(&mut self, action: Action) {
        match action {
            Action::Click("mic") => emit(if self.state.mic_muted {
                "unmute"
            } else {
                "mute"
            }),
            Action::Click("speaker") if !self.state.listen_only && !self.state.tts_disabled => {
                emit(if self.state.retry {
                    "retry"
                } else if self.state.speaker_muted {
                    "audio"
                } else {
                    "silent"
                })
            }
            Action::Click("devices" | "refresh") => {
                self.choosing = true;
                self.page = 0;
                self.state.device_error = false;
                self.state.device_options.clear();
                emit("devices");
            }
            Action::Click("back") => self.choosing = false,
            Action::Click("retry_mic") => {
                emit("retry_mic");
                self.choosing = false;
            }
            Action::Click("next" | "prev") if !self.state.device_options.is_empty() => {
                let count = self.state.device_options.len().div_ceil(DEVICE_ROWS.len());
                self.page = (self.page
                    + if matches!(action, Action::Click("next")) {
                        1
                    } else {
                        count - 1
                    })
                    % count;
            }
            Action::Click(id) if self.choosing && DEVICE_ROWS.contains(&id) => {
                let index = self.page * DEVICE_ROWS.len()
                    + DEVICE_ROWS.iter().position(|&row| row == id).unwrap();
                if index < self.state.device_options.len() {
                    if Some(index) != self.state.device_index {
                        emit(&format!("select:{}:{index}", self.state.device_generation));
                    }
                    self.choosing = false;
                }
            }
            Action::Click("end") => {
                emit("end");
                self.done = true;
            }
            Action::Click("compact" | "expand") => {
                self.mini = !self.mini;
                window(self.mini, true, true);
            }
            _ => {}
        }
    }
    fn poll(&mut self) -> bool {
        let Some(next) = self.latest.lock().unwrap().take() else {
            return false;
        };
        let first = self.state.name.is_empty();
        let focus = next.focus != self.state.focus;
        if first
            || focus
            || self
                .heartbeat
                .is_none_or(|at| at.elapsed() >= Duration::from_millis(500))
        {
            self.heartbeat = Some(Instant::now());
            window(self.mini, false, focus);
        }
        if next.device_generation != self.state.device_generation
            || next.device_options != self.state.device_options
        {
            self.page = next.device_index.unwrap_or(0) / DEVICE_ROWS.len();
        }
        let old = self.levels;
        self.levels.rotate_right(1);
        self.levels[0] = next.level.min(6);
        let changed = next != self.state || self.levels != old;
        self.state = next;
        changed
    }
    fn wants_quit(&self) -> bool {
        self.done
    }
    fn close_requested(&mut self) -> bool {
        emit("end");
        true
    }
}
fn runtime(panel: Panel) -> Runtime<Panel> {
    Runtime::new(
        panel,
        Styles::new(include_str!("call.css")).expect("内置通话样式"),
    )
}
fn app() {
    let panel = Panel::default();
    let latest = panel.latest.clone();
    thread::spawn(move || {
        for line in std::io::stdin().lock().lines() {
            let Ok(line) = line else { break };
            let Ok(frame) = serde_json::from_str::<Frame>(&line) else {
                break;
            };
            *latest.lock().unwrap() = Some(frame);
            native::wake();
        }
        // 父进程断开时本进程只持有 UI，不能变成残留窗口。
        std::process::exit(0);
    });
    native::run(TITLE.into(), FULL, runtime(panel));
}
pub(super) fn run() {
    native::set_accessory_app(true);
    native::run_app(app);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn pointer_screen_and_safe_corner() {
        let frame = NSRect::new(NSPoint::new(-1920., -120.), NSSize::new(1920., 1080.));
        assert!(contains(frame, NSPoint::new(-1., 959.)));
        assert!(!contains(frame, NSPoint::new(0., 500.)));
        let visible = NSRect::new(NSPoint::new(-1920., -60.), NSSize::new(1860., 990.));
        let size = NSSize::new(FULL.width.into(), FULL.height.into());
        let initial = position(visible, size, None);
        assert_eq!(initial.origin, NSPoint::new(-328., 546.));
        let dragged = NSRect::new(NSPoint::new(-1100., 120.), size);
        let mini = position(
            visible,
            NSSize::new(MINI.width.into(), MINI.height.into()),
            Some(dragged),
        );
        assert_eq!(mini.origin, NSPoint::new(-1100., 368.));
        assert_eq!(position(visible, size, Some(mini)), dragged);
        let low = NSRect::new(NSPoint::new(-200., -60.), mini.size);
        assert_eq!(
            position(visible, size, Some(low)).origin,
            NSPoint::new(-312., -60.)
        );
    }
    #[test]
    fn card_drag_excludes_every_action() {
        use hetu::native::{Kind, Point};
        for (mini, choosing) in [(false, false), (true, false), (false, true)] {
            let mut ui = runtime(Panel {
                mini,
                choosing,
                levels: [6; 5],
                state: Frame {
                    mic_muted: true,
                    speaker_muted: true,
                    ..Default::default()
                },
                ..Panel::default()
            });
            let size = if mini { MINI } else { FULL };
            ui.layout(size);
            assert!(ui.is_drag_region(Point { x: 12., y: 12. }));
            for n in ui.nodes() {
                let r = n.rect;
                let center = Point {
                    x: r.origin.x + r.size.width / 2.,
                    y: r.origin.y + r.size.height / 2.,
                };
                assert!(
                    r.origin.x >= 0.
                        && r.origin.y >= 0.
                        && r.origin.x + r.size.width <= size.width + 0.1
                        && r.origin.y + r.size.height <= size.height + 0.1,
                    "{}: {r:?}",
                    n.id
                );
                if matches!(n.kind, Kind::Button(_)) {
                    assert!(!ui.is_drag_region(center), "{}", n.id);
                    if matches!(n.id, "mic" | "speaker" | "end") {
                        assert_eq!(
                            r.size,
                            Size {
                                width: 44.,
                                height: 44.
                            }
                        );
                        assert!(n.svg.is_some());
                    }
                } else if matches!(
                    n.id,
                    "title" | "glow" | "caption" | "timer" | "a4" | "device_name"
                ) {
                    assert!(ui.is_drag_region(center), "{}", n.id);
                }
            }
            if !mini && !choosing {
                let rect = |id| ui.nodes().iter().find(|n| n.id == id).unwrap().rect;
                assert_eq!(rect("glow"), rect("orb"));
                assert_eq!(rect("a4").size.height, 41.);
                assert!(rect("a0").size.height < rect("a4").size.height);
                assert_eq!(rect("end").origin.x, 104.);
            }
        }
    }
    #[test]
    fn microphone_pages_fit_the_card() {
        let mut panel = Panel {
            choosing: true,
            state: Frame {
                device_options: (0..7)
                    .map(|i| format!("麦克风设备名称比较长的外接音频设备{i}"))
                    .collect(),
                device_index: Some(5),
                ..Default::default()
            },
            ..Default::default()
        };
        panel.update(Action::Click("next"));
        assert_eq!(panel.page, 1);
        panel.update(Action::Click("prev"));
        assert_eq!(panel.page, 0);
        let mut ui = runtime(panel);
        ui.layout(FULL);
        for id in [
            "input0",
            "input1",
            "input2",
            "input3",
            "next",
            "prev",
            "refresh",
            "retry_mic",
            "end",
        ] {
            let r = ui.nodes().iter().find(|n| n.id == id).unwrap().rect;
            assert!(
                r.origin.y >= 0.
                    && r.origin.y + r.size.height <= FULL.height
                    && r.size.height >= 25.,
                "{id}: {r:?}"
            );
        }
    }
    #[test]
    fn panel_layout_and_compact_controls() {
        for (mini, choosing) in [(false, false), (true, false), (false, true)] {
            let size = if mini { MINI } else { FULL };
            let mut ui = runtime(Panel {
                mini,
                choosing,
                state: Frame {
                    name: "天工·中枢".into(),
                    status: "正在聆听".into(),
                    caption: "你好".into(),
                    ..Frame::default()
                },
                ..Panel::default()
            });
            ui.layout(size);
            for id in ["mic", "end", "speaker"] {
                let rect = ui.nodes().iter().find(|n| n.id == id).unwrap().rect;
                assert!(
                    rect.size.width > 40.
                        && rect.origin.y >= 0.
                        && rect.origin.y + rect.size.height <= size.height
                );
            }
            assert!(!ui.nodes().iter().any(|n| n.id == "pin"));
            assert_eq!(ui.nodes().iter().any(|n| n.id == "expand"), mini);
            if !mini && !choosing {
                for id in ["devices", "compact"] {
                    let button = ui.nodes().iter().find(|n| n.id == id).unwrap();
                    assert!(
                        button.svg.is_some()
                            && button.rect.origin.x > 160.
                            && button.rect.origin.y < 24.,
                        "{id}: {:?}",
                        button.rect
                    );
                }
            }
            assert_eq!(
                ui.nodes().iter().any(|n| n.id == "caption"),
                !mini && !choosing
            );
            assert_eq!(ui.nodes().iter().any(|n| n.id == "retry_mic"), choosing);
        }
    }
}
