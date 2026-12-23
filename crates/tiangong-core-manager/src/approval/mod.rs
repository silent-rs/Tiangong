/// 已确认工作区持久化路径：`{storage_root}/core-manager/confirmed-workspaces.json`。
pub fn confirmed_workspaces_path(storage_root: &std::path::Path) -> std::path::PathBuf {
    storage_root
        .join("core-manager")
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
pub use crate::resource::workspace::canonical_path_string;

mod authorization;
pub mod risk;
pub mod tickets;
use crate::{
    CoreManagerEvent,
    work::{DispatchRequest, ids::new_id},
};
pub use authorization::WorkspaceGrant;
use serde::Serialize;
use std::{
    path::Path,
    sync::Mutex,
    time::{Duration, Instant},
};
pub use tickets::TicketRegistry;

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

pub enum WorkspaceAccess {
    Allowed(WorkspaceGrant),
    Pending(Approval),
}

enum Subject {
    Dispatch(DispatchRequest),
    Preflight { path: String, task: String },
}
impl Subject {
    fn task(&self) -> &str {
        match self {
            Self::Dispatch(req) => &req.task,
            Self::Preflight { task, .. } => task,
        }
    }
}
/// 审核决定只能恢复原任务，或完成一次尚无会话的预申请。
pub enum Resolution {
    Dispatch(DispatchRequest),
    Preflight { path: String, task: String },
    Denied,
}
struct Pending {
    approval: Approval,
    subject: Subject,
    created: Instant,
}
pub struct ApprovalManager {
    events: crate::events::Publisher,
    storage_root: std::path::PathBuf,
    tickets: TicketRegistry,
    preapproved: Mutex<Vec<(SessionOrigin, String, String, Instant)>>,
    pending: Mutex<Vec<Pending>>,
}
impl ApprovalManager {
    pub(crate) fn new(storage_root: std::path::PathBuf, events: crate::events::Publisher) -> Self {
        Self {
            storage_root,
            events,
            tickets: Default::default(),
            preapproved: Default::default(),
            pending: Default::default(),
        }
    }
    fn publish(&self, approval: Approval) {
        self.events.publish(CoreManagerEvent::Approval(approval));
    }
    fn consume_preflight(&self, origin: &SessionOrigin, cwd: &str, task: &str) -> bool {
        let mut grants = self.grants();
        let Some(index) = grants
            .iter()
            .position(|(o, p, t, _)| o == origin && p == cwd && t == task)
        else {
            return false;
        };
        grants.swap_remove(index);
        true
    }
    pub(crate) fn expire_pending(&self) {
        drop(self.active());
        drop(self.grants());
    }
    fn grants(&self) -> std::sync::MutexGuard<'_, Vec<(SessionOrigin, String, String, Instant)>> {
        let mut grants = self.preapproved.lock().unwrap_or_else(|e| e.into_inner());
        grants.retain(|(_, _, _, at)| at.elapsed() < Duration::from_secs(600));
        grants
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
    /// 订阅滞后或窗口重新挂载时可对账。
    pub fn pending_approvals(&self) -> Vec<Approval> {
        self.active().iter().map(|p| p.approval.clone()).collect()
    }
    /// 仅供可信审核界面重建预览。普通订阅者的事件中不包含任务正文。
    pub fn workspace_reviews(&self, origin: &SessionOrigin) -> Vec<(Approval, String)> {
        self.active()
            .iter()
            .filter(|p| &p.approval.origin == origin)
            .map(|p| (p.approval.clone(), p.subject.task().to_owned()))
            .collect()
    }
    /// 在尚未创建工作时申请目录访问。与任务派发共用待审列表、去重及事件通道。
    pub fn request_workspace(
        &self,
        origin: SessionOrigin,
        default: &str,
        path: &str,
        task: &str,
    ) -> Result<WorkspaceAccess, String> {
        if !matches!(&origin, SessionOrigin::Plugin {plugin_id} if !plugin_id.trim().is_empty())
            || task.trim().is_empty()
        {
            return Err("无效的审批来源或任务".into());
        }
        let cwd = directory(Path::new(path))?;
        let mut pending = self.active();
        if trusted(&self.storage_root, default, Path::new(&cwd)) {
            return Ok(WorkspaceAccess::Allowed(WorkspaceGrant::Directory));
        }
        if self
            .grants()
            .iter()
            .any(|(o, p, t, _)| o == &origin && p == &cwd && t == task)
        {
            return Ok(WorkspaceAccess::Allowed(WorkspaceGrant::OneShot));
        }
        if let Some(item) = pending.iter().find(|p| {
            p.approval.origin == origin && p.approval.cwd == cwd && p.subject.task() == task
        }) {
            return Ok(WorkspaceAccess::Pending(item.approval.clone()));
        }
        if pending.len() >= 256 {
            return Err("待审核请求过多".into());
        }
        let approval = Approval {
            approval_id: new_id(),
            origin,
            session_id: String::new(),
            work_id: String::new(),
            execution_id: String::new(),
            cwd,
            status: ApprovalStatus::Requested,
        };
        pending.push(Pending {
            approval: approval.clone(),
            subject: Subject::Preflight {
                path: path.to_owned(),
                task: task.to_owned(),
            },
            created: Instant::now(),
        });
        self.publish(approval.clone());
        Ok(WorkspaceAccess::Pending(approval))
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

        let mut pending = self.active();
        let index = pending.iter().position(|p| {
            matches!(p.subject, Subject::Dispatch(_))
                && p.approval.origin == origin
                && p.approval.execution_id == request.execution_id
        });
        if let Some(i) = index
            && (pending[i].approval.cwd != canonical
                || !matches!(&pending[i].subject, Subject::Dispatch(r) if r == request))
        {
            return Err("同一执行的审核请求已改变".into());
        }
        // 旧票据没有插件身份，不能让其他插件按相同任务文本领取。
        let remembered = trusted(&self.storage_root, default, Path::new(&canonical));
        let grant = if !remembered
            && !queued_grant
            && self.consume_preflight(&origin, &canonical, &request.task)
        {
            Some(WorkspaceGrant::OneShot)
        } else if legacy_tickets {
            self.authorize_workspace(&canonical, &request.task, remembered, queued_grant)
                .or_else(|| {
                    if cwd != canonical {
                        self.authorize_workspace(cwd, &request.task, false, false)
                    } else {
                        None
                    }
                })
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
                self.publish(event);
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
            subject: Subject::Dispatch(request.clone()),
            created: Instant::now(),
        });
        self.publish(approval.clone());
        Ok(WorkspaceAccess::Pending(approval))
    }

    /// 预留给已由宿主完成身份及委托范围校验的响应通道。请求来源来自宿主，
    /// 不采信外部响应的身份、目录或任务。委托仅能决定本次，不得持久化。
    pub fn resolve_delegated_workspace(
        &self,
        origin: &SessionOrigin,
        response: DelegatedApprovalResponse,
    ) -> Result<Option<DispatchRequest>, String> {
        let decision = match response.decision {
            DelegatedDecision::Once => WorkspaceDecision::Once,
            DelegatedDecision::Deny => WorkspaceDecision::Deny,
        };
        self.resolve_workspace(&response.approval_id, origin, decision)
    }

    /// 宿主验证审核人身份后调用。批准仅交还被冻结的原请求，不接受替换的任务或路径。
    pub fn resolve_workspace(
        &self,
        id: &str,
        origin: &SessionOrigin,
        decision: WorkspaceDecision,
    ) -> Result<Option<DispatchRequest>, String> {
        match self.resolve(id, origin, decision, false)? {
            Resolution::Dispatch(req) => Ok(Some(req)),
            Resolution::Denied => Ok(None),
            Resolution::Preflight { .. } => unreachable!(),
        }
    }
    pub fn answer(
        &self,
        id: &str,
        origin: &SessionOrigin,
        decision: WorkspaceDecision,
    ) -> Result<Resolution, String> {
        self.resolve(id, origin, decision, true)
    }
    fn resolve(
        &self,
        id: &str,
        origin: &SessionOrigin,
        decision: WorkspaceDecision,
        allow_preflight: bool,
    ) -> Result<Resolution, String> {
        let mut pending = self.active();
        let index = pending
            .iter()
            .position(|p| p.approval.approval_id == id && &p.approval.origin == origin)
            .ok_or("审核已处理、过期或来源不匹配")?;
        if !allow_preflight && matches!(pending[index].subject, Subject::Preflight { .. }) {
            return Err("预申请必须由宿主确认".into());
        }
        let path = &pending[index].approval.cwd;
        if decision != WorkspaceDecision::Deny {
            if directory(Path::new(path))? != *path {
                return Err("审核目录已改变".into());
            }
            if decision == WorkspaceDecision::Remember {
                add_confirmed_workspace(&self.storage_root, Path::new(path))?;
            }
        }
        let mut item = pending.remove(index);
        item.approval.status = match decision {
            WorkspaceDecision::Once => ApprovalStatus::GrantedOnce,
            WorkspaceDecision::Remember => ApprovalStatus::Remembered,
            WorkspaceDecision::Deny => ApprovalStatus::Denied,
        };
        let result = match (decision, item.subject) {
            (WorkspaceDecision::Deny, _) => Resolution::Denied,
            (_, Subject::Dispatch(mut request)) => {
                request.cwd = Some(item.approval.cwd.clone());
                Resolution::Dispatch(request)
            }
            (_, Subject::Preflight { path, task }) => {
                if decision == WorkspaceDecision::Once {
                    self.grants().push((
                        item.approval.origin.clone(),
                        item.approval.cwd.clone(),
                        task.clone(),
                        Instant::now(),
                    ));
                }
                Resolution::Preflight { path, task }
            }
        };
        self.publish(item.approval);
        Ok(result)
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceDecision {
    Once,
    Remember,
    Deny,
}

/// 独立于交互端的最小响应契约。授权及传输由宿主负责。
#[derive(Debug, Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DelegatedApprovalResponse {
    pub approval_id: String,
    pub decision: DelegatedDecision,
}
#[derive(Debug, Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DelegatedDecision {
    Once,
    Deny,
}

