//! 宿主显式提供的工具。注册表只管身份、权限、连接和请求生命周期，不认识具体工具。
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};
use tiangong_llm::tool::ToolSpec;

/// 只查询已验签、已启用的工具快照；不在每次列目录时重复读取磁盘或验签。
pub fn official_tool_available(plugin: &str, name: &str) -> bool {
    super::loaded_plugins().lock().is_ok_and(|loaded| {
        loaded.get(plugin).is_some_and(|p| {
            p.enabled
                && p.load_error.is_none()
                && p.signed_release
                    .as_ref()
                    .is_some_and(|release| release.publisher == crate::OFFICIAL_PUBLISHER)
                && p.manifest
                    .tools
                    .iter()
                    .flatten()
                    .any(|tool| tool.name == name)
        })
    })
}

pub struct Tool {
    pub spec: ToolSpec,
    pub permission: &'static str,
}
/// 仅宿主可安装。调用方提供的是参数，不是会话身份、工作目录或授权决定。
pub trait ToolProvider: Send + Sync + 'static {
    fn tools(&self) -> Vec<Tool>;
    fn invoke(&self, caller: &Caller, name: &str, arguments: Value) -> Result<Value, &'static str>;
}
static PROVIDER: OnceLock<Arc<dyn ToolProvider>> = OnceLock::new();
pub fn install(provider: Arc<dyn ToolProvider>) -> Result<()> {
    PROVIDER
        .set(provider)
        .map_err(|_| anyhow::anyhow!("工具服务已安装"))
}

#[derive(Clone, PartialEq, Eq)]
struct Identity {
    id: String,
    version: String,
    generation: u64,
    permissions: Vec<String>,
}
fn identity(id: &str, permission: &str) -> Result<Identity> {
    let table = super::loaded_plugins()
        .lock()
        .map_err(|_| anyhow::anyhow!("注册表不可用"))?;
    let plugin = table
        .get(id)
        .filter(|p| p.enabled && p.load_error.is_none())
        .context("插件未启用")?;
    ensure!(
        plugin.manifest.has_permission(permission),
        "缺少 {permission} 权限"
    );
    Ok(Identity {
        id: id.into(),
        version: plugin.manifest.version.clone(),
        generation: plugin.generation,
        permissions: plugin.manifest.permissions.clone(),
    })
}
const TTL: Duration = Duration::from_secs(120);
const IDLE: Duration = Duration::from_secs(15);
const LIMIT: usize = 128 * 1024;
struct Job {
    who: Identity,
    source: String,
    id: String,
    started: Instant,
    last: Mutex<Instant>,
    answer: Mutex<Option<Value>>,
}
impl Job {
    fn valid(&self) -> bool {
        self.started.elapsed() < TTL && self.last.lock().unwrap().elapsed() < IDLE
    }
}
// 每插件至多一个在途请求；防止并发原生弹窗。已取消的阻塞回调退出前不能再次启动。
#[derive(Default)]
struct State {
    jobs: HashMap<String, Arc<Job>>,
    workers: std::collections::HashSet<String>,
}
static STATE: LazyLock<Mutex<State>> = LazyLock::new(Default::default);
pub fn revoke(plugin: &str) {
    STATE.lock().unwrap().jobs.remove(plugin);
}
pub(super) fn disconnect(plugin: &str, source: &str) {
    let mut state = STATE.lock().unwrap();
    if state.jobs.get(plugin).is_some_and(|j| j.source == source) {
        state.jobs.remove(plugin);
    }
}

pub struct Caller {
    who: Identity,
    job: Weak<Job>,
}
impl Caller {
    pub fn id(&self) -> &str {
        &self.who.id
    }
    pub fn version(&self) -> &str {
        &self.who.version
    }
    /// 原生批准后、实际访问数据前重新校验。取消不会替用户点击授权对话框。
    pub fn active(&self) -> bool {
        self.job.upgrade().is_some_and(|job| {
            job.valid()
                && identity(self.id(), "tool.invoke").is_ok_and(|who| who == self.who)
                && STATE
                    .lock()
                    .unwrap()
                    .jobs
                    .get(self.id())
                    .is_some_and(|current| Arc::ptr_eq(current, &job))
        })
    }
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    id: String,
    name: String,
    arguments: Value,
}

