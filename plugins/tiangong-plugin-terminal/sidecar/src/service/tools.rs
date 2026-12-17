//! Agent 工具入口（宿主直连；每会话唯一调度者在本进程内）。
//!
//! 工具编排（选终端、新建、开标签、执行、收结果）全部在 sidecar 内完成：
//! 会话归属与权威工作目录来自请求帧携带的宿主上下文（Session.cwd 真相源），
//! 不接受插件页面上下文；terminal_id 归属 scope 校验在操作内完成。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use anyhow::Result;
use serde::{Deserialize, Serialize};
use tiangong_plugin_sidecar::protocol::RequestInvocationContext;

use super::advice;
use super::jobs::{BackgroundJob, session_processes};
use super::types::{
    AcquireRequest, CloseRequest, ExecRequest, SendRequest, SessionIdRequest, SpawnRequest,
    default_cols, default_rows,
};
use super::{ActiveTool, PtySession, SessionPhase, ShellNotReady, TerminalService};

/// 工具调用的宿主权威会话上下文（请求帧 context，缺省拒绝执行）。
pub(super) struct ToolScope {
    pub(super) session_id: String,
    pub(super) workspace: String,
    pub(super) request_id: String,
}

/// 活动工具登记。正常执行结束时由 `complete` 清除；dispatch future 先被
/// 丢弃时有意保留映射，随后到达的 `cancel()` 仍能定位并中断 PTY。
pub(super) struct ActiveToolRegistration {
    pub(super) active_tools: Arc<Mutex<HashMap<String, ActiveTool>>>,
    pub(super) request_id: String,
}

impl ActiveToolRegistration {
    fn complete(self) {
        if let Ok(mut active) = self.active_tools.lock() {
            active.remove(&self.request_id);
        }
    }
}

pub(super) fn tool_scope(
    request_id: &str,
    context: Option<&RequestInvocationContext>,
) -> Result<ToolScope> {
    let context = context.ok_or_else(|| {
        anyhow::anyhow!("终端工具调用缺少宿主会话上下文（session_id 与工作目录由宿主注入）")
    })?;
    Ok(ToolScope {
        session_id: context.session_id.clone(),
        workspace: context.workspace.clone(),
        request_id: request_id.to_string(),
    })
}

/// 工具结果（对齐宿主 ToolOutcome 形状）。
#[derive(Debug, Serialize)]
pub(super) struct ToolOutcome {
    pub(super) ok: bool,
    summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) stdout: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) stderr: Option<String>,
    pub(super) exit_code: i32,
}

impl ToolOutcome {
    pub(super) fn ok(summary: String) -> Self {
        Self {
            ok: true,
            summary,
            stdout: None,
            stderr: None,
            exit_code: 0,
        }
    }

    fn fail(summary: String) -> Self {
        Self {
            ok: false,
            summary,
            stdout: None,
            stderr: None,
            exit_code: 1,
        }
    }
}

/// 控制键的可读名（延续声明的 round_label 用）。
fn control_key_name(ch: char) -> Option<&'static str> {
    match ch {
        '\x03' => Some("Ctrl+C"),
        '\x04' => Some("Ctrl+D"),
        '\x1a' => Some("Ctrl+Z"),
        '\x15' => Some("Ctrl+U"),
        '\x17' => Some("Ctrl+W"),
        '\x12' => Some("Ctrl+R"),
        '\x0c' => Some("Ctrl+L"),
        '\x01' => Some("Ctrl+A"),
        '\x05' => Some("Ctrl+E"),
        '\x02' => Some("Ctrl+B"),
        '\x06' => Some("Ctrl+F"),
        '\x0e' => Some("Ctrl+N"),
        '\x10' => Some("Ctrl+P"),
        _ => None,
    }
}

