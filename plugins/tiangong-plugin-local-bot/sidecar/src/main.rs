//! Local Bot: one supervised local audio worker. No provider credentials or LLM client here.
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{path::PathBuf, process::Stdio, sync::Arc, time::Duration};
use tiangong_plugin_sidecar::{
    SidecarConfig, SidecarService,
    protocol::{ErrorCode, HANDSHAKE_OPERATION, PROTOCOL_VERSION, Request, Response},
};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines},
    process::{Child, ChildStdout, Command},
    sync::Mutex,
    time::{Instant, timeout},
};

// Ship the tested engine modules in the signed binary, not as editable scripts in data/.
fn engine_modules() -> Value {
    macro_rules! modules {
        ($($name:literal),*) => {json!({$($name:include_str!(concat!("../../../../mvp_validation/",$name,".py"))),*})};
    }
    modules!(
        "common",
        "live",
        "fixtures",
        "h1_vad",
        "h2_smartturn",
        "h3_endpoint_policy",
        "h5_speaker",
        "h7_tts",
        "h8_asr",
        "h9_fsm_test",
        "h10_e2e",
        "discussion",
        "diarization",
        "echo"
    )
}

struct Worker {
    child: Child,
    lines: Lines<BufReader<ChildStdout>>,
    owner: String,
    last: Instant,
}

impl Worker {
    async fn launch(root: PathBuf, owner: String, options: &Value) -> Result<Self> {
        let python = root.join(if cfg!(windows) {
            ".venv/Scripts/python.exe"
        } else {
            ".venv/bin/python"
        });
        ensure!(
            python.is_file() && root.join("models/vad.onnx").is_file(),
            "请先配置 Local Bot 本地语音环境（data/local-bot/voice）"
        );
        let mut cmd = Command::new(python);
        cmd.current_dir(&root)
            .args(["-I", "-u", "-c", include_str!("worker.py")])
            .arg(options.to_string())
            .env_clear();
        for key in [
            "HOME",
            "USERPROFILE",
            "SYSTEMROOT",
            "LOCALAPPDATA",
            "TEMP",
            "TMP",
            "TMPDIR",
            "LANG",
            "PATH",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .context("启动语音进程失败")?;
        let modules = format!("{}\n", engine_modules());
        timeout(
            Duration::from_secs(4),
            child
                .stdin
                .as_mut()
                .context("缺少输入管道")?
                .write_all(modules.as_bytes()),
        )
        .await??;
        let lines = BufReader::new(child.stdout.take().context("缺少语音输出管道")?).lines();
        Ok(Self {
            child,
            lines,
            owner,
            last: Instant::now(),
        })
    }
    async fn stop(mut self) {
        let _ = self.child.kill().await;
        let _ = self.child.wait().await;
    }
}

#[derive(Default)]
struct Bot(Mutex<Option<Worker>>);
impl Bot {
    async fn reap_expired(&self) {
        let mut slot = self.0.lock().await;
        if slot
            .as_ref()
            .is_some_and(|w| w.last.elapsed() > Duration::from_secs(5))
            && let Some(w) = slot.take()
        {
            w.stop().await;
        }
    }

