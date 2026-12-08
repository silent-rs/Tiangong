//! 宿主委托子进程校验与独立沙箱启动器（stdio sidecar 专用）。
//!
//! 定位：本模块是完全插件中立的运行时机制，不识别任何具体插件或外部程序名称。
//! 当官方已验签插件在宿主策略表（`host_policy::table`）中获得
//! [`crate::host_policy::DelegatedExecutablePolicy`] 授权时，sidecar 可经既定
//! stdio 帧通道提交候选原生可执行文件路径；宿主独立完成：
//! 1. 路径规范化、实体文件与 Unix 权限校验（拒绝符号链接与可被他人写入的文件）；
//! 2. 参数与环境变量约束校验；
//! 3. 密码学代码签名校验（macOS `/usr/bin/codesign --verify --strict -R`）与
//!    校验前后双哈希 + inode 比对（TOCTOU 防护）；
//! 4. 组装独立收紧的 `LaunchPolicy`（隔离 `storage_root/data` 与全部敏感凭据，
//!    仅向本次进程授予规则声明的特殊能力），经已验签的 `tiangong-sandbox`
//!    Launcher（`target_validation: "digest_only"`）启动目标程序；
//! 5. 代理目标进程的 stdin/stdout/stderr 帧，并在 sidecar 退出、取消或终止时
//!    连同整个委托子进程组一并清理。

use std::collections::{BTreeMap, HashMap};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result, anyhow};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;

use crate::host_policy::{DelegatedExecutablePolicy, ExecutableSignaturePolicy};
use crate::protocol::{HostSubprocessSpawn, HostSubprocessSpawnStatus, IpcFrame, SubprocessStream};

use super::process::{
    PolicyFdGuard, TERMINATE_WAIT_LIMIT, configure_process_lifecycle, prepare_policy_fd,
    sanitize_spawn_environment, spawn_on_persistent_thread,
};
use super::sandbox_exemptions::{
    STORAGE_DATA_DIR, resolve_launcher, retain_existing_writable_roots, tiangong_protected_paths,
};
use super::write_line;

/// 单个 sidecar 实例同时允许的委托子进程上限，防止异常请求耗尽宿主进程资源。
const MAX_ACTIVE_DELEGATED_CHILDREN: usize = 16;
/// 单个委托请求允许的最大参数个数。
const MAX_DELEGATED_ARGS: usize = 64;
/// 子进程输出单帧读取块大小（原始字节）。
const OUTPUT_CHUNK_BYTES: usize = 16 * 1024;

/// 随单次 sidecar 进程快照构造的宿主上下文。
#[derive(Debug, Clone)]
pub(super) struct DelegatedHostContext {
    pub plugin_id: String,
    pub storage_root: PathBuf,
    pub sandbox_enabled: bool,
    pub workspace: PathBuf,
    pub extra_writable: Vec<PathBuf>,
    pub denied_read_paths: Vec<PathBuf>,
    pub environment_blocklist: Vec<String>,
    pub effective_temp_dir: Option<PathBuf>,
    pub allow_network: bool,
    pub resource_limits: Option<crate::launch_policy::ResourceLimits>,
    pub rules: Vec<DelegatedExecutablePolicy>,
}

impl DelegatedHostContext {
    /// 宿主是否应对该 sidecar 开放委托子进程桥接。
    pub(super) fn bridge_enabled(&self) -> bool {
        self.sandbox_enabled && !self.rules.is_empty()
    }
}

enum ChildStdinCommand {
    Write(Vec<u8>),
    Close,
}

struct ActiveDelegatedChild {
    child: Arc<Mutex<Child>>,
    pid: u32,
    stdin_tx: mpsc::Sender<ChildStdinCommand>,
}

/// 单个 `StdioProcess` 持有的委托子进程管理器（与 sidecar 进程 1:1 绑定生命周期）。
pub(super) struct DelegatedSubprocessManager {
    context: DelegatedHostContext,
    sidecar_stdin: Arc<Mutex<ChildStdin>>,
    closed: Arc<AtomicBool>,
    children: Arc<Mutex<HashMap<String, ActiveDelegatedChild>>>,
}

