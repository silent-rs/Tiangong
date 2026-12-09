//! 进程级共享 tokio runtime + turn task 管理。
//!
//! 所有 TiangongCore 的 turn task 都跑在这个共享 runtime 上。
//! turn task 在 deliver(Message) 空闲起轮时 spawn，结束（含取消）后自动清理。
//!
//! runtime 必须是 multi-thread：LLM crate 的 `provider_client` 内部使用
//! `tokio::task::block_in_place`（仅在 multi-thread runtime 可用）。

use std::collections::HashMap;
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};

use tokio::runtime::Runtime;
use tokio::sync::mpsc::{self, UnboundedReceiver, UnboundedSender};
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::core::command::Command;
use crate::core::plugin::PluginFeedbackTx;
use crate::turn_context::TurnContext;

/// 共享 runtime 的 worker 线程数。
const WORKER_THREADS: usize = 2;

static SHARED_RUNTIME: OnceLock<Runtime> = OnceLock::new();

/// turn task 注册表: session_id → 当前代任务。
///
/// cmd_tx 的生命周期与 turn task 绑定。turn task 内部持有 cmd_rx，
/// deliver 侧通过 send_command 投递到活跃 turn task；任务结束移除条目后
/// 迟到命令发送失败（天然反馈封口）。
struct TurnTask {
    generation: u64,
    cmd_tx: UnboundedSender<Command>,
    handle: JoinHandle<()>,
}

type TurnTaskMap = HashMap<String, TurnTask>;

static TURN_TASKS: OnceLock<Mutex<TurnTaskMap>> = OnceLock::new();
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

fn turn_tasks() -> &'static Mutex<TurnTaskMap> {
    TURN_TASKS.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 获取进程级共享 tokio runtime。
pub fn shared_runtime() -> &'static Runtime {
    SHARED_RUNTIME.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(WORKER_THREADS)
            .enable_all()
            .build()
            .expect("创建共享 tokio runtime 失败")
    })
}

/// 为已经构建完成的 [`TurnContext`] 创建命令通道并 Spawn turn task。
///
/// 本函数先把本轮 feedback 通道注入 Context 中的插件，再调用 `future_factory`
/// 同步完成任务启动前的准备并生成 Future。只有上述步骤全部成功后才注册并启动任务，
/// 避免留下半初始化运行态。
///
/// turn task 正常结束时，wrapper 会按任务代际立即清理；panic 的任务保留在表中，
/// 供关闭路径等待并上报。
///
/// 反馈通道天然随任务生死：turn 结束通道关闭，插件侧投递失败即丢弃，
/// 因此插件的主动反馈只在任务运行期生效；非 Agent 任务（手动压缩）
/// 在 [`run_manual`](crate::react::compression::ContextCompression::run_manual)
/// 中只接受引导消息与取消类命令，其余信号不接受。
pub fn spawn_turn<F, Fut>(
    context: TurnContext,
    future_factory: F,
) -> Result<(), crate::core::CoreError>
where
    F: FnOnce(TurnContext, UnboundedReceiver<Command>) -> Result<Fut, crate::core::CoreError>,
    Fut: Future<Output = ()> + Send + 'static,
{
    let session_id = context.session.id.clone();
    if is_running(&session_id) {
        return Err(crate::core::CoreError::Busy);
    }
    let (cmd_tx, cmd_rx) = mpsc::unbounded_channel::<Command>();
    for plugin in &context.plugins {
        plugin.set_feedback_tx(PluginFeedbackTx::new(cmd_tx.clone()));
    }
    let future = future_factory(context, cmd_rx)?;

    let generation = NEXT_GENERATION.fetch_add(1, Ordering::Relaxed);
    let (start_tx, start_rx) = oneshot::channel();
    let sid = session_id.clone();
    let handle = shared_runtime().spawn(async move {
        if start_rx.await.is_ok() {
            future.await;
        }
        remove_turn_if_current(&sid, generation);
    });
    let mut tasks = turn_tasks()
        .lock()
        .map_err(|_| crate::core::CoreError::WorkerStopped)?;
    if let Some(task) = tasks.get(&session_id) {
        handle.abort();
        return Err(if task.handle.is_finished() {
            crate::core::CoreError::WorkerPanicked
        } else {
            crate::core::CoreError::Busy
        });
    }
    tasks.insert(
        session_id,
        TurnTask {
            generation,
            cmd_tx,
            handle,
        },
    );
    drop(tasks);
    start_tx
        .send(())
        .map_err(|_| crate::core::CoreError::WorkerStopped)
}

/// 向当前活跃任务发送命令（取消、工具注入和运行配置更新等）。
///
/// 无活跃任务或命令通道已关闭时返回 false（命令被忽略）。
pub fn send_command(session_id: &str, cmd: Command) -> bool {
    try_send_command(session_id, cmd).is_ok()
}

/// 原子尝试向当前活跃任务发送命令；无活跃任务或通道已关闭时归还命令所有权，
/// 供调用方安全回落到空闲起轮（消除 `is_running` + `send_command` 两步 TOCTOU）。
pub fn try_send_command(session_id: &str, cmd: Command) -> Result<(), Command> {
    if let Ok(tasks) = turn_tasks().lock()
        && let Some(task) = tasks.get(session_id)
        && !task.handle.is_finished()
    {
        return task.cmd_tx.send(cmd).map_err(|err| err.0);
    }
    Err(cmd)
}