/// 终端输入的可读轮次标签：纯控制键 →「发送 Ctrl+C」，带回车的作答 →
/// 「输入：y」，普通文本原样；空输入返回空串（界面按续等展示）。
fn send_round_label(input: &str) -> String {
    let decoded = super::input::decode_terminal_escapes(input);
    let body = decoded.trim_end_matches(['\r', '\n']);
    if body.is_empty() {
        return String::new();
    }
    if super::input::is_control_keys(body) {
        let names = body
            .chars()
            .filter_map(control_key_name)
            .collect::<Vec<_>>()
            .join(" + ");
        return format!("发送 {names}");
    }
    if decoded.ends_with('\r') || decoded.ends_with('\n') {
        return format!("输入：{body}");
    }
    body.to_string()
}

#[derive(Debug, Deserialize)]
struct RunCommandArgs {
    /// shell 命令文本：管道、重定向、`&&` 等 shell 语法直接写入。
    pub(super) cmd: String,
    /// 可选：指定执行终端。忙（执行中/有续等登记/前台被程序占据）则
    /// 拒绝并告知当前状态；缺省由插件选择——复用最早空闲终端，无空闲
    /// 则新建。
    #[serde(default)]
    pub(super) terminal_id: Option<String>,
    #[serde(default)]
    pub(super) cwd: Option<String>,
    /// 单次等待命令反馈的时长（秒）：未完成时不中断、返回仍在执行；
    /// 缺省 5，上限 110。
    #[serde(default)]
    pub(super) timeout: Option<u64>,
}

#[derive(Debug, Deserialize)]
struct TerminalSendArgs {
    pub(super) input: String,
    pub(super) terminal_id: String,
    #[serde(default)]
    pub(super) wait: Option<u64>,
    #[serde(default)]
    pub(super) enter: bool,
}

#[derive(Debug, Deserialize)]
struct TerminalCloseArgs {
    pub(super) terminal_id: String,
}

#[derive(Debug, Deserialize)]
struct TerminalStatusArgs {
    /// 缺省查询当前会话全部终端；指定则返回该终端详情。
    #[serde(default)]
    pub(super) terminal_id: String,
}

/// 终端状态对外标签（Agent 查询与摘要呈现用）。
fn phase_label(phase: SessionPhase, exited_code: Option<i32>) -> &'static str {
    if exited_code.is_some() {
        return "exited";
    }
    match phase {
        SessionPhase::Idle => "idle",
        SessionPhase::Reserved => "reserved",
        SessionPhase::Running => "running",
        SessionPhase::Unresponsive => "unresponsive",
    }
}

/// 摘要中的中文表述。
fn phase_label_cn(label: &str) -> &'static str {
    match label {
        "idle" => "空闲",
        "reserved" => "已预留",
        "running" => "执行中",
        "unresponsive" => "未就绪（暂不自动复用）",
        _ => "已退出",
    }
}

/// 经进度帧通知宿主为本实例建立/关闭 App 标签：
/// - Desktop 宿主会收到 `app.open (mode=background)` 自动在拓展区建立对应终端标签并点亮绿点
///   （不强行展开已收起的拓展区面板），命令无需等待前端附着；
/// - CLI / Server 无界面形态未注入 App 处理器，由 runtime 静默跳过，零耗时、无副作用。
async fn request_host_app_open(scope_id: &str, instance_id: &str) {
    let message = serde_json::json!({
        "host_action": {
            "method": "app.open",
            "payload": {
                "session_id": scope_id,
                "instance_id": instance_id,
                "mode": "background",
            }
        }
    });
    tiangong_plugin_sidecar::emit_progress(message.to_string()).await;
}

async fn request_host_app_close(scope_id: &str, instance_id: &str) {
    let message = serde_json::json!({
        "host_action": {
            "method": "app.close",
            "payload": {
                "session_id": scope_id,
                "instance_id": instance_id,
            }
        }
    });
    tiangong_plugin_sidecar::emit_progress(message.to_string()).await;
}