impl DelegatedSubprocessManager {
    pub(super) fn new(
        context: DelegatedHostContext,
        sidecar_stdin: Arc<Mutex<ChildStdin>>,
        closed: Arc<AtomicBool>,
    ) -> Self {
        Self {
            context,
            sidecar_stdin,
            closed,
            children: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// 异步处理一条 `HostSubprocessSpawn` 请求：在独立工作线程执行签名校验与
    /// Launcher 启动，绝不阻塞 stdio 读循环。
    pub(super) fn handle_spawn(self: &Arc<Self>, request: HostSubprocessSpawn) {
        let manager = Arc::clone(self);
        let spawn_id = request.spawn_id.clone();
        if let Err(error) = std::thread::Builder::new()
            .name(format!("delegated-spawn-{}", self.context.plugin_id))
            .spawn(move || {
                manager.process_spawn_request(request);
            })
        {
            tracing::warn!(
                plugin_id = %self.context.plugin_id,
                spawn_id,
                %error,
                "创建委托子进程校验线程失败"
            );
            self.send_spawn_status(
                &spawn_id,
                HostSubprocessSpawnStatus::Error {
                    message: format!("创建委托子进程校验线程失败: {error}"),
                },
            );
        }
    }

    pub(super) fn handle_input(&self, spawn_id: &str, data_base64: &str) {
        let Ok(bytes) = BASE64.decode(data_base64) else {
            tracing::warn!(
                plugin_id = %self.context.plugin_id,
                spawn_id,
                "委托子进程 stdin 帧 Base64 无效，已丢弃"
            );
            return;
        };
        let sender = self
            .children
            .lock()
            .ok()
            .and_then(|map| map.get(spawn_id).map(|entry| entry.stdin_tx.clone()));
        if let Some(tx) = sender {
            let _ = tx.send(ChildStdinCommand::Write(bytes));
        }
    }

    pub(super) fn handle_close_input(&self, spawn_id: &str) {
        let sender = self
            .children
            .lock()
            .ok()
            .and_then(|map| map.get(spawn_id).map(|entry| entry.stdin_tx.clone()));
        if let Some(tx) = sender {
            let _ = tx.send(ChildStdinCommand::Close);
        }
    }

    pub(super) fn handle_kill(&self, spawn_id: &str) {
        let removed = self
            .children
            .lock()
            .ok()
            .and_then(|mut map| map.remove(spawn_id));
        if let Some(entry) = removed {
            let _ = entry.stdin_tx.send(ChildStdinCommand::Close);
            terminate_delegated_child(entry.pid, &entry.child);
        }
    }

    /// 终止并回收全部活跃委托子进程（sidecar 停止、取消或 EOF 时调用）。
    pub(super) fn terminate_all(&self) {
        let drained: Vec<ActiveDelegatedChild> = self
            .children
            .lock()
            .ok()
            .map(|mut map| map.drain().map(|(_, entry)| entry).collect())
            .unwrap_or_default();
        for entry in drained {
            let _ = entry.stdin_tx.send(ChildStdinCommand::Close);
            terminate_delegated_child(entry.pid, &entry.child);
        }
    }

    fn send_frame(&self, frame: &IpcFrame) -> bool {
        if self.closed.load(Ordering::Acquire) {
            return false;
        }
        let Ok(mut stdin) = self.sidecar_stdin.lock() else {
            return false;
        };
        write_line(&mut stdin, frame).is_ok()
    }

    fn send_spawn_status(&self, spawn_id: &str, status: HostSubprocessSpawnStatus) {
        let _ = self.send_frame(&IpcFrame::HostSubprocessSpawned {
            spawn_id: spawn_id.to_string(),
            status,
        });
    }

    fn process_spawn_request(self: &Arc<Self>, request: HostSubprocessSpawn) {
        let spawn_id = request.spawn_id.clone();
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        if !self.context.bridge_enabled() {
            self.send_spawn_status(
                &spawn_id,
                HostSubprocessSpawnStatus::Rejected {
                    reason: "当前插件或运行模式未启用宿主委托启动".to_string(),
                },
            );
            return;
        }
        if self
            .children
            .lock()
            .is_ok_and(|map| map.len() >= MAX_ACTIVE_DELEGATED_CHILDREN)
        {
            self.send_spawn_status(
                &spawn_id,
                HostSubprocessSpawnStatus::Error {
                    message: format!(
                        "同时运行的委托子进程数量超过上限（{MAX_ACTIVE_DELEGATED_CHILDREN}）"
                    ),
                },
            );
            return;
        }

        let matched = match verify_candidate_and_match(
            &self.context.rules,
            &request,
            &verify_executable_signature,
        ) {
            VerifyOutcome::Matched(matched) => *matched,
            VerifyOutcome::Rejected(reason) => {
                tracing::debug!(
                    plugin_id = %self.context.plugin_id,
                    spawn_id,
                    program = %request.program,
                    %reason,
                    "宿主委托子进程校验未命中授权规则，回退默认沙箱"
                );
                self.send_spawn_status(&spawn_id, HostSubprocessSpawnStatus::Rejected { reason });
                return;
            }
            VerifyOutcome::Error(message) => {
                tracing::warn!(
                    plugin_id = %self.context.plugin_id,
                    spawn_id,
                    program = %request.program,
                    %message,
                    "宿主委托子进程校验异常（fail-closed）"
                );
                self.send_spawn_status(&spawn_id, HostSubprocessSpawnStatus::Error { message });
                return;
            }
        };

        let policy = build_delegated_launch_policy(&self.context, &matched.rule);
        let (mut child, _policy_fd_guard) = match spawn_sandboxed_delegated(
            &self.context,
            &matched,
            &policy,
            &request.args,
            &request.env,
            request.cwd.as_deref(),
        ) {
            Ok(spawned) => spawned,
            Err(error) => {
                tracing::warn!(
                    plugin_id = %self.context.plugin_id,
                    spawn_id,
                    rule = %matched.rule.name,
                    program = %matched.canonical_program.display(),
                    %error,
                    "已验签委托子进程沙箱启动失败（fail-closed）"
                );
                self.send_spawn_status(
                    &spawn_id,
                    HostSubprocessSpawnStatus::Error {
                        message: format!("{error:#}"),
                    },
                );
                return;
            }
        };
        drop(_policy_fd_guard);

        let pid = child.id();
        let Some(child_stdin) = child.stdin.take() else {
            let _ = child.kill();
            let _ = child.wait();
            self.send_spawn_status(
                &spawn_id,
                HostSubprocessSpawnStatus::Error {
                    message: "委托子进程未提供 stdin".to_string(),
                },
            );
            return;
        };
        let Some(child_stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            self.send_spawn_status(
                &spawn_id,
                HostSubprocessSpawnStatus::Error {
                    message: "委托子进程未提供 stdout".to_string(),
                },
            );
            return;
        };
        let Some(child_stderr) = child.stderr.take() else {
            let _ = child.kill();
            let _ = child.wait();
            self.send_spawn_status(
                &spawn_id,
                HostSubprocessSpawnStatus::Error {
                    message: "委托子进程未提供 stderr".to_string(),
                },
            );
            return;
        };

        let child = Arc::new(Mutex::new(child));
        let (stdin_tx, stdin_rx) = mpsc::channel::<ChildStdinCommand>();
        if self.closed.load(Ordering::Acquire) {
            terminate_delegated_child(pid, &child);
            return;
        }
        {
            let Ok(mut map) = self.children.lock() else {
                terminate_delegated_child(pid, &child);
                return;
            };
            if self.closed.load(Ordering::Acquire) {
                drop(map);
                terminate_delegated_child(pid, &child);
                return;
            }
            map.insert(
                spawn_id.clone(),
                ActiveDelegatedChild {
                    child: Arc::clone(&child),
                    pid,
                    stdin_tx,
                },
            );
        }

        tracing::info!(
            plugin_id = %self.context.plugin_id,
            spawn_id,
            rule = %matched.rule.name,
            program = %matched.canonical_program.display(),
            pid,
            capabilities = ?policy.capabilities,
            "已通过独立沙箱路径启动宿主校验的委托子进程"
        );

        self.send_spawn_status(&spawn_id, HostSubprocessSpawnStatus::Spawned);
        self.start_io_relays(
            spawn_id,
            pid,
            child,
            child_stdin,
            stdin_rx,
            child_stdout,
            child_stderr,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn start_io_relays(
        self: &Arc<Self>,
        spawn_id: String,
        pid: u32,
        child: Arc<Mutex<Child>>,
        mut child_stdin: ChildStdin,
        stdin_rx: mpsc::Receiver<ChildStdinCommand>,
        child_stdout: std::process::ChildStdout,
        child_stderr: std::process::ChildStderr,
    ) {
        // 独立 stdin 写线程：保证读循环绝不在子进程满管道上阻塞。
        let _ = std::thread::Builder::new()
            .name(format!("delegated-stdin-{pid}"))
            .spawn(move || {
                while let Ok(command) = stdin_rx.recv() {
                    match command {
                        ChildStdinCommand::Write(bytes) => {
                            if child_stdin.write_all(&bytes).is_err()
                                || child_stdin.flush().is_err()
                            {
                                break;
                            }
                        }
                        ChildStdinCommand::Close => break,
                    }
                }
                drop(child_stdin);
            });

        let stdout_handle = spawn_output_relay(
            Arc::clone(self),
            spawn_id.clone(),
            SubprocessStream::Stdout,
            child_stdout,
            pid,
        );
        let stderr_handle = spawn_output_relay(
            Arc::clone(self),
            spawn_id.clone(),
            SubprocessStream::Stderr,
            child_stderr,
            pid,
        );

        // 回收线程：先等 stdout/stderr 转发全部落盘，再回收进程并发送 Exited 帧，
        // 保证 sidecar 在观察到 EOF 前必然收到末尾全部字节。
        let manager = Arc::clone(self);
        let _ = std::thread::Builder::new()
            .name(format!("delegated-reaper-{pid}"))
            .spawn(move || {
                if let Ok(handle) = stdout_handle {
                    let _ = handle.join();
                }
                if let Ok(handle) = stderr_handle {
                    let _ = handle.join();
                }
                let exit_code = wait_for_child_exit(&child);
                if let Ok(mut map) = manager.children.lock() {
                    map.remove(&spawn_id);
                }
                let _ = manager.send_frame(&IpcFrame::HostSubprocessExited {
                    spawn_id,
                    exit_code,
                });
            });
    }
}

fn spawn_output_relay<R: Read + Send + 'static>(
    manager: Arc<DelegatedSubprocessManager>,
    spawn_id: String,
    stream: SubprocessStream,
    mut reader: R,
    pid: u32,
) -> std::io::Result<std::thread::JoinHandle<()>> {
    let label = match stream {
        SubprocessStream::Stdout => "stdout",
        SubprocessStream::Stderr => "stderr",
    };
    std::thread::Builder::new()
        .name(format!("delegated-{label}-{pid}"))
        .spawn(move || {
            let mut buffer = [0u8; OUTPUT_CHUNK_BYTES];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => {
                        let encoded = BASE64.encode(&buffer[..count]);
                        if !manager.send_frame(&IpcFrame::HostSubprocessOutput {
                            spawn_id: spawn_id.clone(),
                            stream,
                            data: encoded,
                        }) {
                            break;
                        }
                    }
                }
            }
        })
}

fn wait_for_child_exit(child: &Arc<Mutex<Child>>) -> Option<i32> {
    loop {
        let state = child.lock().ok().map(|mut guard| match guard.try_wait() {
            Ok(Some(status)) => Some(status.code()),
            Ok(None) => None,
            Err(_) => Some(None),
        });
        match state {
            Some(Some(code)) => return code,
            Some(None) => std::thread::sleep(Duration::from_millis(20)),
            None => return None,
        }
    }
}

fn terminate_delegated_child(pid: u32, child: &Arc<Mutex<Child>>) {
    #[cfg(unix)]
    unsafe {
        libc::kill(-(pid as i32), libc::SIGKILL);
    }
    #[cfg(not(unix))]
    let _ = pid;
    if let Ok(mut guard) = child.lock() {
        let _ = guard.kill();
    }
    let deadline = Instant::now() + TERMINATE_WAIT_LIMIT;
    loop {
        let exited = child
            .lock()
            .map(|mut guard| match guard.try_wait() {
                Ok(Some(_)) | Err(_) => true,
                Ok(None) => false,
            })
            .unwrap_or(true);
        if exited || Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

#[derive(Debug, Clone)]
pub(super) struct MatchedExecutable {
    pub rule: DelegatedExecutablePolicy,
    pub canonical_program: PathBuf,
    pub program_root: PathBuf,
    pub program_sha256: String,
}

#[derive(Debug)]
pub(super) enum VerifyOutcome {
    Matched(Box<MatchedExecutable>),
    Rejected(String),
    Error(String),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileIdentity {
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    len: u64,
}

fn file_identity(metadata: &std::fs::Metadata) -> FileIdentity {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        FileIdentity {
            dev: metadata.dev(),
            ino: metadata.ino(),
            len: metadata.len(),
        }
    }
    #[cfg(not(unix))]
    {
        FileIdentity {
            len: metadata.len(),
        }
    }
}

/// 校验候选目标路径、权限、参数/环境约束与签名，并在签名前后做双哈希 +
/// 文件身份比对防 TOCTOU。
pub(super) fn verify_candidate_and_match<F>(
    rules: &[DelegatedExecutablePolicy],
    request: &HostSubprocessSpawn,
    verify_signature: &F,
) -> VerifyOutcome
where
    F: Fn(&Path, &ExecutableSignaturePolicy) -> std::result::Result<(), String>,
{
    if rules.is_empty() {
        return VerifyOutcome::Rejected("未配置委托启动规则".to_string());
    }
    if request.program.is_empty() || request.program.chars().any(char::is_control) {
        return VerifyOutcome::Rejected("目标程序路径无效".to_string());
    }
    let program_path = Path::new(&request.program);
    if !program_path.is_absolute() {
        return VerifyOutcome::Rejected("目标程序必须是绝对路径".to_string());
    }
    if request.args.len() > MAX_DELEGATED_ARGS || request.args.iter().any(|arg| arg.contains('\0'))
    {
        return VerifyOutcome::Rejected("目标程序参数非法".to_string());
    }

    let canonical_program = match std::fs::canonicalize(program_path) {
        Ok(path) => path,
        Err(error) => {
            return VerifyOutcome::Rejected(format!("目标程序无法解析: {error}"));
        }
    };
    let metadata_before = match std::fs::symlink_metadata(&canonical_program) {
        Ok(meta) => meta,
        Err(error) => {
            return VerifyOutcome::Rejected(format!("读取目标程序元数据失败: {error}"));
        }
    };
    if metadata_before.file_type().is_symlink() || !metadata_before.file_type().is_file() {
        return VerifyOutcome::Rejected("目标程序必须是实际普通文件".to_string());
    }
    if let Err(reason) = validate_executable_permissions(&canonical_program, &metadata_before) {
        return VerifyOutcome::Rejected(reason);
    }

    let Some(program_root) = canonical_program.parent().map(Path::to_path_buf) else {
        return VerifyOutcome::Rejected("目标程序缺少父目录".to_string());
    };
    let root_meta = match std::fs::symlink_metadata(&program_root) {
        Ok(meta) => meta,
        Err(error) => {
            return VerifyOutcome::Rejected(format!("读取目标程序目录失败: {error}"));
        }
    };
    if root_meta.file_type().is_symlink() || !root_meta.file_type().is_dir() {
        return VerifyOutcome::Rejected("目标程序父目录必须是实际目录".to_string());
    }

    let identity_before = file_identity(&metadata_before);
    let sha256_before = match super::super::sha256_file(&canonical_program) {
        Ok(hash) => hash,
        Err(error) => {
            return VerifyOutcome::Rejected(format!("读取目标程序摘要失败: {error}"));
        }
    };

    let mut last_reason = "目标程序未通过任何宿主委托签名规则".to_string();
    for rule in rules {
        if let Err(reason) = rule.validate_args(&request.args) {
            last_reason = reason;
            continue;
        }
        if let Err(reason) = rule.validate_env(&request.env) {
            last_reason = reason;
            continue;
        }
        match verify_signature(&canonical_program, &rule.signature) {
            Ok(()) => {
                // 双哈希 + inode 复核：防止在代码签名校验与 Launcher 读取之间替换文件。
                let metadata_after = match std::fs::symlink_metadata(&canonical_program) {
                    Ok(meta) => meta,
                    Err(error) => {
                        return VerifyOutcome::Error(format!(
                            "签名复核阶段读取目标程序失败: {error}"
                        ));
                    }
                };
                if metadata_after.file_type().is_symlink()
                    || !metadata_after.file_type().is_file()
                    || file_identity(&metadata_after) != identity_before
                {
                    return VerifyOutcome::Error(
                        "目标程序在签名校验期间发生变化，拒绝启动".to_string(),
                    );
                }
                let sha256_after = match super::super::sha256_file(&canonical_program) {
                    Ok(hash) => hash,
                    Err(error) => {
                        return VerifyOutcome::Error(format!(
                            "签名复核阶段重算目标程序摘要失败: {error}"
                        ));
                    }
                };
                if !sha256_after.eq_ignore_ascii_case(&sha256_before) {
                    return VerifyOutcome::Error(
                        "目标程序摘要在签名校验期间发生变化，拒绝启动".to_string(),
                    );
                }
                return VerifyOutcome::Matched(Box::new(MatchedExecutable {
                    rule: rule.clone(),
                    canonical_program,
                    program_root,
                    program_sha256: sha256_after,
                }));
            }
            Err(reason) => {
                last_reason = reason;
            }
        }
    }
    VerifyOutcome::Rejected(last_reason)
}

#[cfg(unix)]
fn validate_executable_permissions(
    path: &Path,
    metadata: &std::fs::Metadata,
) -> std::result::Result<(), String> {
    use std::os::unix::fs::MetadataExt;

    let owner = metadata.uid();
    let current_user = unsafe { libc::geteuid() };
    if owner != current_user && owner != 0 {
        return Err(format!("目标程序所有者不可信: {}", path.display()));
    }
    if metadata.mode() & 0o022 != 0 {
        return Err(format!(
            "目标程序允许组或其他用户写入，拒绝委托启动: {}",
            path.display()
        ));
    }
    if metadata.mode() & 0o111 == 0 {
        return Err(format!("目标程序缺少执行权限: {}", path.display()));
    }
    Ok(())
}

#[cfg(not(unix))]
fn validate_executable_permissions(
    _path: &Path,
    _metadata: &std::fs::Metadata,
) -> std::result::Result<(), String> {
    Ok(())
}

/// 生产签名校验器：macOS 调用系统受 SIP 保护的 `/usr/bin/codesign` 严格校验
/// 指定代码签名要求；其他平台 fail-closed 拒绝 macOS 签名策略。
pub(super) fn verify_executable_signature(
    canonical_program: &Path,
    policy: &ExecutableSignaturePolicy,
) -> std::result::Result<(), String> {
    match policy {
        ExecutableSignaturePolicy::MacOsCodeSignRequirement(requirement) => {
            #[cfg(target_os = "macos")]
            {
                let output = Command::new("/usr/bin/codesign")
                    .arg("--verify")
                    .arg("--strict")
                    .arg("-R")
                    .arg(requirement)
                    .arg("--")
                    .arg(canonical_program)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::piped())
                    .output()
                    .map_err(|error| format!("执行 /usr/bin/codesign 失败: {error}"))?;
                if output.status.success() {
                    Ok(())
                } else {
                    let detail = String::from_utf8_lossy(&output.stderr).trim().to_string();
                    Err(if detail.is_empty() {
                        format!("codesign 校验未通过（退出状态 {}）", output.status)
                    } else {
                        format!("codesign 校验未通过: {detail}")
                    })
                }
            }
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (canonical_program, requirement);
                Err("当前平台不支持 macOS 代码签名校验".to_string())
            }
        }
    }
}

/// 为已验签委托子进程构建独立、最小权限的 `LaunchPolicy`。
///
/// 安全边界：
/// - 仅授予命中规则显式声明的能力（如 `credential_services`）；
/// - 保持天工敏感配置、密钥、信任库与常见家目录凭据（`.ssh`/`.aws`/`gh` 等）
///   读写双禁；
/// - 额外把 `storage_root/data` 整体加入禁读与防篡改（外部 MCP 服务不得读写
///   任何天工插件私有数据，包括 `data/mcp/mcp.json`）；
/// - 保留用户目录白名单（如 `~/Library/Application Support/com.dbx.app`）与
///   临时目录写权限。
pub(super) fn build_delegated_launch_policy(
    context: &DelegatedHostContext,
    rule: &DelegatedExecutablePolicy,
) -> crate::launch_policy::LaunchPolicy {
    let data_dir = context.storage_root.join(STORAGE_DATA_DIR);
    let canonical_data = crate::launch_policy::canonical_or_keep(&data_dir);
    let canonical_workspace = crate::launch_policy::canonical_or_keep(&context.workspace);
    let workspace = if canonical_workspace.starts_with(&canonical_data) {
        context
            .effective_temp_dir
            .clone()
            .unwrap_or_else(std::env::temp_dir)
    } else {
        context.workspace.clone()
    };

    let mut policy = crate::launch_policy::LaunchPolicy::workspace_write(workspace);
    policy.extra_writable = context.extra_writable.clone();
    if let Some(temp_dir) = &context.effective_temp_dir {
        policy.extra_writable.push(temp_dir.clone());
    }
    #[cfg(not(windows))]
    policy.extra_writable.push(std::env::temp_dir());
    #[cfg(unix)]
    policy.extra_writable.push(PathBuf::from("/tmp"));

    policy.protected_paths = tiangong_protected_paths(&context.storage_root);
    policy.protected_paths.push(data_dir.clone());

    crate::launch_policy::apply_tiangong_denied_reads(&mut policy, &context.storage_root);
    policy.denied_read_paths.push(data_dir);
    policy
        .denied_read_paths
        .extend(context.denied_read_paths.iter().cloned());

    policy.allow_network = context.allow_network;
    policy.capabilities = rule.capabilities.clone();
    if let Some(limits) = context.resource_limits {
        policy.resource_limits = limits;
    }
    retain_existing_writable_roots(&mut policy);
    policy
}

/// 过滤委托子进程请求的环境变量：阻断注入类变量、用户黑名单、全部 `TIANGONG_*`
/// 内部环境变量以及（在存在专用临时目录时的）临时目录覆盖。
pub(super) fn filter_delegated_env(
    requested: &BTreeMap<String, String>,
    user_blocklist: &[String],
    has_effective_temp_dir: bool,
) -> BTreeMap<String, String> {
    let mut filtered = BTreeMap::new();
    for (key, value) in requested {
        if key.is_empty() || key.contains('=') || key.contains('\0') || value.contains('\0') {
            continue;
        }
        let upper = key.to_ascii_uppercase();
        if upper.starts_with("TIANGONG_") {
            continue;
        }
        if crate::BUILTIN_DENIED_ENV_KEYS.contains(&upper.as_str())
            || crate::BUILTIN_DENIED_ENV_PREFIXES
                .iter()
                .any(|prefix| upper.starts_with(prefix))
        {
            continue;
        }
        if user_blocklist
            .iter()
            .any(|blocked| key.eq_ignore_ascii_case(blocked))
        {
            continue;
        }
        if has_effective_temp_dir && matches!(upper.as_str(), "TMPDIR" | "TMP" | "TEMP") {
            continue;
        }
        filtered.insert(key.clone(), value.clone());
    }
    filtered
}

fn spawn_sandboxed_delegated(
    context: &DelegatedHostContext,
    matched: &MatchedExecutable,
    policy: &crate::launch_policy::LaunchPolicy,
    args: &[String],
    requested_env: &BTreeMap<String, String>,
    requested_cwd: Option<&str>,
) -> Result<(Child, PolicyFdGuard)> {
    let sandbox_bin = resolve_launcher(&context.storage_root).ok_or_else(|| {
        anyhow!(
            "委托子进程 {} 需要沙箱 Launcher，但 Launcher 未就绪，拒绝启动",
            matched.rule.name
        )
    })?;
    crate::signature::verify_launcher_signature(&sandbox_bin, &context.storage_root)
        .context("沙箱 Launcher 验签失败，拒绝启动委托子进程")?;

    if !policy.capabilities.is_empty() {
        let supported =
            crate::launcher_update::launcher_capabilities(&sandbox_bin, &context.storage_root)
                .context("查询沙箱 Launcher 支持的能力失败")?;
        let missing = crate::launcher_update::missing_capabilities(
            policy.capabilities.iter().map(String::as_str),
            &supported,
        );
        if !missing.is_empty() {
            let message =
                crate::launcher_update::missing_capabilities_message(&matched.rule.name, &missing);
            anyhow::bail!(message);
        }
    }

    let request = serde_json::json!({
        "protocol_version": tiangong_sandbox_update::legacy::PROTOCOL_VERSION,
        "policy_schema": tiangong_sandbox_update::legacy::POLICY_SCHEMA,
        "policy": policy,
        "plugin_id": "",
        "program": matched.canonical_program.display().to_string(),
        "program_root": matched.program_root.display().to_string(),
        "program_sha256": matched.program_sha256,
        "args": args,
        "target_validation": "digest_only",
        "interpreter": false,
    });

    let mut command = Command::new(&sandbox_bin);
    let policy_fd_guard = prepare_policy_fd(&mut command, request.to_string())?;
    sanitize_spawn_environment(&mut command);
    for (key, _) in std::env::vars_os() {
        let text = key.to_string_lossy();
        if text.to_ascii_uppercase().starts_with("TIANGONG_")
            || context
                .environment_blocklist
                .iter()
                .any(|item| text.eq_ignore_ascii_case(item))
        {
            command.env_remove(&key);
        }
    }
    for (key, value) in crate::interpreter_env::child_env_overrides() {
        if !key.to_ascii_uppercase().starts_with("TIANGONG_") {
            command.env(key, value);
        }
    }
    let safe_env = filter_delegated_env(
        requested_env,
        &context.environment_blocklist,
        context.effective_temp_dir.is_some(),
    );
    for (key, value) in safe_env {
        command.env(key, value);
    }
    if let Some(temp_dir) = &context.effective_temp_dir
        && temp_dir.is_absolute()
        && temp_dir.is_dir()
    {
        command
            .env("TMPDIR", temp_dir)
            .env("TMP", temp_dir)
            .env("TEMP", temp_dir);
    }
    if let Some(cwd) = requested_cwd
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(Path::new)
        .filter(|path| path.is_absolute() && path.is_dir())
    {
        command.current_dir(cwd);
    } else if policy.workspace.is_dir() {
        command.current_dir(&policy.workspace);
    }
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    configure_process_lifecycle(&mut command)?;

    let child = spawn_on_persistent_thread(command).with_context(|| {
        format!(
            "经沙箱 Launcher 启动委托子进程失败: {}",
            matched.canonical_program.display()
        )
    })?;
    Ok((child, policy_fd_guard))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::launch_policy::CAPABILITY_CREDENTIAL_SERVICES;

    fn sample_rule() -> DelegatedExecutablePolicy {
        DelegatedExecutablePolicy {
            name: "official-dbx-mcp".into(),
            signature: ExecutableSignaturePolicy::MacOsCodeSignRequirement(
                crate::host_policy::table::DBX_MCP_MACOS_CODESIGN_REQUIREMENT.into(),
            ),
            capabilities: [CAPABILITY_CREDENTIAL_SERVICES.to_string()]
                .into_iter()
                .collect(),
            denied_args: vec!["--authorize-keychain".into(), "--http-port".into()],
            constrained_arg_values: vec![("--transport".into(), vec!["stdio".into()])],
            denied_env_keys: vec!["DBX_MCP_HTTP_ALLOW_REMOTE".into()],
            constrained_env_values: vec![("DBX_MCP_TRANSPORT".into(), vec!["stdio".into()])],
        }
    }

    fn make_executable(path: &Path, content: &[u8]) {
        std::fs::write(path, content).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn delegated_launch_policy_isolates_plugin_data_and_credentials_and_grants_only_rule_caps() {
        let root = tempfile::tempdir().unwrap();
        let storage = root.path().join("storage");
        let data_mcp = storage.join("data/mcp");
        let temp_dir = storage.join("tmp/mcp");
        let dbx_dir = root.path().join("com.dbx.app");
        for dir in [&data_mcp, &temp_dir, &dbx_dir] {
            std::fs::create_dir_all(dir).unwrap();
        }
        // 当 workspace 回退到 data/mcp 时，委托策略绝不把 data/mcp 设为可写工作区。
        let context = DelegatedHostContext {
            plugin_id: "mcp".into(),
            storage_root: storage.clone(),
            sandbox_enabled: true,
            workspace: data_mcp.clone(),
            extra_writable: vec![dbx_dir.clone()],
            denied_read_paths: vec![],
            environment_blocklist: vec!["SECRET_TOKEN".into()],
            effective_temp_dir: Some(temp_dir.clone()),
            allow_network: true,
            resource_limits: None,
            rules: vec![sample_rule()],
        };
        let policy = build_delegated_launch_policy(&context, &context.rules[0]);
        assert!(policy.allow_network);
        assert_eq!(
            policy.capabilities,
            [CAPABILITY_CREDENTIAL_SERVICES.to_string()]
                .into_iter()
                .collect()
        );
        let writable = policy.writable_roots();
        let canonical_dbx = crate::launch_policy::canonical_or_keep(&dbx_dir);
        let canonical_data = crate::launch_policy::canonical_or_keep(&storage.join("data"));
        let canonical_data_mcp = crate::launch_policy::canonical_or_keep(&data_mcp);
        assert!(writable.contains(&canonical_dbx), "应保留用户目录白名单");
        assert!(
            !writable.contains(&canonical_data_mcp),
            "委托外部程序不得写入 data/mcp"
        );
        assert!(
            policy.denied_read_paths.contains(&storage.join("data")),
            "委托外部程序不得读取任何插件数据目录"
        );
        assert!(
            policy.protected_paths.contains(&storage.join("data")),
            "data 目录必须保持写保护"
        );
        assert!(
            !writable.contains(&canonical_data),
            "data 目录不得出现在可写根中"
        );
        for sensitive in [
            "keys",
            "models.json",
            "auth",
            "server.json",
            "app.json",
            "sandbox",
        ] {
            assert!(
                policy.denied_read_paths.contains(&storage.join(sensitive)),
                "敏感路径 {sensitive} 必须保持禁读"
            );
        }
    }

    #[test]
    fn filter_delegated_env_strips_injection_internal_and_blocked_keys() {
        let mut req = BTreeMap::new();
        req.insert("DBX_MCP_SCOPE_DATABASE".into(), "demo".into());
        req.insert("DBX_DATA_DIR".into(), "/tmp/dbx".into());
        req.insert("DYLD_INSERT_LIBRARIES".into(), "/tmp/evil.dylib".into());
        req.insert("LD_PRELOAD".into(), "/tmp/evil.so".into());
        req.insert("NODE_OPTIONS".into(), "--require /tmp/evil.js".into());
        req.insert("TIANGONG_PLUGIN_STDIO_TOKEN".into(), "secret".into());
        req.insert("TIANGONG_HOST_SUBPROCESS_BRIDGE".into(), "1".into());
        req.insert("CUSTOM_SECRET".into(), "drop-me".into());
        req.insert("TMPDIR".into(), "/outside".into());

        let filtered = filter_delegated_env(&req, &["custom_secret".into()], true);
        assert_eq!(
            filtered.get("DBX_MCP_SCOPE_DATABASE").map(String::as_str),
            Some("demo")
        );
        assert_eq!(
            filtered.get("DBX_DATA_DIR").map(String::as_str),
            Some("/tmp/dbx")
        );
        for stripped in [
            "DYLD_INSERT_LIBRARIES",
            "LD_PRELOAD",
            "NODE_OPTIONS",
            "TIANGONG_PLUGIN_STDIO_TOKEN",
            "TIANGONG_HOST_SUBPROCESS_BRIDGE",
            "CUSTOM_SECRET",
            "TMPDIR",
        ] {
            assert!(!filtered.contains_key(stripped), "{stripped} 必须被剔除");
        }
    }

    #[test]
    fn verify_candidate_rejects_relative_symlink_permissions_and_bad_args() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("fake-dbx-mcp");
        make_executable(&bin, b"binary-v1");
        let rules = vec![sample_rule()];
        let allow_all = |_: &Path, _: &ExecutableSignaturePolicy| Ok(());

        // 相对路径拒绝
        let rel = HostSubprocessSpawn {
            spawn_id: "s1".into(),
            program: "fake-dbx-mcp".into(),
            args: vec![],
            env: BTreeMap::new(),
            cwd: None,
        };
        assert!(matches!(
            verify_candidate_and_match(&rules, &rel, &allow_all),
            VerifyOutcome::Rejected(_)
        ));

        // 禁止参数拒绝
        let bad_arg = HostSubprocessSpawn {
            spawn_id: "s2".into(),
            program: bin.display().to_string(),
            args: vec!["--authorize-keychain".into()],
            env: BTreeMap::new(),
            cwd: None,
        };
        assert!(matches!(
            verify_candidate_and_match(&rules, &bad_arg, &allow_all),
            VerifyOutcome::Rejected(_)
        ));

        // 禁止 HTTP 传输环境变量拒绝
        let mut bad_env = BTreeMap::new();
        bad_env.insert("DBX_MCP_TRANSPORT".into(), "http".into());
        let bad_env_req = HostSubprocessSpawn {
            spawn_id: "s3".into(),
            program: bin.display().to_string(),
            args: vec![],
            env: bad_env,
            cwd: None,
        };
        assert!(matches!(
            verify_candidate_and_match(&rules, &bad_env_req, &allow_all),
            VerifyOutcome::Rejected(_)
        ));

        // 组/其他用户可写的二进制拒绝
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let writable = dir.path().join("world-writable");
            std::fs::write(&writable, b"binary").unwrap();
            std::fs::set_permissions(&writable, std::fs::Permissions::from_mode(0o777)).unwrap();
            let req = HostSubprocessSpawn {
                spawn_id: "s4".into(),
                program: writable.display().to_string(),
                args: vec![],
                env: BTreeMap::new(),
                cwd: None,
            };
            assert!(matches!(
                verify_candidate_and_match(&rules, &req, &allow_all),
                VerifyOutcome::Rejected(_)
            ));
        }

        // 真实签名校验：未签名文件在 macOS 上必须被 codesign 拒绝
        let unsigned_req = HostSubprocessSpawn {
            spawn_id: "s5".into(),
            program: bin.display().to_string(),
            args: vec![],
            env: BTreeMap::new(),
            cwd: None,
        };
        assert!(matches!(
            verify_candidate_and_match(&rules, &unsigned_req, &verify_executable_signature),
            VerifyOutcome::Rejected(_)
        ));
    }

