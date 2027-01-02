//! Runtime preferences and private model packs. Only catalog entries may initiate transfers.
use crate::models::{FILES, verify};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    fs,
    io::{Read, Write},
    path::Path,
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

pub const TTS: &str = "chotu";
pub const ASR_FILE: &str = "tinyasr_zh_rvq3b.tzf.gz";
pub const TTS_FILE: &str = "chotu_v0_3_stream_i8.ctts";
const HF: &str = "https://huggingface.co/mlpupil/tensa-zoo-models/resolve/2c7417175e5a092b322e733d3b02133b7267f829/";
const STUDIO: &str = "https://raw.githubusercontent.com/tyrchen/tensa-zoo/1ef975c62f4538657eb39b6840739970dc53cb73/studio/public/";
const PACKS: &[(&str, &str)] = &[
    ("asr", "TinyASR rvq3b · 语音识别"),
    ("discussion", "多人分声"),
    (TTS, "Chotu-TTS · 语音播报"),
];
fn supported(id: &str) -> bool {
    matches!(id, "asr" | "discussion") || id == TTS
}
struct Asset {
    name: &'static str,
    url: String,
    size: u64,
    hash: &'static str,
}
fn assets(id: &str) -> Vec<Asset> {
    if id == TTS {
        return [
            (
                TTS_FILE,
                HF,
                "",
                931304,
                "b4e98ffa283160fdc45fab072484fb5485bd608b9498f125925e5e2d35f99191",
            ),
            (
                "vocab.json",
                STUDIO,
                "models/",
                1144,
                "5a648d3e7d4e2a961671c5e01b1a183341fd73859d160ad5b4d6efb9e4624835",
            ),
            (
                "zh_pinyin_ipa.json",
                STUDIO,
                "data/",
                29951,
                "8a748a8a2008deca83911381d7b370d11becc155a8638d382369ee8b4d2f90f5",
            ),
            (
                "en_lexicon.clex",
                STUDIO,
                "data/",
                321570,
                "70ec5d24507afa3163022815da256a4d57a0b803d32f09ac03656891b9e17988",
            ),
            (
                "zf_wenjing.bin",
                STUDIO,
                "models/voices/",
                896,
                "01d4e821ebf3363b0b85cdc13674dd7e51fca751d09a22b727217d197b87c5a6",
            ),
            (
                "zm_zheyuan.bin",
                STUDIO,
                "models/voices/",
                896,
                "511f13b4583ef9b60b43d1c896f46024a15da661f2503ac90d25266b08b615b3",
            ),
        ]
        .into_iter()
        .map(|(name, base, folder, size, hash)| Asset {
            name,
            url: format!("{base}{folder}{name}"),
            size,
            hash,
        })
        .collect();
    }
    let mut files: Vec<_> = FILES
        .iter()
        .filter_map(|&(name, url, hash)| {
            let (group, size) = match name {
                "vad.onnx" => ("asr", 2204103),
                "turn.onnx" => ("asr", 8679182),
                "speaker.onnx" => ("discussion", 28281139),
                "segmentation.onnx" => ("discussion", 5986908),
                _ => return None,
            };
            (group == id).then(|| Asset {
                name,
                url: url.into(),
                size,
                hash,
            })
        })
        .collect();
    if id == "asr" {
        files.push(Asset {
            name: ASR_FILE,
            url: format!("{HF}{ASR_FILE}"),
            size: 26320563,
            hash: "1837921981d83977f859ad6545805d04d67cfd5436a4f6c8269eb442ad2988d2",
        });
    }
    files
}
// Verify the exact bytes consumed, including the compact, untrusted binary lexicon.
pub(super) fn read_asset(root: &Path, id: &str, name: &str) -> Result<Vec<u8>> {
    use sha2::{Digest, Sha256};
    let asset = assets(id)
        .into_iter()
        .find(|f| f.name == name)
        .context("未知语音资源")?;
    let path = dir(root, id).join(name);
    ensure!(regular(&path) == asset.size, "请准备 {name}");
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(asset.size + 1)
        .read_to_end(&mut bytes)?;
    ensure!(
        Sha256::digest(&bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
            == asset.hash,
        "{name} 校验失败，请修复语音资源"
    );
    Ok(bytes)
}
fn regular(path: &Path) -> u64 {
    path.symlink_metadata()
        .ok()
        .filter(|m| m.is_file())
        .map_or(0, |m| m.len())
}
fn dir(root: &Path, id: &str) -> std::path::PathBuf {
    let base = root.join("models");
    if id == TTS { base.join(id) } else { base }
}
pub fn ready(root: &Path, id: &str) -> bool {
    if !supported(id) {
        return false;
    }
    let d = dir(root, id);
    if d.is_symlink() || root.join("models").is_symlink() {
        return false;
    }
    let files = assets(id);
    !files.is_empty() && files.iter().all(|f| regular(&d.join(f.name)) == f.size)
}
// Never silently re-enable cloud submission or playback for an existing local-only/muted user.
fn defaults() -> Value {
    json!({"tts":TTS,"aec":true,"commands":true,"transcribe_only":false,"sense":true})
}
pub fn load(root: &Path) -> Result<Value> {
    let mut cfg = defaults();
    match fs::read(root.join("preferences.json")) {
        Ok(bytes) => {
            let saved: Value = serde_json::from_slice(&bytes)?;
            cfg["transcribe_only"] = json!(
                saved["transcribe_only"]
                    .as_bool()
                    .context("无效的转写偏好")?
            );
            if saved["judge_barge"] == true {
                cfg["judge_barge"] = json!(true);
            }
            if saved["tts"] == "off" {
                cfg["tts"] = json!("off");
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    Ok(cfg)
}
fn save(root: &Path, value: &Value) -> Result<()> {
    ensure!(
        value.as_object().is_some_and(|o| o
            .keys()
            .all(|k| matches!(k.as_str(), "transcribe_only" | "tts" | "judge_barge"))),
        "语音引擎固定，不支持其他配置"
    );
    let mut cfg = load(root).unwrap_or_else(|_| json!({"transcribe_only":true,"tts":"off"}));
    if let Some(v) = value.get("transcribe_only") {
        cfg["transcribe_only"] = json!(v.as_bool().context("无效的转写偏好")?);
    }
    if let Some(v) = value.get("judge_barge") {
        cfg["judge_barge"] = json!(v.as_bool().context("无效的插话偏好")?);
    }
    if let Some(v) = value.get("tts") {
        ensure!(v == "off" || v == TTS, "播报仅支持 Chotu-TTS");
        cfg["tts"] = v.clone();
    }
    fs::create_dir_all(root)?;
    let mut tmp = tempfile::NamedTempFile::new_in(root)?;
    serde_json::to_writer(
        &mut tmp,
        &json!({"tts":cfg["tts"],"transcribe_only":cfg["transcribe_only"],"judge_barge":cfg["judge_barge"]==true}),
    )?;
    tmp.flush()?;
    tmp.persist(root.join("preferences.json"))?;
    Ok(())
}
#[derive(Default)]
struct Transfer {
    progress: Mutex<Value>,
    cancel: AtomicBool,
}
impl Transfer {
    fn check(&self) -> Result<()> {
        ensure!(!self.cancel.load(Ordering::Acquire), "已取消，可继续下载");
        Ok(())
    }
    fn progress(&self, name: &str, n: u64) {
        let mut p = self.progress.lock().unwrap();
        p["file"] = json!(name);
        p["bytes"] = json!(n);
    }
    fn install(&self, root: &Path, id: &str, cache: Option<&Path>) -> Result<()> {
        let d = dir(root, id);
        fs::create_dir_all(root)?;
        ensure!(!root.is_symlink(), "语音目录不可为符号链接");
        let lease = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(root.join("models.lock"))?;
        lease.try_lock().context("另一实例正在准备资源")?;
        ensure!(
            !root.join("models").is_symlink() && !d.is_symlink(),
            "模型目录不可为符号链接"
        );
        fs::create_dir_all(&d)?;
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(120))
            .https_only(true)
            .build()?;
        let mut base = 0;
        for f in assets(id) {
            self.check()?;
            self.progress(f.name, base);
            let path = d.join(f.name);
            if regular(&path) != f.size || verify(&path, f.hash).is_err() {
                let part = path.with_file_name(format!(
                    ".{}.part",
                    path.file_name().unwrap().to_string_lossy()
                ));
                ensure!(!part.is_symlink(), "下载文件路径无效");
                let partial = regular(&part);
                let needed = f.size - if partial <= f.size { partial } else { 0 };
                ensure!(
                    fs2::available_space(&d)? >= needed,
                    "磁盘空间不足，请释放空间后重试"
                );
                if let Some(source) = cache
                    .map(|p| p.join(f.name))
                    .filter(|p| regular(p) == f.size)
                {
                    verify(&source, f.hash)?;
                    fs::copy(source, &part)?;
                } else {
                    self.fetch(&client, &f, &part, base)?;
                }
                self.check()?;
                if let Err(e) = verify(&part, f.hash) {
                    fs::remove_file(&part)?;
                    return Err(e);
                }
                self.check()?;
                fs::rename(part, &path)?;
            }
            self.check()?;
            base += f.size;
            self.progress(f.name, base);
        }
        ensure!(ready(root, id), "资源不完整");
        Ok(())
    }
    fn fetch(
        &self,
        client: &reqwest::blocking::Client,
        f: &Asset,
        part: &Path,
        base: u64,
    ) -> Result<()> {
        const CHUNK: u64 = 4 * 1024 * 1024;
        let mut buf = vec![0; 128 * 1024];
        let mut failures = 0;
        let mut n = regular(part);
        if n > f.size {
            n = 0;
        }
        self.progress(f.name, base + n);
        while n < f.size {
            self.check()?;
            let end = (n + CHUNK).min(f.size) - 1;
            // Use the pinned origin each time: redirects may be signed and expire.
            let mut req = client.get(&f.url).header("Accept-Encoding", "identity");
            if n > 0 || f.size > CHUNK {
                req = req.header("Range", format!("bytes={n}-{end}"));
            }
            let mut resp = match req.send() {
                Ok(resp) => resp,
                Err(e) => {
                    let reason = if e.is_timeout() {
                        "连接超时"
                    } else {
                        "网络或 TLS 连接中断"
                    };
                    self.retry(&mut failures, reason, None)?;
                    continue;
                }
            };
            let status = resp.status().as_u16();
            let limit = match status {
                200 => {
                    // Ignored Range must never silently truncate or redownload a large prefix.
                    ensure!(
                        n == 0,
                        "服务器未接受续传（HTTP 200），已保留断点，请切换网络后重试"
                    );
                    f.size
                }
                206 => {
                    let last = resp
                        .headers()
                        .get("content-range")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.strip_prefix(&format!("bytes {n}-")))
                        .and_then(|v| v.strip_suffix(&format!("/{}", f.size)))
                        .and_then(|v| v.parse::<u64>().ok())
                        .filter(|v| (n..=end).contains(v))
                        .context("服务器返回的续传区间不匹配，未写入该响应")?;
                    last + 1
                }
                408 | 429 | 500 | 502 | 503 | 504 => {
                    let after = resp
                        .headers()
                        .get("retry-after")
                        .and_then(|v| v.to_str().ok())
                        .and_then(|v| v.parse::<u64>().ok());
                    drop(resp);
                    self.retry(&mut failures, &format!("模型源 HTTP {status}"), after)?;
                    continue;
                }
                _ => bail!("模型源 HTTP {status}，请检查网络或模型源"),
            };
            ensure!(
                resp.content_length().is_none_or(|len| len == limit - n),
                "响应长度与请求区间不符，未写入该响应"
            );
            self.check()?;
            let mut out = fs::OpenOptions::new()
                .create(true)
                .write(true)
                .append(n != 0)
                .truncate(n == 0)
                .open(part)
                .context("无法打开下载临时文件")?;
            ensure!(out.metadata()?.len() == n, "临时文件已变化，停止写入");
            while n < limit {
                self.check()?;
                let len = buf.len().min((limit - n) as usize);
                let count = match resp.read(&mut buf[..len]) {
                    Ok(0) | Err(_) => break,
                    Ok(count) => count,
                };
                out.write_all(&buf[..count])
                    .context("写入模型失败，请检查磁盘和权限")?;
                n += count as u64;
                self.progress(f.name, base + n);
            }
            out.flush().context("保存下载进度失败")?;
            drop(out);
            drop(resp);
            if n < limit {
                self.retry(&mut failures, "读取中断或响应不完整", None)?;
            } else {
                failures = 0;
                self.progress.lock().unwrap()["message"] = Value::Null;
            }
        }
        Ok(())
    }
    fn retry(&self, failures: &mut u32, reason: &str, after: Option<u64>) -> Result<()> {
        const RETRIES: u32 = 5;
        self.check()?;
        ensure!(
            *failures < RETRIES,
            "{reason}，重试已达上限，请稍后继续下载"
        );
        let seconds = after.unwrap_or(0).max(1 << *failures);
        ensure!(seconds <= 60, "{reason}，请在 {seconds} 秒后继续下载");
        *failures += 1;
        self.progress.lock().unwrap()["message"] = json!(format!(
            "{reason}，{seconds} 秒后自动续传（{failures}/{RETRIES}）"
        ));
        for _ in 0..seconds * 10 {
            self.check()?;
            std::thread::sleep(Duration::from_millis(100));
        }
        self.check()
    }
}
pub fn prepare(root: &Path, cache: Option<&Path>) -> Result<()> {
    let task = Transfer::default();
    for &(id, _) in PACKS {
        if supported(id) {
            let local = cache.map(|c| if id == TTS { c.join(id) } else { c.to_owned() });
            task.install(root, id, local.as_deref())?;
        }
    }
    Ok(())
}
#[derive(Default)]
pub struct Manager(Arc<Transfer>);
impl Manager {
    pub fn installing(&self, id: &str) -> bool {
        let p = self.0.progress.lock().unwrap();
        p["running"] == true && p["pack"] == id
    }
    pub fn busy(&self) -> bool {
        self.0.progress.lock().unwrap()["running"] == true
    }
    pub fn handle(&mut self, root: &Path, op: &str, args: &Value, active: bool) -> Result<Value> {
        match op {
            "voice_settings" => {}
            "voice_save" => {
                ensure!(!active, "通话结束后再修改");
                save(root, args)?;
            }
            "voice_cancel" => self.0.cancel.store(true, Ordering::Release),
            "voice_prepare" => {
                let id = args["pack"].as_str().context("缺少资源名称")?.to_owned();
                ensure!(
                    args["confirmed"] == true
                        && supported(&id)
                        && PACKS.iter().any(|(p, _)| *p == id),
                    "未确认下载或模型不可用"
                );
                ensure!(!active && !self.busy(), "请先结束通话或等待当前下载完成");
                let task = Arc::new(Transfer::default());
                *task.progress.lock().unwrap() = json!({"pack":id,"running":true,"bytes":0});
                let path = root.to_owned();
                let worker = task.clone();
                std::thread::Builder::new()
                    .name("local-bot-models".into())
                    .spawn(move || {
                        let result = std::panic::catch_unwind(|| worker.install(&path, &id, None))
                            .unwrap_or_else(|_| Err(anyhow::anyhow!("资源准备意外中止")));
                        let mut p = worker.progress.lock().unwrap();
                        p["running"] = json!(false);
                        p["message"] = json!(match result {
                            Ok(()) => "已校验并就绪".to_owned(),
                            Err(e) => format!("{}：{e}", p["file"].as_str().unwrap_or("准备资源")),
                        });
                    })?;
                self.0 = task;
            }
            _ => bail!("未知资源操作"),
        }
        let packs: Vec<_> = PACKS
            .iter()
            .filter(|(id, _)| supported(id))
            .map(|&(id, label)| {
                let size = assets(id).iter().map(|f| f.size).sum::<u64>();
                json!({"id":id,"label":label,"ready":ready(root,id),"size":size})
            })
            .collect();
        let cfg = load(root);
        Ok(json!({
            "active":active,"invalid":cfg.is_err(),"config":cfg.unwrap_or_else(|_|json!({"transcribe_only":true,"tts":"off"})),"packs":packs,
            "transfer":self.0.progress.lock().unwrap().clone()
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use wiremock::{
        Mock, MockServer, ResponseTemplate,
        matchers::{header, method},
    };
    #[test]
    fn barge_judgment_requires_explicit_preference() -> Result<()> {
        let d = tempfile::tempdir()?;
        let root = d.path();
        assert_ne!(load(root)?["judge_barge"], true);
        assert!(save(root, &json!({"judge_barge":"yes"})).is_err());
        save(root, &json!({"judge_barge":true}))?;
        save(root, &json!({"tts":"off"}))?;
        assert_eq!(load(root)?["judge_barge"], true);
        save(root, &json!({"judge_barge":false}))?;
        assert_ne!(load(root)?["judge_barge"], true);
        Ok(())
    }
    #[test]
    fn fixed_catalog_and_legacy_privacy() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut manager = Manager::default();
        let status = manager.handle(root.path(), "voice_settings", &json!({}), false)?;
        let packs = status["packs"].as_array().unwrap();
        assert_eq!(packs.len(), 3);
        assert!(
            packs.iter().any(
                |p| p["id"] == "asr" && p["label"].as_str().unwrap().contains("TinyASR rvq3b")
            )
        );
        assert!(
            assets("asr")
                .iter()
                .any(|a| a.name.ends_with("tinyasr_zh_rvq3b.tzf.gz"))
        );
        for id in ["voxcpm", "piper", "cosy", "external"] {
            assert!(
                manager
                    .handle(
                        root.path(),
                        "voice_prepare",
                        &json!({"pack":id,"confirmed":true}),
                        false
                    )
                    .is_err()
            );
            assert!(save(root.path(), &json!({"tts":id})).is_err());
            let old = json!({"tts":id,"transcribe_only":true,"commands":false,"aec":false});
            fs::write(
                root.path().join("preferences.json"),
                serde_json::to_vec(&old)?,
            )?;
            let migrated = load(root.path())?;
            assert_eq!(migrated["tts"], defaults()["tts"]);
            assert_eq!(migrated["transcribe_only"], true);
        }
        save(root.path(), &json!({"tts":"off"}))?;
        assert_eq!(load(root.path())?["transcribe_only"], true);
        assert_eq!(load(root.path())?["tts"], "off");
        Ok(())
    }
    #[test]
    fn catalog_and_guards() {
        let root = tempfile::tempdir().unwrap();
        let mut m = Manager::default();
        for (id, _) in PACKS {
            let files = assets(id);
            assert!(!files.is_empty());
            assert!(
                files
                    .iter()
                    .all(|a| a.hash.len() == 64 && a.url.starts_with("https://") && a.size > 0)
            );
        }
        assert!(
            m.handle(
                root.path(),
                "voice_save",
                &json!({"transcribe_only":false}),
                true
            )
            .is_err()
        );
        let mut bad = json!({});
        bad["tts"] = json!("../voice");
        assert!(save(root.path(), &bad).is_err());
        assert!(
            m.handle(
                root.path(),
                "voice_prepare",
                &json!({"confirmed":true,"pack":"asr"}),
                true
            )
            .is_err()
        );
    }
    #[tokio::test]
    async fn bounded_ranges_resume_after_disconnect_and_rate_limit() -> Result<()> {
        use std::io::{BufRead, BufReader};
        use std::net::TcpListener;
        // A real short body exercises reqwest's read error path, not just header parsing.
        let listener = TcpListener::bind("127.0.0.1:0")?;
        let url = format!("http://{}/model", listener.local_addr()?);
        let server = std::thread::spawn(move || -> Result<()> {
            for (range, response) in [
                (
                    "bytes=0-4194303",
                    "206 Partial Content\r\nContent-Range: bytes 0-4194303/4194306\r\nContent-Length: 4194304\r\nConnection: close\r\n\r\nab",
                ),
                (
                    "bytes=2-4194305",
                    "429 Too Many Requests\r\nRetry-After: 1\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                ),
                (
                    "bytes=2-4194305",
                    "206 Partial Content\r\nContent-Range: bytes 2-3/4194306\r\nContent-Length: 2\r\nConnection: close\r\n\r\ncd",
                ),
                (
                    "bytes=4-4194305",
                    "206 Partial Content\r\nContent-Range: bytes 4-4194305/4194306\r\nContent-Length: 4194302\r\nConnection: close\r\n\r\n",
                ),
            ] {
                let (mut stream, _) = listener.accept()?;
                stream.set_read_timeout(Some(Duration::from_secs(5)))?;
                let headers = BufReader::new(&stream)
                    .lines()
                    .map_while(|line| line.ok().filter(|s| !s.is_empty()))
                    .collect::<Vec<_>>();
                ensure!(
                    headers
                        .iter()
                        .any(|h| h.eq_ignore_ascii_case(&format!("range: {range}"))),
                    "unexpected offset, expected {range}"
                );
                write!(stream, "HTTP/1.1 {response}")?;
                if range == "bytes=4-4194305" {
                    stream.write_all(&vec![7; 4194302])?;
                }
            }
            Ok(())
        });
        tokio::task::spawn_blocking(move || -> Result<()> {
            let temp = tempfile::tempdir()?;
            let part = temp.path().join("decoder.part");
            let item = Asset {
                name: "decoder",
                size: 4194306,
                url,
                hash: "",
            };
            let client = reqwest::blocking::Client::builder()
                .timeout(Duration::from_secs(5))
                .no_proxy()
                .build()?;
            let job = Transfer::default();
            job.fetch(&client, &item, &part, 10)?;
            let bytes = fs::read(part)?;
            assert_eq!(&bytes[..4], b"abcd");
            assert_eq!(bytes.len(), 4194306);
            assert!(bytes[4..].iter().all(|b| *b == 7));
            assert_eq!(job.progress.lock().unwrap()["bytes"], 4194316);
            assert!(job.progress.lock().unwrap()["message"].is_null());
            Ok(())
        })
        .await??;
        server.join().unwrap()
    }
    #[tokio::test]
    async fn rejected_ranges_preserve_existing_prefix() -> Result<()> {
        for response in [
            ResponseTemplate::new(200).set_body_bytes(b"abc"),
            ResponseTemplate::new(206)
                .insert_header("content-range", "bytes 0-1/3")
                .set_body_bytes(b"ab"),
            ResponseTemplate::new(206)
                .insert_header("content-range", "bytes 1-2/4")
                .set_body_bytes(b"bc"),
            ResponseTemplate::new(206)
                .insert_header("content-range", "bytes 1-2/3")
                .set_body_bytes(b"b"),
            ResponseTemplate::new(404),
            ResponseTemplate::new(503).insert_header("retry-after", "120"),
        ] {
            let server = MockServer::start().await;
            Mock::given(method("GET"))
                .and(header("range", "bytes=1-2"))
                .respond_with(response)
                .expect(1)
                .mount(&server)
                .await;
            let url = server.uri();
            tokio::task::spawn_blocking(move || -> Result<()> {
                let temp = tempfile::tempdir()?;
                let part = temp.path().join("decoder.part");
                fs::write(&part, b"a")?;
                let item = Asset {
                    name: "decoder",
                    size: 3,
                    url,
                    hash: "",
                };
                let client = reqwest::blocking::Client::builder().no_proxy().build()?;
                let job = Transfer::default();
                assert!(job.fetch(&client, &item, &part, 0).is_err());
                assert_eq!(fs::read(part)?, b"a");
                assert_eq!(job.progress.lock().unwrap()["bytes"], 1);
                Ok(())
            })
            .await??;
        }
        Ok(())
    }
    #[test]
    fn retry_budget_and_cancel_are_bounded() {
        let job = Transfer::default();
        assert!(job.retry(&mut 5, "中断", None).is_err());
        job.cancel.store(true, Ordering::Release);
        assert!(
            job.retry(&mut 0, "中断", None)
                .unwrap_err()
                .to_string()
                .contains("取消")
        );
    }
    #[tokio::test]
    async fn resume_cancel_and_verify() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(header("range", "bytes=1-2"))
            .respond_with(
                ResponseTemplate::new(206)
                    .insert_header("content-range", "bytes 1-2/3")
                    .set_body_bytes(b"bc"),
            )
            .expect(1)
            .mount(&server)
            .await;
        let url = server.uri();
        tokio::task::spawn_blocking(move || {
            let dir = tempfile::tempdir().unwrap();
            let part = dir.path().join("test.part");
            fs::write(&part, b"a").unwrap();
            let item = Asset {
                name: "test",
                url,
                size: 3,
                hash: "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
            };
            let job = Transfer::default();
            *job.progress.lock().unwrap() = json!({});
            job.fetch(
                &reqwest::blocking::Client::builder()
                    .no_proxy()
                    .build()
                    .unwrap(),
                &item,
                &part,
                0,
            )
            .unwrap();
            verify(&part, item.hash).unwrap();
            assert!(verify(&part, "bad").is_err());
            job.cancel.store(true, Ordering::Release);
            assert!(job.check().is_err());
        })
        .await
        .unwrap();
    }
}