impl TerminalService {
    /// run_command：唯一的命令执行入口。cmd 为 shell 命令文本（管道、
    /// 重定向、`&&` 直接写入）；terminal_id 可选（指定终端忙则拒绝并告知
    /// 状态，缺省复用最早空闲终端、无空闲新建）；timeout 为单次等待
    /// 反馈窗口（默认 5 秒，到点软交还、不中断命令）。
    pub(super) async fn tool_run_command(
        &self,
        scope: &ToolScope,
        payload: serde_json::Value,
    ) -> ToolOutcome {
        let parsed = match serde_json::from_value::<RunCommandArgs>(payload) {
            Ok(parsed) => parsed,
            Err(error) => return ToolOutcome::fail(format!("run_command 参数无效：{error}")),
        };
        let command = parsed.cmd.trim().to_string();
        if command.is_empty() {
            return ToolOutcome::fail("run_command 缺少 cmd（shell 命令文本）".to_string());
        }
        let cwd_arg = parsed.cwd;
        let timeout = parsed.timeout;
        // cwd 优先级：Agent 显式指定 > 宿主权威会话工作目录。
        let workspace = cwd_arg
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .map(str::to_string)
            .or_else(|| {
                let workspace = scope.workspace.trim();
                (!workspace.is_empty()).then(|| workspace.to_string())
            });

        // 终端选择：指定编号则校验归属与可用性后预留；缺省走自动选择
        //（复用最早空闲终端，无空闲新建）。created_new 可能在复用握手
        // 失败的重试中被置为 true。
        let (session_id, mut created_new) = match parsed.terminal_id.as_deref().map(str::trim) {
            Some(target) if !target.is_empty() => {
                match self.reserve_named_session(&scope.session_id, target) {
                    Ok(reserved) => (reserved, false),
                    Err(reason) => return ToolOutcome::fail(reason),
                }
            }
            _ => {
                let acquired = self.acquire_session(AcquireRequest {
                    scope_id: scope.session_id.clone(),
                });
                match acquired.session_id {
                    Some(reused) => (reused, false),
                    None => {
                        let spawned = self.spawn_session(SpawnRequest {
                            session_id: None,
                            cmd: String::new(),
                            args: Vec::new(),
                            script: None,
                            cwd: workspace.clone(),
                            scope_id: Some(scope.session_id.clone()),
                            reserve: true,
                            cols: default_cols(),
                            rows: default_rows(),
                        });
                        match spawned {
                            Ok(spawned) => (spawned.session_id, true),
                            Err(error) => {
                                return ToolOutcome::fail(format!("终端会话创建失败：{error:#}"));
                            }
                        }
                    }
                }
            }
        };

        // 复用终端的就绪握手失败时自动新建终端重试一次：新终端走不发
        // Ctrl+C 的干净握手路径，对上层透明。旧终端不被关闭，只是标记为
        // 不可自动复用（里面可能有 `&` / `nohup` 起的长期作业），用户仍
        // 可继续查看和操作。
        let mut session_id = session_id;
        let mut retried_after_handshake = false;
        let mut handed_off_terminal = None;
        let executed = loop {
            // 从首次异步等待开始登记取消目标。执行 future 若先被丢弃，
            // 登记对象虽随 future 销毁，映射仍保留给随后到达的 cancel() 使用。
            let active = self.track_active_tool(&scope.request_id, &session_id);
            // 通知桌面宿主在 App 区静默建/复用本终端标签（不等前端附着，CLI/Server 自动忽略）。
            request_host_app_open(&scope.session_id, &session_id).await;
            let executed = self
                .exec_in_session(ExecRequest {
                    session_id: session_id.clone(),
                    cmd: command.clone(),
                    timeout,
                    cwd: workspace.clone().filter(|value| !value.is_empty()),
                })
                .await;
            active.complete();
            match executed {
                Ok(executed) => break executed,
                Err(error)
                    if !created_new
                        && !retried_after_handshake
                        && error.downcast_ref::<ShellNotReady>().is_some() =>
                {
                    // 首次新建仍握手失败说明 shell 环境异常，重试无益，
                    // 只对复用场景兜底一次。
                    tracing::warn!(
                        request_id = %scope.request_id,
                        terminal = %session_id,
                        "复用终端就绪握手失败，保留原终端并新建终端重试一次"
                    );
                    retried_after_handshake = true;
                    handed_off_terminal = Some(session_id.clone());
                    match self.spawn_session(SpawnRequest {
                        session_id: None,
                        cmd: String::new(),
                        args: Vec::new(),
                        script: None,
                        cwd: workspace.clone(),
                        scope_id: Some(scope.session_id.clone()),
                        reserve: true,
                        cols: default_cols(),
                        rows: default_rows(),
                    }) {
                        Ok(spawned) => {
                            session_id = spawned.session_id;
                            created_new = true;
                            continue;
                        }
                        Err(error) => {
                            return ToolOutcome::fail(format!(
                                "自动重试创建终端会话失败：{error:#}"
                            ));
                        }
                    }
                }
                Err(error) => {
                    // 执行失败时释放预留（幂等；会话已退出则忽略）。
                    let _ = self.release_session(SessionIdRequest {
                        session_id: session_id.clone(),
                    });
                    return ToolOutcome::fail(format!("终端执行失败：{error:#}"));
                }
            }
        };
        let exit_code = executed.exit_code;
        let cwd_note = if executed.cwd_after.is_empty() {
            String::new()
        } else {
            format!("，cwd: {}", executed.cwd_after)
        };
        let selection = if let Some(previous) = handed_off_terminal.as_deref() {
            format!(
                "新终端 {session_id}（终端 {previous} 未在预算内回到提示符，已保留其内容与后台作业，改用新终端）"
            )
        } else if created_new {
            format!("新终端 {session_id}（没有可用空闲终端，未写入其他终端）")
        } else {
            format!("终端 {session_id}（复用空闲终端）")
        };
        let terminal_note = if created_new {
            format!("新终端 {session_id}")
        } else {
            format!("终端 {session_id}")
        };
        // 命令使 shell 本身退出：终端已不可复用，明示下次调用将新建。
        let ended_note = if executed.session_ended {
            "，终端已随命令退出，下次调用将新建终端"
        } else {
            ""
        };
        let summary = if executed.still_running {
            format!(
                "命令 `{}` 未在等待窗口内完成（{terminal_note} 未中断），stdout 为截至目前的输出，从输出内容可判断当前状况（等待输入、交互程序或仍在执行）；\
                继续等待并收割完整输出与退出码用 terminal（action=send，terminal_id={session_id}，input 留空），\
                查看画面与进程用 terminal（action=status，terminal_id={session_id}），\
                预期耗时更长的命令可显式设置更长的 timeout（秒，上限 110）；需要中断则向该终端发送 \\x03{cwd_note}",
                command.trim()
            )
        } else if exit_code == 0 {
            format!("命令已在{selection}执行完成{cwd_note}{ended_note}")
        } else {
            format!(
                "命令失败，退出码 {exit_code}（{terminal_note}，完整输出见 stdout/stderr）{cwd_note}{ended_note}"
            )
        };
        // 用法提示附在摘要末尾（只提示不拦截）：现写多行脚本、nohup / &
        // 后台启动会让终端逐步执行与多终端并行的能力失效。
        let hints = advice::command_hints(&command);
        let summary = if hints.is_empty() {
            summary
        } else {
            format!("{summary}。提示：{}", hints.join("；"))
        };
        ToolOutcome {
            ok: executed.still_running || exit_code == 0,
            summary,
            stdout: Some(executed.stdout),
            stderr: Some(executed.stderr),
            exit_code,
        }
    }

