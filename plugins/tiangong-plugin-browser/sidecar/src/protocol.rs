//! Private control protocol: caller-scoped instances, never a page-facing bridge.

use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use url::Url;

#[derive(Clone, Debug, Eq, Hash, PartialEq, Deserialize)]
pub(crate) struct InstanceKey {
    pub session_id: String,
    pub instance_id: String,
}

impl InstanceKey {
    pub(crate) fn check(&self) -> Result<()> {
        ensure!(valid_id(&self.session_id), "缺少有效会话编号");
        ensure!(valid_id(&self.instance_id), "缺少有效浏览器标签编号");
        Ok(())
    }
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_'))
}

pub(crate) fn normalize_url(raw: &str) -> Result<Url> {
    let raw = raw.trim();
    ensure!(!raw.is_empty() && raw.len() <= 16_384, "网址为空或太长");
    let url = if raw == "about:blank" || raw.contains("://") {
        Url::parse(raw)
    } else {
        Url::parse(&format!("https://{raw}"))
    }
    .context("网址无效")?;
    ensure!(allowed_page_url(&url), "仅支持 HTTP、HTTPS 和空白页");
    Ok(url)
}

pub(crate) fn allowed_page_url(url: &Url) -> bool {
    url.as_str() == "about:blank"
        || (matches!(url.scheme(), "http" | "https")
            && url.username().is_empty()
            && url.password().is_none()
            && url.host().is_some())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_web_addresses_and_blank_but_not_local_or_privileged_content() {
        assert_eq!(
            normalize_url("example.org:8080/path").unwrap().as_str(),
            "https://example.org:8080/path"
        );
        assert!(normalize_url("about:blank").is_ok());
        for url in [
            "file:///tmp/test",
            "javascript:alert(1)",
            "tauri://localhost",
            "https://a:b@example.org",
        ] {
            assert!(normalize_url(url).is_err(), "unexpectedly accepted {url}");
        }
    }

    #[test]
    fn resource_keys_include_both_session_and_tab() {
        let first = InstanceKey {
            session_id: "session_1".into(),
            instance_id: "tab-1".into(),
        };
        assert!(first.check().is_ok());
        let second = InstanceKey {
            session_id: "session_2".into(),
            ..first.clone()
        };
        assert_ne!(first, second);
        assert!(
            InstanceKey {
                session_id: "../session".into(),
                ..first
            }
            .check()
            .is_err()
        );
    }
}
