//! 按实例验证 Manager 注入；仅向显式授权的官方插件提供受限任务操作。
use super::{RegistrySidecarEvents, loaded_plugins, storage_root_of};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::sync::{Arc, OnceLock, Weak};
use tiangong_core_manager::CoreManager;

// 控制必须走桌面现有会话锁、远程归属和流消费者，不能另建一套执行器。
pub type SessionControl = dyn Fn(String, &str) -> Result<()> + Send + Sync;
static CONTROL: OnceLock<Weak<SessionControl>> = OnceLock::new();
pub fn register_control(control: &Arc<SessionControl>) -> Result<()> {
    CONTROL
        .set(Arc::downgrade(control))
        .map_err(|_| anyhow::anyhow!("会话控制已注册"))
}

const PERMISSION: &str = "core.manager";
impl RegistrySidecarEvents {
    // 握手和每次反向调用使用同一个整体权限，不按方法拆分授权。
    pub(super) fn manager(&self, plugin: &str) -> Option<Arc<CoreManager>> {
        let manager = HOST.get()?.upgrade()?;
        CONTROL.get()?.upgrade()?;
        self.is_current_instance(plugin, &manager)
            .then_some(manager)
    }
    pub(super) fn manager_call(&self, plugin: &str, method: &str, args: Value) -> Result<Value> {
        let manager = self.manager(plugin).context("Manager 未授权或实例已失效")?;
        let action = args["action"].as_str().context("缺少操作")?;
        let key = args["work_id"].as_str().context("缺少查询条件")?;
        ensure!(key.len() <= 1024, "查询条件过长");
        match method {
            "manager.work" => query(&manager, action, key),
            "manager.control" => {
                ensure!(
                    matches!(action, "cancel" | "resume" | "open"),
                    "普通会话只支持打开、取消或继续失败及已取消的轮次"
                );
                let id = key
                    .strip_prefix("session:")
                    .context("仅可控制普通会话，请用 list 查询 session: 标识")?;
                ensure!(
                    !id.is_empty() && manager.list_session_ids().iter().any(|s| s == id),
                    "目标会话不存在"
                );
                ensure!(
                    action == "open"
                        || !manager
                            .work()
                            .snapshot()
                            .iter()
                            .any(|w| w.session_id == id && !w.state.is_terminal()),
                    "此会话由后台工作持有"
                );
                let control = CONTROL
                    .get()
                    .and_then(Weak::upgrade)
                    .context("桌面会话控制已关闭")?;
                control(id.to_owned(), action)?;
                Ok(json!({"work_id":key,"action":action,"accepted":true,"terminal":false}))
            }
            _ => bail!("未知操作"),
        }
    }
}

/// 只返回有界元数据，不返回对话正文、工具参数、文件内容或审批能力。
fn query(manager: &CoreManager, action: &str, key: &str) -> Result<Value> {
    ensure!(
        matches!(
            action,
            "list" | "workspaces" | "status" | "timeline" | "reports"
        ),
        "未知查询"
    );
    let exact = matches!(action, "status" | "timeline");
    let filter = key.to_lowercase();
    let matches = |id: &str, title: &str, cwd: &str| {
        if exact {
            id == key
        } else {
            filter.is_empty()
                || [id, title, cwd]
                    .iter()
                    .any(|s| s.to_lowercase().contains(&filter))
        }
    };
    let mut sessions = manager.list_session_metadata();
    sessions.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
    let works = manager.work().snapshot();
    let mut rows = Vec::new();
    if action == "workspaces" {
        let mut projects = std::collections::BTreeMap::new();
        for s in &sessions {
            if !s.cwd.trim().is_empty() && matches("", &s.title, &s.cwd) {
                let entry = projects.entry(&s.cwd).or_insert((0, &s.updated_at, &s.id));
                entry.0 += 1;
            }
        }
        rows = projects.into_iter().map(|(cwd, (count, updated, id))| {
            json!({"workspace":cwd,"sessions":count,"updated":updated,"latest":format!("session:{id}")})
        }).collect();
        rows.sort_by(|a, b| b["updated"].as_str().cmp(&a["updated"].as_str()));
    } else {
        for w in works.iter().rev() {
            if action == "reports" && w.state.as_str() != "report_queued" {
                continue;
            }
            let cwd = w.cwd.as_deref().unwrap_or_default();
            if matches(&w.work_id, &w.task, cwd) {
                rows.push(json!({"work_id":w.work_id,"task":w.task.chars().take(96).collect::<String>(),"workspace":cwd,"state":w.state,"dispatched":w.dispatched_at,"read_only":true}));
            }
        }
        if action != "reports" {
            for s in sessions {
                let id = format!("session:{}", s.id);
                if !matches(&id, &s.title, &s.cwd) {
                    continue;
                }
                let busy = manager.is_core_busy(&s.id);
                let mut row = json!({"work_id":id,"title":s.title.chars().take(96).collect::<String>(),"workspace":s.cwd,"updated":s.updated_at,"state":if busy {"running"} else {"idle"}});
                if exact {
                    let session = manager.load_session(&s.id).map_err(anyhow::Error::msg)?;
                    row["turns"] = Value::Array(
                        session
                            .messages
                            .iter()
                            .rev()
                            .filter_map(|m| {
                                m.turn_status()
                                    .map(|status| json!({"at":m.created_at,"status":status}))
                            })
                            .take(if action == "status" { 1 } else { 20 })
                            .collect(),
                    );
                }
                rows.push(row);
            }
            rows.sort_by_key(|r| r["state"] != "running");
        }
    }
    ensure!(!exact || !rows.is_empty(), "找不到目标工作");
    let total = rows.len();
    rows.truncate(40);
    Ok(json!({"items":rows,"total":total,"truncated":total>40}))
}

