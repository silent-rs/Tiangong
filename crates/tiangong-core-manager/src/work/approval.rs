/// 已确认工作区持久化路径：`{storage_root}/central/confirmed-workspaces.json`。
pub fn confirmed_workspaces_path(storage_root: &std::path::Path) -> std::path::PathBuf {
    storage_root
        .join("central")
        .join("confirmed-workspaces.json")
}

/// 读取已确认工作区列表（canonicalize 后比较，容错符号链接/尾斜杠）。
pub fn load_confirmed_workspaces(storage_root: &std::path::Path) -> Vec<std::path::PathBuf> {
    std::fs::read_to_string(confirmed_workspaces_path(storage_root))
        .ok()
        .and_then(|text| serde_json::from_str::<Vec<String>>(&text).ok())
        .unwrap_or_default()
        .into_iter()
        .map(std::path::PathBuf::from)
        .collect()
}

/// 路径规范化（canonicalize 失败退回原样，比较仍可进行）。
pub fn canonical_path_string(path: &str) -> String {
    std::path::Path::new(path.trim())
        .canonicalize()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| path.trim().to_string())
}

use super::{DispatchRequest, WorkspaceGrant, ids::new_id};
use crate::CoreManager;
use serde::Serialize;
use std::{
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::broadcast;

fn directory(path: &Path) -> Result<String, String> {
    let dir = path.canonicalize().map_err(|_| "无法解析工作目录")?;
    if !dir.is_dir() {
        return Err("目标不是工作目录".into());
    }
    dir.into_os_string()
        .into_string()
        .map_err(|_| "工作目录不是有效 UTF-8".into())
}

/// 兼容原有目录记录。锁覆盖读、去重及原子写，避免两个审核结果互相覆盖。
pub fn add_confirmed_workspace(root: &Path, path: &Path) -> Result<(), String> {
    static WRITE: Mutex<()> = Mutex::new(());
    let canonical = directory(path)?;
    let _lock = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let file = confirmed_workspaces_path(root);
    let mut list: Vec<String> = match std::fs::read(&file) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
        Err(e) => return Err(e.to_string()),
    };
    if list.contains(&canonical) {
        return Ok(());
    }
    list.insert(0, canonical);
    let parent = file.parent().ok_or("工作区存储路径无效")?;
    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let mut tmp = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
    serde_json::to_writer_pretty(&mut tmp, &list).map_err(|e| e.to_string())?;
    tmp.as_file().sync_all().map_err(|e| e.to_string())?;
    tmp.persist(file).map_err(|e| e.to_string())?;
    Ok(())
}

fn trusted(root: &Path, default: &str, canonical: &Path) -> bool {
    (!default.trim().is_empty()
        && Path::new(default).is_dir()
        && Path::new(default)
            .canonicalize()
            .is_ok_and(|base| canonical.starts_with(base)))
        || load_confirmed_workspaces(root)
            .iter()
            .any(|p| p == canonical)
}

pub fn workspace_confirmed(root: &Path, default: &str, target: &str) -> bool {
    target.trim().is_empty()
        || directory(Path::new(target.trim())).is_ok_and(|p| trusted(root, default, Path::new(&p)))
}

/// 仅由宿主根据真实入口构造，不能从插件 JSON 反序列化。模型自主派工不是用户手动打开。
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum SessionOrigin {
    DesktopUser,
    Plugin { plugin_id: String },
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ApprovalStatus {
    Requested,
    GrantedOnce,
    Remembered,
    Denied,
    Expired,
}

#[derive(Clone, Debug, Serialize)]
pub struct Approval {
    pub approval_id: String,
    pub origin: SessionOrigin,
    pub session_id: String,
    pub work_id: String,
    pub execution_id: String,
    pub cwd: String,
    pub status: ApprovalStatus,
}

/// 仅供可信宿主订阅。向外转发前按来源/审核权限过滤，事件不携带任务正文或票据。
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", content = "payload")]
pub enum CoreManagerEvent {
    Approval(Approval),
}

pub enum WorkspaceAccess {
    Allowed(WorkspaceGrant),
    Pending(Approval),
}

struct Pending {
    approval: Approval,
    request: DispatchRequest,
    created: Instant,
}
pub(crate) struct Approvals {
    events: broadcast::Sender<CoreManagerEvent>,
    pending: Mutex<Vec<Pending>>,
}
impl Default for Approvals {
    fn default() -> Self {
        Self {
            events: broadcast::channel(128).0,
            pending: Mutex::default(),
        }
    }
}
impl Approvals {
    fn publish(&self, approval: Approval) {
        let _ = self.events.send(CoreManagerEvent::Approval(approval));
    }
    fn active(&self) -> std::sync::MutexGuard<'_, Vec<Pending>> {
        let mut pending = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        pending.retain_mut(|p| {
            if p.created.elapsed() < Duration::from_secs(600) {
                return true;
            }
            p.approval.status = ApprovalStatus::Expired;
            self.publish(p.approval.clone());
            false
        });
        pending
    }
}

