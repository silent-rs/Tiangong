//! WASM 插件运行时与配套 sidecar 共用的通用协议。
//!
//! 这里只定义传输、请求信封和运行状态，不包含任何具体插件的业务类型。

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

/// 通用 sidecar 协议版本。
pub const PROTOCOL_VERSION: &str = "0.1.0";
/// 由运行时发起的健康检查操作。
pub const HANDSHAKE_OPERATION: &str = "runtime.handshake";

/// 插件实例资源的后台挂载等待上限：资源方预留实例编号并请求宿主建立
/// 标签后，等待前端页面挂载（附着）的最长时间，超时即按无头继续执行。
/// 终端、浏览器等所有声明 `instance_resources` 的插件共用。
pub const FRONTEND_ATTACH_WAIT_MS: u64 = 1_000;

/// 实例生命周期：宿主在标签移除后发给资源方的关闭通知操作名。
pub const INSTANCE_CLOSED_OPERATION: &str = "instanceClosed";

/// 实例生命周期：宿主查询资源方当前持有实例的操作名。
pub const LIST_INSTANCES_OPERATION: &str = "listInstances";

/// 检测到工具恢复时通知当前活动 Agent，不修改工具声明。
pub const TOOLS_RECOVERED_CHANNEL: &str = "runtime.tools_recovered";

/// 动态 prompt 段落的固定操作名：清单 prompt 声明 `{"type":"sidecar"}` 条目且 sidecar
/// 握手声明 `prompt` 能力后，宿主在**插件装载时**经此操作读取段落（响应为
/// 非空字符串数组 JSON，数组本身可为空）并组装进注册表记录——声明聚合
/// 只做快照读取，不做 I/O。清单静态 `prompt` 段落非空时不探测本操作。
pub const PROMPT_SECTIONS_OPERATION: &str = "prompt_sections";

/// 握手能力：sidecar 声明自己提供 [`PROMPT_SECTIONS_OPERATION`]。
pub const PROMPT_CAPABILITY: &str = "prompt";

/// sidecar → 宿主的动态 prompt 变更通知通道：段落内容变化（如 skill 装卸）
/// 时推送，宿主重取段落并更新注册表——内容变化经能力指纹触发上下文交接
/// （压缩 message），与插件升级/启停走同一条链路。
pub const PROMPT_UPDATED_CHANNEL: &str = "runtime.prompt_updated";

/// 动态工具声明的固定操作名：sidecar 握手声明 `tool:*` 通配（承接任意
/// 工具名、名单运行时确定）时，宿主在**插件装载时**经此操作读取工具规格
/// 快照。响应为工具规格数组 JSON（对象字段 `name` / `description` /
/// `input_schema` / 可选 `timeout_ms` / 可选 `non_idempotent`，与清单静态
/// `tools` 条目同构），数组本身可为空。工具执行按 `tool:<name>` /
/// `tool:*` 能力路由，操作名即工具名。
pub const TOOL_SPECS_OPERATION: &str = "tool_specs";

/// sidecar → 宿主的动态工具声明变更通知通道：工具列表增删（如 MCP
/// server 配置变化）时推送，宿主重取快照并更新注册表与存活适配器——
/// 下一轮工具装配自动生效（core 每轮经 `tool_specs()` 读取）。
pub const TOOLS_UPDATED_CHANNEL: &str = "runtime.tools_updated";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ToolsRecovered {
    pub tools: Vec<String>,
}

/// 随工具请求透传的宿主权威调用上下文。
///
/// 字段均由宿主调用边界产生。sidecar 不应从页面状态或工具参数推断会话
/// 归属。该字段是可选扩展，旧 sidecar 会忽略，新 Runtime 也接受缺失。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RequestInvocationContext {
    pub session_id: String,
    pub invocation_id: String,
    #[serde(default)]
    pub workspace: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub actor_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub deadline_ms: Option<u64>,
}

/// 运行时发送给 sidecar 的请求信封。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Request {
    pub protocol_version: String,
    pub request_id: String,
    pub operation: String,
    pub payload: serde_json::Value,
}

impl Request {
    pub fn new(operation: impl Into<String>, payload: serde_json::Value) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION.to_string(),
            request_id: next_request_id(),
            operation: operation.into(),
            payload,
        }
    }
}

/// sidecar 返回给运行时的响应信封。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Response {
    pub protocol_version: String,
    pub request_id: String,
    pub success: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_code: Option<ErrorCode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default)]
    pub retryable: bool,
}

impl Response {
    pub fn success(request_id: impl Into<String>, payload: serde_json::Value) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION.to_string(),
            request_id: request_id.into(),
            success: true,
            payload: Some(payload),
            error_code: None,
            error_message: None,
            retryable: false,
        }
    }

    pub fn error(
        request_id: impl Into<String>,
        code: ErrorCode,
        message: impl Into<String>,
        retryable: bool,
    ) -> Self {
        Self {
            protocol_version: PROTOCOL_VERSION.to_string(),
            request_id: request_id.into(),
            success: false,
            payload: None,
            error_code: Some(code),
            error_message: Some(message.into()),
            retryable,
        }
    }
}

