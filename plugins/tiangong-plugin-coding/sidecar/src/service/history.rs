//! 按需 sidecar 每次请求可能是新进程。仅活动轮保留基线，完成后只存补丁。
use super::{CommandOutput, git_deadline, git_read};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
};

const FILE_LIMIT: u64 = 512 * 1024;
const TOTAL_LIMIT: usize = 64 * 1024 * 1024;
#[derive(Serialize, Deserialize)]
struct Baseline {
    started: String,
    workspace: PathBuf,
    files: BTreeMap<String, String>,
}

fn excluded(name: &str) -> bool {
    matches!(
        name,
        ".git"
            | "node_modules"
            | "target"
            | ".venv"
            | ".tiangong"
            | ".ssh"
            | "id_rsa"
            | "id_ed25519"
            | ".npmrc"
            | "credentials.json"
    ) || name.starts_with(".env")
        || name.ends_with(".pem")
        || name.ends_with(".key")
}

fn collect(dir: &Path, paths: &mut Vec<PathBuf>) -> Result<()> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if excluded(&entry.file_name().to_string_lossy()) {
            continue;
        }
        let ty = entry.file_type()?;
        if ty.is_dir() {
            collect(&entry.path(), paths)?;
        } else if ty.is_file() {
            paths.push(entry.path());
        }
        ensure!(paths.len() <= 30000, "工作区文件过多");
    }
    Ok(())
}

fn snapshot(dir: &Path) -> Result<BTreeMap<String, String>> {
    let mut paths = Vec::new();
    match git_read(
        dir,
        &[
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
            "--",
            ".",
        ],
        git_deadline(),
    ) {
        CommandOutput::Success(bytes) => {
            for name in bytes.split(|b| *b == 0).filter(|v| !v.is_empty()) {
                if let Ok(name) = std::str::from_utf8(name) {
                    paths.push(dir.join(name));
                }
            }
        }
        CommandOutput::ExitFailure { .. } if !dir.ancestors().any(|p| p.join(".git").exists()) => {
            collect(dir, &mut paths)?
        }
        _ => anyhow::bail!("无法获取工作区文件清单"),
    }
    let mut files = BTreeMap::new();
    let mut total = 0;
    for path in paths {
        let relative = path.strip_prefix(dir)?;
        if relative
            .iter()
            .any(|part| excluded(&part.to_string_lossy()))
        {
            continue;
        }
        let Ok(meta) = path.symlink_metadata() else {
            continue;
        };
        if !meta.is_file() || meta.len() > FILE_LIMIT || !path.canonicalize()?.starts_with(dir) {
            continue;
        }
        let mut text = String::new();
        if fs::File::open(&path)?
            .take(FILE_LIMIT + 1)
            .read_to_string(&mut text)
            .is_err()
            || text.contains('\0')
            || text.len() > FILE_LIMIT as usize
        {
            continue;
        }
        total += text.len();
        ensure!(total <= TOTAL_LIMIT, "工作区文本超过 64 MiB，未采集");
        files.insert(relative.to_string_lossy().into_owned(), text);
    }
    Ok(files)
}

fn changes(before: &Baseline) -> Result<Vec<Value>> {
    let after = snapshot(&before.workspace)?;
    let mut files = Vec::new();
    for name in before
        .files
        .keys()
        .chain(after.keys())
        .collect::<BTreeSet<_>>()
    {
        let old = before.files.get(name);
        let new = after.get(name);
        if old == new {
            continue;
        }
        let mut opts = diffy::DiffOptions::new();
        opts.set_original_filename(if old.is_some() {
            format!("a/{name}")
        } else {
            "/dev/null".into()
        })
        .set_modified_filename(if new.is_some() {
            format!("b/{name}")
        } else {
            "/dev/null".into()
        });
        let patch = opts
            .create_patch(
                old.map_or("", String::as_str),
                new.map_or("", String::as_str),
            )
            .to_string();
        let kind = if old.is_none() {
            "新增"
        } else if new.is_none() {
            "删除"
        } else {
            "修改"
        };
        files.push(json!({"name":name,"kind":kind,"patch":patch}));
    }
    Ok(files)
}

