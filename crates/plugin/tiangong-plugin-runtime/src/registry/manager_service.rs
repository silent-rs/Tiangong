//! stdio 的受限 Manager 门面。只接受工作区预审，不暴露管理器或工作列表。
use super::{RegistrySidecarEvents, loaded_plugins, storage_root_of};
use crate::protocol::MANAGER_WORKSPACE;
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    path::Path,
    sync::{Arc, OnceLock, Weak},
};
use tiangong_core_manager::{CoreManager, SessionOrigin, WorkspaceAccess};

static HOST: OnceLock<Weak<CoreManager>> = OnceLock::new();

/// 宿主持有注册句柄；插件运行时不延长 CoreManager 的生命周期。
pub fn register(manager: &Arc<CoreManager>) -> Result<()> {
    HOST.set(Arc::downgrade(manager))
        .map_err(|_| anyhow::anyhow!("Manager 已注册"))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preflight {
    path: String,
    task_fingerprint: String,
}

impl RegistrySidecarEvents {
    fn authorized(&self, plugin: &str, manager: &CoreManager) -> bool {
        if !self.permissions.iter().any(|p| p == MANAGER_WORKSPACE)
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
                    && p.manifest.has_permission(MANAGER_WORKSPACE)
                    && p.manifest.has_permission("sidecar.invoke")
                    && *self.manager_generation.get_or_init(|| p.generation) == p.generation
            })
        })
    }
    pub(super) fn manager(&self, plugin: &str) -> Option<Arc<CoreManager>> {
        HOST.get()?
            .upgrade()
            .filter(|manager| self.authorized(plugin, manager))
    }
}

pub(super) fn request(
    manager: &CoreManager,
    plugin: &str,
    payload: Value,
    default: &str,
) -> Result<Value> {
    let args: Preflight = serde_json::from_value(payload).context("工作区申请格式无效")?;
    ensure!(
        Path::new(&args.path).is_absolute()
            && args.path.len() <= 4096
            && !args.task_fingerprint.trim().is_empty()
            && args.task_fingerprint.len() <= 65536,
        "工作区或任务无效"
    );
    let origin = SessionOrigin::Plugin {
        plugin_id: plugin.into(),
    };
    let access = manager
        .approval()
        .request_workspace(origin, default, &args.path, &args.task_fingerprint)
        .map_err(|_| anyhow::anyhow!("工作区申请未受理"))?;
    Ok(match access {
        WorkspaceAccess::Allowed(_) => json!({"status":"allowed"}),
        WorkspaceAccess::Pending(review) => {
            json!({"status":"pending","approval_id":review.approval_id})
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::registry::LoadedPlugin;
    use tiangong_core::config::core::{CoreConfig, CoreConfigProvider};
    use tiangong_core_manager::CoreManagerEvent;

    #[test]
    fn preflight_checks_registry_identity_and_does_not_grant_or_dispatch() {
        let root = tempfile::tempdir().unwrap();
        let manager = CoreManager::new(CoreConfigProvider::new(CoreConfig::default()), root.path());
        let mut events = manager.events().subscribe();
        let id = format!("manager-{}", scru128::new());
        let directory = root.path().join("plugins").join(&id);
        let permissions = vec![MANAGER_WORKSPACE.to_owned(), "sidecar.invoke".into()];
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
        assert!(!peer.authorized(&id, &manager));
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
        assert!(peer.authorized(&id, &manager));
        let payload = json!({"path":root.path(),"task_fingerprint":"原任务"});
        let mut forged = payload.clone();
        forged["plugin_id"] = json!("another");
        assert!(request(&manager, &id, forged, "").is_err());
        assert!(
            request(
                &manager,
                &id,
                json!({"path":"relative","task_fingerprint":"x"}),
                ""
            )
            .is_err()
        );
        assert!(events.try_recv().is_err());
        let result = request(&manager, &id, payload.clone(), "").unwrap();
        assert_eq!(result["status"], "pending");
        assert_eq!(request(&manager, &id, payload, "").unwrap(), result);
        let CoreManagerEvent::Approval(review) = events.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(
            review.origin,
            SessionOrigin::Plugin {
                plugin_id: id.clone()
            }
        );
        assert_eq!(result["approval_id"], review.approval_id);
        assert!(events.try_recv().is_err());
        assert!(manager.work().snapshot().is_empty());
        let update =
            |f: fn(&mut LoadedPlugin)| f(loaded_plugins().lock().unwrap().get_mut(&id).unwrap());
        update(|p| p.enabled = false);
        assert!(!peer.authorized(&id, &manager));
        update(|p| {
            p.enabled = true;
            p.generation += 1;
        });
        assert!(!peer.authorized(&id, &manager));
        peer.manager_generation = Default::default();
        update(|p| p.manifest.permissions.clear());
        assert!(!peer.authorized(&id, &manager));
        loaded_plugins().lock().unwrap().remove(&id);
    }
}