pub(crate) fn call(plugin: &str, source: &str, method: &str, payload: Value) -> Result<Value> {
    let permission = match method {
        "tool.list" => "tool.list",
        "tool.invoke" | "tool.next" | "tool.cancel" => "tool.invoke",
        _ => bail!("不支持的工具方法"),
    };
    let who = identity(plugin, permission)?;
    let provider = PROVIDER.get().context("宿主未开放工具服务")?;
    let allowed = |tool: &Tool| who.permissions.iter().any(|p| p == tool.permission);
    if method == "tool.list" {
        let specs: Vec<_> = provider
            .tools()
            .into_iter()
            .filter(allowed)
            .map(|t| t.spec)
            .collect();
        return Ok(json!(specs));
    }
    ensure!(payload.to_string().len() <= 16 * 1024, "工具参数过大");
    let id = payload["id"]
        .as_str()
        .filter(|s| {
            (1..=96).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
        .context("工具请求编号无效")?;
    if method != "tool.invoke" {
        let mut state = STATE.lock().unwrap();
        let job = state
            .jobs
            .get(plugin)
            .filter(|job| job.who == who && job.source == source && job.id == id)
            .cloned()
            .context("工具请求不存在")?;
        if method == "tool.cancel" || !job.valid() {
            state.jobs.remove(plugin);
            ensure!(method == "tool.cancel", "工具请求已过期");
            return Ok(json!({"cancelled":true}));
        }
        *job.last.lock().unwrap() = Instant::now();
        let answer = job.answer.lock().unwrap().take();
        if let Some(answer) = answer {
            state.jobs.remove(plugin);
            return Ok(answer);
        }
        return Ok(json!({"done":false}));
    }
    let request: Request =
        serde_json::from_value(payload).map_err(|_| anyhow::anyhow!("工具请求格式错误"))?;
    ensure!(
        request.arguments.is_object()
            && provider
                .tools()
                .iter()
                .any(|t| allowed(t) && t.spec.name == request.name),
        "工具未开放或缺少权限"
    );
    let job = Arc::new(Job {
        who: who.clone(),
        source: source.into(),
        id: request.id,
        started: Instant::now(),
        last: Mutex::new(Instant::now()),
        answer: Mutex::new(None),
    });
    let caller = Caller {
        who,
        job: Arc::downgrade(&job),
    };
    {
        let mut state = STATE.lock().unwrap();
        state.jobs.retain(|_, job| job.valid());
        ensure!(
            state.workers.len() < 8
                && !state.jobs.contains_key(plugin)
                && state.workers.insert(plugin.into()),
            "工具服务正忙"
        );
        state.jobs.insert(plugin.into(), job.clone());
    }
    // 确认与只读 IO 不占用 stdio 收发线程，轮询和取消仍然可用。
    let spawn = std::thread::Builder::new()
        .name("plugin-tool".into())
        .spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                if !caller.active() {
                    return Err("授权已撤销");
                }
                provider.invoke(&caller, &request.name, request.arguments)
            }))
            .unwrap_or(Err("宿主工具异常"));
            let response = match result {
                Ok(v) if v.to_string().len() <= LIMIT => json!({"done":true,"result":v}),
                Ok(_) => json!({"done":true,"error":"结果过大，请缩小范围"}),
                Err(error) => json!({"done":true,"error":error}),
            };
            let mut state = STATE.lock().unwrap();
            state.workers.remove(caller.id());
            if job.valid()
                && state
                    .jobs
                    .get(caller.id())
                    .is_some_and(|j| Arc::ptr_eq(j, &job))
            {
                *job.answer.lock().unwrap() = Some(response);
            }
        });
    if spawn.is_err() {
        let mut state = STATE.lock().unwrap();
        state.jobs.remove(plugin);
        state.workers.remove(plugin);
        bail!("工具服务不可用");
    }
    Ok(json!({"accepted":true}))
}