#[cfg(test)]
mod tests {
    #[test]
    fn preflight_uses_shared_events_and_grant_is_bound_to_source_and_task() {
        let root = tempfile::tempdir().unwrap();
        let cm = manager(root.path());
        let path = root.path().to_str().unwrap();
        let mut events = cm.events().subscribe();
        let req = request();
        let approval = cm.approval();
        for _ in 0..2 {
            assert!(matches!(
                approval
                    .request_workspace(plugin("p"), "", path, &req.task)
                    .unwrap(),
                WorkspaceAccess::Pending(_)
            ));
        }
        let CoreManagerEvent::Approval(a) = events.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(a.status, ApprovalStatus::Requested);
        assert!(events.try_recv().is_err());
        assert!(matches!(
            approval
                .answer(&a.approval_id, &plugin("p"), WorkspaceDecision::Once)
                .unwrap(),
            Resolution::Preflight { .. }
        ));
        let CoreManagerEvent::Approval(result) = events.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(result.status, ApprovalStatus::GrantedOnce);
        assert_eq!(result.approval_id, a.approval_id);
        let check = |origin, req| {
            approval
                .check_workspace(plugin(origin), req, "", path)
                .unwrap()
        };
        assert!(matches!(check("other", &req), WorkspaceAccess::Pending(_)));
        let mut different = request();
        different.task = "different".into();
        assert!(matches!(
            check("p", &different),
            WorkspaceAccess::Pending(_)
        ));
        assert!(matches!(
            check("p", &req),
            WorkspaceAccess::Allowed(WorkspaceGrant::OneShot)
        ));
        assert!(matches!(check("p", &req), WorkspaceAccess::Pending(_)));
    }