    async fn handle(&self, op: &str, args: Value) -> Result<Value> {
        if op == HANDSHAKE_OPERATION {
            return Ok(json!({
                "plugin_id": "local-bot",
                "plugin_version": env!("CARGO_PKG_VERSION"),
                "sidecar_version": env!("CARGO_PKG_VERSION"),
                "protocol_version": PROTOCOL_VERSION,
                "business_protocol": 1,
                "capabilities": [],
                "instance_id": format!("local-bot-{}",std::process::id()),
                "status": "ready"
            }));
        }
        let owner = args["owner"]
            .as_str()
            .filter(|x| !x.is_empty() && x.len() <= 80)
            .context("缺少语音实例标识")?;
        let mut slot = self.0.lock().await;
        if op == "start" {
            ensure!(slot.is_none(), "已有语音实例，请先停止");
            let dir =
                std::env::var_os("TIANGONG_PLUGIN_STORAGE_DATA_DIR").context("缺少插件数据目录")?;
            let options = json!({
                "tts": if args["tts"] == "tensa" { "tensa" } else { "piper" },
                "discussion": args["discussion"] == true,
                "share": args["share"] == true,
                "aec": args["aec"] == true
            });
            *slot = Some(
                Worker::launch(PathBuf::from(dir).join("voice"), owner.to_owned(), &options)
                    .await?,
            );
            return Ok(json!({}));
        }
        let w = slot.as_mut().context("语音未启动")?;
        ensure!(w.owner == owner, "语音实例已变更");
        match op {
            "stop" => {
                if let Some(worker) = slot.take() {
                    worker.stop().await;
                }
            }
            "poll" => {
                w.last = Instant::now();
                match timeout(Duration::from_millis(80), w.lines.next_line()).await {
                    Ok(Ok(Some(line))) => return Ok(serde_json::from_str(&line)?),
                    Ok(_) => {
                        if let Some(worker) = slot.take() {
                            worker.stop().await;
                        }
                        bail!("语音已退出，请检查依赖、设备和权限")
                    }
                    Err(_) => {}
                }
            }
            "reply" => {
                let text = args["text"].as_str().context("缺少回复")?;
                ensure!(text.len() <= 16384, "语音回复过长");
                let line = format!("{}\n", json!({"text":text,"turn":args["turn"].as_u64()}));
                timeout(
                    Duration::from_secs(1),
                    w.child
                        .stdin
                        .as_mut()
                        .context("语音管道已关闭")?
                        .write_all(line.as_bytes()),
                )
                .await??;
            }
            _ => bail!("未知操作"),
        }
        Ok(json!({}))
    }
}
#[async_trait::async_trait]
impl SidecarService for Bot {
    async fn dispatch(&self, r: Request) -> Response {
        if r.protocol_version != PROTOCOL_VERSION {
            return Response::error(r.request_id, ErrorCode::ProtocolMismatch, "协议不符", false);
        }
        match self.handle(&r.operation, r.payload).await {
            Ok(v) => Response::success(r.request_id, v),
            Err(e) => Response::error(r.request_id, ErrorCode::ServiceError, e.to_string(), false),
        }
    }
}
#[tokio::main]
async fn main() -> Result<()> {
    tiangong_plugin_sidecar::run(SidecarConfig::new("local-bot"), || {
        let bot = Arc::new(Bot::default());
        let weak = Arc::downgrade(&bot);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(bot) = weak.upgrade() else { break };
                bot.reap_expired().await;
            }
        });
        Ok(bot)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn handshake_and_rejected_commands() {
        let bot = Bot::default();
        let hello = bot.handle(HANDSHAKE_OPERATION, json!({})).await.unwrap();
        assert_eq!(hello["plugin_id"], "local-bot");
        assert!(bot.handle("start", json!({})).await.is_err());
        assert!(bot.handle("reply", json!({"owner":"demo"})).await.is_err());
    }

    #[tokio::test]
    #[ignore = "uses prepared voice environment, no microphone"]
    async fn lost_ui_reaps_blocked_worker() {
        let bot = Bot::default();
        let root = std::env::var_os("LOCAL_BOT_TEST_VOICE")
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../mvp_validation")
            });
        let mut w = Worker::launch(
            root,
            "demo".into(),
            &json!({"tts":"piper","discussion":false,"wait_probe":true}),
        )
        .await
        .unwrap();
        let ready = timeout(Duration::from_secs(20), w.lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&ready).unwrap()["kind"],
            "ready"
        );
        w.last = Instant::now() - Duration::from_secs(6);
        // Keep a live handle to the actual pipe to check for a broken pipe after cleanup.
        let reader = w.child.stdin.take().unwrap();
        *bot.0.lock().await = Some(w);
        timeout(Duration::from_secs(3), bot.reap_expired())
            .await
            .unwrap();
        assert!(bot.0.lock().await.is_none());
        let mut reader = reader;
        assert!(reader.write_all(b"{}\n").await.is_err());
    }

    #[tokio::test]
    #[ignore = "requires mvp_validation models and Python venv; no physical devices"]
    async fn speech_roundtrip_without_devices() {
        let bot = Bot::default();
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../mvp_validation")
            .canonicalize()
            .unwrap();
        let w = Worker::launch(
            root,
            "demo".into(),
            &json!({"tts":"piper","probe":true,"discussion":false}),
        )
        .await
        .unwrap();
        *bot.0.lock().await = Some(w);
        assert!(bot.handle("stop", json!({"owner":"wrong"})).await.is_err());
        let mut heard = false;
        for _ in 0..300 {
            let event = bot.handle("poll", json!({"owner":"demo"})).await.unwrap();
            match event["kind"].as_str() {
                Some("input") => {
                    assert!(event["text"].as_str().unwrap().contains("北京"));
                    heard = true;
                    for text in ["你好，收到。", ""] {
                        bot.handle("reply", json!({"owner":"demo","turn":0,"text":text}))
                            .await
                            .unwrap();
                    }
                }
                Some("probe") => {
                    assert!(heard && event["samples"].as_u64().unwrap() > 0);
                    bot.handle("stop", json!({"owner":"demo"})).await.unwrap();
                    assert!(bot.0.lock().await.is_none());
                    return;
                }
                Some("error") => panic!("{event}"),
                _ => {}
            }
        }
        panic!("voice worker timed out");
    }
}
