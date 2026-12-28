//! Voice data only. No interpreter, packages or executables in the model directory.
use anyhow::{Context, Result, ensure};
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{self, Read},
    path::{Path, PathBuf},
    time::Duration,
};

pub(super) const ZIP: &str = "https://huggingface.co/csukuangfj/sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20/resolve/main/";
pub(super) const FILES: &[(&str, &str, &str)] = &[
    (
        "vad.onnx",
        "https://raw.githubusercontent.com/snakers4/silero-vad/master/src/silero_vad/data/silero_vad.onnx",
        "f6f4407b41e05e277e7f5cfd9b9ae957b1dfe763c6076a934734c0b448e09b31",
    ),
    (
        "turn.onnx",
        "https://huggingface.co/pipecat-ai/smart-turn-v3/resolve/main/smart-turn-v3.2-cpu.onnx",
        "2bb026316b14a660486a75b1733cd3fbab8c2fd0314dc9af7be49f8cca967e4f",
    ),
    (
        "segmentation.onnx",
        "https://huggingface.co/onnx-community/pyannote-segmentation-3.0/resolve/main/onnx/model.onnx",
        "057ee564753071c0b09b5b611648b50ac188d50846bff5f01e9f7bbf1591ea25",
    ),
    (
        "speaker.onnx",
        "https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx",
        "e6af4d4c444f3dab01d991bb9b7d5af98eb979e329f6c8880a19d5553561ed25",
    ),
    (
        "encoder.onnx",
        "encoder-epoch-99-avg-1.int8.onnx",
        "8fa764187a261844f859d7143ebaa563af5d10adfece4c18a8f414c88cba2a9b",
    ),
    (
        "decoder-fp32.onnx",
        "decoder-epoch-99-avg-1.onnx",
        "2e3b5ec371f8899ee6acd829fd753ba45772df57a91bdf37cde3136354e7db7d",
    ),
    (
        "joiner.onnx",
        "joiner-epoch-99-avg-1.int8.onnx",
        "1ed689c5ed19dbaa725d9d191bb4822b5f4855a39e1ffd28cbc1f340d25b2ee0",
    ),
    (
        "tokens.txt",
        "tokens.txt",
        "a8e0e4ec53810e433789b54a5c0134a7eaa2ffca595a6334d54c00da858841d3",
    ),
    (
        "piper.tar.bz2",
        "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-piper-zh_CN-huayan-medium.tar.bz2",
        "dbdfec42b91d9cee31cce9ff4b3e9c305eb6fbf60546d071f7e46273554cce6b",
    ),
];
pub const PIPER: &str = "vits-piper-zh_CN-huayan-medium";
pub fn root() -> Result<PathBuf> {
    Ok(PathBuf::from(
        std::env::var_os("TIANGONG_PLUGIN_STORAGE_DATA_DIR").context("缺少插件数据目录")?,
    )
    .join("voice"))
}
pub(super) fn verify(path: &Path, expected: &str) -> Result<()> {
    let mut hash = Sha256::new();
    let mut f = fs::File::open(path)?;
    let mut buf = [0u8; 65536];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    ensure!(
        hash.finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
            == expected,
        "模型校验失败：{}",
        path.display()
    );
    Ok(())
}
pub fn prepare(root: &Path, cache: Option<&Path>) -> Result<()> {
    let dir = root.join("models");
    fs::create_dir_all(&dir)?;
    fs::create_dir_all(root.join("assets"))?;
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(480))
        .build()?;
    for &(name, url, sha) in FILES {
        let path = dir.join(name);
        let archive = name == "piper.tar.bz2";
        if archive && dir.join(PIPER).exists() {
            for file in [
                "tokens.txt",
                "zh_CN-huayan-medium.onnx",
                "espeak-ng-data/phondata",
                "espeak-ng-data/lang/sit/cmn",
                "espeak-ng-data/cmn_dict",
                "espeak-ng-data/phontab",
                "espeak-ng-data/phonindex",
            ] {
                ensure!(
                    dir.join(PIPER).join(file).is_file(),
                    "Piper 资源不完整，缺少 {file}，请移走旧语音包后重试"
                );
            }
            continue;
        }
        if !archive && path.exists() {
            verify(&path, sha)?;
            continue;
        }
        eprintln!("准备 {name}");
        let mut tmp = tempfile::NamedTempFile::new_in(&dir)?;
        let source = if path.is_file() {
            Some(path.clone())
        } else {
            cache.map(|d| d.join(name)).filter(|p| p.is_file())
        };
        if let Some(source) = source {
            io::copy(&mut fs::File::open(source)?, &mut tmp)?;
        } else {
            let url = if url.starts_with("https:") {
                url.to_owned()
            } else {
                format!("{ZIP}{url}")
            };
            io::copy(
                &mut client
                    .get(url)
                    .send()?
                    .error_for_status()?
                    .take(256 * 1024 * 1024),
                &mut tmp,
            )?;
        }
        verify(tmp.path(), sha)?;
        if archive {
            unpack_piper(&dir, tmp.reopen()?)?;
        } else {
            tmp.persist_noclobber(&path)?;
        }
    }
    Ok(())
}

pub(super) fn unpack_piper(dir: &Path, file: fs::File) -> Result<()> {
    let unpack = tempfile::tempdir_in(dir)?;
    let mut archive = tar::Archive::new(bzip2::read::BzDecoder::new(file));
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?;
        let relative = path.strip_prefix(PIPER)?;
        if entry.header().entry_type().is_file()
            && (relative.starts_with("espeak-ng-data")
                || matches!(
                    relative.to_str(),
                    Some("zh_CN-huayan-medium.onnx" | "tokens.txt" | "MODEL_CARD")
                ))
        {
            ensure!(entry.unpack_in(unpack.path())?, "Piper 资源路径无效");
        }
    }
    let dest = dir.join(PIPER);
    let new = unpack.path().join(PIPER);
    for name in [
        "tokens.txt",
        "zh_CN-huayan-medium.onnx",
        "espeak-ng-data/phondata",
        "espeak-ng-data/lang/sit/cmn",
        "espeak-ng-data/cmn_dict",
        "espeak-ng-data/phontab",
        "espeak-ng-data/phonindex",
    ] {
        ensure!(new.join(name).is_file(), "Piper 资源缺失");
    }
    let old = unpack.path().join("previous");
    if dest.exists() {
        ensure!(!dest.is_symlink() && dest.is_dir(), "无效 Piper 目录");
        fs::rename(&dest, &old)?;
    }
    if let Err(e) = fs::rename(&new, &dest) {
        if old.exists() && fs::rename(&old, &dest).is_err() {
            let backup = unpack.keep();
            anyhow::bail!("安装失败，原资源保留于 {}", backup.display());
        }
        return Err(e.into());
    }
    Ok(())
}