fn save(path: &Path, data: &impl Serialize) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().context("无存储目录")?)?;
    serde_json::to_writer(tmp.as_file_mut(), data)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}
fn load<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    Ok(serde_json::from_slice(&fs::read(path)?)?)
}

// 只核对会话文件是否存在，不读取会话正文。无权访问、未落盘或仅关闭时不删除。
// 记录曾见过正式文件的会话，以便插件停用期间回收站被清空后仍可回收。
pub(super) fn collect_deleted(root: &Path, storage: &Path) -> Result<()> {
    if !root.is_dir() {
        return Ok(());
    }
    for entry in fs::read_dir(root)? {
        let entry = entry?;
        if !entry.file_type()?.is_dir() {
            continue;
        }
        let Ok(bytes) = hex::decode(entry.file_name().as_encoded_bytes()) else {
            continue;
        };
        let Ok(id) = String::from_utf8(bytes) else {
            continue;
        };
        if id.is_empty() || id.contains(['/', '\\', ':']) {
            continue;
        }
        let name = format!("{id}.json");
        let dir = entry.path();
        let marker = dir.join("persisted");
        let sessions = storage.join("sessions");
        match sessions.join(&name).try_exists() {
            Ok(true) => {
                if !marker.exists() {
                    let _ = fs::File::create_new(marker);
                }
                continue;
            }
            Err(_) => continue,
            Ok(false) => {}
        }
        let trashed = storage.join("trash/sessions").join(&name).is_file()
            || storage.join("trash/purging").join(&name).is_file();
        if !trashed && !(marker.is_file() && fs::read_dir(&sessions).is_ok()) {
            continue;
        }
        let Ok(lock) = fs::OpenOptions::new()
            .write(true)
            .open(dir.join("boundary.lock"))
        else {
            continue;
        };
        if lock.try_lock().is_ok() && matches!(sessions.join(&name).try_exists(), Ok(false)) {
            fs::remove_dir_all(dir)?;
        }
    }
    Ok(())
}

fn archive(dir: &Path, before: &Baseline, turn: &str, reply: Option<&str>) -> Result<()> {
    let files = changes(before)?;
    let key = format!(
        "{:020}",
        chrono::Utc::now()
            .timestamp_nanos_opt()
            .context("时间无效")?
    );
    save(
        &dir.join(format!("{key}.json")),
        &json!({"turn":turn,"files":files}),
    )?;
    fs::remove_file(dir.join("active"))?;
    // 消息栏只读轻量索引，不加载整段代码。旧版无索引记录仍可在拓展区打开。
    if let Some(reply) = reply
        && !files.is_empty()
    {
        let mut added = 0;
        let mut removed = 0;
        for file in &files {
            for line in file["patch"].as_str().unwrap_or_default().lines().skip(2) {
                if line.starts_with('+') {
                    added += 1;
                } else if line.starts_with('-') {
                    removed += 1;
                }
            }
        }
        let path = dir.join("replies");
        let mut index: BTreeMap<String, Value> = if path.exists() {
            load(&path)?
        } else {
            BTreeMap::new()
        };
        index.insert(
            reply.into(),
            json!({"key":key,"count":files.len(),"added":added,"removed":removed}),
        );
        save(&path, &index)?;
    }
    Ok(())
}