impl CoreManager {
    pub fn subscribe_events(&self) -> broadcast::Receiver<CoreManagerEvent> {
        self.work().approvals.events.subscribe()
    }
    /// 订阅滞后或窗口重新挂载时可对账。
    pub fn pending_approvals(&self) -> Vec<Approval> {
        self.work()
            .approvals
            .active()
            .iter()
            .map(|p| p.approval.clone())
            .collect()
    }
    /// 仅供可信审核界面重建预览。普通订阅者的事件中不包含任务正文。
    pub fn workspace_reviews(&self, origin: &SessionOrigin) -> Vec<(Approval, String)> {
        self.work()
            .approvals
            .active()
            .iter()
            .filter(|p| &p.approval.origin == origin)
            .map(|p| (p.approval.clone(), p.request.task.clone()))
            .collect()
    }
    /// 宿主从自身配置解析 default 和最终 cwd；排队授权必须来自可信持久化记录。
    pub fn check_workspace(
        &self,
        origin: SessionOrigin,
        request: &DispatchRequest,
        default: &str,
        cwd: &str,
    ) -> Result<WorkspaceAccess, String> {
        self.check_dispatch_workspace(origin, request, default, cwd, false, false)
    }

    /// 仅旧宿主适配层可消费迁移前的任务指纹票据。两个授权标志不得来自 IPC 请求。
    pub fn check_dispatch_workspace(
        &self,
        origin: SessionOrigin,
        request: &DispatchRequest,
        default: &str,
        cwd: &str,
        queued_grant: bool,
        legacy_tickets: bool,
    ) -> Result<WorkspaceAccess, String> {
        let canonical = directory(Path::new(cwd))?;
        if origin == SessionOrigin::DesktopUser {
            return Ok(WorkspaceAccess::Allowed(WorkspaceGrant::Directory));
        }
        if let SessionOrigin::Plugin { plugin_id } = &origin
            && plugin_id.trim().is_empty()
        {
            return Err("请求来源为空".into());
        }
        let approvals = &self.work().approvals;
        let mut pending = approvals.active();
        let index = pending.iter().position(|p| {
            p.approval.origin == origin && p.approval.execution_id == request.execution_id
        });
        if let Some(i) = index
            && (pending[i].approval.cwd != canonical || pending[i].request != *request)
        {
            return Err("同一执行的审核请求已改变".into());
        }
        // 旧票据没有插件身份，不能让其他插件按相同任务文本领取。
        let remembered = trusted(self.storage_root(), default, Path::new(&canonical));
        let grant = if legacy_tickets {
            self.work()
                .authorize_workspace(cwd, &request.task, remembered, queued_grant)
        } else {
            remembered.then_some(WorkspaceGrant::Directory)
        };
        if let Some(grant) = grant {
            if let Some(i) = index {
                let mut event = pending.remove(i).approval;
                event.status = if remembered {
                    ApprovalStatus::Remembered
                } else {
                    ApprovalStatus::GrantedOnce
                };
                approvals.publish(event);
            }
            return Ok(WorkspaceAccess::Allowed(grant));
        }
        if let Some(i) = index {
            return Ok(WorkspaceAccess::Pending(pending[i].approval.clone()));
        }
        if pending.len() >= 256 {
            return Err("待审核请求过多".into());
        }
        let approval = Approval {
            approval_id: new_id(),
            origin,
            session_id: request.session_id.clone(),
            work_id: request.work_id.clone(),
            execution_id: request.execution_id.clone(),
            cwd: canonical,
            status: ApprovalStatus::Requested,
        };
        pending.push(Pending {
            approval: approval.clone(),
            request: request.clone(),
            created: Instant::now(),
        });
        approvals.publish(approval.clone());
        Ok(WorkspaceAccess::Pending(approval))
    }