/// 在 `TURN_TASKS` 锁内原子关闭当前任务的 `cmd_rx` 并注销活跃槽位。
///
/// - 锁前调用 `try_send_command` 的消息必然进入 `cmd_rx`，随后的 `try_recv()`
///   排空循环可完整取出，绝不静默丢弃；
/// - 锁后调用 `try_send_command` / `deliver` 的消息必然看到槽位已释放，直接走
///   `start_user_turn` 起新轮，绝不会撞上已关闭通道返回 `WorkerStopped`。
/// - 仅当注册表条目对应本 `cmd_rx`（`cmd_tx.is_closed()` 为真）时移除，
///   避免误删已被后继代际替换的新任务槽。
pub fn close_and_release_turn(session_id: &str, cmd_rx: &mut UnboundedReceiver<Command>) {
    if let Ok(mut tasks) = turn_tasks().lock() {
        cmd_rx.close();
        if tasks
            .get(session_id)
            .is_some_and(|task| task.cmd_tx.is_closed())
        {
            tasks.remove(session_id);
        }
    } else {
        cmd_rx.close();
    }
}

fn remove_turn_if_current(session_id: &str, generation: u64) {
    if let Ok(mut tasks) = turn_tasks().lock()
        && tasks
            .get(session_id)
            .is_some_and(|task| task.generation == generation)
    {
        tasks.remove(session_id);
    }
}

/// 立即注销指定会话的活跃任务条目。
///
/// 供任务 wrapper 在结束前需要后继动作（如手动压缩被用户消息打断后起新轮）时
/// 腾出注册表槽位使用；普通结束路径无需调用（wrapper 自动按代际清理）。
pub fn release_agent(session_id: &str) {
    if let Ok(mut tasks) = turn_tasks().lock() {
        tasks.remove(session_id);
    }
}

/// 取消并等待指定 session 的活跃 turn 完成。
pub fn cancel_and_join(session_id: &str) -> Result<(), crate::core::CoreError> {
    let handle = {
        let mut tasks = turn_tasks()
            .lock()
            .map_err(|_| crate::core::CoreError::WorkerStopped)?;
        let Some(task) = tasks.remove(session_id) else {
            return Ok(());
        };
        let _ = task.cmd_tx.send(Command::Cancel);
        task.handle
    };

    std::thread::scope(|scope| {
        scope
            .spawn(move || shared_runtime().block_on(handle))
            .join()
            .map_err(|_| crate::core::CoreError::WorkerPanicked)?
            .map_err(|_| crate::core::CoreError::WorkerPanicked)
    })
}

/// 查询指定 session 是否有活跃的 turn task。
pub fn is_running(session_id: &str) -> bool {
    if let Ok(tasks) = turn_tasks().lock() {
        tasks
            .get(session_id)
            .is_some_and(|task| !task.handle.is_finished())
    } else {
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn close_and_release_turn_preserves_prior_commands_and_rejects_after() {
        let sid = format!("shared-runtime-close-{}", scru128::new());
        let (cmd_tx, mut cmd_rx) = mpsc::unbounded_channel::<Command>();
        let (hold_tx, hold_rx) = oneshot::channel::<()>();
        let handle = shared_runtime().spawn(async move {
            let _ = hold_rx.await;
        });
        {
            let mut tasks = turn_tasks().lock().unwrap();
            tasks.insert(
                sid.clone(),
                TurnTask {
                    generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
                    cmd_tx,
                    handle,
                },
            );
        }

        // 关闭前投递的命令必须进入队列且可完整排空。
        let before = tiangong_types::Message::user_prepared(
            "before-close",
            vec![tiangong_types::ContentBlock::text("前一条")],
        );
        assert!(
            try_send_command(
                &sid,
                Command::InjectUserMessage {
                    message: Box::new(before),
                },
            )
            .is_ok()
        );

        close_and_release_turn(&sid, &mut cmd_rx);
        assert!(!is_running(&sid), "关闭后槽位应立即释放");

        // 关闭后投递必须返回 Err(cmd) 归还所有权，不再向已关闭通道发送。
        let after = tiangong_types::Message::user_prepared(
            "after-close",
            vec![tiangong_types::ContentBlock::text("后一条")],
        );
        let returned = try_send_command(
            &sid,
            Command::InjectUserMessage {
                message: Box::new(after),
            },
        );
        assert!(
            matches!(
                returned,
                Err(Command::InjectUserMessage { message }) if message.id == "after-close"
            ),
            "关闭后应归还命令所有权以便调用方回落到 start_user_turn"
        );

        // 关闭前进入通道的命令仍可无损取出。
        let drained = cmd_rx.try_recv().expect("关闭前投递的命令不得丢失");
        assert!(matches!(
            drained,
            Command::InjectUserMessage { message } if message.id == "before-close"
        ));
        assert!(cmd_rx.try_recv().is_err());

        let _ = hold_tx.send(());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn close_and_release_turn_does_not_remove_newer_generation() {
        let sid = format!("shared-runtime-gen-{}", scru128::new());
        let (_old_tx, mut old_rx) = mpsc::unbounded_channel::<Command>();
        let (new_tx, _new_rx) = mpsc::unbounded_channel::<Command>();
        let (hold_tx, hold_rx) = oneshot::channel::<()>();
        let handle = shared_runtime().spawn(async move {
            let _ = hold_rx.await;
        });
        {
            let mut tasks = turn_tasks().lock().unwrap();
            tasks.insert(
                sid.clone(),
                TurnTask {
                    generation: NEXT_GENERATION.fetch_add(1, Ordering::Relaxed),
                    cmd_tx: new_tx,
                    handle,
                },
            );
        }

        // 旧代际关闭自身的 old_rx，不得误删已注册的新代际槽位。
        close_and_release_turn(&sid, &mut old_rx);
        assert!(is_running(&sid), "新代际活跃任务不得被旧代际误删");

        release_agent(&sid);
        let _ = hold_tx.send(());
    }
}
