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
    tokio::time::timeout(Duration::from_secs(8), rx)
        .await
        .context("宿主服务未响应")?
        .context("宿主连接关闭")?
}