    #[test]
    fn lagged_receiver_recovers_snapshot_and_expiry_is_emitted_once() {
        let root = tempfile::tempdir().unwrap();
        let cm = manager(root.path());
        let mut rx = cm.events().subscribe();
        for _ in 0..130 {
            cm.approval()
                .check_workspace(plugin("p"), &request(), "", root.path().to_str().unwrap())
                .unwrap();
        }
        assert!(matches!(
            rx.try_recv(),
            Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_))
        ));
        let mut fresh = cm.events().subscribe();
        assert_eq!(cm.approval().pending_approvals().len(), 130);
        cm.approval().pending.lock().unwrap()[0].created -= Duration::from_secs(601);
        cm.approval().expire_pending();
        let CoreManagerEvent::Approval(a) = fresh.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(a.status, ApprovalStatus::Expired);
        assert!(
            cm.approval()
                .answer(&a.approval_id, &plugin("p"), WorkspaceDecision::Once)
                .is_err()
        );
        assert_eq!(cm.approval().pending_approvals().len(), 129);
        assert!(fresh.try_recv().is_err());
    }

    #[test]
    fn delegated_decision_is_narrow_and_competes_with_desktop() {
        for json in [
            r#"{"approval_id":"x","decision":"remember"}"#,
            r#"{"approval_id":"x","decision":"once","cwd":"/other"}"#,
        ] {
            assert!(serde_json::from_str::<DelegatedApprovalResponse>(json).is_err());
        }
        let root = tempfile::tempdir().unwrap();
        let cm = manager(root.path());
        let req = request();
        let WorkspaceAccess::Pending(a) = cm
            .approval()
            .check_workspace(plugin("source"), &req, "", root.path().to_str().unwrap())
            .unwrap()
        else {
            panic!()
        };
        let response = || DelegatedApprovalResponse {
            approval_id: a.approval_id.clone(),
            decision: DelegatedDecision::Once,
        };
        assert!(
            cm.approval()
                .resolve_delegated_workspace(&plugin("other"), response())
                .is_err()
        );
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|scope| {
            let responder = scope.spawn(|| {
                barrier.wait();
                cm.approval()
                    .resolve_delegated_workspace(&plugin("source"), response())
            });
            barrier.wait();
            let desktop = cm.approval().resolve_workspace(
                &a.approval_id,
                &plugin("source"),
                WorkspaceDecision::Deny,
            );
            let delegated = responder.join().unwrap();
            assert_ne!(desktop.is_ok(), delegated.is_ok());
            if let Ok(result) = delegated {
                assert_eq!(result.unwrap().execution_id, req.execution_id);
            }
        });
        assert!(cm.approval().pending_approvals().is_empty());
        assert!(load_confirmed_workspaces(root.path()).is_empty());
    }
    use super::*;
    use crate::CoreManager;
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
        let mut events = cm.events().subscribe();
        let req = request();
        assert!(matches!(
            cm.approval()
                .check_workspace(SessionOrigin::DesktopUser, &req, "", path)
                .unwrap(),
            WorkspaceAccess::Allowed(_)
        ));
        assert!(events.try_recv().is_err());
        let WorkspaceAccess::Pending(a) = cm
            .approval()
            .check_workspace(plugin("bot"), &req, "", path)
            .unwrap()
        else {
            panic!()
        };
        let json = serde_json::to_value(events.try_recv().unwrap()).unwrap();
        assert_eq!(json["type"], "Approval");
        assert_eq!(json["payload"]["origin"]["plugin_id"], "bot");
        assert!(!json.to_string().contains(&req.task));
        assert!(matches!(
            cm.approval()
                .check_workspace(plugin("bot"), &req, "", path)
                .unwrap(),
            WorkspaceAccess::Pending(_)
        ));
        assert!(events.try_recv().is_err());
        assert!(
            cm.approval()
                .resolve_workspace(&a.approval_id, &plugin("other"), WorkspaceDecision::Once)
                .is_err()
        );
        let original = cm
            .approval()
            .resolve_workspace(&a.approval_id, &plugin("bot"), WorkspaceDecision::Once)
            .unwrap()
            .unwrap();
        assert_eq!(original.execution_id, req.execution_id);
        assert!(
            cm.approval()
                .resolve_workspace(&a.approval_id, &plugin("bot"), WorkspaceDecision::Remember)
                .is_err()
        );
        let WorkspaceAccess::Pending(b) = cm
            .approval()
            .check_workspace(plugin("bot"), &request(), "", path)
            .unwrap()
        else {
            panic!()
        };
        assert!(
            cm.approval()
                .resolve_workspace(&b.approval_id, &plugin("bot"), WorkspaceDecision::Deny)
                .unwrap()
                .is_none()
        );
        assert!(cm.approval().pending_approvals().is_empty());
        assert!(load_confirmed_workspaces(root.path()).is_empty());
    }
    #[test]
    fn remembered_workspace_survives_restart_but_not_sibling_or_symlink_escape() {
        let root = tempfile::tempdir().unwrap();
        let ws = tempfile::tempdir().unwrap();
        let sibling = tempfile::tempdir().unwrap();
        add_confirmed_workspace(root.path(), ws.path()).unwrap();
        let cm = manager(root.path());
        let mut events = cm.events().subscribe();
        let check = |dir: &Path| {
            cm.approval()
                .check_workspace(plugin("test"), &request(), "", dir.to_str().unwrap())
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
