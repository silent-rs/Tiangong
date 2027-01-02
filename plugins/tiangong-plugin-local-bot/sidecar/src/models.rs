//! Voice data only. No interpreter, packages or executables in the model directory.
use anyhow::{Context, Result, ensure};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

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
];
pub fn root() -> Result<PathBuf> {
    Ok(PathBuf::from(
        std::env::var_os("TIANGONG_PLUGIN_STORAGE_DATA_DIR").context("缺少插件数据目录")?,
    )
    .join("voice"))
}
pub(super) fn verify(
    path: &Path,
    expected: &str,
    mut check: impl FnMut() -> Result<()>,
) -> Result<()> {
    let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
    let mut f = fs::File::open(path)?;
    let mut buf = [0u8; 65536];
    loop {
        check()?;
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        hash.update(&buf[..n]);
    }
    ensure!(
        hash.finish()
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
            == expected,
        "模型校验失败：{}",
        path.display()
    );
    Ok(())
}
