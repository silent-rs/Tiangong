//! 给调用方自行持有的 Core 按需装载的进程内插件，不是外部插件的 Bridge API。
//!
//! Core 对模型暴露 `core_manager__{工具名}`，转发前还原短名。工具只表达请求，
//! 不持有管理器、审批权或执行凭据。未装载时普通会话不增加这些工具。
use std::{
    future::Future,
    path::Path,
    pin::Pin,
    sync::{Arc, LazyLock},
};

use serde_json::json;
use tiangong_core::{
    core::Plugin,
    session::Session,
    tools::{
        extension::{PromptSectionProvider, ToolOverrideHandler, ToolSpecProvider},
        result::ToolResult,
    },
};
use tiangong_llm::tool::{ToolCall, ToolSpec};

/// 请求只在提交时借用参数。task 和 task_fingerprint 保留原文，以便按原任务审核。
#[derive(Debug, PartialEq, Eq)]
pub enum WorkerCommand<'a> {
    Dispatch {
        task: &'a str,
        model: Option<&'a str>,
        cwd: Option<&'a str>,
        session: Option<&'a str>,
        after: Option<&'a str>,
        parallel: bool,
    },
    Control {
        work: &'a str,
        action: &'a str,
    },
    Query {
        action: &'a str,
        work: &'a str,
    },
    RequestWorkspace {
        path: &'a str,
        task: &'a str,
    },
}

/// 可信装配方按调用方作用域绑定端口，不能从工具参数推导插件身份或授予权限。
/// 端口负责校验目标归属、工作区审批、投递及回报；同步提交不应阻塞等待 Worker 完成。
/// 返回 None 表示未受理，不代表派工成功。
pub trait WorkerPort: Send + Sync + 'static {
    /// 本地同步端口保留原接口；IPC 端口实现 submit_async。
    fn submit(&self, _command: WorkerCommand<'_>) -> Option<ToolResult> {
        None
    }

    /// Future 自持参数，不能借用会话或持有其锁等待 IPC。
    fn submit_async(&self, command: WorkerCommand<'_>) -> WorkerFuture {
        Box::pin(std::future::ready(self.submit(command)))
    }

    /// 受限端口只发布已接通的工具；真正授权由宿主逐次检查。
    fn supports(&self, _tool: &str) -> bool {
        true
    }
}

pub type WorkerFuture = Pin<Box<dyn Future<Output = Option<ToolResult>> + Send>>;

pub struct CoreManagerPlugin(Arc<dyn WorkerPort>);

impl CoreManagerPlugin {
    pub fn new(port: Arc<dyn WorkerPort>) -> Self {
        Self(port)
    }
}

impl Plugin for CoreManagerPlugin {
    fn id(&self) -> &str {
        "core_manager"
    }
}
impl PromptSectionProvider for CoreManagerPlugin {}

// Core 在校验模型输出时使用 ToolSpec；直接调用 handle 的进程内调用方也遵守同一份声明。
// 仅缓存固定的 schema 和验证器，不捕获端口、会话或请求参数。
static TOOLS: LazyLock<Vec<(ToolSpec, jsonschema::Validator)>> = LazyLock::new(|| {
    let text =
        |description: &str| json!({"type":"string", "pattern":r"\S", "description":description});
    [
        ToolSpec {
            name: "dispatch_work".into(),
            description: "申请派工。省略 session_id 时请求新会话；指定可用会话时请求复用或引导。以执行端返回的排队、待审或投递状态为准。".into(),
            input_schema: json!({
                "type":"object", "additionalProperties":false,
                "properties":{
                    "task": text("本次任务原文或补充指令"),
                    "session_id": text("目标 Worker 会话 ID，不能是调用方自身"),
                    "model": text("模型引用，省略时由执行端选择"),
                    "cwd": text("请求的工作目录，由执行端解析并检查授权"),
                    "after_work_id": text("等待其结束的前置工作 ID"),
                    "parallel": {"type":"boolean", "description":"仅请求并行，不授予写入锁豁免或目录权限"}
                },
                "required":["task"]
            }),
        },
        ToolSpec {
            name: "control".into(),
            description: "请求取消、暂停或恢复已有工作，不要用重新派工代替控制。".into(),
            input_schema: json!({
                "type":"object", "additionalProperties":false,
                "properties":{
                    "work_id": text("目标工作 ID"),
                    "action": {"type":"string", "enum":["cancel", "pause", "resume"]}
                },
                "required":["work_id", "action"]
            }),
        },
        ToolSpec {
            name: "work".into(),
            description: "查询调用方可见的工作。默认 list；status 和 timeline 需提供 work_id；reports 请求收取回报。".into(),
            input_schema: json!({
                "type":"object", "additionalProperties":false,
                "properties":{
                    "action": {"type":"string", "enum":["list", "status", "timeline", "reports"]},
                    "work_id": text("status 或 timeline 的目标工作 ID")
                }
            }),
        },
        ToolSpec {
            name: "request_workspace_approval".into(),
            description: "预先申请工作区授权，不能代替用户批准。派工已触发审核时等待原请求处理，不重复派工。".into(),
            input_schema: json!({
                "type":"object", "additionalProperties":false,
                "properties":{
                    "path": text("工作区绝对路径"),
                    "task_fingerprint": text("必须与派工的 task 原文完全一致")
                },
                "required":["path", "task_fingerprint"]
            }),
        },
    ].into_iter().map(|spec| {
        let validator = jsonschema::validator_for(&spec.input_schema).expect("内置 Worker 工具声明应有效");
        (spec, validator)
    }).collect()
});

