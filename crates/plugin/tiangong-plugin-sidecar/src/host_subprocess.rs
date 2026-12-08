//! 宿主委托子进程桥接（sidecar 侧通用客户端）。
//!
//! 本模块保持完全业务中立：不包含任何具体插件或外部程序知识，只负责在
//! `stdio` 传输模式下复用宿主与 sidecar 之间的既定帧通道，请求宿主在独立
//! 沙箱路径启动经宿主校验的外部可执行文件，并代理其 `stdin` / `stdout` /
//! `stderr` 与生命周期终止。
//!
//! 兼容性：宿主仅在沙箱启用且存在委托策略时注入
//! [`crate::env::HOST_SUBPROCESS_BRIDGE_ENV`]；旧宿主、关闭沙箱或非 stdio
//! 模式时 [`is_available`] 返回 `false`，调用方零开销回退本地启动。

use std::collections::{BTreeMap, HashMap};
use std::io;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::task::{Context, Poll};
use std::time::Duration;

use anyhow::{Result, anyhow};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::sync::{mpsc, oneshot};

use crate::env::HOST_SUBPROCESS_BRIDGE_ENV;
use crate::protocol::{HostSubprocessSpawn, HostSubprocessSpawnStatus, IpcFrame, SubprocessStream};

/// 单帧 stdin 写入分片上限（原始字节），避免单行 JSON 帧过大。
const MAX_INPUT_CHUNK_BYTES: usize = 16 * 1024;
/// 等待宿主校验并启动委托子进程的兜底上限。
const SPAWN_REPLY_TIMEOUT: Duration = Duration::from_secs(20);

/// 委托启动请求参数（仅描述候选程序与调用参数，不含任何策略字段）。
#[derive(Debug, Clone)]
pub struct HostSubprocessRequest {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
    pub cwd: Option<PathBuf>,
}

/// 委托启动尝试结果。
pub enum TrySpawnOutcome {
    /// 宿主校验通过并已在独立沙箱路径启动，返回代理句柄。
    Spawned(HostSubprocess),
    /// 目标未命中宿主授权策略或未通过签名/参数校验，调用方应沿用默认沙箱直启。
    Rejected(String),
    /// 当前运行形态不提供宿主委托通道（旧宿主、未进沙箱或非 stdio 传输）。
    Unavailable,
}

/// 宿主已启动的委托子进程代理句柄。
pub struct HostSubprocess {
    pub stdin: HostSubprocessStdin,
    pub stdout: HostSubprocessStream,
    pub stderr: HostSubprocessStream,
    pub kill_guard: HostSubprocessKillGuard,
}

/// 委托子进程的 stdin 写端（`AsyncWrite`）。drop 或 shutdown 自动发关闭帧。
pub struct HostSubprocessStdin {
    spawn_id: String,
    outbound: mpsc::UnboundedSender<IpcFrame>,
    closed: AtomicBool,
}

impl HostSubprocessStdin {
    fn close_once(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            let _ = self.outbound.send(IpcFrame::HostSubprocessCloseInput {
                spawn_id: self.spawn_id.clone(),
            });
        }
    }
}

impl Drop for HostSubprocessStdin {
    fn drop(&mut self) {
        self.close_once();
    }
}

impl AsyncWrite for HostSubprocessStdin {
    fn poll_write(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if self.closed.load(Ordering::Acquire) {
            return Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "委托子进程 stdin 已关闭",
            )));
        }
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        let len = buf.len().min(MAX_INPUT_CHUNK_BYTES);
        let encoded = BASE64.encode(&buf[..len]);
        match self.outbound.send(IpcFrame::HostSubprocessInput {
            spawn_id: self.spawn_id.clone(),
            data: encoded,
        }) {
            Ok(()) => Poll::Ready(Ok(len)),
            Err(_) => Poll::Ready(Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "宿主委托子进程通道已断开",
            ))),
        }
    }

    fn poll_flush(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Poll::Ready(Ok(()))
    }

    fn poll_shutdown(self: Pin<&mut Self>, _cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.close_once();
        Poll::Ready(Ok(()))
    }
}

