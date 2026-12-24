//! 仅为已申请 CoreManagerPlugin 的当前实例确认宿主可用性。
use super::{RegistrySidecarEvents, loaded_plugins, storage_root_of};
use anyhow::Result;
use std::sync::{Arc, OnceLock, Weak};
use tiangong_core_manager::CoreManager;

static HOST: OnceLock<Weak<CoreManager>> = OnceLock::new();

/// 宿主持有注册句柄；插件运行时不延长 CoreManager 的生命周期。
pub fn register(manager: &Arc<CoreManager>) -> Result<()> {
    HOST.set(Arc::downgrade(manager))
        .map_err(|_| anyhow::anyhow!("Manager 已注册"))
}

impl RegistrySidecarEvents {
    fn is_current_instance(&self, plugin: &str, manager: &CoreManager) -> bool {
        if storage_root_of(&self.directory).as_deref() != Some(manager.storage_root()) {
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
                    && *self.manager_generation.get_or_init(|| p.generation) == p.generation
            })
        })
    }
    pub(super) fn manager(&self, plugin: &str) -> Option<Arc<CoreManager>> {
        HOST.get()?
            .upgrade()
            .filter(|manager| self.is_current_instance(plugin, manager))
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
        assert!(peer.is_current_instance(&id, &manager));
        let payload = json!({"path":root.path(),"task_fingerprint":"原任务"});
        let result = peer.host_call(&id, "connection", "manager.workspace.request", payload);
        assert!(result.is_err());
        assert!(events.try_recv().is_err());
        assert!(manager.approval().pending_approvals().is_empty());
        assert!(manager.work().snapshot().is_empty());
        let update =
            |f: fn(&mut LoadedPlugin)| f(loaded_plugins().lock().unwrap().get_mut(&id).unwrap());
        update(|p| p.enabled = false);
        assert!(!peer.is_current_instance(&id, &manager));
        update(|p| {
            p.enabled = true;
            p.generation += 1;
        });
        assert!(!peer.is_current_instance(&id, &manager));
        peer.manager_generation = Default::default();
        assert!(peer.is_current_instance(&id, &manager));
        update(|p| p.manifest.permissions.clear());
        assert!(!peer.is_current_instance(&id, &manager));
        loaded_plugins().lock().unwrap().remove(&id);
    }
}