    /// terminal：终端管理统一入口（action 模式：send/close/status）。
    ///
    /// 参数结构体不使用 deny_unknown_fields，`action` 字段可随负载透传给
    /// 各子处理（与 fs 插件的 file_read action 模式一致）。
    pub(super) async fn tool_terminal(
        &self,
        scope: &ToolScope,
        payload: serde_json::Value,
    ) -> ToolOutcome {
        let action = payload
            .get("action")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default()
            .trim();
        match action {
            "send" => self.tool_terminal_send(scope, payload).await,
            "close" => self.tool_terminal_close(scope, payload).await,
            "status" => self.tool_terminal_status(scope, payload),
            other => ToolOutcome::fail(format!(
                "terminal 缺少或未知 action（{other:?}）：应为 send / close / status；\
                新开终端不需要专用 action——run_command 缺省 terminal_id 时无空闲终端会自动新建，\
                也可用 run_command 的 terminal_id 指定已有空闲终端"
            )),
        }
    }

    /// terminal_send：向指定终端发送输入；目标必须属于当前会话。
    pub(super) async fn tool_terminal_send(
        &self,
        scope: &ToolScope,
        payload: serde_json::Value,
    ) -> ToolOutcome {
        let parsed = match serde_json::from_value::<TerminalSendArgs>(payload) {
            Ok(parsed) => parsed,
            Err(error) => {
                return ToolOutcome::fail(format!("terminal(action=send) 参数无效：{error}"));
            }
        };
        let target = parsed.terminal_id.trim().to_string();
        if target.is_empty() {
            return ToolOutcome::fail("terminal(action=send) 缺少 terminal_id".to_string());
        }
        let round_label = send_round_label(&parsed.input);
        let sent = self
            .send_to_session(SendRequest {
                scope_id: scope.session_id.clone(),
                session_id: target,
                input: parsed.input,
                wait: parsed.wait,
                enter: parsed.enter,
            })
            .await;
        match sent {
            Ok(sent) => {
                let target = &sent.session_id;
                let elapsed = sent.elapsed_secs.unwrap_or_default();
                let command = sent.command.as_deref().unwrap_or("");
                // 摘要直接给出命令真实状态与下一步做法：Agent 不再需要
                // 从输出猜测命令是否跑完（issue #673）。
                let summary = if sent.rejected {
                    format!(
                        "未发送：终端 {target} 上一条命令 `{command}` 仍在执行（已 {elapsed} 秒），\
本次输入未写入，避免被排进输入缓冲延后执行造成输出错位。\
可 input 留空且不设 enter 继续等待并读取新增输出；发送 \\x03 中断（控制键无论是否设 enter 都直接写入）；\
若程序在等待输入（如 [y/N]），不设 enter 并在 input 末尾带 \\r 作答"
                    )
                } else {
                    match sent.status {
                        Some("completed") => format!("终端 {target} 命令已执行完成，输出见 stdout"),
                        Some("interactive") => format!(
                            "终端 {target} 已进入交互程序（如 ssh 登录、vi、REPL），正在等待输入；\
后续命令继续用 terminal（action=send）发送"
                        ),
                        Some(_) => format!(
                            "终端 {target} 命令 `{command}` 仍在执行（已 {elapsed} 秒），stdout 为截至目前的新增输出；\
可 input 留空且不设 enter 继续等待（wait 最长 110 秒），完成前不要发送新命令"
                        ),
                        None => format!("终端 {target} 已更新，当前内容见 stdout"),
                    }
                };
                // stdout 首行为通用延续标记行（约定：`@continuation ` + 单行 JSON）：
                // 声明本结果是同一逻辑执行的延续轮次（如终端命令续等），宿主
                // 界面按 key 合并展示，模型也能从 status_label 看到命令状态
                //（issue #673/#707）。字段全为展示语义，任何插件的长任务轮次
                //（构建进度、生成轮次等）都可复用该约定。
                let command = sent.command.clone().unwrap_or_default();
                let trimmed_command = command.trim().to_string();
                let stdout = if sent.rejected {
                    sent.stdout
                } else {
                    let (kind, label) = match sent.status {
                        Some("completed") => {
                            ("completed", format!("已完成 · 退出码 {}", sent.exit_code))
                        }
                        Some("interactive") => ("interactive", "交互中 · 等待输入".to_string()),
                        Some(_) => (
                            "running",
                            format!("仍在执行 · 已 {} 秒", sent.elapsed_secs.unwrap_or_default()),
                        ),
                        None => ("updated", "已更新".to_string()),
                    };
                    let marker = serde_json::json!({
                        "key": format!("terminal-send:{target}"),
                        "title": trimmed_command,
                        "status": kind,
                        "status_label": label,
                        "elapsed_ms": sent.elapsed_secs.map(|secs| secs * 1000),
                        "round_label": round_label,
                    });
                    let marker_line = format!("@continuation {marker}");
                    if sent.stdout.is_empty() {
                        marker_line
                    } else {
                        format!("{marker_line}\n{}", sent.stdout)
                    }
                };
                ToolOutcome {
                    ok: !sent.rejected,
                    summary,
                    stdout: Some(stdout),
                    stderr: None,
                    exit_code: sent.exit_code,
                }
            }
            Err(error) => ToolOutcome::fail(format!("{error:#}")),
        }
    }

