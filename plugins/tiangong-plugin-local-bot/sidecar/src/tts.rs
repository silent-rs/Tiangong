//! Only the in-process 4-bit VoxCPM2 synthesizer is supported.
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
mod native;
#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
pub use native::Voice;
#[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
pub struct Voice;
#[cfg(not(all(target_os = "macos", target_arch = "aarch64")))]
impl Voice {
    pub fn load(_: &std::path::Path) -> anyhow::Result<Self> {
        anyhow::bail!("当前平台不支持 VoxCPM2 4bit")
    }
    pub fn feed(
        &mut self,
        _: &str,
        _: &std::sync::atomic::AtomicBool,
        _: impl FnMut(&[f32]) -> bool,
    ) -> anyhow::Result<()> {
        anyhow::bail!("当前平台不支持 VoxCPM2 4bit")
    }
}

// 多句合成有时只读出开头，流式接口仍返回成功。每句独立合成，继续使用同一播放轮次。
#[cfg(any(test, all(target_os = "macos", target_arch = "aarch64")))]
fn sentences(mut text: &str) -> impl Iterator<Item = &str> {
    std::iter::from_fn(move || {
        while !text.is_empty() {
            let mut end = text.len();
            for (n, (i, c)) in text.char_indices().enumerate() {
                let tail = &text[i + c.len_utf8()..];
                if "。！？!?；;\n".contains(c)
                    || (n >= 15 && c == '，')
                    || (c == '.' && tail.starts_with(char::is_whitespace))
                {
                    let rest = tail.trim_start_matches([
                        '。', '！', '？', '!', '?', '”', '’', '」', '』', '）', ')', '"',
                    ]);
                    end = text.len() - rest.len();
                    break;
                }
            }
            let (sentence, rest) = text.split_at(end);
            text = rest;
            if sentence.chars().any(char::is_alphanumeric) {
                return Some(sentence.trim());
            }
        }
        None
    })
}

#[test]
fn sentence_boundaries_keep_quotes_and_skip_empty_segments() {
    assert_eq!(
        sentences("我在。你想聊点什么？可以帮你整理文件。末句无标点").collect::<Vec<_>>(),
        [
            "我在。",
            "你想聊点什么？",
            "可以帮你整理文件。",
            "末句无标点"
        ]
    );
    assert_eq!(
        sentences("他说：“好了吗？！”\n\n版本 3.14。Ready? Yes! Next. Done").collect::<Vec<_>>(),
        [
            "他说：“好了吗？！”",
            "版本 3.14。",
            "Ready?",
            "Yes!",
            "Next.",
            "Done"
        ]
    );
    assert!(sentences("！？。\n  ").next().is_none());
}
