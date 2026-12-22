//! 桌面宿主只读工具策略。调用方不能选择任意根目录、批准请求或转发底层操作名。
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::Read as _,
    path::{Path, PathBuf},
    sync::Arc,
};
use tauri::{AppHandle, Manager};
use tiangong_core::session::Session;
use tiangong_core_manager::{approval::load_confirmed_workspaces, CoreManager};
use tiangong_llm::tool::ToolSpec;
use tiangong_plugin_runtime::registry::tool_provider::{self, Caller, Tool, ToolProvider};

type Reply = Result<Value, &'static str>;
const INVALID: &str = "参数无效或未获授权，请重新查找目标";
const DENIED: &str = "用户未批准或请求已过期，不要重试或改用其他工具绕过";
const UNAVAILABLE: &str = "目标不可用、已变更或超出允许范围";

pub fn install(handle: AppHandle) -> anyhow::Result<()> {
    tool_provider::install(Arc::new(DesktopTools(handle)))
}
struct DesktopTools(AppHandle);
fn tool(
    name: &str,
    description: &str,
    permission: &'static str,
    keys: &[&str],
    required: &[&str],
) -> Tool {
    let properties = keys
        .iter()
        .map(|key| ((*key).to_string(), json!({"type":"string"})))
        .collect::<serde_json::Map<_, _>>();
    Tool {
        permission,
        spec: ToolSpec {
            name: name.into(),
            description: description.into(),
            input_schema: json!({"type":"object","properties":properties,"required":required,"additionalProperties":false}),
        },
    }
}
impl ToolProvider for DesktopTools {
    fn tools(&self) -> Vec<Tool> {
        let mut tools = vec![
            tool("workspace_list","列出天工默认和已确认工作区的名称与引用。", "workspace.read", &[],&[]),
            tool("workspace_current","获取天工当前默认工作区（不是插件进程目录）。", "workspace.read", &[],&[]),
            tool("workspace_search","按项目名称 query 查找工作区根及其直接子项目，返回工作区引用和进度文档相对路径；忽略空格、连字符、下划线。", "workspace.read", &["query"], &["query"]),
            tool("workspace_read","按 workspace_search 返回的 workspace 和 path 读取单个项目进度文档，最多 32 KiB。", "workspace.read", &["workspace","path"], &["workspace","path"]),
            tool("session_list","列出最近 20 条普通会话的标题与引用，不含正文。", "session.read", &[], &[]),
            tool("session_search","按项目名或关键词 query 匹配普通会话标题，最多 20 条。", "session.read", &["query"], &["query"]),
            tool("session_history","凭查询返回的 session 引用读取指定会话最近 12 条用户消息与最终回复，不含推理和工具日志。", "session.read", &["session"], &["session"]),
        ];
        if time_available() {
            tools.push(tool(
                "current_time",
                "读取本机时间及 UTC 偏移。",
                "tool.invoke",
                &[],
                &[],
            ));
        }
        tools
    }
    fn invoke(&self, caller: &Caller, name: &str, args: Value) -> Reply {
        let state = self.0.state::<crate::TiangongApp>();
        let manager = &state.core_manager;
        let confirm = |scope: &str| {
            use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
            let message = format!(
                "插件 {:?}（{:?}）请求：\n{}\n\n仅允许此次读取。结果将交给插件，可能发送给模型并保存到对话。",
                caller.id(), caller.version(), scope
            );
            caller.active()
                && self
                    .0
                    .dialog()
                    .message(message)
                    .title("插件只读工具授权")
                    .buttons(MessageDialogButtons::OkCancelCustom(
                        "仅允许这次".into(),
                        "拒绝".into(),
                    ))
                    .blocking_show()
                && caller.active()
        };
        let default = || {
            tauri::async_runtime::block_on(state.with_state_read(|s| Ok(s.workspace_dir.clone())))
                .unwrap_or_default()
        };
        if name == "current_time" {
            if caller.id() == "fs"
                || args != json!({})
                || !time_available()
                || !confirm("通过系统文件插件获取当前时间和时区")
                || !time_available()
            {
                return Err(DENIED);
            }
            let value = tiangong_plugin_runtime::registry::invoke_sidecar(
                manager.storage_root(),
                "fs",
                "current_time",
                json!({}),
            )
            .map_err(|_| UNAVAILABLE)?;
            let time: Value = serde_json::from_str(value["stdout"].as_str().ok_or(UNAVAILABLE)?)
                .map_err(|_| UNAVAILABLE)?;
            return Ok(
                json!({"local_time":time["local_time"],"timezone_offset":time["timezone_offset"],"unix_timestamp":time["unix_timestamp"]}),
            );
        }
        run(manager, &default, &confirm, name, args)
    }
}
fn time_available() -> bool {
    tool_provider::official_tool_available("fs", "current_time")
}

