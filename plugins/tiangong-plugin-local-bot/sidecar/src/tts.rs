//! Local Chotu streaming synthesis. Audio is emitted at the 48 kHz mixer rate.
mod native;
pub use native::Voice;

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