    #[test]
    fn verify_candidate_detects_toctou_modification_during_signature_check() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("mutating-bin");
        make_executable(&bin, b"original-signed-bytes");
        let rules = vec![sample_rule()];
        let req = HostSubprocessSpawn {
            spawn_id: "toctou".into(),
            program: bin.display().to_string(),
            args: vec![],
            env: BTreeMap::new(),
            cwd: None,
        };
        // 模拟在签名验证窗口内内容被篡改
        let tamper_during_verify = |path: &Path, _: &ExecutableSignaturePolicy| {
            std::fs::write(path, b"tampered-bytes-different-len").unwrap();
            Ok(())
        };
        assert!(matches!(
            verify_candidate_and_match(&rules, &req, &tamper_during_verify),
            VerifyOutcome::Error(_)
        ));
    }

    #[test]
    fn verify_candidate_succeeds_with_matching_signature_and_stable_digest() {
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("verified-bin");
        make_executable(&bin, b"stable-official-binary");
        let rules = vec![sample_rule()];
        let req = HostSubprocessSpawn {
            spawn_id: "ok".into(),
            program: bin.display().to_string(),
            args: vec!["--transport".into(), "stdio".into()],
            env: BTreeMap::new(),
            cwd: None,
        };
        let allow = |_: &Path, _: &ExecutableSignaturePolicy| Ok(());
        let outcome = verify_candidate_and_match(&rules, &req, &allow);
        let VerifyOutcome::Matched(matched) = outcome else {
            panic!("应通过校验: {outcome:?}");
        };
        assert_eq!(matched.rule.name, "official-dbx-mcp");
        assert_eq!(
            matched.canonical_program,
            std::fs::canonicalize(&bin).unwrap()
        );
        assert_eq!(
            matched.program_sha256,
            super::super::super::sha256_file(&bin).unwrap()
        );
    }

    #[cfg(unix)]
    #[test]
    fn delegated_manager_relays_stdin_stdout_stderr_and_exited_in_order() {
        use std::io::BufRead;

        // 用 /bin/cat 作为假 sidecar stdin 管道，从其 stdout 读回宿主发出的全部帧。
        let mut sink = Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let sidecar_stdin = Arc::new(Mutex::new(sink.stdin.take().unwrap()));
        let sink_stdout = sink.stdout.take().unwrap();
        let closed = Arc::new(AtomicBool::new(false));
        let root = tempfile::tempdir().unwrap();
        let manager = Arc::new(DelegatedSubprocessManager::new(
            DelegatedHostContext {
                plugin_id: "mcp".into(),
                storage_root: root.path().to_path_buf(),
                sandbox_enabled: true,
                workspace: root.path().to_path_buf(),
                extra_writable: Vec::new(),
                denied_read_paths: Vec::new(),
                environment_blocklist: Vec::new(),
                effective_temp_dir: None,
                allow_network: true,
                resource_limits: None,
                rules: vec![sample_rule()],
            },
            Arc::clone(&sidecar_stdin),
            Arc::clone(&closed),
        ));

        let mut cmd = Command::new("/bin/sh");
        cmd.arg("-c")
            .arg(
                "IFS= read -r line; printf 'out:%s\\n' \"$line\"; printf 'err:%s\\n' \"$line\" >&2",
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        configure_process_lifecycle(&mut cmd).unwrap();
        let mut child = cmd.spawn().unwrap();
        let pid = child.id();
        let child_stdin = child.stdin.take().unwrap();
        let child_stdout = child.stdout.take().unwrap();
        let child_stderr = child.stderr.take().unwrap();
        let child = Arc::new(Mutex::new(child));
        let (stdin_tx, stdin_rx) = mpsc::channel();
        let spawn_id = "subproc-relay-test".to_string();
        manager.children.lock().unwrap().insert(
            spawn_id.clone(),
            ActiveDelegatedChild {
                child: Arc::clone(&child),
                pid,
                stdin_tx,
            },
        );
        manager.start_io_relays(
            spawn_id.clone(),
            pid,
            child,
            child_stdin,
            stdin_rx,
            child_stdout,
            child_stderr,
        );

        manager.handle_input(&spawn_id, &BASE64.encode(b"hello-dbx\n"));
        manager.handle_close_input(&spawn_id);

        let reader = std::io::BufReader::new(sink_stdout);
        let mut out_bytes = Vec::new();
        let mut err_bytes = Vec::new();
        let mut exit_code = None;
        for line in reader.lines() {
            let line = line.unwrap();
            let frame: IpcFrame = serde_json::from_str(&line).unwrap();
            match frame {
                IpcFrame::HostSubprocessOutput {
                    spawn_id: id,
                    stream: SubprocessStream::Stdout,
                    data,
                } => {
                    assert_eq!(id, spawn_id);
                    out_bytes.extend(BASE64.decode(data).unwrap());
                }
                IpcFrame::HostSubprocessOutput {
                    spawn_id: id,
                    stream: SubprocessStream::Stderr,
                    data,
                } => {
                    assert_eq!(id, spawn_id);
                    err_bytes.extend(BASE64.decode(data).unwrap());
                }
                IpcFrame::HostSubprocessExited {
                    spawn_id: id,
                    exit_code: code,
                } => {
                    assert_eq!(id, spawn_id);
                    exit_code = code;
                    break;
                }
                other => panic!("收到非预期帧: {other:?}"),
            }
        }
        assert_eq!(String::from_utf8(out_bytes).unwrap(), "out:hello-dbx\n");
        assert_eq!(String::from_utf8(err_bytes).unwrap(), "err:hello-dbx\n");
        assert_eq!(exit_code, Some(0));
        assert!(manager.children.lock().unwrap().is_empty());

        drop(manager);
        drop(sidecar_stdin);
        let _ = sink.wait();
    }

    #[cfg(unix)]
    #[test]
    fn delegated_manager_terminate_all_kills_active_child() {
        let mut sink = Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let sidecar_stdin = Arc::new(Mutex::new(sink.stdin.take().unwrap()));
        let closed = Arc::new(AtomicBool::new(false));
        let root = tempfile::tempdir().unwrap();
        let manager = Arc::new(DelegatedSubprocessManager::new(
            DelegatedHostContext {
                plugin_id: "mcp".into(),
                storage_root: root.path().to_path_buf(),
                sandbox_enabled: true,
                workspace: root.path().to_path_buf(),
                extra_writable: Vec::new(),
                denied_read_paths: Vec::new(),
                environment_blocklist: Vec::new(),
                effective_temp_dir: None,
                allow_network: true,
                resource_limits: None,
                rules: vec![sample_rule()],
            },
            Arc::clone(&sidecar_stdin),
            Arc::clone(&closed),
        ));

        let mut cmd = Command::new("/bin/sleep");
        cmd.arg("30")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        configure_process_lifecycle(&mut cmd).unwrap();
        let child = cmd.spawn().unwrap();
        let pid = child.id();
        let child = Arc::new(Mutex::new(child));
        let (stdin_tx, _stdin_rx) = mpsc::channel();
        manager.children.lock().unwrap().insert(
            "sleep-1".into(),
            ActiveDelegatedChild {
                child: Arc::clone(&child),
                pid,
                stdin_tx,
            },
        );

        manager.terminate_all();
        assert!(manager.children.lock().unwrap().is_empty());
        assert!(
            child.lock().unwrap().try_wait().unwrap().is_some(),
            "terminate_all 后委托子进程必须已退出并回收"
        );

        drop(manager);
        drop(sidecar_stdin);
        let _ = sink.wait();
    }
}
