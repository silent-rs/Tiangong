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

/// 桌面普通会话派工；调用方不能传入工作目录、权限或输入缓存版本。
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SessionTask {
    pub task: String,
    pub session_id: Option<String>,
    pub model: Option<String>,
}
pub type SessionDispatch = dyn Fn(SessionTask) -> Result<Value> + Send + Sync;
static DISPATCH: OnceLock<Weak<SessionDispatch>> = OnceLock::new();
pub fn register_dispatch(dispatch: &Arc<SessionDispatch>) -> Result<()> {
    DISPATCH
        .set(Arc::downgrade(dispatch))
        .map_err(|_| anyhow::anyhow!("会话派工已注册"))
}
/// 桌面新会话的实时默认目录。只读元数据，不创建会话、不读取目录内容。
pub type DefaultWorkspace = dyn Fn() -> Result<String> + Send + Sync;
static DEFAULT_WORKSPACE: OnceLock<Weak<DefaultWorkspace>> = OnceLock::new();
pub fn register_default_workspace(read: &Arc<DefaultWorkspace>) -> Result<()> {
    DEFAULT_WORKSPACE
        .set(Arc::downgrade(read))
        .map_err(|_| anyhow::anyhow!("默认工作区查询已注册"))
}
const PERMISSION: &str = "core.manager";
impl RegistrySidecarEvents {
    // 握手和每次反向调用使用同一个整体权限，不按方法拆分授权。
    pub(super) fn manager(&self, plugin: &str) -> Option<Arc<CoreManager>> {
        let manager = HOST.get()?.upgrade()?;
        CONTROL.get()?.upgrade()?;
        DISPATCH.get()?.upgrade()?;
        self.is_current_instance(plugin, &manager)
            .then_some(manager)
    }
    pub(super) fn manager_call(&self, plugin: &str, method: &str, args: Value) -> Result<Value> {
        let manager = self.manager(plugin).context("Manager 未授权或实例已失效")?;
        if method == "manager.dispatch_work" {
            ensure!(
                !["session_id", "model"]
                    .iter()
                    .any(|k| args.get(*k).is_some_and(Value::is_null)),
                "不指定会话或模型时请省略对应字段，不可传 null"
            );
            let mut request: SessionTask =
                serde_json::from_value(args).context("只支持 task、session_id、model")?;
            ensure!(
                !request.task.trim().is_empty() && request.task.len() <= 65536,
                "任务不能为空或超过 64 KiB"
            );
            if let Some(key) = &request.model {
                ensure!(!key.trim().is_empty() && key.len() <= 512, "模型引用无效");
            }
            if let Some(target) = request.session_id.as_mut() {
                let id = target.strip_prefix("session:").unwrap_or(target);
                ensure!(
                    !id.is_empty() && id.len() <= 128 && manager.session_exists(id),
                    "目标会话不存在，请先查询"
                );
                *target = id.to_owned();
            }
            let dispatch = DISPATCH
                .get()
                .and_then(Weak::upgrade)
                .context("桌面派工不可用")?;
            return dispatch(request);
        }
        let action = args["action"].as_str().context("缺少操作")?;
        let key = args["work_id"].as_str().context("缺少查询条件")?;
        ensure!(key.len() <= 1024, "查询条件过长");
        if method == "manager.work" && action == "default_workspace" {
            ensure!(key.is_empty(), "默认工作区查询不接受筛选条件");
            let read = DEFAULT_WORKSPACE
                .get()
                .and_then(Weak::upgrade)
                .context("桌面默认工作区不可用")?;
            let path = read()?;
            ensure!(!path.trim().is_empty(), "未设置默认工作区");
            return Ok(json!({"default_workspace":path}));
        }
        if method == "manager.work" && action == "models" {
            let config = tiangong_config::io::load_models_config_at(manager.storage_root());
            let mut keys = config.models.keys().collect::<Vec<_>>();
            keys.sort();
            let filter = key.to_lowercase();
            let mut items = keys
                .into_iter()
                .filter_map(|k| {
                    let entry = config.models.get(k)?;
                    if ![k, &entry.model, &entry.provider]
                        .iter()
                        .any(|s| s.to_lowercase().contains(&filter))
                    {
                        return None;
                    }
                    let info = model_info(&config, Some(k));
                    (info["state"] == "configured").then_some(info)
                })
                .collect::<Vec<_>>();
            let total = items.len();
            items.truncate(40);
            return Ok(json!({"items":items,"total":total,"truncated":total>40}));
        }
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

// 仅检查本机配置，不探测供应商，不把端点、凭据或原始错误交给插件。
fn model_info(config: &tiangong_llm::ModelsConfig, reference: Option<&str>) -> Value {
    let reference = reference.map(str::trim).filter(|s| !s.is_empty());
    let mut info = json!({"reference":reference,"online_verified":false});
    let state = match config.resolve_chat(reference) {
        Ok((selected, _)) => {
            info["provider"] = json!(selected.key.provider);
            info["model"] = json!(selected.key.model);
            info["resolved_reference"] = json!(selected.reference);
            "configured"
        }
        Err(_) => {
            let entry = match reference {
                Some(name) => config.models.get(name),
                None => config.routing.get(&tiangong_llm::RoutingSlot::Chat),
            };
            match entry {
                None if reference.is_some() => "missing_reference",
                None => "missing_default",
                Some(m) if !config.providers.contains_key(&m.provider) => "missing_provider",
                Some(_) => "invalid_configuration",
            }
        }
    };
    info["state"] = json!(state);
    info
}

fn turn_info(
    message: &tiangong_types::Message,
    config: &tiangong_llm::ModelsConfig,
) -> Option<Value> {
    let status = message.turn_status()?;
    let history = &message.meta.turn_models;
    let mut row = json!({"at":message.created_at,"status":status,"executed_model":history.last()});
    if let Some(last) = history.last() {
        let resolved = model_info(config, last.reference.as_deref());
        row["binding_now"] = if resolved["state"] != "configured" {
            resolved["state"].clone()
        } else if resolved["provider"] != last.provider || resolved["model"] != last.model {
            json!("changed")
        } else {
            json!("configured")
        };
        if history.len() > 1 {
            row["model_changes"] = json!(&history[history.len().saturating_sub(8)..]);
        }
    }
    Some(row)
}

// 旧会话只有系统切换留痕。仅识别固定类别的单行模型标识，绝不回传通知正文。
fn turn_history(
    session: &tiangong_core::session::Session,
    config: &tiangong_llm::ModelsConfig,
    limit: usize,
) -> Value {
    let mut rows = Vec::new();
    let mut last_switch = None;
    for msg in &session.messages {
        if msg.role == tiangong_types::MessageRole::Notice
            && msg.meta.render.is_none()
            && let [tiangong_types::ContentBlock::Text { text }] = msg.content.as_slice()
            && let Some(name) = text.strip_prefix("[上下文管理] 已切换模型：")
        {
            last_switch = Some(name).filter(|s| {
                !s.is_empty()
                    && s.len() <= 128
                    && s.chars()
                        .all(|c| c.is_alphanumeric() || "._-/:".contains(c))
                    && !s.contains("://")
            });
        }
        if msg.turn_status().is_some() {
            rows.push((msg, last_switch));
        }
    }
    Value::Array(
        rows.into_iter()
            .rev()
            .take(limit)
            .filter_map(|(msg, hint)| {
                let mut info = turn_info(msg, config)?;
                if msg.meta.turn_models.is_empty()
                    && let Some(model) = hint
                {
                    info["last_switch_hint"] = json!(model);
                }
                Some(info)
            })
            .collect(),
    )
}

// 这是预检，不保证执行成功。桌面端仍在发送锁内检查远程归属及实际模型绑定。
fn continuation(
    manager: &CoreManager,
    session: &tiangong_core::session::Session,
    config: &tiangong_llm::ModelsConfig,
    busy: bool,
    owned: bool,
) -> Value {
    use tiangong_types::TurnStatus;
    let anchor = session
        .messages
        .iter()
        .rev()
        .find(|m| m.turn_status().is_some());
    let last = anchor.and_then(|m| m.turn_status());
    let previous = anchor.and_then(|m| m.meta.turn_models.last());
    let selected = model_info(config, session.model_ref.as_deref());
    let live = manager
        .registry()
        .get(&session.id)
        .map(|core| core.current_model());
    let blocked = if owned {
        Some("worker_owned")
    } else if busy {
        Some("busy")
    } else if selected["state"] != "configured" {
        Some("select_model")
    } else if previous
        .is_some_and(|m| selected["provider"] != m.provider || selected["model"] != m.model)
    {
        Some("confirm_model_change")
    } else if !session.cwd.is_empty() && !std::path::Path::new(&session.cwd).is_dir() {
        Some("check_workspace")
    } else if live.is_some_and(|m| {
        selected["provider"] != m.key.provider
            || selected["model"] != m.key.model
            || !config
                .resolve_chat(m.reference.as_deref())
                .is_ok_and(|(current, _)| current.key == m.key)
    }) {
        Some("check_live_model")
    } else {
        None
    };
    let resumable = matches!(last, Some(TurnStatus::Failed | TurnStatus::Cancelled));
    let next = blocked.unwrap_or(if resumable {
        "resume"
    } else if last == Some(TurnStatus::Processing) {
        "check_interrupted_turn"
    } else {
        "open_and_send"
    });
    json!({"last_status":last,"can_resume":resumable && blocked.is_none(),"next":next,"preflight_only":true})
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
        let config = tiangong_config::io::load_models_config_at(manager.storage_root());
        for w in works.iter().rev() {
            if action == "reports" && w.state.as_str() != "report_queued" {
                continue;
            }
            let cwd = w.cwd.as_deref().unwrap_or_default();
            if matches(&w.work_id, &w.task, cwd) {
                rows.push(json!({"work_id":w.work_id,"task":w.task.chars().take(96).collect::<String>(),"workspace":cwd,"state":w.state,"dispatched":w.dispatched_at,"read_only":true,"requested_model":w.model,"requested_config":w.model.as_deref().map(|name|model_info(&config,Some(name))),"continuation":{"can_resume":false,"next":"worker_read_only"}}));
            }
        }
        if action != "reports" {
            for s in sessions {
                let id = format!("session:{}", s.id);
                if !matches(&id, &s.title, &s.cwd) {
                    continue;
                }
                let busy =
                    manager.is_core_busy(&s.id) || tiangong_core::shared_runtime::is_running(&s.id);
                let mut row = json!({"work_id":id,"title":s.title.chars().take(96).collect::<String>(),"workspace":s.cwd,"updated":s.updated_at,"state":if busy {"running"} else {"idle"}});
                if exact {
                    let session = manager
                        .load_session(&s.id)
                        .map_err(|_| anyhow::anyhow!("会话状态暂不可读"))?;
                    let owned = works
                        .iter()
                        .any(|w| w.session_id == s.id && !w.state.is_terminal());
                    row["continuation"] = continuation(manager, &session, &config, busy, owned);
                    row["current_model"] = model_info(&config, session.model_ref.as_deref());
                    row["turns"] =
                        turn_history(&session, &config, if action == "status" { 1 } else { 20 });
                }
                if !exact {
                    row["model_ref"] = json!(s.model_ref);
                }
                rows.push(row);
            }
            rows.sort_by_key(|r| r["state"] != "running");
            if !exact {
                for row in rows
                    .iter_mut()
                    .take(40)
                    .filter(|r| r.get("model_ref").is_some())
                {
                    row["current_model"] = model_info(&config, row["model_ref"].as_str());
                    row.as_object_mut().unwrap().remove("model_ref");
                }
            }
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
    fn status_distinguishes_execution_selection_and_resume() {
        use tiangong_types::{Message, TurnStatus, message::TurnModel};
        let root = tempfile::tempdir().unwrap();
        let manager = CoreManager::new(CoreConfigProvider::new(CoreConfig::default()), root.path());
        let mut session = tiangong_core::session::Session::new_isolated("任务", root.path());
        session.bind_storage_root(root.path());
        session.model_ref = Some("alias".into());
        let id = format!("session:{}", session.id);
        let mut msg = Message::user_prepared(
            "u",
            vec![tiangong_types::ContentBlock::text("hidden-content")],
        );
        msg.set_turn_status(TurnStatus::Success);
        session.messages.push(msg);
        session.try_persist_to_disk().unwrap();
        let status = || query(&manager, "status", &id).unwrap()["items"][0].clone();
        session.messages.insert(
            0,
            tiangong_types::Message::notice("上下文管理", "已切换模型：first"),
        );
        session.try_persist_to_disk().unwrap();
        let old = status();
        assert_eq!(old["turns"][0]["last_switch_hint"], "first");
        assert_eq!(old["current_model"]["reference"], "alias");
        assert_eq!(old["current_model"]["state"], "missing_reference");
        assert!(old["turns"][0]["executed_model"].is_null());
        assert_eq!(old["continuation"]["next"], "select_model");
        let mut cfg = tiangong_llm::ModelsConfig::default();
        cfg.upsert_provider(
            "p",
            "https://example.invalid",
            "secret-test",
            tiangong_llm::ProviderProtocol::OpenAiChatCompletions,
            2000,
        );
        cfg.upsert_model("alias", "p", "first");
        cfg.set_route_by_name(tiangong_llm::RoutingSlot::Chat, "alias")
            .unwrap();
        let save = |cfg: &tiangong_llm::ModelsConfig| {
            std::fs::write(
                root.path().join("models.json"),
                serde_json::to_vec(cfg).unwrap(),
            )
            .unwrap()
        };
        save(&cfg);
        assert_eq!(status()["continuation"]["next"], "open_and_send");
        assert_eq!(model_info(&cfg, None)["model"], "first");
        assert_eq!(
            query(&manager, "list", "").unwrap()["items"][0]["current_model"]["reference"],
            "alias"
        );
        session.messages[1].meta.turn_models.push(TurnModel {
            provider: "p".into(),
            model: "first".into(),
            reference: Some("alias".into()),
        });
        for state in [TurnStatus::Failed, TurnStatus::Cancelled] {
            session.messages[1].set_turn_status(state);
            session.try_persist_to_disk().unwrap();
            let view = status();
            assert_eq!(view["continuation"]["can_resume"], true);
            assert_eq!(view["turns"][0]["binding_now"], "configured");
            assert_eq!(view["current_model"]["online_verified"], false);
            for private in ["hidden-content", "example.invalid", "secret-test"] {
                assert!(!view.to_string().contains(private));
            }
        }
        assert_eq!(
            continuation(&manager, &session, &cfg, true, false)["next"],
            "busy"
        );
        assert_eq!(
            continuation(&manager, &session, &cfg, false, true)["next"],
            "worker_owned"
        );
        cfg.upsert_model("alias", "p", "other");
        save(&cfg);
        let view = query(&manager, "timeline", &id).unwrap()["items"][0].clone();
        assert_eq!(view["turns"][0]["executed_model"]["model"], "first");
        assert_eq!(view["turns"][0]["binding_now"], "changed");
        assert!(view["turns"][0].get("last_switch_hint").is_none());
        assert_eq!(view["current_model"]["model"], "other");
        assert_eq!(view["continuation"]["next"], "confirm_model_change");
        assert_eq!(view["continuation"]["can_resume"], false);
        cfg.providers.clear();
        save(&cfg);
        assert_eq!(status()["current_model"]["state"], "missing_provider");
        cfg.models.clear();
        save(&cfg);
        assert_eq!(status()["turns"][0]["binding_now"], "missing_reference");
    }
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
        let (dispatch_tx, dispatch_rx) = std::sync::mpsc::channel();
        let dispatch: Arc<SessionDispatch> = Arc::new(move |request| {
            dispatch_tx
                .send((request.session_id, request.model))
                .unwrap();
            Ok(json!({"accepted":true,"terminal":false}))
        });
        register_dispatch(&dispatch).unwrap();
        register_control(&control).unwrap();
        assert!(!peer.offers_core_manager(&id));
        let task = json!({"task":"追加工作","session_id":"session:task"});
        assert!(
            peer.manager_call(&id, "manager.dispatch_work", task.clone())
                .is_err()
        );
        let query = json!({"action":"list","work_id":""});
        assert!(
            peer.manager_call(&id, "manager.work", query.clone())
                .is_err()
        );
        assert!(
            peer.manager_call(&id, "manager.control", cancel.clone())
                .is_err()
        );
        let default_dir = json!({"action":"default_workspace","work_id":""});
        let current = Arc::new(std::sync::Mutex::new(String::from("/example/first")));
        let source = current.clone();
        let read: Arc<DefaultWorkspace> = Arc::new(move || Ok(source.lock().unwrap().clone()));
        register_default_workspace(&read).unwrap();
        assert!(
            peer.manager_call(&id, "manager.work", default_dir.clone())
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
        for path in ["/example/first", "/example/second"] {
            *current.lock().unwrap() = path.into();
            assert_eq!(
                peer.manager_call(&id, "manager.work", default_dir.clone())
                    .unwrap(),
                json!({"default_workspace":path})
            );
        }
        assert!(dispatch_rx.try_recv().is_err());
        assert!(
            peer.manager_call(
                &id,
                "manager.work",
                json!({"action":"default_workspace","work_id":"/other"})
            )
            .is_err()
        );
        current.lock().unwrap().clear();
        assert!(
            peer.manager_call(&id, "manager.work", default_dir.clone())
                .is_err()
        );
        *current.lock().unwrap() = "/example/third".into();
        assert!(
            peer.manager_call(
                &id,
                "manager.work",
                json!({"action":"models","work_id":"x".repeat(1025)})
            )
            .is_err()
        );
        assert!(
            peer.manager_call(&id, "manager.work", json!({"action":"models","work_id":""}))
                .unwrap()["items"]
                .is_array()
        );
        for invalid in [
            json!({"task":" "}),
            json!({"task":"x","session_id":null}),
            json!({"task":"x","model":null}),
            json!({"task":"x","parallel":false}),
            json!({"task":"x","task_id":"y"}),
            json!({"task":"x","after_work_id":"y"}),
            json!({"task":"x","session_id":"session:missing"}),
            json!({"task":"x","cwd":"/"}),
            json!({"task":"x","model":" "}),
        ] {
            assert!(
                peer.manager_call(&id, "manager.dispatch_work", invalid)
                    .is_err()
            );
        }
        assert!(dispatch_rx.try_recv().is_err());
        peer.manager_call(&id, "manager.dispatch_work", task)
            .unwrap();
        assert_eq!(dispatch_rx.try_recv().unwrap(), (Some("task".into()), None));
        peer.manager_call(
            &id,
            "manager.dispatch_work",
            json!({"task":"新任务","model":"model-b"}),
        )
        .unwrap();
        assert_eq!(
            dispatch_rx.try_recv().unwrap(),
            (None, Some("model-b".into()))
        );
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
        assert!(peer.manager_call(&id, "manager.work", default_dir).is_err());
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