#[cfg(test)]
mod tests {
    use super::super::{LoadedPlugin, loaded_plugins};
    use super::*;
    struct Fixture;
    impl ToolProvider for Fixture {
        fn tools(&self) -> Vec<Tool> {
            vec![Tool {
                permission: "workspace.read",
                spec: ToolSpec {
                    name: "inspect".into(),
                    description: "fixture".into(),
                    input_schema: json!({"type":"object"}),
                },
            }]
        }
        fn invoke(&self, caller: &Caller, _: &str, args: Value) -> Result<Value, &'static str> {
            if args["slow"] == true {
                while caller.active() {
                    std::thread::sleep(Duration::from_millis(5));
                }
                return Err("cancelled");
            }
            Ok(json!({"caller":caller.id()}))
        }
    }
    #[test]
    fn identity_permissions_poll_cancel_and_revoke() {
        let id = format!("tools-{}", scru128::new());
        let root = tempfile::tempdir().unwrap();
        let manifest = serde_json::from_value(
            json!({"schema_version":2,"id":id,"version":"1.0.0","permissions":["tool.list"]}),
        )
        .unwrap();
        loaded_plugins().lock().unwrap().insert(
            id.clone(),
            LoadedPlugin {
                directory: root.path().join("plugins").join(&id),
                manifest,
                signed_release: None,
                generation: 1,
                plugin_instances: vec![],
                sidecar: None,
                verified_sidecar: None,
                prompt_sections: None,
                dynamic_tool_specs: None,
                load_error: None,
                runtime_error: None,
                enabled: true,
            },
        );
        install(Arc::new(Fixture)).unwrap();
        let request = |slow: bool| json!({"id":"a","name":"inspect","arguments":{"slow":slow}});
        let poll = || call(&id, "one", "tool.next", json!({"id":"a"}));
        let invoke = |slow| call(&id, "one", "tool.invoke", request(slow));
        assert_eq!(call(&id, "one", "tool.list", json!({})).unwrap(), json!([]));
        assert!(invoke(false).is_err());
        let allow = |permission: &str| {
            loaded_plugins()
                .lock()
                .unwrap()
                .get_mut(&id)
                .unwrap()
                .manifest
                .permissions
                .push(permission.into())
        };
        allow("tool.invoke");
        assert!(invoke(false).is_err());
        allow("workspace.read");
        assert_eq!(
            call(&id, "one", "tool.list", json!({})).unwrap()[0]["name"],
            "inspect"
        );
        assert!(
            call(
                &id,
                "one",
                "tool.invoke",
                json!({"name":"inspect","id":"a","arguments":{},"plugin":"other"})
            )
            .is_err()
        );
        assert!(
            call(
                &id,
                "one",
                "tool.invoke",
                json!({"name":"other","id":"a","arguments":{}})
            )
            .is_err()
        );
        assert!(
            crate::bridge_call(&id, "tool.list", "{}")
                .unwrap()
                .contains("inspect")
        );
        let events = super::super::RegistrySidecarEvents {
            manager_generation: Default::default(),
            directory: root.path().join("plugins").join(&id),
            version: "1.0.0".into(),
            permissions: vec![
                "tool.list".into(),
                "tool.invoke".into(),
                "workspace.read".into(),
            ],
        };
        use crate::sidecar::SidecarEvents;
        events
            .host_call(&id, "one", "tool.invoke", request(false))
            .unwrap();
        assert!(crate::bridge_call(&id, "tool.next", r#"{"id":"a"}"#).is_err());
        assert!(call(&id, "two", "tool.next", json!({"id":"a"})).is_err());
        assert!(call(&id, "two", "tool.cancel", json!({"id":"a"})).is_err());
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            assert!(Instant::now() < deadline);
            let v = poll().unwrap();
            if v["done"] == true {
                assert_eq!(v["result"]["caller"], id);
                break;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(poll().is_err());
        for action in ["cancel", "disconnect", "revoke", "generation"] {
            invoke(true).unwrap();
            assert!(invoke(false).is_err());
            match action {
                "cancel" => {
                    call(&id, "one", "tool.cancel", json!({"id":"a"})).unwrap();
                }
                "disconnect" => disconnect(&id, "one"),
                "generation" => {
                    loaded_plugins()
                        .lock()
                        .unwrap()
                        .get_mut(&id)
                        .unwrap()
                        .generation += 1
                }
                _ => revoke(&id),
            }
            assert!(poll().is_err());
            while STATE.lock().unwrap().workers.contains(&id) {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        revoke(&id);
        loaded_plugins().lock().unwrap().remove(&id);
    }
}
