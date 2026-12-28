//! Runtime preferences and private model packs. Only catalog entries may initiate transfers.
use crate::models::{FILES, PIPER, ZIP, unpack_piper, verify};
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
const VOX: &str = "https://huggingface.co/mlx-community/VoxCPM2-8bit/resolve/d52725898a0675703f7f9ddc5a4d1a3cdbb99032/";
const COSY: &str = "https://huggingface.co/mlx-community/Fun-CosyVoice3-0.5B-2512-8bit/resolve/177baf277ac75e04e810f7db7f0d9c0ce5a17854/";
const VOX_FILES: &[(&str, u64, &str)] = &[
    (
        "config.json",
        5332,
        "005406ee534a26bc1821055f8c38ffa46fa6c3d3362bd04af5673a44689d92b8",
    ),
    (
        "tokenizer.json",
        3676772,
        "f8984687e4a92a3503d521396d454b7d68e9fdaab2a0288eb3536c7c1aa4bc20",
    ),
    (
        "model.safetensors",
        3221772935,
        "c07c59aca742fe8f53384a3da4d8a3b3fd98ddc77066dd4bd35b51e08c34a72f",
    ),
];
const COSY_FILES: &[(&str, u64, &str)] = &[
    (
        "config.json",
        1505,
        "246f963c180f8049933660555ed723a53a5e43eb8a7c53b3ca1d00e3a1d5aae7",
    ),
    (
        "tokenizer.json",
        10523354,
        "5e3855f008ece7e02f09bad5c0aa492cd1594529a796b80193f4ef640200e58b",
    ),
    (
        "model.safetensors",
        1396984202,
        "3852566b9d43eb9227e73998c289e90ce124869c5f9a3ec555b3942a8388d9e6",
    ),
];
const PACKS: &[(&str, &str)] = &[
    ("asr", "基础识别 · Zipformer"),
    ("discussion", "多人分声"),
    ("voxcpm4", "推荐 · VoxCPM2 4bit"),
    ("voxcpm", "VoxCPM2 8bit"),
    ("cosy", "双流 · CosyVoice3"),
    ("piper", "轻量 · Piper"),
];
fn supported(id: &str) -> bool {
    NATIVE || !matches!(id, "voxcpm4" | "voxcpm" | "cosy")
}
struct Asset {
    name: &'static str,
    url: String,
    size: u64,
    hash: &'static str,
}
fn assets(id: &str) -> Vec<Asset> {
    if matches!(id, "voxcpm4" | "voxcpm" | "cosy") {
        let (base, files) = if id == "voxcpm4" {
            (VOX4, VOX4_FILES)
        } else if id == "voxcpm" {
            (VOX, VOX_FILES)
        } else {
            (COSY, COSY_FILES)
        };
        return files
            .iter()
            .map(|&(name, size, hash)| Asset {
                name,
                size,
                hash,
                url: format!("{base}{name}"),
            })
            .collect();
    }
    FILES
        .iter()
        .filter_map(|&(name, url, hash)| {
            let (group, size) = match name {
                "vad.onnx" => ("asr", 2204103),
                "turn.onnx" => ("asr", 8679182),
                "encoder.onnx" => ("asr", 181895032),
                "decoder-fp32.onnx" => ("asr", 13876452),
                "joiner.onnx" => ("asr", 3228404),
                "tokens.txt" => ("asr", 56317),
                "speaker.onnx" => ("discussion", 28281139),
                "segmentation.onnx" => ("discussion", 5986908),
                "piper.tar.bz2" => ("piper", 67255926),
                _ => return None,
            };
            (group == id).then(|| Asset {
                name,
                size,
                hash,
                url: if url.starts_with("https://") {
                    url.into()
                } else {
                    format!("{ZIP}{url}")
                },
            })
        })
        .collect()
}
fn regular(path: &Path) -> u64 {
    path.symlink_metadata()
        .ok()
        .filter(|m| m.is_file())
        .map_or(0, |m| m.len())
}
fn dir(root: &Path, id: &str) -> std::path::PathBuf {
    let base = root.join("models");
    if matches!(id, "voxcpm4" | "voxcpm" | "cosy") {
        base.join(id)
    } else {
        base
    }
}
pub fn ready(root: &Path, id: &str) -> bool {
    if !supported(id) {
        return false;
    }
    let d = dir(root, id);
    if id == "piper" {
        return [
            "tokens.txt",
            "zh_CN-huayan-medium.onnx",
            "espeak-ng-data/phondata",
            "espeak-ng-data/lang/sit/cmn",
            "espeak-ng-data/cmn_dict",
            "espeak-ng-data/phontab",
            "espeak-ng-data/phonindex",
        ]
        .iter()
        .all(|f| regular(&d.join(PIPER).join(f)) > 0);
    }
    let files = assets(id);
    !files.is_empty() && files.iter().all(|f| regular(&d.join(f.name)) == f.size)
}
fn defaults(root: &Path) -> Value {
    let tts = if !NATIVE {
        "piper"
    } else if ready(root, "voxcpm4") {
        "voxcpm4"
    } else if ready(root, "voxcpm") {
        "voxcpm"
    } else if ready(root, "piper") {
        "piper"
    } else {
        "voxcpm4"
    };
    json!({"tts":tts,"aec":true,"commands":true,"transcribe_only":false})
}
fn validated(value: &Value) -> Result<Value> {
    let tts = value["tts"].as_str().context("请选择播报引擎")?;
    ensure!(
        matches!(
            tts,
            "off" | "piper" | "voxcpm4" | "voxcpm" | "cosy" | "external"
        ) && supported(tts),
        "当前设备不支持此引擎"
    );
    let mut cfg = json!({"tts":tts});
    for key in ["commands", "aec", "transcribe_only"] {
        cfg[key] = Value::Bool(value[key].as_bool().context("无效的语音设置")?);
    }
    Ok(cfg)
}
pub fn load(root: &Path) -> Result<Value> {
    match fs::read(root.join("preferences.json")) {
        Ok(bytes) => validated(&serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(defaults(root)),
        Err(e) => Err(e.into()),
    }
}
fn save(root: &Path, value: &Value) -> Result<()> {
    let cfg = validated(value)?;
    fs::create_dir_all(root)?;
    let mut tmp = tempfile::NamedTempFile::new_in(root)?;
    serde_json::to_writer(&mut tmp, &cfg)?;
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
    fn install(&self, root: &Path, id: &str) -> Result<()> {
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
            .timeout(Duration::from_secs(7200))
            .https_only(true)
            .build()?;
        let mut base = 0;
        for f in assets(id) {
            self.check()?;
            self.progress(f.name, base);
            let path = d.join(f.name);
            if regular(&path) != f.size || verify(&path, f.hash).is_err() {
                let part = d.join(format!(".{}.part", f.name));
                ensure!(!part.is_symlink(), "下载文件路径无效");
                let partial = regular(&part);
                let extra = if id == "piper" { 100 * 1024 * 1024 } else { 0 };
                let needed = f.size - if partial <= f.size { partial } else { 0 };
                ensure!(
                    fs2::available_space(&d)? >= needed + extra,
                    "磁盘空间不足，请释放空间后重试"
                );
                self.fetch(&client, &f, &part, base)?;
                self.check()?;
                if let Err(e) = verify(&part, f.hash) {
                    fs::remove_file(&part)?;
                    return Err(e);
                }
                self.check()?;
                fs::rename(part, &path)?;
            }
            self.check()?;
            if id == "piper" {
                unpack_piper(&d, fs::File::open(&path)?)?;
            }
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
                        let result = std::panic::catch_unwind(|| worker.install(&path, &id))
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
        let reference = ["tensa-voice.wav", "cosy-piper.wav"]
            .iter()
            .any(|name| regular(&root.join("assets").join(name)) > 0);
        Ok(json!({
            "invalid":cfg.is_err(),"config":cfg.unwrap_or_else(|_|defaults(root)),"packs":packs,
            "transfer":self.0.progress.lock().unwrap().clone(),"reference":reference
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
            m.handle(root.path(), "voice_save", &defaults(root.path()), true)
                .is_err()
        );
        let mut bad = defaults(root.path());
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
