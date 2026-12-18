//! History is shared within one Tiangong storage root. Authentication stays in WebKit.
use anyhow::{Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    path::Path,
    sync::mpsc,
    time::{SystemTime, UNIX_EPOCH},
};
use url::Url;

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Visit {
    url: String,
    title: String,
    timestamp: u64,
}

fn address(raw: &str) -> Option<String> {
    if raw.len() > 16384 {
        return None;
    }
    let mut url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "http" | "https") || !crate::protocol::allowed_page_url(&url) {
        return None;
    }
    // Fragments and sign-in callback parameters can contain bearer credentials.
    url.set_fragment(None);
    if url.query_pairs().any(|(name, _)| {
        matches!(
            name.to_ascii_lowercase().as_str(),
            "code"
                | "token"
                | "access_token"
                | "id_token"
                | "refresh_token"
                | "password"
                | "session"
                | "ticket"
                | "api_key"
                | "signature"
                | "samlresponse"
        )
    }) {
        return None;
    }
    Some(url.into())
}

const LIMIT: usize = 1000;
#[derive(Default)]
pub(super) struct History {
    entries: Vec<Visit>,
    writer: Option<mpsc::Sender<Vec<Visit>>>,
    worker: Option<std::thread::JoinHandle<()>>,
}

impl History {
    pub fn open(dir: &Path, legacy: &Path) -> Result<Self> {
        std::fs::create_dir_all(dir)?;
        let path = dir.join("history.json");
        let source = if path.try_exists()? { &path } else { legacy };
        let mut entries = Vec::new();
        if source.try_exists()? {
            let file = std::fs::File::open(source)?;
            let visits: Vec<Visit> = serde_json::from_reader(std::io::BufReader::new(file))?;
            for mut entry in visits.into_iter().rev().take(LIMIT) {
                if let Some(url) = address(&entry.url) {
                    entry.url = url;
                    entry.title = entry.title.chars().take(240).collect();
                    entries.push(entry);
                }
            }
            entries.reverse();
        }
        let (tx, rx) = mpsc::channel::<Vec<Visit>>();
        let worker = std::thread::Builder::new()
            .name("browser-history".into())
            .spawn(move || {
                while let Ok(mut snapshot) = rx.recv() {
                    while let Ok(newer) = rx.try_recv() {
                        snapshot = newer;
                    }
                    if let Err(err) = save(&path, &snapshot) {
                        eprintln!("浏览历史写入失败：{err}");
                    }
                }
            })?;
        Ok(Self {
            entries,
            writer: Some(tx),
            worker: Some(worker),
        })
    }
    fn persist(&self) {
        if let Some(tx) = &self.writer {
            let _ = tx.send(self.entries.clone());
        }
    }
    pub fn record(&mut self, raw: &str, title: &str) {
        let Some(url) = address(raw) else {
            return;
        };
        self.entries.retain(|v| v.url != url);
        let timestamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;
        self.entries.push(Visit {
            url,
            title: title.chars().take(240).collect(),
            timestamp,
        });
        if self.entries.len() > LIMIT {
            self.entries.remove(0);
        }
        self.persist();
    }
    // A title event can follow didFinish. Never reinsert a deleted URL or change recency.
    pub fn finish_title(&mut self, raw: &str, title: &str) {
        if title.is_empty() {
            return;
        }
        let Some(url) = address(raw) else {
            return;
        };
        if let Some(entry) = self
            .entries
            .iter_mut()
            .find(|v| v.url == url && v.title.is_empty())
        {
            entry.title = title.chars().take(240).collect();
            self.persist();
        }
    }
    pub fn remove(&mut self, url: &str) {
        self.entries.retain(|v| v.url != url);
        self.persist();
    }
    pub fn clear(&mut self) {
        self.entries.clear();
        self.persist();
    }
    pub fn page(&self, query: &str, offset: usize) -> Vec<&Visit> {
        let query = query.to_lowercase();
        self.entries
            .iter()
            .rev()
            .filter(|v| {
                query.is_empty()
                    || v.title.to_lowercase().contains(&query)
                    || v.url.to_lowercase().contains(&query)
            })
            .skip(offset)
            .take(21)
            .collect()
    }
    pub fn flush(&mut self) {
        self.writer.take();
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }
}
impl Drop for History {
    fn drop(&mut self) {
        self.flush();
    }
}
fn save(path: &Path, entries: &[Visit]) -> Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(path.parent().context("缺少历史目录")?)?;
    serde_json::to_writer(&mut temp, entries)?;
    temp.persist(path)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_import_record_reopen_delete_and_clear_do_not_touch_legacy() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let legacy = temp.path().join("browser-history.json");
        let dir = temp.path().join("data/browser");
        let fixture = r#"[{"title":"Old","url":"https://example.org/","timestamp":1}]"#;
        std::fs::write(&legacy, fixture)?;
        {
            let mut h = History::open(&dir, &legacy)?;
            assert_eq!(h.page("old", 0).len(), 1);
            h.record("https://example.com/", "second");
            h.record("https://example.org/", "Updated");
        }
        {
            let mut h = History::open(&dir, &legacy)?;
            assert_eq!(h.page("", 0).len(), 2);
            assert_eq!(h.page("updated", 0)[0].url, "https://example.org/");
            assert_eq!(h.page("", 1)[0].title, "second");
            h.remove("https://example.org/");
        }
        {
            let mut h = History::open(&dir, &legacy)?;
            assert_eq!(h.page("", 0).len(), 1);
            h.clear();
        }
        assert!(History::open(&dir, &legacy)?.page("", 0).is_empty());
        assert_eq!(std::fs::read_to_string(legacy)?, fixture);
        Ok(())
    }

    #[test]
    fn page_lookahead_and_deletion_keep_remaining_entries_reachable() {
        let mut history = History::default();
        for i in 0..42 {
            history.record(&format!("https://example.org/{i}"), "");
        }
        assert_eq!(history.page("", 0).len(), 21);
        assert_eq!(history.page("", 0)[20].url, history.page("", 20)[0].url);
        history.remove("https://example.org/21");
        history.finish_title("https://example.org/21", "late");
        assert!(history.page("late", 0).is_empty());
        assert_eq!(history.page("", 20)[0].url, "https://example.org/20");
        assert_eq!(history.page("", 40).len(), 1);
    }

    #[test]
    fn only_safe_web_urls_enter_the_list() {
        let mut h = History::default();
        for url in [
            "about:blank",
            "file:///fixture",
            "https://example.org/?code=fixture",
            "https://example.org/?Access_Token=fixture",
            "https://user@example.org/",
        ] {
            h.record(url, "ignored");
        }
        assert!(h.entries.is_empty());
        h.record("https://example.org/search?q=test#private", "Example");
        assert_eq!(h.entries[0].url, "https://example.org/search?q=test");
    }
}