    /// terminal_close：精确关闭指定终端及其面板（归属校验在关闭操作内）。
    pub(super) async fn tool_terminal_close(
        &self,
        scope: &ToolScope,
        payload: serde_json::Value,
    ) -> ToolOutcome {
        let parsed = match serde_json::from_value::<TerminalCloseArgs>(payload) {
            Ok(parsed) => parsed,
            Err(error) => {
                return ToolOutcome::fail(format!("terminal(action=close) 参数无效：{error}"));
            }
        };
        let target = parsed.terminal_id.trim().to_string();
        if target.is_empty() {
            return ToolOutcome::fail(
                "terminal(action=close) 缺少 terminal_id，未关闭任何终端".to_string(),
            );
        }
        // 归属校验失败（终端属于其他会话）必须明确拒绝，不回退当前可见
        // 会话；关闭幂等（App 标签可能先于 PTY 退出被用户关闭）。
        match self.close_session(CloseRequest {
            session_id: Some(target.clone()),
            scope_id: scope.session_id.clone(),
        }) {
            Ok(_) => {}
            Err(error) => return ToolOutcome::fail(format!("终端面板操作失败：{error:#}")),
        }
        request_host_app_close(&scope.session_id, &target).await;
        ToolOutcome::ok(format!("已关闭终端 {target}"))
    }

