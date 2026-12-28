//! Explicitly opted-in local meeting notes. No audio or model calls.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{fs, io::Write, path::Path};

#[derive(Default)]
pub(super) struct Notes {
    pub active: bool,
    pub requested: bool,
    pub only: bool,
    since: u64,
    rows: Vec<Value>,
}
impl Notes {
    pub fn start(&mut self, confirmed: bool, now: u64) -> Result<()> {
        ensure!(
            confirmed && !self.active && self.rows.len() < 1024,
            "记录需要单独确认参与者同意"
        );
        if self.rows.is_empty() {
            self.since = now;
        }
        self.active = true;
        self.requested = false;
        Ok(())
    }
    pub fn stop(&mut self) {
        self.active = false;
        self.requested = false;
        self.only = false;
    }
    pub fn append(&mut self, speaker: &str, text: &str, item: u32, now: u64) {
        if !self.active || text.trim().is_empty() || speaker == "重叠" {
            return;
        }
        self.rows.push(json!({"seq":self.rows.len()+1,"ms":now.saturating_sub(self.since),"item":item,"speaker":speaker,"text":text.chars().take(2000).collect::<String>()}));
        if self.rows.len() >= 1024 {
            self.active = false;
        }
    }
    pub fn view(&self) -> Value {
        json!({"active":self.active,"only":self.only,"requested":self.requested,"count":self.rows.len(),"full":self.rows.len()>=1024})
    }
    pub fn save(&mut self, root: &Path, confirmed: bool) -> Result<String> {
        ensure!(confirmed && !self.rows.is_empty(), "请确认保存当前会议文字");
        let dir = root.join("meetings");
        ensure!(!dir.is_symlink(), "记录目录无效");
        fs::create_dir_all(&dir)?;
        let mut file = tempfile::Builder::new()
            .prefix("meeting-")
            .suffix(".json")
            .tempfile_in(&dir)?;
        let name = file
            .path()
            .file_name()
            .context("记录文件名无效")?
            .to_string_lossy()
            .into_owned();
        serde_json::to_writer_pretty(
            &mut file,
            &json!({"version":1,"type":"local-transcript","rows":self.rows}),
        )?;
        file.flush()?;
        file.as_file().sync_all()?;
        file.keep()?;
        *self = Self::default();
        Ok(name)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_consent_and_separate_save() {
        let root = tempfile::tempdir().unwrap();
        let mut n = Notes::default();
        n.append("S1", "未同意", 1, 1);
        assert!(n.start(false, 2).is_err());
        n.start(true, 3).unwrap();
        n.append("S1", "正式讨论", 1, 4);
        n.append("重叠", "不可靠", 1, 5);
        n.stop();
        n.append("S1", "已停", 1, 6);
        assert!(n.save(root.path(), false).is_err());
        assert!(!root.path().join("meetings").exists());
        let name = n.save(root.path(), true).unwrap();
        let rows: Value =
            serde_json::from_slice(&fs::read(root.path().join("meetings").join(name)).unwrap())
                .unwrap();
        assert_eq!(rows["rows"].as_array().unwrap().len(), 1);
        assert_eq!(rows["rows"][0]["text"], "正式讨论");
        assert!(n.rows.is_empty());
    }
}