/// 委托子进程的 stdout / stderr 读端（`AsyncRead`）。
pub struct HostSubprocessStream {
    rx: mpsc::UnboundedReceiver<Vec<u8>>,
    buffered: Vec<u8>,
    offset: usize,
}

impl HostSubprocessStream {
    fn new(rx: mpsc::UnboundedReceiver<Vec<u8>>) -> Self {
        Self {
            rx,
            buffered: Vec::new(),
            offset: 0,
        }
    }
}

impl AsyncRead for HostSubprocessStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if buf.remaining() == 0 {
            return Poll::Ready(Ok(()));
        }
        loop {
            if self.offset < self.buffered.len() {
                let remaining = &self.buffered[self.offset..];
                let to_copy = remaining.len().min(buf.remaining());
                buf.put_slice(&remaining[..to_copy]);
                self.offset += to_copy;
                if self.offset >= self.buffered.len() {
                    self.buffered.clear();
                    self.offset = 0;
                }
                return Poll::Ready(Ok(()));
            }
            match self.rx.poll_recv(cx) {
                Poll::Ready(Some(chunk)) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    self.buffered = chunk;
                    self.offset = 0;
                }
                Poll::Ready(None) => return Poll::Ready(Ok(())),
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

/// 委托子进程终止守卫：显式调用 [`Self::kill`] 或 drop 时通知宿主终止并回收进程树。
#[derive(Clone)]
pub struct HostSubprocessKillGuard {
    spawn_id: String,
    outbound: mpsc::UnboundedSender<IpcFrame>,
    killed: Arc<AtomicBool>,
}

impl HostSubprocessKillGuard {
    pub fn kill(&self) {
        if !self.killed.swap(true, Ordering::AcqRel) {
            remove_active(&self.spawn_id);
            let _ = self.outbound.send(IpcFrame::HostSubprocessKill {
                spawn_id: self.spawn_id.clone(),
            });
        }
    }
}

impl Drop for HostSubprocessKillGuard {
    fn drop(&mut self) {
        self.kill();
    }
}

struct ActiveSubprocess {
    spawn_reply: Option<oneshot::Sender<HostSubprocessSpawnStatus>>,
    stdout_tx: Option<mpsc::UnboundedSender<Vec<u8>>>,
    stderr_tx: Option<mpsc::UnboundedSender<Vec<u8>>>,
}

static OUTBOUND: OnceLock<RwLock<Option<mpsc::UnboundedSender<IpcFrame>>>> = OnceLock::new();
static ACTIVE: OnceLock<Mutex<HashMap<String, ActiveSubprocess>>> = OnceLock::new();

fn outbound_slot() -> &'static RwLock<Option<mpsc::UnboundedSender<IpcFrame>>> {
    OUTBOUND.get_or_init(|| RwLock::new(None))
}

fn active_map() -> &'static Mutex<HashMap<String, ActiveSubprocess>> {
    ACTIVE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn remove_active(spawn_id: &str) {
    if let Ok(mut map) = active_map().lock() {
        map.remove(spawn_id);
    }
}

/// stdio 模式启动时注册出站通道；返回接收端交由认证完成后的写任务消费。
pub(crate) fn init_bridge() -> mpsc::UnboundedReceiver<IpcFrame> {
    let (tx, rx) = mpsc::unbounded_channel();
    if let Ok(mut slot) = outbound_slot().write() {
        *slot = Some(tx);
    }
    rx
}

/// 当前 sidecar 是否具备宿主委托子进程通道。
pub fn is_available() -> bool {
    if std::env::var(HOST_SUBPROCESS_BRIDGE_ENV).ok().as_deref() != Some("1") {
        return false;
    }
    outbound_sender().is_some()
}

