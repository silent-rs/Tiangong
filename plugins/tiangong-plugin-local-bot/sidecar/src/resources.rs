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

const NATIVE: bool = cfg!(all(target_os = "macos", target_arch = "aarch64"));
const VOX4: &str = "https://huggingface.co/mlx-community/VoxCPM2-4bit/resolve/dc9e5c187858da5f4a13dc4c247e297339216381/";
const VOX4_FILES: &[(&str, u64, &str)] = &[
    (
        "config.json",
        5332,
        "91bff6db1be27bc0f4f2a287cca7a8fbb8b1d7a0b026a5dc4a71bc5f2f1ddcfb",
    ),
    (
        "tokenizer.json",
        3676772,
        "f8984687e4a92a3503d521396d454b7d68e9fdaab2a0288eb3536c7c1aa4bc20",
    ),
    (
        "model.safetensors",
        2297215329,
        "25bddc99a7cc6d28214f12dd676ed0afa9b0a805d6477f85c275bb113cb8acee",
    ),
];
// Qwen/Qwen3-ASR-1.7B (Apache-2.0), pinned sherpa-onnx export, including external decoder data.
const QWEN: &str = "https://huggingface.co/chinayin/sherpa-onnx-qwen3-asr-1.7B-int8/resolve/6e24129ba1b2952c1219314da388725b9a4e11ac/";
const QWEN_FILES: &[(&str, u64, &str)] = &[
    (
        "qwen3-asr/conv_frontend.onnx",
        48079460,
        "2380318bb3a77d2851e72d7abac7b33ae589da121c21588a8a404cbc13ab49ff",
    ),
    (
        "qwen3-asr/decoder.int8.onnx",
        5461937,
        "9389efd90eb0fcab1d77beb96113f9fce2a351c84affaaa35501293a8ef93f6a",
    ),
    (
        "qwen3-asr/decoder.int8.onnx.data",
        2032082944,
        "76b4d62c16265eaeacefdf9ee329b189b94647b70e7c79d74b2978ea6575ca21",
    ),
    (
        "qwen3-asr/encoder.int8.onnx",
        314249262,
        "c398a0edd089cc457299e5e32136e3293ec83745d55de1eb4e77a82d0ca0e27a",
    ),
    (
        "qwen3-asr/tokenizer/config.json",
        6194,
        "2e74a751548b8ad7d7526d29365ad8144c345d8b412b1152d25dc6698452712f",
    ),
    (
        "qwen3-asr/tokenizer/generation_config.json",
        142,
        "1da527824d81e07118facff437e03f2e24a23311e3bdeb2368973fe77e5f275c",
    ),
    (
        "qwen3-asr/tokenizer/merges.txt",
        1671853,
        "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5",
    ),
    (
        "qwen3-asr/tokenizer/tokenizer_config.json",
        12487,
        "4942d005604266809309cabc9f4e9cb89ce855d59b14681fdc0e1cc62ea26c4c",
    ),
    (
        "qwen3-asr/tokenizer/vocab.json",
        2776833,
        "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910",
    ),
];
pub const TTS: &str = "voxcpm4";
const PACKS: &[(&str, &str)] = &[
    ("asr", "Qwen3-ASR 1.7B · 语音识别"),
    ("discussion", "多人分声"),
    (TTS, "VoxCPM2 4bit · 语音播报"),
];
fn supported(id: &str) -> bool {
    matches!(id, "asr" | "discussion") || (NATIVE && id == TTS)
}
struct Asset {
    name: &'static str,
    url: String,
    size: u64,
    hash: &'static str,
}
fn assets(id: &str) -> Vec<Asset> {
    if id == TTS {
        return VOX4_FILES
            .iter()
            .map(|&(name, size, hash)| Asset {
                name,
                size,
                hash,
                url: format!("{VOX4}{name}"),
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
        files.extend(QWEN_FILES.iter().map(|&(name, size, hash)| Asset {
            name,
            size,
            hash,
            url: format!("{QWEN}{}", name.trim_start_matches("qwen3-asr/")),
        }));
    }
    files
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
    if d.is_symlink()
        || root.join("models").is_symlink()
        || (id == "asr"
            && (d.join("qwen3-asr").is_symlink() || d.join("qwen3-asr/tokenizer").is_symlink()))
    {
        return false;
    }
    let files = assets(id);
    !files.is_empty() && files.iter().all(|f| regular(&d.join(f.name)) == f.size)
}
// Never silently re-enable cloud submission or playback for an existing local-only/muted user.
fn defaults() -> Value {
    json!({"tts":if NATIVE {TTS} else {"off"},"aec":true,"commands":true,"transcribe_only":false,"sense":true})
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
            .all(|k| matches!(k.as_str(), "transcribe_only" | "tts"))),
        "语音引擎固定，不支持其他配置"
    );
    let mut cfg = load(root).unwrap_or_else(|_| json!({"transcribe_only":true,"tts":"off"}));
    if let Some(v) = value.get("transcribe_only") {
        cfg["transcribe_only"] = json!(v.as_bool().context("无效的转写偏好")?);
    }
    if let Some(v) = value.get("tts") {
        ensure!(
            v == "off" || (NATIVE && v == TTS),
            "播报仅支持 VoxCPM2 4bit"
        );
        cfg["tts"] = v.clone();
    }
    fs::create_dir_all(root)?;
    let mut tmp = tempfile::NamedTempFile::new_in(root)?;
    serde_json::to_writer(
        &mut tmp,
        &json!({"tts":cfg["tts"],"transcribe_only":cfg["transcribe_only"]}),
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
        if id == "asr" {
            for folder in ["qwen3-asr", "qwen3-asr/tokenizer"] {
                let folder = d.join(folder);
                ensure!(!folder.is_symlink(), "识别目录不可为符号链接");
                fs::create_dir_all(folder)?;
            }
        }
        let client = reqwest::blocking::Client::builder()
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(7200))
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
        let mut n = regular(part);
        if n == f.size {
            return Ok(());
        }
        if n > f.size {
            n = 0;
        }
        let mut req = client.get(&f.url);
        if n > 0 {
            req = req.header("Range", format!("bytes={n}-"));
        }
        let mut resp = req
            .send()
            .map_err(|e| e.without_url())?
            .error_for_status()
            .map_err(|e| e.without_url())?;
        match resp.status().as_u16() {
            200 => n = 0,
            206 => {
                let range = format!("bytes {n}-{}/{}", f.size - 1, f.size);
                ensure!(
                    resp.headers()
                        .get("content-range")
                        .is_some_and(|v| v == range.as_str()),
                    "服务器返回的续传区间不匹配"
                )
            }
            _ => bail!("下载响应无效"),
        }
        let mut out = fs::OpenOptions::new()
            .create(true)
            .write(true)
            .append(n != 0)
            .truncate(n == 0)
            .open(part)?;
        let mut buf = vec![0; 128 * 1024];
        loop {
            self.check()?;
            let count = resp.read(&mut buf)?;
            if count == 0 {
                break;
            }
            n += count as u64;
            ensure!(n <= f.size, "模型超出预期大小");
            out.write_all(&buf[..count])?;
            self.progress(f.name, base + n);
        }
        out.flush()?;
        ensure!(n == f.size, "下载中断，请继续下载");
        Ok(())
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
                            Err(e) => format!("{e}"),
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
    fn fixed_catalog_and_legacy_privacy() -> Result<()> {
        let root = tempfile::tempdir()?;
        let mut manager = Manager::default();
        let status = manager.handle(root.path(), "voice_settings", &json!({}), false)?;
        let packs = status["packs"].as_array().unwrap();
        assert_eq!(packs.len(), if NATIVE { 3 } else { 2 });
        assert!(
            packs.iter().any(
                |p| p["id"] == "asr" && p["label"].as_str().unwrap().contains("Qwen3-ASR 1.7B")
            )
        );
        assert!(
            assets("asr")
                .iter()
                .any(|a| a.name.ends_with("decoder.int8.onnx.data"))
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
    async fn resume_cancel_and_verify() {
        let server = MockServer::start().await;
        Mock::given(method("GET"))
            .and(header("range", "bytes=1-"))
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