// 既有生命周期在起轮时仅提供会话身份；结束通知异步投递，才有用户消息 ID。
// 文件锁跨按需进程串行化同一会话；下一轮抢先到达时用其起点封存上一轮。
fn boundary(dir: &Path, starting: bool, p: &Value) -> Result<Value> {
    if starting {
        fs::create_dir_all(dir)?;
    } else if !dir.is_dir() {
        return Ok(Value::Null);
    }
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join("boundary.lock"))?;
    lock.lock()?;
    let active = dir.join("active");
    if active.exists() {
        let before: Baseline = load(&active)?;
        if !starting {
            // updated_at 可能仍是用户发消息的时间，早于插件采集基线。
            // 只有本轮所有消息都早于当前基线时，才视为上一轮迟到的通知。
            let parse =
                |s: &str| chrono::NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S%.f").ok();
            let latest = p["messages"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|m| m["created_at"].as_str().and_then(parse))
                .max();
            if let (Some(time), Some(started)) = (latest, parse(&before.started))
                && time < started
            {
                return Ok(Value::Null);
            }
        }
        let turn = p["messages"][0]["id"].as_str().unwrap_or("未收到轮次标识");
        let reply = p["messages"]
            .as_array()
            .and_then(|messages| {
                messages.iter().rev().find(|m| {
                    m["role"] == "assistant"
                        && m["content"].as_array().is_some_and(|blocks| {
                            blocks
                                .iter()
                                .any(|b| b["text"].as_str().is_some_and(|t| !t.trim().is_empty()))
                        })
                })
            })
            .and_then(|m| m["id"].as_str());
        archive(dir, &before, turn, reply)?;
    }
    if starting {
        let workspace = Path::new(p["cwd"].as_str().context("缺少目录")?).canonicalize()?;
        ensure!(
            workspace.parent().is_some() && !dir.starts_with(&workspace),
            "不采集存储根目录"
        );
        let started = chrono::Local::now().naive_local().to_string();
        let files = snapshot(&workspace)?;
        save(
            &active,
            &Baseline {
                started,
                workspace,
                files,
            },
        )?;
    }
    Ok(Value::Null)
}