fn outbound_sender() -> Option<mpsc::UnboundedSender<IpcFrame>> {
    outbound_slot()
        .read()
        .ok()
        .and_then(|slot| slot.clone())
        .filter(|sender| !sender.is_closed())
}

struct PendingSpawnCleanup {
    spawn_id: String,
    outbound: mpsc::UnboundedSender<IpcFrame>,
    armed: bool,
}

impl Drop for PendingSpawnCleanup {
    fn drop(&mut self) {
        if self.armed {
            remove_active(&self.spawn_id);
            let _ = self.outbound.send(IpcFrame::HostSubprocessKill {
                spawn_id: self.spawn_id.clone(),
            });
        }
    }
}

/// 请求宿主校验并在独立沙箱路径启动指定候选可执行文件。
///
/// - 返回 `Ok(TrySpawnOutcome::Unavailable)`：未开放桥接，调用方直接走本地启动；
/// - 返回 `Ok(TrySpawnOutcome::Rejected(_))`：目标未命中宿主策略或未通过签名/参数
///   校验，调用方应沿用默认沙箱直启；
/// - 返回 `Ok(TrySpawnOutcome::Spawned(_))`：目标已校验并在独立沙箱启动；
/// - 返回 `Err(_)`：目标已通过授权校验，但独立沙箱启动失败（fail-closed）。
pub async fn try_spawn(request: HostSubprocessRequest) -> Result<TrySpawnOutcome> {
    if !is_available() {
        return Ok(TrySpawnOutcome::Unavailable);
    }
    if !request.program.is_absolute() {
        return Ok(TrySpawnOutcome::Rejected(
            "委托目标程序必须是绝对路径".to_string(),
        ));
    }
    let Some(outbound) = outbound_sender() else {
        return Ok(TrySpawnOutcome::Unavailable);
    };

    let spawn_id = format!("subproc-{}", scru128::new());
    let (reply_tx, reply_rx) = oneshot::channel();
    let (stdout_tx, stdout_rx) = mpsc::unbounded_channel();
    let (stderr_tx, stderr_rx) = mpsc::unbounded_channel();

    {
        let mut map = active_map()
            .lock()
            .map_err(|_| anyhow!("宿主委托子进程表锁已损坏"))?;
        map.insert(
            spawn_id.clone(),
            ActiveSubprocess {
                spawn_reply: Some(reply_tx),
                stdout_tx: Some(stdout_tx),
                stderr_tx: Some(stderr_tx),
            },
        );
    }

    let mut cleanup = PendingSpawnCleanup {
        spawn_id: spawn_id.clone(),
        outbound: outbound.clone(),
        armed: true,
    };

    let frame = IpcFrame::HostSubprocessSpawn(HostSubprocessSpawn {
        spawn_id: spawn_id.clone(),
        program: request.program.display().to_string(),
        args: request.args,
        env: request.env,
        cwd: request.cwd.map(|path| path.display().to_string()),
    });
    if outbound.send(frame).is_err() {
        cleanup.armed = false;
        remove_active(&spawn_id);
        return Ok(TrySpawnOutcome::Unavailable);
    }

    let status = match tokio::time::timeout(SPAWN_REPLY_TIMEOUT, reply_rx).await {
        Ok(Ok(status)) => status,
        Ok(Err(_)) => {
            cleanup.armed = false;
            remove_active(&spawn_id);
            return Err(anyhow!("宿主委托子进程通道在等待启动应答期间关闭"));
        }
        Err(_) => {
            return Err(anyhow!("等待宿主校验并启动委托子进程超时"));
        }
    };

    match status {
        HostSubprocessSpawnStatus::Spawned => {
            cleanup.armed = false;
            Ok(TrySpawnOutcome::Spawned(HostSubprocess {
                stdin: HostSubprocessStdin {
                    spawn_id: spawn_id.clone(),
                    outbound: outbound.clone(),
                    closed: AtomicBool::new(false),
                },
                stdout: HostSubprocessStream::new(stdout_rx),
                stderr: HostSubprocessStream::new(stderr_rx),
                kill_guard: HostSubprocessKillGuard {
                    spawn_id,
                    outbound,
                    killed: Arc::new(AtomicBool::new(false)),
                },
            }))
        }
        HostSubprocessSpawnStatus::Rejected { reason } => {
            cleanup.armed = false;
            remove_active(&spawn_id);
            Ok(TrySpawnOutcome::Rejected(reason))
        }
        HostSubprocessSpawnStatus::Error { message } => {
            cleanup.armed = false;
            remove_active(&spawn_id);
            Err(anyhow!(message))
        }
    }
}