static HOST: OnceLock<Weak<CoreManager>> = OnceLock::new();

/// 宿主持有注册句柄；插件运行时不延长 CoreManager 的生命周期。
pub fn register(manager: &Arc<CoreManager>) -> Result<()> {
    HOST.set(Arc::downgrade(manager))
        .map_err(|_| anyhow::anyhow!("Manager 已注册"))
}

impl RegistrySidecarEvents {
    fn is_current_instance(&self, plugin: &str, manager: &CoreManager) -> bool {
        if !self.permissions.iter().any(|p| p == PERMISSION)
            || storage_root_of(&self.directory).as_deref() != Some(manager.storage_root())
        {
            return false;
        }
        loaded_plugins().lock().is_ok_and(|table| {
            table.get(plugin).is_some_and(|p| {
                p.enabled
                    && p.load_error.is_none()
                    && p.directory == self.directory
                    && p.manifest.id == plugin
                    && p.manifest.version == self.version
                    && p.manifest.has_permission("sidecar.invoke")
                    && p.manifest.has_permission(PERMISSION)
                    && p.signed_release.as_ref().is_some_and(|s| {
                        s.publisher == crate::trust::OFFICIAL_PUBLISHER
                            && s.has_permission(PERMISSION)
                    })
                    && *self.manager_generation.get_or_init(|| p.generation) == p.generation
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::LoadedPlugin;
    use crate::sidecar::SidecarEvents;
    use serde_json::json;
    use tiangong_core::config::core::{CoreConfig, CoreConfigProvider};

    #[test]
    fn workspace_history_is_grouped_filtered_and_excludes_content() {
        let root = tempfile::tempdir().unwrap();
        let manager = CoreManager::new(CoreConfigProvider::new(CoreConfig::default()), root.path());
        let dir = root.path().join("sessions");
        std::fs::create_dir_all(&dir).unwrap();
        for (id, cwd) in [("a", "/demo"), ("b", "/demo"), ("c", "/other")] {
            let data = json!({"id":id,"title":format!("title-{id}"),"cwd":cwd,"updated_at":id,"messages":[{"text":"hidden-content"}]});
            std::fs::write(dir.join(format!("{id}.json")), data.to_string()).unwrap();
        }
        let view = query(&manager, "workspaces", "demo").unwrap();
        assert_eq!(view["total"], 1);
        assert_eq!(view["items"][0]["sessions"], 2);
        assert_eq!(view["items"][0]["latest"], "session:b");
        let view = query(&manager, "list", "title-c").unwrap();
        assert_eq!(view["items"][0]["work_id"], "session:c");
        assert!(!view.to_string().contains("hidden-content"));
        assert!(query(&manager, "status", "session:gone").is_err());
        assert!(query(&manager, "approve", "foo").is_err());
    }
    #[test]
    fn manager_opt_in_checks_identity_without_exposing_workspace_approval() {
        let root = tempfile::tempdir().unwrap();
        let manager = CoreManager::new(CoreConfigProvider::new(CoreConfig::default()), root.path());
        let mut events = manager.events().subscribe();
        let id = format!("manager-{}", scru128::new());
        let directory = root.path().join("plugins").join(&id);
        let permissions = vec!["sidecar.invoke".to_owned()];
        let manifest = serde_json::from_value(
            json!({"schema_version":2,"id":id,"version":"0.1.0","permissions":permissions}),
        )
        .unwrap();
        let mut peer = RegistrySidecarEvents {
            directory: directory.clone(),
            version: "0.1.0".into(),
            permissions,
            manager_generation: Default::default(),
        };
        assert!(!peer.is_current_instance(&id, &manager));
        loaded_plugins().lock().unwrap().insert(
            id.clone(),
            LoadedPlugin {
                directory,
                manifest,
                enabled: true,
                generation: 1,
                plugin_instances: vec![],
                signed_release: None,
                sidecar: None,
                verified_sidecar: None,
                prompt_sections: None,
                dynamic_tool_specs: None,
                load_error: None,
                runtime_error: None,
            },
        );
        assert!(!peer.is_current_instance(&id, &manager));
        let payload = json!({"path":root.path(),"task_fingerprint":"原任务"});
        let result = peer.host_call(&id, "connection", "manager.workspace.request", payload);
        assert!(result.is_err());
        assert!(events.try_recv().is_err());
        assert!(manager.work().snapshot().is_empty());
        let update =
            |f: fn(&mut LoadedPlugin)| f(loaded_plugins().lock().unwrap().get_mut(&id).unwrap());
        let manager = Arc::new(manager);
        register(&manager).unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let control: Arc<SessionControl> = Arc::new(move |id, action| {
            tx.send((id, action.to_owned())).unwrap();
            Ok(())
        });
        let sessions = root.path().join("sessions");
        std::fs::create_dir_all(&sessions).unwrap();
        std::fs::write(sessions.join("task.json"), r#"{"id":"task","messages":[]}"#).unwrap();
        let cancel = json!({"action":"cancel","work_id":"session:task"});
        assert!(
            peer.manager_call(&id, "manager.control", cancel.clone())
                .is_err()
        );
        update(|p| {
            p.signed_release=Some(serde_json::from_value(json!({
            "schema_version":1,"id":p.manifest.id,"version":"0.1.0",
            "publisher":crate::trust::OFFICIAL_PUBLISHER,"permissions":p.manifest.permissions,
            "manifest":{"path":"plugin.json","sha256":"test"}
        })).unwrap())
        });
        assert!(!peer.offers_core_manager(&id));
        assert!(
            peer.manager_call(&id, "manager.control", cancel.clone())
                .is_err()
        );
        register_control(&control).unwrap();
        assert!(!peer.offers_core_manager(&id));
        let query = json!({"action":"list","work_id":""});
        assert!(
            peer.manager_call(&id, "manager.work", query.clone())
                .is_err()
        );
        assert!(
            peer.manager_call(&id, "manager.control", cancel.clone())
                .is_err()
        );
        peer.permissions.push(PERMISSION.into());
        update(|p| p.manifest.permissions.push(PERMISSION.into()));
        assert!(!peer.offers_core_manager(&id));
        update(|p| {
            p.signed_release
                .as_mut()
                .unwrap()
                .permissions
                .push(PERMISSION.into())
        });
        assert!(peer.offers_core_manager(&id));
        assert_eq!(
            peer.manager_call(&id, "manager.work", query.clone())
                .unwrap()["total"],
            1
        );
        assert!(
            peer.manager_call(
                &id,
                "manager.control",
                json!({"action":"pause","work_id":"session:task"})
            )
            .is_err()
        );
        assert!(
            peer.manager_call(
                &id,
                "manager.control",
                json!({"action":"cancel","work_id":"session:missing"})
            )
            .is_err()
        );
        assert!(rx.try_recv().is_err());
        for action in ["cancel", "resume", "open"] {
            let result = peer
                .host_call(
                    &id,
                    "connection",
                    "manager.control",
                    json!({"action":action,"work_id":"session:task"}),
                )
                .unwrap();
            assert_eq!(result["accepted"], true);
            assert_eq!(result["terminal"], false);
            assert_eq!(rx.try_recv().unwrap(), ("task".into(), action.to_owned()));
        }
        update(|p| p.enabled = false);
        assert!(peer.manager_call(&id, "manager.control", cancel).is_err());
        assert!(rx.try_recv().is_err());
        assert!(!peer.is_current_instance(&id, &manager));
        update(|p| {
            p.enabled = true;
            p.generation += 1;
        });
        assert!(!peer.is_current_instance(&id, &manager));
        peer.manager_generation = Default::default();
        assert!(peer.is_current_instance(&id, &manager));
        update(|p| p.manifest.permissions.retain(|name| name != PERMISSION));
        assert!(!peer.offers_core_manager(&id));
        assert!(peer.manager_call(&id, "manager.work", query).is_err());
        assert!(!peer.is_current_instance(&id, &manager));
        loaded_plugins().lock().unwrap().remove(&id);
    }
}