    /// terminal_status 概要：当前会话全部终端与遗留的后台进程。
    fn terminal_overview(
        &self,
        scope: &ToolScope,
        background_jobs: Vec<BackgroundJob>,
    ) -> ToolOutcome {
        let sessions = self.sessions.lock().expect("会话表锁损坏");
        // 概要含已退出待回收的终端：Agent 排查「为什么复用失败」时
        // 需要看到完整在表集合，与前端恢复列表（只列存活）目的不同。
        let mut entries: Vec<(u64, &String, &PtySession)> = sessions
            .iter()
            .filter(|(_, session)| session.scope_id.as_deref() == Some(scope.session_id.as_str()))
            .map(|(id, session)| (session.sequence, id, session))
            .collect();
        entries.sort_by_key(|(sequence, _, _)| *sequence);
        let mut status_counts: Vec<(&str, usize)> = Vec::new();
        let terminals: Vec<serde_json::Value> = entries
            .iter()
            .map(|(_, id, session)| {
                let label = phase_label(session.phase, session.exited_code);
                if let Some(count) = status_counts.iter_mut().find(|(name, _)| *name == label) {
                    count.1 += 1;
                } else {
                    status_counts.push((label, 1));
                }
                serde_json::json!({
                    "terminal_id": id,
                    "status": label,
                    "command": session.running_command,
                    "exited_code": session.exited_code,
                })
            })
            .collect();
        let mut summary = if terminals.is_empty() {
            "当前会话没有终端".to_string()
        } else {
            let breakdown = status_counts
                .iter()
                .map(|(label, count)| format!("{}×{}", phase_label_cn(label), count))
                .collect::<Vec<_>>()
                .join("、");
            format!("当前会话有 {} 个终端：{}", terminals.len(), breakdown)
        };
        // 遗留后台进程（`&` / `nohup` 起的服务等）：沙箱内 ps/pgrep 不可用，
        // 这里是 Agent 定位它们的唯一途径，用完应 kill <pid> 结束。
        if !background_jobs.is_empty() {
            let listed = background_jobs
                .iter()
                .map(|job| format!("{}({})", job.pid, job.name))
                .collect::<Vec<_>>()
                .join("、");
            summary.push_str(&format!(
                "；遗留后台进程 {} 个：{listed}，不再需要时用 kill <pid> 结束",
                background_jobs.len()
            ));
        }
        ToolOutcome {
            ok: true,
            summary,
            stdout: Some(
                serde_json::to_string(&serde_json::json!({
                    "terminals": terminals,
                    "background_jobs": background_jobs,
                }))
                .unwrap_or_default(),
            ),
            stderr: None,
            exit_code: 0,
        }
    }