/// 收到宿主启动应答帧（由 stdio 读循环同步无阻塞投递）。
pub(crate) fn handle_spawned(spawn_id: &str, status: HostSubprocessSpawnStatus) {
    let reply = active_map().lock().ok().and_then(|mut map| {
        let keep = matches!(status, HostSubprocessSpawnStatus::Spawned);
        if keep {
            map.get_mut(spawn_id)
                .and_then(|entry| entry.spawn_reply.take())
        } else {
            map.remove(spawn_id)
                .and_then(|mut entry| entry.spawn_reply.take())
        }
    });
    if let Some(tx) = reply {
        let _ = tx.send(status);
    }
}

/// 收到宿主转发的子进程输出帧（同步无阻塞投递）。
pub(crate) fn handle_output(spawn_id: &str, stream: SubprocessStream, data_base64: &str) {
    let Ok(bytes) = BASE64.decode(data_base64) else {
        tracing::warn!(spawn_id, "委托子进程输出帧 Base64 解码失败，已丢弃");
        return;
    };
    let sender = active_map().lock().ok().and_then(|map| {
        let entry = map.get(spawn_id)?;
        match stream {
            SubprocessStream::Stdout => entry.stdout_tx.clone(),
            SubprocessStream::Stderr => entry.stderr_tx.clone(),
        }
    });
    if let Some(tx) = sender {
        let _ = tx.send(bytes);
    }
}

/// 收到宿主子进程退出帧：摘除表项并关闭 stdout/stderr 发送端以触发 EOF。
pub(crate) fn handle_exited(spawn_id: &str, _exit_code: Option<i32>) {
    remove_active(spawn_id);
}