impl ToolSpecProvider for CoreManagerPlugin {
    fn tool_specs(&self) -> Vec<ToolSpec> {
        TOOLS
            .iter()
            .filter(|(spec, _)| self.0.supports(&spec.name))
            .map(|(spec, _)| spec.clone())
            .collect()
    }
}

fn failure(kind: &str, message: &str) -> ToolResult {
    ToolResult {
        ok: false,
        summary: message.into(),
        stdout: String::new(),
        stderr: message.into(),
        exit_code: 1,
        error_kind: Some(kind.into()),
        retryable: Some(false),
        execution: None,
    }
}

impl WorkerCommand<'_> {
    fn parse<'a>(
        call: &'a ToolCall,
        caller: &str,
    ) -> Result<Option<WorkerCommand<'a>>, &'static str> {
        let Some((_, validator)) = TOOLS.iter().find(|(spec, _)| spec.name == call.name) else {
            return Ok(None);
        };
        if !validator.is_valid(&call.arguments) {
            return Err("Worker 参数不符合工具声明，请检查必填项、类型和允许的字段");
        }
        let arg = |key: &str| call.arguments.get(key).and_then(|value| value.as_str());
        let required = |key: &str| arg(key).ok_or("缺少必填的 Worker 参数");
        Ok(Some(match call.name.as_str() {
            "dispatch_work" => {
                let session = arg("session_id").map(str::trim);
                if session == Some(caller.trim()) {
                    return Err("不能将调用方自身作为 Worker");
                }
                WorkerCommand::Dispatch {
                    task: required("task")?,
                    model: arg("model"),
                    cwd: arg("cwd"),
                    session,
                    after: arg("after_work_id"),
                    parallel: call.arguments["parallel"].as_bool().unwrap_or(false),
                }
            }
            "control" => WorkerCommand::Control {
                work: required("work_id")?,
                action: required("action")?,
            },
            "work" => {
                let action = arg("action").unwrap_or("list");
                let work = arg("work_id");
                if matches!(action, "status" | "timeline") && work.is_none() {
                    return Err("查询状态或时间线必须提供 work_id");
                }
                WorkerCommand::Query {
                    action,
                    work: work.unwrap_or_default(),
                }
            }
            "request_workspace_approval" => {
                let path = required("path")?;
                if !Path::new(path).is_absolute() {
                    return Err("审批路径必须是绝对路径");
                }
                WorkerCommand::RequestWorkspace {
                    path,
                    task: required("task_fingerprint")?,
                }
            }
            _ => return Ok(None),
        }))
    }
}

impl ToolOverrideHandler for CoreManagerPlugin {
    fn handle(
        &self,
        call: &ToolCall,
        session: &mut Session,
        _: &str,
    ) -> Pin<Box<dyn Future<Output = Option<ToolResult>> + Send>> {
        if !self.0.supports(&call.name) {
            return Box::pin(std::future::ready(None));
        }
        match WorkerCommand::parse(call, &session.id) {
            Ok(None) => Box::pin(std::future::ready(None)),
            Err(message) => Box::pin(std::future::ready(Some(failure("argument_error", message)))),
            Ok(Some(command)) => {
                let submitted = self.0.submit_async(command);
                Box::pin(async move {
                    Some(submitted.await.unwrap_or_else(|| {
                        failure("environment_missing", "Worker 执行端未受理请求")
                    }))
                })
            }
        }
    }
}