pub(super) fn dispatch(root: &Path, op: &str, p: Value) -> Result<Value> {
    let field = if op.starts_with("lifecycle.") {
        "id"
    } else {
        "session"
    };
    let session = p[field].as_str().context("缺少会话")?;
    ensure!(!session.is_empty() && session.len() <= 120, "无效会话");
    let dir = root.join(hex::encode(session));
    let active = dir.join("active");
    match op {
        "lifecycle.on_turn_started" => boundary(&dir, true, &p),
        "lifecycle.on_turn_finished" => boundary(&dir, false, &p),
        "turn_index" => {
            let path = dir.join("replies");
            let index: Value = if path.exists() {
                load(&path)?
            } else {
                json!({})
            };
            Ok(json!({"replies":index,"pending":active.exists()}))
        }
        "turn_history" => {
            let mut keys = vec![];
            if dir.is_dir() {
                for entry in fs::read_dir(dir)? {
                    let path = entry?.path();
                    if path.extension().is_some_and(|s| s == "json") {
                        keys.push(path.file_stem().unwrap().to_string_lossy().into_owned());
                    }
                }
                keys.sort_unstable_by(|a, b| b.cmp(a));
                if active.exists() {
                    keys.insert(0, "active".into());
                }
            }
            Ok(json!(keys))
        }
        "turn_diff" => {
            let key = p["key"].as_str().context("缺少记录编号")?;
            if key == "active" {
                let before: Baseline = load(&active)?;
                return Ok(json!({"turn":"进行中","files":changes(&before)?}));
            }
            ensure!(
                key.len() == 20 && key.bytes().all(|b| b.is_ascii_digit()),
                "无效记录编号"
            );
            load(&dir.join(format!("{key}.json")))
        }
        _ => anyhow::bail!("未知操作"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolated_live_and_archived_diffs() -> Result<()> {
        let work = tempfile::tempdir()?;
        let data = tempfile::tempdir()?;
        let file = work.path().join("main.rs");
        fs::write(&file, "dirty\n")?;
        fs::write(work.path().join("old"), "deleted")?;
        let call = |op, p| dispatch(data.path(), op, p);
        let mut p = json!({"session":"a","cwd":work.path(),"id":"a"});
        call("lifecycle.on_turn_started", p.clone())?;
        fs::write(&file, "new\n")?;
        fs::write(work.path().join(".env"), "private")?;
        fs::remove_file(work.path().join("old"))?;
        fs::write(work.path().join("new"), "created")?;
        let live = call("turn_diff", json!({"session":"a","key":"active"}))?;
        assert_eq!(live["files"].as_array().unwrap().len(), 3);
        assert!(
            live["files"][0]["patch"]
                .as_str()
                .unwrap()
                .contains("-dirty\n+new")
        );
        p["messages"] =
            json!([{"id":"turn1"},{"id":"reply1","role":"assistant","content":[{"text":"done"}]}]);
        call("lifecycle.on_turn_finished", p.clone())?;
        fs::write(file, "later")?;
        let keys = call("turn_history", p.clone())?;
        assert_eq!(keys.as_array().unwrap().len(), 1);
        let index = call("turn_index", p.clone())?;
        assert_eq!(
            index["replies"]["reply1"],
            json!({"key":keys[0],"count":3,"added":2,"removed":2})
        );
        assert_eq!(
            call("turn_index", json!({"session":"b"}))?["replies"],
            json!({})
        );
        p["key"] = keys[0].clone();
        let saved = call("turn_diff", p.clone())?;
        assert_eq!(saved["files"], live["files"]);
        assert_eq!(saved["turn"], "turn1");
        p["key"] = json!("../escape");
        assert!(call("turn_diff", p).is_err());
        assert_eq!(call("turn_history", json!({"session":"b"}))?, json!([]));
        Ok(())
    }

    #[test]
    fn session_timestamp_before_baseline_still_indexes_final_reply() -> Result<()> {
        let work = tempfile::tempdir()?;
        let data = tempfile::tempdir()?;
        let early = (chrono::Local::now().naive_local() - chrono::Duration::seconds(1)).to_string();
        dispatch(
            data.path(),
            "lifecycle.on_turn_started",
            json!({"id":"s","cwd":work.path()}),
        )?;
        fs::write(work.path().join("main.rs"), "new\n")?;
        let now = chrono::Local::now().naive_local().to_string();
        dispatch(
            data.path(),
            "lifecycle.on_turn_finished",
            json!({"id":"s","updated_at":early,"messages":[
                {"id":"one","role":"user","created_at":early},
                {"id":"answer","role":"assistant","created_at":now,"content":[{"type":"text","text":"done"}]}
            ]}),
        )?;
        let index = dispatch(data.path(), "turn_index", json!({"session":"s"}))?;
        assert_eq!(index["pending"], false);
        assert_eq!(index["replies"]["answer"]["count"], 1);
        Ok(())
    }
    #[test]
    fn late_finish_cannot_close_next_turn() -> Result<()> {
        let work = tempfile::tempdir()?;
        let data = tempfile::tempdir()?;
        let call = |op, p| dispatch(data.path(), op, p);
        let start = json!({"id":"s","cwd":work.path()});
        call("lifecycle.on_turn_started", start.clone())?;
        fs::write(work.path().join("a"), "first")?;
        let end = json!({"id":"s","messages":[{"id":"one","created_at":chrono::Local::now().naive_local().to_string()}]});
        call("lifecycle.on_turn_started", start)?;
        call("lifecycle.on_turn_finished", end)?;
        let keys = call("turn_history", json!({"session":"s"}))?;
        assert_eq!(keys[0], "active");
        assert_eq!(keys.as_array().unwrap().len(), 2);
        fs::write(work.path().join("a"), "second")?;
        let live = call("turn_diff", json!({"session":"s","key":"active"}))?;
        assert!(
            live["files"][0]["patch"]
                .as_str()
                .unwrap()
                .contains("-first")
        );
        Ok(())
    }

    #[test]
    fn garbage_collection_requires_evidence_of_deletion() -> Result<()> {
        let storage = tempfile::tempdir()?;
        let root = storage.path().join("data/coding/turns");
        let sessions = storage.path().join("sessions");
        fs::create_dir_all(&sessions)?;
        let dir = |id: &str| root.join(hex::encode(id));
        for id in ["live", "deleted", "new", "purged"] {
            fs::create_dir_all(dir(id))?;
            fs::write(dir(id).join("boundary.lock"), "")?;
            if id != "new" {
                fs::write(sessions.join(format!("{id}.json")), "{}")?;
            }
        }
        collect_deleted(&root, storage.path())?;
        let trash = storage.path().join("trash/sessions");
        fs::create_dir_all(&trash)?;
        fs::rename(sessions.join("deleted.json"), trash.join("deleted.json"))?;
        fs::remove_file(sessions.join("purged.json"))?;
        collect_deleted(&root, storage.path())?;
        assert!(dir("new").exists() && dir("live").exists());
        assert!(!dir("deleted").exists() && !dir("purged").exists());
        Ok(())
    }
}