/// 宿主连接断开时清理全部挂起与活跃的委托子进程状态。
pub(crate) fn fail_all_pending() {
    if let Ok(mut slot) = outbound_slot().write() {
        *slot = None;
    }
    if let Ok(mut map) = active_map().lock() {
        map.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct BridgeEnvGuard {
        prev: Option<String>,
    }

    impl BridgeEnvGuard {
        fn set(value: Option<&str>) -> Self {
            let prev = std::env::var(HOST_SUBPROCESS_BRIDGE_ENV).ok();
            unsafe {
                match value {
                    Some(v) => std::env::set_var(HOST_SUBPROCESS_BRIDGE_ENV, v),
                    None => std::env::remove_var(HOST_SUBPROCESS_BRIDGE_ENV),
                }
            }
            Self { prev }
        }
    }

    impl Drop for BridgeEnvGuard {
        fn drop(&mut self) {
            fail_all_pending();
            unsafe {
                match &self.prev {
                    Some(v) => std::env::set_var(HOST_SUBPROCESS_BRIDGE_ENV, v),
                    None => std::env::remove_var(HOST_SUBPROCESS_BRIDGE_ENV),
                }
            }
        }
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn unavailable_without_host_env_flag() {
        let _env = BridgeEnvGuard::set(None);
        let _rx = init_bridge();
        assert!(!is_available());
        let outcome = try_spawn(HostSubprocessRequest {
            program: PathBuf::from("/usr/bin/true"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        })
        .await
        .unwrap();
        assert!(matches!(outcome, TrySpawnOutcome::Unavailable));
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn spawned_roundtrip_streams_stdin_stdout_stderr_and_eof() {
        let _env = BridgeEnvGuard::set(Some("1"));
        let mut outbound_rx = init_bridge();
        assert!(is_available());

        let host_task = tokio::spawn(async move {
            let Some(IpcFrame::HostSubprocessSpawn(req)) = outbound_rx.recv().await else {
                panic!("应收到 HostSubprocessSpawn");
            };
            assert_eq!(req.program, "/opt/dbx/dbx-mcp");
            let spawn_id = req.spawn_id.clone();
            handle_spawned(&spawn_id, HostSubprocessSpawnStatus::Spawned);

            let Some(IpcFrame::HostSubprocessInput {
                spawn_id: in_id,
                data,
            }) = outbound_rx.recv().await
            else {
                panic!("应收到 HostSubprocessInput");
            };
            assert_eq!(in_id, spawn_id);
            assert_eq!(BASE64.decode(data).unwrap(), b"ping\n");

            handle_output(&spawn_id, SubprocessStream::Stdout, &BASE64.encode(b"po"));
            handle_output(&spawn_id, SubprocessStream::Stdout, &BASE64.encode(b"ng\n"));
            handle_output(&spawn_id, SubprocessStream::Stderr, &BASE64.encode(b"diag"));
            handle_exited(&spawn_id, Some(0));

            let mut saw_close = false;
            let mut saw_kill = false;
            while let Some(frame) = outbound_rx.recv().await {
                match frame {
                    IpcFrame::HostSubprocessCloseInput { .. } => saw_close = true,
                    IpcFrame::HostSubprocessKill { .. } => {
                        saw_kill = true;
                        break;
                    }
                    _ => {}
                }
            }
            assert!(saw_close);
            assert!(saw_kill);
        });

        let outcome = try_spawn(HostSubprocessRequest {
            program: PathBuf::from("/opt/dbx/dbx-mcp"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        })
        .await
        .unwrap();
        let TrySpawnOutcome::Spawned(mut child) = outcome else {
            panic!("应成功启动");
        };
        child.stdin.write_all(b"ping\n").await.unwrap();
        child.stdin.shutdown().await.unwrap();

        let mut stdout = String::new();
        child.stdout.read_to_string(&mut stdout).await.unwrap();
        assert_eq!(stdout, "pong\n");

        let mut stderr = String::new();
        child.stderr.read_to_string(&mut stderr).await.unwrap();
        assert_eq!(stderr, "diag");

        drop(child);
        host_task.await.unwrap();
    }

    #[tokio::test]
    #[serial_test::serial]
    async fn rejected_and_error_outcomes_are_distinguished() {
        let _env = BridgeEnvGuard::set(Some("1"));
        let mut outbound_rx = init_bridge();

        let reject_host = tokio::spawn(async move {
            let Some(IpcFrame::HostSubprocessSpawn(req)) = outbound_rx.recv().await else {
                panic!("应收到第一次 spawn");
            };
            handle_spawned(
                &req.spawn_id,
                HostSubprocessSpawnStatus::Rejected {
                    reason: "签名不匹配".into(),
                },
            );
            let Some(IpcFrame::HostSubprocessSpawn(req2)) = outbound_rx.recv().await else {
                panic!("应收到第二次 spawn");
            };
            handle_spawned(
                &req2.spawn_id,
                HostSubprocessSpawnStatus::Error {
                    message: "Launcher 缺失".into(),
                },
            );
        });

        let first = try_spawn(HostSubprocessRequest {
            program: PathBuf::from("/tmp/untrusted"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        })
        .await
        .unwrap();
        assert!(matches!(first, TrySpawnOutcome::Rejected(ref reason) if reason == "签名不匹配"));

        let second = try_spawn(HostSubprocessRequest {
            program: PathBuf::from("/opt/dbx/dbx-mcp"),
            args: Vec::new(),
            env: BTreeMap::new(),
            cwd: None,
        })
        .await;
        assert!(
            second
                .err()
                .is_some_and(|error| error.to_string().contains("Launcher 缺失"))
        );

        reject_host.await.unwrap();
    }
}
