//! 通过认证 stdio 调用宿主开放的工具，不在插件内解析路径或发放授权。
use crate::host_call::{call, send};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::time::Duration;
use tiangong_llm::tool::ToolSpec;

pub async fn list() -> Result<Vec<ToolSpec>> {
    Ok(serde_json::from_value(call("tool.list", json!({})).await?)?)
}
struct Pending {
    id: String,
    done: bool,
}
impl Drop for Pending {
    fn drop(&mut self) {
        if !self.done {
            let _ = send(
                scru128::new().to_string(),
                "tool.cancel",
                json!({"id":self.id}),
            );
        }
    }
}
/// 丢弃 future 时释放宿主任务。用户确认期间不占住请求通道。
pub async fn invoke(name: &str, arguments: Value) -> Result<Value> {
    let mut job = Pending {
        id: scru128::new().to_string(),
        done: false,
    };
    let accepted = call(
        "tool.invoke",
        json!({"id":job.id,"name":name,"arguments":arguments}),
    )
    .await?;
    ensure!(accepted["accepted"] == true, "工具请求未受理");
    loop {
        let mut view = call("tool.next", json!({"id":job.id})).await?;
        if view["done"] == true {
            job.done = true;
            if let Some(error) = view["error"].as_str() {
                bail!("{error}");
            }
            return Ok(view.get_mut("result").context("缺少工具结果")?.take());
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}