/// 与具体插件无关的通用错误码。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    Unavailable,
    Timeout,
    PayloadTooLarge,
    ProtocolMismatch,
    PermissionDenied,
    BadRequest,
    ServiceDisabled,
    ServiceError,
    Cancelled,
}

/// 通用握手响应。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HandshakeResponse {
    pub plugin_id: String,
    pub plugin_version: String,
    pub sidecar_version: String,
    pub protocol_version: String,
    /// 旧 sidecar 的诊断字段。Runtime 不再用它判断插件内部业务兼容性。
    #[serde(default)]
    pub business_protocol: u32,
    #[serde(default)]
    pub capabilities: Vec<String>,
    pub instance_id: String,
    pub status: ServiceStatus,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ServiceStatus {
    Ready,
    Initializing,
    Degraded,
}

/// Endpoint 发现信息，由 sidecar 写入本地文件。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpcEndpoint {
    pub service: String,
    pub host: String,
    pub port: u16,
    pub pid: u32,
    pub token: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpcRequest {
    pub request_id: String,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpcResponse {
    pub request_id: String,
    pub payload: serde_json::Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IpcAuth {
    pub token: String,
}

/// 宿主委托子进程的输出流类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SubprocessStream {
    Stdout,
    Stderr,
}

/// 宿主委托子进程启动请求（sidecar → host）。
///
/// sidecar 只提供候选可执行文件绝对路径与运行参数；目标是否允许在独立
/// 沙箱路径启动、授予哪些系统能力完全由宿主权威策略与签名校验决定。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostSubprocessSpawn {
    pub spawn_id: String,
    pub program: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
}

/// 宿主委托子进程启动应答状态（host → sidecar）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum HostSubprocessSpawnStatus {
    /// 目标已通过宿主校验并在独立沙箱内启动，后续经同 `spawn_id` 帧收发 I/O。
    Spawned,
    /// 未命中宿主授权策略或签名/参数校验未通过：sidecar 应沿用默认沙箱路径。
    Rejected { reason: String },
    /// 目标已通过授权校验，但独立沙箱启动失败（fail-closed，不得静默降级）。
    Error { message: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum IpcFrame {
    Auth(IpcAuth),
    Request(IpcRequest),
    /// 请求级取消控制帧；不占用普通请求并发配额。
    Cancel {
        request_id: String,
    },
    Progress {
        request_id: String,
        message: String,
    },
    /// sidecar 主动推送的通知（与请求无关的全局事件流，如 PTY 输出）。
    Notification {
        channel: String,
        payload: String,
    },
    Response(IpcResponse),
    Error {
        message: String,
    },
    /// sidecar 请求宿主在独立沙箱路径启动经校验的外部子进程。
    HostSubprocessSpawn(HostSubprocessSpawn),
    /// 宿主对委托子进程启动请求的应答。
    HostSubprocessSpawned {
        spawn_id: String,
        status: HostSubprocessSpawnStatus,
    },
    /// sidecar 向宿主委托子进程 stdin 写入原始字节（Base64 编码）。
    HostSubprocessInput {
        spawn_id: String,
        data: String,
    },
    /// sidecar 关闭宿主委托子进程的 stdin。
    HostSubprocessCloseInput {
        spawn_id: String,
    },
    /// sidecar 请求宿主终止委托子进程树。
    HostSubprocessKill {
        spawn_id: String,
    },
    /// 宿主转发委托子进程的 stdout/stderr 原始字节（Base64 编码）。
    HostSubprocessOutput {
        spawn_id: String,
        stream: SubprocessStream,
        data: String,
    },
    /// 宿主通知委托子进程已退出（stdout/stderr 帧已全部发送完毕）。
    HostSubprocessExited {
        spawn_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
    },
}

fn next_request_id() -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or_default();
    format!("request-{millis}-{}-{sequence}", std::process::id())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_response_roundtrip() {
        let request = Request::new("example.read", serde_json::json!({"id": "1"}));
        let encoded = serde_json::to_vec(&request).unwrap();
        let decoded: Request = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(decoded.operation, "example.read");

        let response = Response::success(&request.request_id, serde_json::json!({"ok": true}));
        let encoded = serde_json::to_vec(&response).unwrap();
        let decoded: Response = serde_json::from_slice(&encoded).unwrap();
        assert!(decoded.success);
        assert_eq!(decoded.request_id, request.request_id);
    }

    #[test]
    fn invocation_context_is_optional_transport_metadata() {
        let context = RequestInvocationContext {
            session_id: "session-a".into(),
            invocation_id: "call-a".into(),
            workspace: "/tmp/workspace".into(),
            actor_id: "agent-a".into(),
            deadline_ms: Some(123),
        };
        let value = serde_json::to_value(&context).expect("序列化上下文");
        assert_eq!(value["session_id"], "session-a");
        assert_eq!(value["actor_id"], "agent-a");
        assert_eq!(value["deadline_ms"], 123);

        let request = Request::new("demo", serde_json::json!({}));
        let value = serde_json::to_value(request).expect("序列化旧请求");
        assert!(value.get("context").is_none(), "业务 Request 结构保持不变");
    }
}