fn reference(value: &str) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    URL_SAFE_NO_PAD.encode(&Sha256::digest(value.as_bytes())[..16])
}
fn normalized(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}
fn roots(storage: &Path, default: &str, current: bool) -> Vec<PathBuf> {
    let mut paths = vec![PathBuf::from(default)];
    if !current {
        paths.extend(load_confirmed_workspaces(storage));
    }
    let mut roots = vec![];
    for path in paths.into_iter().take(128) {
        if !path.is_absolute() {
            continue;
        }
        let Ok(dir) = path.canonicalize() else {
            continue;
        };
        if dir.parent().is_some()
            && dir.is_dir()
            && dir.to_str().is_some()
            && !dir.starts_with(storage)
            && !roots.contains(&dir)
        {
            roots.push(dir);
        }
    }
    roots
}
fn label(path: &Path) -> &str {
    path.file_name()
        .and_then(|n| n.to_str())
        .unwrap_or_default()
}
fn workspace_id(path: &Path) -> String {
    reference(&path.to_string_lossy())
}
fn document(name: &str) -> bool {
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    matches!(ext.to_ascii_lowercase().as_str(), "md" | "txt")
        && matches!(
            stem.to_ascii_lowercase().as_str(),
            "plan" | "todo" | "progress" | "status" | "readme" | "roadmap" | "进度" | "计划"
        )
}
fn safe_path(root: &Path, relative: &str, storage: &Path) -> Option<PathBuf> {
    if relative.len() > 512
        || relative.contains(['\\', ':'])
        || relative.chars().any(char::is_control)
    {
        return None;
    }
    let mut path = root.to_owned();
    for part in relative.split('/') {
        if part.is_empty() || part.starts_with('.') || part.trim() != part || part.ends_with('.') {
            return None;
        }
        path.push(part);
        let meta = fs::symlink_metadata(&path).ok()?;
        if meta.is_symlink() || path.starts_with(storage) || path.canonicalize().ok()? != path {
            return None;
        }
    }
    Some(path)
}
fn documents(root: &Path, project: &Path, storage: &Path) -> Vec<String> {
    let mut files = vec![];
    for dir in [project.to_owned(), project.join("docs")] {
        if dir != root
            && dir
                .strip_prefix(root)
                .ok()
                .and_then(Path::to_str)
                .and_then(|p| safe_path(root, &p.replace('\\', "/"), storage))
                .is_none()
        {
            continue;
        }
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.take(512).flatten() {
            let path = entry.path();
            if document(label(&path)) && entry.file_type().is_ok_and(|t| t.is_file()) {
                if let Ok(rel) = path.strip_prefix(root) {
                    files.push(rel.to_string_lossy().replace('\\', "/"));
                }
            }
        }
    }
    files.sort();
    files.truncate(24);
    files
}
fn search(roots: &[PathBuf], query: &str, storage: &Path) -> Value {
    let mut rows = vec![];
    let mut budget = 2048;
    'roots: for root in roots {
        let dirs = fs::read_dir(root)
            .into_iter()
            .flatten()
            .take(512)
            .flatten()
            .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
            .map(|e| e.path());
        for dir in std::iter::once(root.clone()).chain(dirs) {
            if budget == 0 || rows.len() >= 16 {
                break 'roots;
            }
            budget -= 1;
            let name = label(&dir);
            if name.starts_with('.')
                || !normalized(name).contains(query)
                || dir.starts_with(storage)
            {
                continue;
            }
            rows.push(json!({"workspace":workspace_id(root),"project":name,"documents":documents(root,&dir,storage)}));
        }
    }
    json!(rows)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Read {
    workspace: String,
    path: String,
}
fn run(
    manager: &CoreManager,
    default: &dyn Fn() -> String,
    confirm: &dyn Fn(&str) -> bool,
    name: &str,
    args: Value,
) -> Reply {
    let storage = manager
        .storage_root()
        .canonicalize()
        .map_err(|_| UNAVAILABLE)?;
    let query = |key: &str| {
        let s = args[key]
            .as_str()
            .filter(|v| !v.is_empty() && v.len() <= 128 && !v.chars().any(char::is_control))
            .ok_or(INVALID)?;
        if args.as_object().map(|o| o.len()) != Some(1) {
            return Err(INVALID);
        }
        Ok(s)
    };
    match name {
        "workspace_current" | "workspace_list" if args == json!({}) => {
            let current = name == "workspace_current";
            if !confirm(if current {
                "读取默认工作区名称"
            } else {
                "列出默认及已确认工作区的名称"
            }) {
                return Err(DENIED);
            }
            let dirs = roots(&storage, &default(), current);
            Ok(Value::Array(
                dirs.iter()
                    .map(|dir| json!({"workspace":workspace_id(dir),"name":label(dir)}))
                    .collect(),
            ))
        }
        "workspace_search" => {
            let text = query("query")?;
            let key = normalized(text);
            if key.is_empty() {
                return Err(INVALID);
            }
            if !confirm(&format!(
                "在默认和已确认工作区中查找项目 {text:?}，返回匹配目录名及进度文档名（不读取正文）"
            )) {
                return Err(DENIED);
            }
            Ok(search(&roots(&storage, &default(), false), &key, &storage))
        }
        "workspace_read" => {
            let Read { workspace, path } = serde_json::from_value(args).map_err(|_| INVALID)?;
            let parts = path.split('/').collect::<Vec<_>>();
            if !matches!(parts.as_slice(), [_] | [_, _] | [_, "docs", _])
                || !document(parts.last().unwrap())
            {
                return Err(INVALID);
            }
            let resolve = || {
                roots(&storage, &default(), false)
                    .into_iter()
                    .find(|r| workspace_id(r) == workspace)
            };
            let root = resolve().ok_or(INVALID)?;
            let target = safe_path(&root, &path, &storage).ok_or(INVALID)?;
            if !confirm(&format!("读取项目文档 {target:?}（最多 32 KiB）")) {
                return Err(DENIED);
            }
            if resolve() != Some(root.clone())
                || safe_path(&root, &path, &storage).as_ref() != Some(&target)
            {
                return Err(UNAVAILABLE);
            }
            let text = read_document(&target)?;
            Ok(json!({"path":path,"text":text}))
        }
        "session_list" | "session_search" => {
            let key = if name == "session_search" {
                let k = normalized(query("query")?);
                if k.is_empty() {
                    return Err(INVALID);
                }
                k
            } else if args == json!({}) {
                String::new()
            } else {
                return Err(INVALID);
            };
            if !confirm(&format!(
                "查询普通会话标题和更新时间（关键词 {key:?}，最多 20 条，不含正文）"
            )) {
                return Err(DENIED);
            }
            let mut sessions = manager.list_session_metadata();
            sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
            let rows = sessions
                .into_iter()
                .filter(|m| normalized(&m.title).contains(&key))
                .take(20)
                .map(|m| {
                    json!({
                        "session": reference(&m.id),
                        "title": m.title.chars().take(120).collect::<String>(),
                        "updated": m.updated_at,
                    })
                })
                .collect();
            Ok(Value::Array(rows))
        }
        "session_history" => {
            let id = query("session")?;
            let meta = manager
                .list_session_metadata()
                .into_iter()
                .find(|m| reference(&m.id) == id)
                .ok_or(INVALID)?;
            let title = meta.title.chars().take(120).collect::<String>();
            if !confirm(&format!(
                "读取会话 {title:?}（{id}）最近 12 条用户输入与最终回复，可能包含私人内容"
            )) {
                return Err(DENIED);
            }
            let file = Session::session_file_path(&storage, &meta.id).map_err(|_| INVALID)?;
            if file.canonicalize().ok().as_ref() != Some(&file) {
                return Err(UNAVAILABLE);
            }
            let session = manager.load_session(&meta.id).map_err(|_| UNAVAILABLE)?;
            if session.updated_at != meta.updated_at || session.title != meta.title {
                return Err(UNAVAILABLE);
            }
            Ok(visible_history(&session))
        }
        _ => Err(INVALID),
    }
}
fn visible_history(session: &Session) -> Value {
    let mut rows = vec![];
    for m in session
        .messages
        .iter()
        .rev()
        .filter(|m| {
            m.is_user_input()
                || (m.role == tiangong_types::MessageRole::Assistant
                    && session.is_final_reply(&m.id))
        })
        .take(12)
    {
        let text = m
            .content
            .iter()
            .filter_map(|b| b.as_text())
            .flat_map(str::chars)
            .take(1600)
            .collect::<String>();
        rows.push(json!({"role":if m.is_user_input(){"user"}else{"assistant"},"text":text}));
    }
    rows.reverse();
    Value::Array(rows)
}