    /// 宿主验证审核人身份后调用。批准仅交还被冻结的原请求，不接受替换的任务或路径。
    pub fn resolve_workspace(
        &self,
        id: &str,
        origin: &SessionOrigin,
        decision: WorkspaceDecision,
    ) -> Result<Option<DispatchRequest>, String> {
        let approvals = &self.work().approvals;
        let mut pending = approvals.active();
        let index = pending
            .iter()
            .position(|p| p.approval.approval_id == id && &p.approval.origin == origin)
            .ok_or("审核已处理、过期或来源不匹配")?;
        let path = &pending[index].approval.cwd;
        if decision != WorkspaceDecision::Deny {
            if directory(Path::new(path))? != *path {
                return Err("审核目录已改变".into());
            }
            if decision == WorkspaceDecision::Remember {
                add_confirmed_workspace(self.storage_root(), Path::new(path))?;
            }
        }
        let mut item = pending.remove(index);
        item.approval.status = match decision {
            WorkspaceDecision::Once => ApprovalStatus::GrantedOnce,
            WorkspaceDecision::Remember => ApprovalStatus::Remembered,
            WorkspaceDecision::Deny => ApprovalStatus::Denied,
        };
        item.request.cwd = Some(item.approval.cwd.clone());
        approvals.publish(item.approval);
        Ok((decision != WorkspaceDecision::Deny).then_some(item.request))
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceDecision {
    Once,
    Remember,
    Deny,
}

#[cfg(test)]
mod tests {
    use super::*;
    use tiangong_core::config::core::{CoreConfig, CoreConfigProvider};

    fn manager(root: &Path) -> CoreManager {
        CoreManager::new(CoreConfigProvider::new(CoreConfig::default()), root)
    }
    fn plugin(id: &str) -> SessionOrigin {
        SessionOrigin::Plugin {
            plugin_id: id.into(),
        }
    }
    fn request() -> DispatchRequest {
        DispatchRequest {
            session_id: new_id(),
            execution_id: new_id(),
            work_id: new_id(),
            task: "private task".into(),
            model: None,
            cwd: None,
            after_work_id: None,
            parallel: false,
            reused_session: false,
        }
    }
    #[test]
    fn desktop_is_direct_plugin_once_is_bound_and_does_not_remember() {
        let root = tempfile::tempdir().unwrap();
        let cm = manager(root.path());
        let path = root.path().to_str().unwrap();
        let mut events = cm.subscribe_events();
        let req = request();
        assert!(matches!(
            cm.check_workspace(SessionOrigin::DesktopUser, &req, "", path)
                .unwrap(),
            WorkspaceAccess::Allowed(_)
        ));
        assert!(events.try_recv().is_err());
        let WorkspaceAccess::Pending(a) =
            cm.check_workspace(plugin("bot"), &req, "", path).unwrap()
        else {
            panic!()
        };
        let json = serde_json::to_value(events.try_recv().unwrap()).unwrap();
        assert_eq!(json["type"], "Approval");
        assert_eq!(json["payload"]["origin"]["plugin_id"], "bot");
        assert!(!json.to_string().contains(&req.task));
        assert!(matches!(
            cm.check_workspace(plugin("bot"), &req, "", path).unwrap(),
            WorkspaceAccess::Pending(_)
        ));
        assert!(events.try_recv().is_err());
        assert!(
            cm.resolve_workspace(&a.approval_id, &plugin("other"), WorkspaceDecision::Once)
                .is_err()
        );
        let original = cm
            .resolve_workspace(&a.approval_id, &plugin("bot"), WorkspaceDecision::Once)
            .unwrap()
            .unwrap();
        assert_eq!(original.execution_id, req.execution_id);
        assert!(
            cm.resolve_workspace(&a.approval_id, &plugin("bot"), WorkspaceDecision::Remember)
                .is_err()
        );
        let WorkspaceAccess::Pending(b) = cm
            .check_workspace(plugin("bot"), &request(), "", path)
            .unwrap()
        else {
            panic!()
        };
        assert!(
            cm.resolve_workspace(&b.approval_id, &plugin("bot"), WorkspaceDecision::Deny)
                .unwrap()
                .is_none()
        );
        assert!(cm.pending_approvals().is_empty());
        assert!(load_confirmed_workspaces(root.path()).is_empty());
    }
    #[test]
    fn remembered_workspace_survives_restart_but_not_sibling_or_symlink_escape() {
        let root = tempfile::tempdir().unwrap();
        let ws = tempfile::tempdir().unwrap();
        let sibling = tempfile::tempdir().unwrap();
        add_confirmed_workspace(root.path(), ws.path()).unwrap();
        let cm = manager(root.path());
        let mut events = cm.subscribe_events();
        let check = |dir: &Path| {
            cm.check_workspace(plugin("test"), &request(), "", dir.to_str().unwrap())
                .unwrap()
        };
        assert!(matches!(
            check(&ws.path().join(".")),
            WorkspaceAccess::Allowed(_)
        ));
        assert!(events.try_recv().is_err());
        assert!(matches!(check(sibling.path()), WorkspaceAccess::Pending(_)));
        #[cfg(unix)]
        {
            let link = ws.path().join("link");
            std::os::unix::fs::symlink(sibling.path(), &link).unwrap();
            assert!(!workspace_confirmed(
                root.path(),
                ws.path().to_str().unwrap(),
                link.to_str().unwrap()
            ));
        }
    }
}
