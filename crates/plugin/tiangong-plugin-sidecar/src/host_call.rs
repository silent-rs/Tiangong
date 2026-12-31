//! stdio 反向调用共用一个写队列和响应表；请求取消时清除等待者。
use crate::protocol::IpcFrame;
use anyhow::{Context, Result, anyhow};
use serde_json::Value;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};
use tokio::sync::{mpsc, oneshot};

type Replies = Mutex<HashMap<String, oneshot::Sender<Result<Value>>>>;
static PENDING: OnceLock<Replies> = OnceLock::new();
static OUT: OnceLock<mpsc::Sender<IpcFrame>> = OnceLock::new();

pub(crate) fn init(writer: Arc<tokio::sync::Mutex<tokio::io::Stdout>>) {
    let (tx, mut rx) = mpsc::channel(32);
    if OUT.set(tx).is_err() {
        return;
    }
    // 所有写操作在服务 runtime 上完整执行。Core 取消时不能留下半帧 JSON。
    tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            if crate::stdio::write_frame(&writer, &frame).await.is_err() {
                break;
            }
        }
        if let Some(p) = PENDING.get() {
            p.lock().unwrap().clear();
        }
    });
}
pub(crate) fn reply(id: &str, result: Option<Value>, error: Option<String>) {
    if let Some(p) = PENDING.get()
        && let Some(tx) = p.lock().unwrap().remove(id)
    {
        let _ = tx.send(match error {
            Some(e) => Err(anyhow!(e)),
            None => result.context("宿主响应为空"),
        });
    }
}
struct Pending(String);
impl Drop for Pending {
    fn drop(&mut self) {
        if let Some(p) = PENDING.get() {
            p.lock().unwrap().remove(&self.0);
        }
    }
}
pub(crate) fn send(id: String, method: &str, payload: Value) -> Result<()> {
    OUT.get()
        .context("当前能力需要支持反向调用的 stdio 宿主")?
        .try_send(IpcFrame::HostCall {
            request_id: id,
            method: method.into(),
            payload,
        })
        .map_err(|_| anyhow!("宿主调用队列不可用"))
}
pub(crate) async fn call(method: &str, payload: Value) -> Result<Value> {
    let id = Pending(scru128::new().to_string());
    let (tx, rx) = oneshot::channel();
    PENDING
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .insert(id.0.clone(), tx);
    send(id.0.clone(), method, payload)?;
    // 切换模型前可能先整理长上下文。发送成功后，放弃等待并不能撤销派工。
    let dispatch = method == "manager.dispatch_work";
    let limit = Duration::from_secs(if dispatch { 300 } else { 8 });
    wait_for_reply(rx, limit, dispatch).await
}
async fn wait_for_reply(
    rx: oneshot::Receiver<Result<Value>>,
    limit: Duration,
    dispatch: bool,
) -> Result<Value> {
    match tokio::time::timeout(limit, rx).await {
        Ok(Ok(result)) => result,
        _ if dispatch => Err(anyhow!(
            "派工回执超时或连接关闭，受理状态未知，请查询任务，切勿自动重派"
        )),
        Ok(Err(_)) => Err(anyhow!("宿主连接关闭")),
        Err(_) => Err(anyhow!("宿主服务未响应")),
    }
}

#[tokio::test]
async fn dispatch_only_reports_unknown_when_reply_is_lost() {
    let (tx, rx) = oneshot::channel();
    let timeout = wait_for_reply(rx, Duration::ZERO, true).await.unwrap_err();
    assert!(timeout.to_string().contains("受理状态未知"));
    drop(tx);
    let (tx, rx) = oneshot::channel();
    drop(tx);
    let closed = wait_for_reply(rx, Duration::ZERO, true).await.unwrap_err();
    assert!(closed.to_string().contains("受理状态未知"));
    let (tx, rx) = oneshot::channel();
    tx.send(Err(anyhow!("模型已失效"))).unwrap();
    let rejected = wait_for_reply(rx, Duration::ZERO, true).await.unwrap_err();
    assert_eq!(rejected.to_string(), "模型已失效");
}