// 在 Unix 上逐级持有目录描述符，不跟随确认后被替换的链接；非普通文件不进入读取。
#[cfg(unix)]
fn open_document(path: &Path) -> std::io::Result<fs::File> {
    use std::os::{
        fd::{AsRawFd, FromRawFd},
        unix::ffi::OsStrExt,
    };
    let mut dir = fs::File::open("/")?;
    let mut parts = path.components().skip(1).peekable();
    while let Some(std::path::Component::Normal(part)) = parts.next() {
        let name = std::ffi::CString::new(part.as_bytes())?;
        let flags = libc::O_RDONLY
            | libc::O_NOFOLLOW
            | libc::O_CLOEXEC
            | libc::O_NONBLOCK
            | if parts.peek().is_some() {
                libc::O_DIRECTORY
            } else {
                0
            };
        // SAFETY: dir 和以 NUL 终止的 name 在调用期间有效。成功的 fd 唯一移交 File。
        let fd = unsafe { libc::openat(dir.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        dir = unsafe { fs::File::from_raw_fd(fd) };
    }
    Ok(dir)
}
#[cfg(windows)]
fn open_document(path: &Path) -> std::io::Result<fs::File> {
    use std::os::windows::fs::OpenOptionsExt;
    fs::OpenOptions::new()
        .read(true)
        .custom_flags(0x00200000)
        .open(path) // FILE_FLAG_OPEN_REPARSE_POINT
}
fn read_document(path: &Path) -> Result<String, &'static str> {
    let file = open_document(path).map_err(|_| UNAVAILABLE)?;
    let meta = file.metadata().map_err(|_| UNAVAILABLE)?;
    if !meta.is_file() || meta.len() > 32768 || path.canonicalize().ok().as_deref() != Some(path) {
        return Err(UNAVAILABLE);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.nlink() != 1 {
            return Err(UNAVAILABLE);
        }
    }
    let mut data = String::new();
    file.take(32769)
        .read_to_string(&mut data)
        .map_err(|_| UNAVAILABLE)?;
    if data.len() > 32768 || data.contains('\0') {
        return Err(UNAVAILABLE);
    }
    Ok(data)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tiangong_core::{config::core::CoreConfigProvider, session::MessageRole};
    use tiangong_core_manager::approval::add_confirmed_workspace;

    #[tokio::test]
    async fn only_approved_project_documents() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let store = root.join("storage");
        let project = root.join("Gaming-Life");
        fs::create_dir_all(project.join("docs")).unwrap();
        fs::create_dir_all(&store).unwrap();
        fs::write(project.join("docs/PROGRESS.md"), "阶段二已完成").unwrap();
        fs::write(project.join(".env"), "excluded").unwrap();
        fs::write(store.join("README.md"), "private").unwrap();
        fs::write(project.join("TODO.md"), vec![65; 32769]).unwrap();
        let manager = CoreManager::new(CoreConfigProvider::new(Default::default()), &store);
        let base = || root.to_string_lossy().to_string();
        let ask = |name: &str, args| run(&manager, &base, &|_| true, name, args);
        assert_eq!(
            run(
                &manager,
                &base,
                &|_| false,
                "workspace_search",
                json!({"query":"gaming life"})
            ),
            Err(DENIED)
        );
        let hits = ask("workspace_search", json!({"query":"gaming life"})).unwrap();
        assert_eq!(hits[0]["project"], "Gaming-Life");
        assert!(!hits.to_string().contains("阶段二"));
        assert!(!hits.to_string().contains(".env"));
        let request = |path: &str| json!({"workspace":hits[0]["workspace"],"path":path});
        let doc = request("Gaming-Life/docs/PROGRESS.md");
        assert_eq!(
            run(&manager, &base, &|_| false, "workspace_read", doc.clone()),
            Err(DENIED)
        );
        assert_eq!(
            ask("workspace_read", doc.clone()).unwrap()["text"],
            "阶段二已完成"
        );
        for path in [
            "../README.md",
            "/README.md",
            "Gaming-Life/.env",
            "Gaming-Life/TODO.md",
            "storage/README.md",
            "Gaming-Life/../README.md",
            "Gaming-Life\\TODO.md",
        ] {
            assert!(ask("workspace_read", request(path)).is_err(), "{path}");
        }
        assert!(ask(
            "workspace_read",
            json!({"workspace":"fake","path":"README.md"})
        )
        .is_err());
        assert!(ask("workspace_search", json!({"query":"x","root":"/"})).is_err());
        assert!(ask("file_write", json!({})).is_err());
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&store, root.join("linked")).unwrap();
            assert!(ask("workspace_read", request("linked/README.md")).is_err());
            assert!(run(
                &manager,
                &base,
                &|_| {
                    fs::rename(project.join("docs"), project.join("moved")).unwrap();
                    std::os::unix::fs::symlink(&store, project.join("docs")).unwrap();
                    true
                },
                "workspace_read",
                doc
            )
            .is_err());
        }
        add_confirmed_workspace(&store, &project).unwrap();
        assert_eq!(
            ask("workspace_list", json!({}))
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(
            ask("workspace_current", json!({}))
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );
    }
    #[tokio::test]
    async fn session_search_does_not_grant_history() {
        let store = tempfile::tempdir().unwrap();
        let manager = CoreManager::new(CoreConfigProvider::new(Default::default()), store.path());
        let mut session =
            Session::new("Gaming_Life 存档").with_storage_root(store.path().to_owned());
        session.append_message(MessageRole::User, "继续游戏");
        session.append_message(MessageRole::Assistant, "不可见的工具前言");
        session.append_message(MessageRole::Assistant, "已完成第一关");
        let id = session.messages[2].id.clone();
        session.messages[0].set_final_reply(Some(id));
        session.try_persist_to_disk().unwrap();
        let rows = run(
            &manager,
            &String::new,
            &|_| true,
            "session_search",
            json!({"query":"gaming life"}),
        )
        .unwrap();
        assert_eq!(rows[0]["title"], session.title);
        assert!(!rows.to_string().contains("第一关"));
        let args = json!({"session":rows[0]["session"]});
        assert_eq!(
            run(
                &manager,
                &String::new,
                &|_| false,
                "session_history",
                args.clone()
            ),
            Err(DENIED)
        );
        let messages = run(&manager, &String::new, &|_| true, "session_history", args).unwrap();
        assert_eq!(
            messages,
            json!([{"role":"user","text":"继续游戏"},{"role":"assistant","text":"已完成第一关"}])
        );
    }
}
