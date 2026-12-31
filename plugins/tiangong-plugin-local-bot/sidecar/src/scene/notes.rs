//! Explicitly opted-in local meeting notes. No audio or model calls.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Default)]
pub(super) struct Notes {
    pub active: bool,
    pub requested: bool,
    pub only: bool,
    since: u64,
    rows: Vec<Value>,
    // A new call starts a fresh diarizer, even if this meeting is still open.
    call: u32,
    names: std::collections::BTreeMap<String, String>,
}
const PAGE: usize = 20;
pub(crate) const MATERIAL_LIMIT: usize = 256 * 1024;
fn identified(id: &str) -> bool {
    id.strip_prefix('S')
        .and_then(|n| n.parse::<u32>().ok())
        .is_some_and(|n| n > 0)
}
fn check_name(name: &str) -> Result<()> {
    ensure!(
        name.chars().count() <= 20 && !name.contains(char::is_control),
        "请使用 20 字以内的单行称呼"
    );
    Ok(())
}
impl Notes {
    pub fn has_rows(&self) -> bool {
        !self.rows.is_empty()
    }
    pub fn previous_call(&self) -> bool {
        self.rows
            .first()
            .is_some_and(|row| row["call"] != self.call + 1)
    }
    pub fn next_call(&mut self) {
        if !self.rows.is_empty() {
            self.call += 1;
        }
        self.names.clear();
    }
    fn rename(&mut self, call: u32, id: &str, name: &str) -> Result<()> {
        ensure!(identified(id), "未确认的声音不能整组命名");
        check_name(name)?;
        if call == self.call + 1 {
            ensure!(
                self.names.len() < 1024 || self.names.contains_key(id),
                "称呼数量超限"
            );
            // A manual clear is also an override: never reapply the suggested name.
            self.names.insert(id.to_owned(), name.to_owned());
        }
        for row in &mut self.rows {
            if row["call"] == call && row["speaker"] == id && row["corrected"] != true {
                row["name"] = json!(name);
            }
        }
        Ok(())
    }
    pub fn name(&mut self, id: &str, name: &str) -> Result<()> {
        self.rename(self.call + 1, id, name)
    }
    pub fn suggest(&mut self, id: &str, name: &str) {
        if self.active && !self.names.contains_key(id) && self.names.len() < 1024 && identified(id)
        {
            self.names.insert(id.into(), name.into());
        }
    }
    pub fn seed_names(&mut self, names: &Value) -> Result<()> {
        if self.rows.is_empty() || !self.rows.iter().any(|row| row["call"] == self.call + 1) {
            let mut initial = std::collections::BTreeMap::new();
            for (id, value) in names.as_object().into_iter().flatten() {
                ensure!(identified(id) && initial.len() < 1024, "发言人无效");
                let name = value.as_str().context("称呼无效")?.trim();
                check_name(name)?;
                initial.insert(id.clone(), name.to_owned());
            }
            self.names = initial;
        }
        Ok(())
    }
    fn stopped(&self) -> Result<()> {
        ensure!(!self.active && !self.rows.is_empty(), "请先停止记录");
        Ok(())
    }
    pub fn edit(&mut self, args: &Value) -> Result<()> {
        self.stopped()?;
        let offset = args["offset"].as_u64().unwrap_or_default() as usize;
        ensure!(offset < self.rows.len(), "页码无效");
        let seq = args["seq"].as_u64().context("缺少原句编号")?;
        ensure!(
            seq > offset as u64 && seq <= (offset + PAGE) as u64,
            "请核对当前页"
        );
        let row = self
            .rows
            .iter_mut()
            .find(|row| row["seq"] == seq)
            .context("原句不存在")?;
        let name = args["name"].as_str().context("缺少称呼")?.trim();
        check_name(name)?;
        if args["scope"] == "line" {
            row["name"] = json!(name);
            row["corrected"] = json!(true);
            return Ok(());
        }
        let id = row["speaker"].as_str().unwrap_or_default().to_owned();
        let call = row["call"].as_u64().context("缺少通话编号")? as u32;
        ensure!(
            args["scope"] == "speaker" && row["corrected"] != true,
            "仅可单句更正"
        );
        self.rename(call, &id, name)
    }
    pub fn preview(&self, offset: usize) -> Result<Value> {
        self.stopped()?;
        ensure!(offset < self.rows.len(), "页码无效");
        let end = (offset + PAGE).min(self.rows.len());
        Ok(
            json!({"rows":&self.rows[offset..end],"offset":offset,"page":PAGE,"total":self.rows.len(),
            "too_large":self.rows.iter().map(|r|r.to_string().len()+1).sum::<usize>()>MATERIAL_LIMIT,
            "partial":self.rows.len()>=1024 || self.rows.iter().any(|r|r["truncated"]==true)}),
        )
    }
    pub fn material(&self) -> Result<String> {
        self.stopped()?;
        ensure!(!self.only && !self.requested, "当前仅记录或有待确认请求");
        let mut text = String::new();
        for row in &self.rows {
            text.push_str(&row.to_string());
            text.push('\n');
            ensure!(text.len() <= MATERIAL_LIMIT, "文字超出单次整理上限，未发送");
        }
        Ok(text)
    }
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
    pub fn append(&mut self, speaker: &str, text: &str, item: u32, now: u64) -> Option<usize> {
        if !self.active || text.trim().is_empty() || speaker == "重叠" {
            return None;
        }
        let speaker = if identified(speaker) { speaker } else { "S?" };
        self.rows.push(json!({"at":tiangong_types::now_text(),"seq":self.rows.len()+1,"ms":now.saturating_sub(self.since),"item":item,
            "call":self.call+1,"speaker":speaker,"name":self.names.get(speaker).map_or("",String::as_str),
            "text":text.chars().take(2000).collect::<String>(),"truncated":text.chars().nth(2000).is_some()}));
        if self.rows.len() >= 1024 {
            self.active = false;
        }
        Some(self.rows.len())
    }
    pub fn view(&self) -> Value {
        json!({"previous_call":self.previous_call(),"active":self.active,"only":self.only,"requested":self.requested,"count":self.rows.len(),"full":self.rows.len()>=1024})
    }
    pub fn save(&mut self, root: &Path, confirmed: bool) -> Result<String> {
        ensure!(confirmed && !self.rows.is_empty(), "请确认保存当前会议文字");
        let batch = scru128::new_string();
        let mut messages = Vec::with_capacity(self.rows.len());
        for row in &self.rows {
            let mut data = row.clone();
            let text = data
                .as_object_mut()
                .unwrap()
                .remove("text")
                .context("缺少消息正文")?;
            data["batch"] = json!(batch);
            let mut m = tiangong_types::Message::new(
                tiangong_types::MessageRole::Notice,
                text.as_str().context("无效正文")?,
            )
            .with_render(Some(voice_render(data)));
            m.created_at = row["at"].as_str().context("缺少时间")?.to_owned();
            messages.push(m);
        }
        tiangong_core::session::Session::append_display_messages(
            root,
            tiangong_plugin_local_bot_core::BOT_SESSION_ID,
            messages,
        )
        .map_err(anyhow::Error::msg)?;
        *self = Self::default();
        Ok(batch)
    }
    pub fn from_history(root: &Path, batch: &str) -> Result<Self> {
        ensure!(!batch.is_empty() && batch.len() <= 32, "无效记录");
        let s = tiangong_core::session::Session::load_from_storage(
            root,
            tiangong_plugin_local_bot_core::BOT_SESSION_ID,
        )
        .map_err(anyhow::Error::msg)?;
        let mut notes = Self::default();
        for msg in &s.messages {
            if msg.role != tiangong_types::MessageRole::Notice {
                continue;
            }
            let Some(data) = voice_data(msg) else {
                continue;
            };
            if data["batch"] != batch {
                continue;
            }
            let mut row = data.clone();
            row.as_object_mut().context("无效记录")?.remove("batch");
            row["text"] = json!(
                msg.content
                    .first()
                    .and_then(|b| b.as_text())
                    .context("缺少正文")?
            );
            ensure!(
                row["seq"] == notes.rows.len() + 1 && notes.rows.len() < 1024,
                "记录不完整"
            );
            notes.rows.push(row);
        }
        notes.stopped()?;
        Ok(notes)
    }
}
pub(crate) fn voice_render(data: Value) -> tiangong_types::MessageRender {
    tiangong_types::MessageRender {
        plugin: "local-bot".into(),
        view: "voice".into(),
        data,
    }
}
pub(crate) fn voice_data(msg: &tiangong_types::Message) -> Option<&Value> {
    msg.meta
        .render
        .as_ref()
        .filter(|r| r.plugin == "local-bot" && r.view == "voice")
        .map(|r| &r.data)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manual_names_and_explicit_clears_win_over_voice_matches() -> Result<()> {
        let mut n = Notes::default();
        n.seed_names(&json!({"S2":""}))?;
        n.start(true, 1)?;
        n.suggest("S1", "王工");
        n.suggest("S2", "小林");
        n.append("S1", "项目进度", 1, 2);
        n.append("S2", "明日", 1, 3);
        assert_eq!(n.rows[0]["name"], "王工");
        assert_eq!(n.rows[1]["name"], "");
        n.name("S1", "小王")?;
        n.suggest("S1", "王工");
        n.append("S1", "更正", 1, 4);
        assert_eq!(n.rows[2]["name"], "小王");
        n.name("S1", "")?;
        n.suggest("S1", "王工");
        n.append("S1", "暂定", 1, 5);
        assert!(n.rows.iter().all(|r| r["name"] == ""));
        Ok(())
    }
    #[test]
    fn paging_never_silently_limits_the_shared_transcript() -> Result<()> {
        let mut n = Notes::default();
        n.start(true, 0)?;
        for i in 0..=PAGE {
            n.append("me", "短句", 1, i as u64);
        }
        n.stop();
        assert_eq!(n.preview(0)?["rows"].as_array().unwrap().len(), PAGE);
        assert_eq!(n.preview(PAGE)?["rows"][0]["speaker"], "S?");
        assert_eq!(n.material()?.lines().count(), PAGE + 1);
        assert!(
            n.edit(&json!({"scope":"line","seq":1,"offset":PAGE,"name":"甲"}))
                .is_err()
        );
        assert!(n.preview(usize::MAX).is_err());
        n.start(true, 30)?;
        for i in 0..50 {
            n.append("S2", &"文".repeat(2001), 2, 31 + i);
        }
        n.stop();
        let page = n.preview(0)?;
        assert_eq!(page["partial"], true);
        assert_eq!(page["too_large"], true);
        assert!(n.material().is_err());
        Ok(())
    }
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
        let _primary = crate::PRIMARY_TEST.blocking_lock();
        let name = n.save(root.path(), true).unwrap();
        let rows = Notes::from_history(root.path(), &name)
            .unwrap()
            .preview(0)
            .unwrap();
        assert!(!root.path().join("meetings").exists());
        assert_eq!(rows["rows"].as_array().unwrap().len(), 1);
        assert_eq!(rows["rows"][0]["text"], "正式讨论");
        assert!(n.rows.is_empty());
    }
}
