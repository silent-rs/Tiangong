//! HTML 通话卡的光球。河图只支持纯色背景，渐变按状态缓存，音量变化只调整九根波形柱。
use super::{E, Frame};
use hetu::native::{Image, ImageView, Pixels, Rect, Size};
use std::sync::{Arc, OnceLock};

const BARS: [&str; 9] = ["a0", "a1", "a2", "a3", "a4", "a5", "a6", "a7", "a8"];
const HEIGHT: [&str; 7] = ["h0", "h1", "h2", "h3", "h4", "h5", "h6"];
const SIDE: u32 = 152;
const PALETTE: [([u8; 3], [u8; 3]); 4] = [
    ([8, 188, 169], [48, 118, 231]),
    ([80, 150, 245], [128, 86, 232]),
    ([149, 130, 236], [57, 121, 218]),
    ([138, 159, 174], [88, 108, 130]),
];
fn background(index: usize) -> Arc<Image> {
    static CACHE: [OnceLock<Arc<Image>>; 4] = [const { OnceLock::new() }; 4];
    CACHE[index]
        .get_or_init(|| {
            let (a, b) = PALETTE[index];
            let n = SIDE * 2;
            let mut bytes = Vec::with_capacity((n * n * 4) as usize);
            for row in 0..n {
                for col in 0..n {
                    let x = (col as f32 + 0.5 - SIDE as f32) * 0.5;
                    let y = (row as f32 + 0.5 - SIDE as f32) * 0.5;
                    let r = x.hypot(y);
                    let t = ((x * 0.57 + y * 0.82) / 90. + 0.5).clamp(0., 1.);
                    let shine = (1. - (x + 20.).hypot(y + 35.) / 45.).max(0.) * 0.58
                        + (1. - (x - 24.).hypot(y - 50.) / 42.).max(0.) * 0.28;
                    let ring = |radius: f32| (1. - (r - radius).abs() * 1.5).max(0.);
                    let alpha = if r <= 50. {
                        1.
                    } else {
                        ((76. - r) / 26.).powi(2) * 0.15 + ring(55.5) * 0.32 + ring(71.) * 0.18
                    };
                    for i in 0..3 {
                        let color = f32::from(a[i]) * (1. - t) + f32::from(b[i]) * t;
                        bytes.push((color + (255. - color) * shine) as u8);
                    }
                    bytes.push((alpha * 255.) as u8);
                }
            }
            Image::new(n, n, Pixels::Rgba8(bytes)).expect("通话球尺寸")
        })
        .clone()
}
pub(super) fn view(frame: &Frame, levels: &[u8; 5]) -> E {
    let index = match frame.status.as_str() {
        "正在播报" => 1,
        "正在回答" => 2,
        "已静音" | "等待麦克风 · 可切换" => 3,
        _ => 0,
    };
    let image = ImageView {
        image: background(index),
        dest: Rect {
            size: Size {
                width: SIDE as f32,
                height: SIDE as f32,
            },
            ..Default::default()
        },
        low: 0.,
        high: 255.,
        invert: false,
        palette: false,
        marks: [None; 2],
        overlays: Vec::new(),
    };
    let mut nodes = vec![E::image("glow", image).at(0., 0.).drag_region(true)];
    for (i, id) in BARS.iter().enumerate() {
        let distance = i.abs_diff(4);
        let level = usize::from(levels[distance].min(6)) * (8 - distance) / 8;
        nodes.push(E::container(id, vec![]).class(HEIGHT[level]));
    }
    E::container("orb", nodes).class("orb").drag_region(true)
}