    /// terminal_status：查询当前会话的终端状态（只读，不触碰任何 PTY）。
    /// 不带 terminal_id 返回全部终端概要（按创建序）；带 terminal_id 返回
    /// 该终端详情（含最近可见输出尾部），归属校验与 terminal_send 一致。
    pub(super) fn tool_terminal_status(
        &self,
        scope: &ToolScope,
        payload: serde_json::Value,
    ) -> ToolOutcome {
        let parsed = match serde_json::from_value::<TerminalStatusArgs>(payload) {
            Ok(parsed) => parsed,
            Err(error) => return ToolOutcome::fail(format!("terminal_status 参数无效：{error}")),
        };
        let target = parsed.terminal_id.trim().to_string();
        if target.is_empty() {
            // 枚举进程在会话表锁外完成：终端存活集合先取快照。
            let alive: Vec<String> = self
                .sessions
                .lock()
                .expect("会话表锁损坏")
                .iter()
                .filter(|(_, session)| session.exited_code.is_none())
                .map(|(id, _)| id.clone())
                .collect();
            let background_jobs = self.jobs.live_jobs(Some(scope.session_id.as_str()), |id| {
                alive.iter().any(|alive| alive == id)
            });
            return self.terminal_overview(scope, background_jobs);
        }
        let sessions = self.sessions.lock().expect("会话表锁损坏");
        let Some(session) = sessions.get(&target) else {
            return ToolOutcome::fail(format!("终端 {target} 不存在"));
        };
        if session.scope_id.as_deref() != Some(scope.session_id.as_str()) {
            return ToolOutcome::fail(format!("终端 {target} 不属于当前会话"));
        }
        let label = phase_label(session.phase, session.exited_code);
        let visible = String::from_utf8_lossy(&session.display_history).to_string();
        let reversed_tail = visible.chars().rev().take(2000).collect::<String>();
        let recent_output = reversed_tail.chars().rev().collect::<String>();
        // 画面快照（sidecar 屏幕模拟器生成，前端回传如有则覆盖）：全屏
        // 程序（vi/top/less）的输出是控制序列，recent_output 不可读，快照
        // 才是它们的「当前画面」；headless 与桌面一致，不依赖前端在观看。
        let screen_snapshot = session.screen_snapshot.clone();
        let running_command = session.running_command.clone();
        let exited_code = session.exited_code;
        let shell_pid = session.shell_pid.filter(|_| exited_code.is_none());
        // 枚举进程在会话表锁外完成，避免阻塞其他终端操作。
        drop(sessions);
        // 终端会话内的进程树（含登录 shell）：沙箱内 ps/top 不可用
        // （issue #677），Agent 据此查看终端里跑着什么、按 pid 结束。
        let processes = shell_pid.map(session_processes).unwrap_or_default();
        let mut summary = match &running_command {
            Some(command) => format!("终端 {target} 状态：{}（{command}）", phase_label_cn(label)),
            None => format!("终端 {target} 状态：{}", phase_label_cn(label)),
        };
        if !processes.is_empty() {
            summary.push_str(&format!("；会话内进程 {} 个", processes.len()));
        }
        ToolOutcome {
            ok: true,
            summary,
            stdout: Some(
                serde_json::to_string(&serde_json::json!({
                    "terminal_id": target,
                    "status": label,
                    "command": running_command,
                    "exited_code": exited_code,
                    "recent_output": recent_output,
                    "screen_snapshot": screen_snapshot,
                    "processes": processes,
                }))
                .unwrap_or_default(),
            ),
            stderr: None,
            exit_code: 0,
        }
    }
}
