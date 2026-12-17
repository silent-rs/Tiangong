//! One WebKit store per plugin data directory. No tab or conversation state is persisted.
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{fs, io::ErrorKind, path::Path};
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
struct Profile {
    version: u8,
    profile_id: Uuid,
}

pub(super) fn store(dir: Option<&Path>, supported: bool) -> Result<Option<[u8; 16]>> {
    let Some(dir) = dir.filter(|_| supported) else {
        return Ok(None);
    };
    fs::create_dir_all(dir)?;
    let path = dir.join("profile.json");
    if !path.try_exists()? {
        let profile = Profile {
            version: 1,
            profile_id: Uuid::new_v4(),
        };
        let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
        serde_json::to_writer(&mut tmp, &profile)?;
        tmp.as_file().sync_all()?;
        // A second process can race on first launch. Always read the winning UUID.
        if let Err(e) = tmp.persist_noclobber(&path)
            && e.error.kind() != ErrorKind::AlreadyExists
        {
            return Err(e.error.into());
        }
    }
    let profile: Profile = serde_json::from_reader(fs::File::open(&path)?)
        .context("无法读取浏览器 profile.json，已保留原文件")?;
    ensure!(
        profile.version == 1 && !profile.profile_id.is_nil(),
        "浏览器配置版本或标识无效"
    );
    Ok(Some(profile.profile_id.into_bytes()))
}

pub(super) fn zoom(dir: &Path, legacy: &Path) -> f64 {
    let path = dir.join("zoom.json");
    fs::read(if path.exists() { &path } else { legacy })
        .ok()
        .and_then(|data| serde_json::from_slice::<f64>(&data).ok())
        .unwrap_or(1.0)
        .clamp(0.25, 5.0)
}

pub(super) fn save_zoom(dir: &Path, zoom: f64) -> Result<()> {
    fs::create_dir_all(dir)?;
    let mut tmp = tempfile::NamedTempFile::new_in(dir)?;
    serde_json::to_writer(&mut tmp, &zoom)?;
    tmp.persist(dir.join("zoom.json"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn one_profile_survives_reopens_and_moves_without_storing_tabs() -> Result<()> {
        let root = tempfile::tempdir()?;
        let a = root.path().join("a");
        let b = root.path().join("b");
        assert_eq!(store(None, true)?, None);
        assert_eq!(store(Some(&a), false)?, None);
        assert!(!a.exists());
        let id = store(Some(&a), true)?.unwrap();
        assert_eq!(store(Some(&a), true)?, Some(id));
        assert_eq!(fs::read_dir(&a)?.count(), 1);
        fs::rename(&a, &b)?;
        assert_eq!(store(Some(&b), true)?, Some(id));
        assert_ne!(store(Some(&a), true)?, Some(id));
        let legacy = root.path().join("browser-zoom.json");
        fs::write(&legacy, "1.3")?;
        assert_eq!(zoom(&b, &legacy), 1.3);
        save_zoom(&b, 0.8)?;
        assert_eq!(zoom(&b, &legacy), 0.8);
        Ok(())
    }
    #[test]
    fn concurrent_creation_and_invalid_file_do_not_replace_profile() -> Result<()> {
        let dir = tempfile::tempdir()?;
        std::thread::scope(|scope| {
            let tasks: Vec<_> = (0..8)
                .map(|_| scope.spawn(|| store(Some(dir.path()), true).unwrap().unwrap()))
                .collect();
            let ids: Vec<_> = tasks.into_iter().map(|task| task.join().unwrap()).collect();
            assert!(ids.iter().all(|id| *id == ids[0]));
        });
        let file = dir.path().join("profile.json");
        fs::write(&file, "broken")?;
        assert!(store(Some(dir.path()), true).is_err());
        assert_eq!(fs::read_to_string(file)?, "broken");
        Ok(())
    }
}
