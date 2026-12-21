//! 会话文件、元数据缓存、回收站和清理流程。会话生命周期入口保持不变。
use super::{CoreManager, SessionMetadata};
use tiangong_core::session::Session;
impl super::SessionManager {
    /// 从磁盘按 id 加载完整 Session（委托 `Session::load_from_storage`）。
    pub fn load_session(&self, session_id: &str) -> Result<Session, String> {
        Session::load_from_storage(&self.storage_root, session_id)
    }

    /// 扫描磁盘 `sessions/` 目录，返回所有会话 id（issue #245：会话列表真相源归磁盘）。
    pub fn list_session_ids(&self) -> Vec<String> {
        let dir = self.storage_root.join("sessions");
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Vec::new();
        };
        let mut ids = Vec::new();
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let path = entry.path();
            if path.extension() != Some(std::ffi::OsStr::new("json")) {
                continue;
            }
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                ids.push(stem.to_string());
            }
        }
        ids
    }

    /// 批量加载所有会话的元数据（浅字段，不构造完整 Session）。
    ///
    /// 按文件修改时间与大小缓存解析结果：会话列表频繁刷新，而绝大多数会话文件
    /// 未变化，命中缓存时只需一次 stat，不再重读、重解析数百 MB 的历史。
    /// 会话文件损坏时跳过（记 warn），不阻断列表。
    pub fn list_session_metadata(&self) -> Vec<SessionMetadata> {
        let dir = self.storage_root.join("sessions");
        let Ok(entries) = std::fs::read_dir(&dir) else {
            return Vec::new();
        };
        let cache = || {
            self.metadata_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
        };
        let mut seen = std::collections::HashSet::new();
        let mut result = Vec::new();
        for entry in entries.flatten() {
            let Ok(file_meta) = entry.metadata() else {
                continue;
            };
            if !file_meta.is_file() {
                continue;
            }
            let path = entry.path();
            if path.extension() != Some(std::ffi::OsStr::new("json")) {
                continue;
            }
            let Some(id) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(str::to_string)
            else {
                continue;
            };
            let stamp = (file_meta.modified().ok(), file_meta.len());
            seen.insert(id.clone());
            if let Some((cached_stamp, meta)) = cache().get(&id)
                && *cached_stamp == stamp
                && stamp.0.is_some()
            {
                result.push(meta.clone());
                continue;
            }
            match SessionMetadata::load_from_storage(&self.storage_root, &id) {
                Ok(meta) => {
                    cache().insert(id, (stamp, meta.clone()));
                    result.push(meta);
                }
                Err(error) => {
                    cache().remove(&id);
                    tracing::warn!(session_id = %id, %error, "跳过损坏的会话文件");
                }
            }
        }
        cache().retain(|id, _| seen.contains(id));
        result
    }

    /// 指定会话在磁盘上是否存在。
    pub fn session_exists(&self, session_id: &str) -> bool {
        // 路径规则与 `Session::load_from_storage` 同源：中枢对话单独存储在
        // `central/sessions/`。此前这里硬编码 `sessions/`，中枢会话恒判不存在——
        // 编辑重发在校验阶段即被拒「会话不存在：central-hub」，发送路径却走得通
        //（send_message 不查存在性），表现为「中枢模式消息编辑后无法重发」。
        Session::session_file_path(&self.storage_root, session_id)
            .map(|path| path.exists())
            .unwrap_or(false)
    }
}
impl CoreManager {
    pub fn load_session(&self, id: &str) -> Result<Session, String> {
        self.session().load_session(id)
    }
    pub fn list_session_ids(&self) -> Vec<String> {
        self.session().list_session_ids()
    }
    pub fn list_session_metadata(&self) -> Vec<SessionMetadata> {
        self.session().list_session_metadata()
    }
    pub fn session_exists(&self, id: &str) -> bool {
        self.session().session_exists(id)
    }
    /// 删除磁盘上的会话文件（不操作 cores registry——调用方按需 retire_core）。
    pub fn delete_session_file(&self, session_id: &str) -> Result<(), String> {
        let path = self
            .session()
            .storage_root
            .join("sessions")
            .join(format!("{session_id}.json"));
        if path.exists() {
            std::fs::remove_file(&path).map_err(|error| format!("删除会话文件失败：{error}"))?;
        }
        Ok(())
    }

    /// 将会话文件原子移动到回收区 `trash/sessions/{id}.json`。
    ///
    /// 同文件系统 `fs::rename` 保证原子性：要么成功，要么文件原封不动。
    /// 移走后 `list_session_metadata()` 扫描 `sessions/` 天然看不到。
    /// 文件不存在时幂等返回 Ok。
    pub fn trash_session_file(&self, session_id: &str) -> Result<(), String> {
        // 安全校验：拒绝 ..、绝对路径、路径分隔符。
        let src = crate::session_file_path(&self.session().storage_root, session_id)?;
        if !src.exists() {
            return Ok(());
        }
        let trash_dir = self.session().storage_root.join("trash").join("sessions");
        std::fs::create_dir_all(&trash_dir)
            .map_err(|error| format!("创建回收区目录失败：{error}"))?;
        let dst = trash_dir.join(format!("{session_id}.json"));
        std::fs::rename(&src, &dst).map_err(|error| {
            format!(
                "会话文件移动到回收区失败（{} → {}）：{error}",
                src.display(),
                dst.display()
            )
        })
    }

    /// 将会话从回收区恢复到 `sessions/`（原子 rename）。
    ///
    /// 文件不存在于回收区时返回错误。目标已存在同名文件时返回错误（避免覆盖）。
    pub fn restore_session_file(&self, session_id: &str) -> Result<(), String> {
        let _ = crate::session_file_path(&self.session().storage_root, session_id)?;
        let src = self
            .session()
            .storage_root
            .join("trash")
            .join("sessions")
            .join(format!("{session_id}.json"));
        if !src.exists() {
            return Err(format!("回收区中不存在会话 {session_id}"));
        }
        let dst = self
            .session()
            .storage_root
            .join("sessions")
            .join(format!("{session_id}.json"));
        if dst.exists() {
            return Err(format!("会话 {session_id} 已存在于正常目录，无法恢复"));
        }
        std::fs::rename(&src, &dst).map_err(|error| {
            format!(
                "恢复会话文件失败（{} → {}）：{error}",
                src.display(),
                dst.display()
            )
        })
    }

    /// 扫描回收区 `trash/sessions/`，返回残留会话 ID 列表。
    ///
    /// 这些是逻辑删除后等待物理清理的会话。
    pub fn list_trashed_session_ids(&self) -> Vec<String> {
        let trash_dir = self.session().storage_root.join("trash").join("sessions");
        let Ok(entries) = std::fs::read_dir(&trash_dir) else {
            return Vec::new();
        };
        let mut ids = Vec::new();
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let path = entry.path();
            if path.extension() != Some(std::ffi::OsStr::new("json")) {
                continue;
            }
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                ids.push(stem.to_string());
            }
        }
        ids
    }

    /// 删除回收区中的会话文件（物理清理阶段调用）。
    pub fn delete_trashed_session(&self, session_id: &str) -> Result<(), String> {
        let path = self
            .session()
            .storage_root
            .join("trash")
            .join("sessions")
            .join(format!("{session_id}.json"));
        if path.exists() {
            std::fs::remove_file(&path)
                .map_err(|error| format!("删除回收区会话文件失败：{error}"))?;
        }
        Ok(())
    }

    /// 将会话从回收区移到"正在清理"目录（`trash/purging/`）。
    ///
    /// 一旦进入 purging，不再提供恢复能力（资源可能已被部分删除），
    /// 但保留记录直到全部资源清理成功，支持失败重试。
    pub fn move_to_purging(&self, session_id: &str) -> Result<(), String> {
        let _ = crate::session_file_path(&self.session().storage_root, session_id)?;
        let src = self
            .session()
            .storage_root
            .join("trash")
            .join("sessions")
            .join(format!("{session_id}.json"));
        if !src.exists() {
            return Ok(()); // 可能已在 purging 中（上次清理中断）
        }
        let purging_dir = self.session().storage_root.join("trash").join("purging");
        std::fs::create_dir_all(&purging_dir)
            .map_err(|error| format!("创建 purging 目录失败：{error}"))?;
        let dst = purging_dir.join(format!("{session_id}.json"));
        std::fs::rename(&src, &dst)
            .map_err(|error| format!("移动到 purging 失败（{}）：{error}", src.display()))
    }

    /// 扫描 `trash/purging/`，返回正在清理（含上次失败残留）的会话 ID 列表。
    pub fn list_purging_session_ids(&self) -> Vec<String> {
        let purging_dir = self.session().storage_root.join("trash").join("purging");
        let Ok(entries) = std::fs::read_dir(&purging_dir) else {
            return Vec::new();
        };
        let mut ids = Vec::new();
        for entry in entries.flatten() {
            if !entry.file_type().map(|t| t.is_file()).unwrap_or(false) {
                continue;
            }
            let path = entry.path();
            if path.extension() != Some(std::ffi::OsStr::new("json")) {
                continue;
            }
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                ids.push(stem.to_string());
            }
        }
        ids
    }

    /// 删除"正在清理"目录中的会话文件（全部资源清理成功后调用）。
    pub fn delete_purging_session(&self, session_id: &str) -> Result<(), String> {
        let path = self
            .session()
            .storage_root
            .join("trash")
            .join("purging")
            .join(format!("{session_id}.json"));
        if path.exists() {
            std::fs::remove_file(&path)
                .map_err(|error| format!("删除 purging 会话文件失败：{error}"))?;
        }
        Ok(())
    }

    /// 逻辑删除会话：等待 worker 退出 → 原子移动会话文件到回收区。
    ///
    /// 必须先等 worker 退出再移文件：worker 收到 Cancel 后仍会执行最终 try_persist_to_disk，
    /// 如果先移文件，这次写盘会把会话重新写回 sessions/ 导致"复活"。
    /// 无活跃 turn 时 cancel_and_join 立即返回，不影响速度。
    /// 不做 retire_core 的 finalize（load/persist/plugins）——会话文件马上要移走，
    /// 加载和保存无意义。不删媒体/teams（那些留给物理清理）。
    pub async fn delete_session(&self, session_id: &str) -> Result<(), String> {
        // 入口立即校验 session_id（前端传入，拒绝 ..、绝对路径、分隔符）。
        let _ = crate::session_file_path(&self.session().storage_root, session_id)?;
        let creation_lock = self.creation_lock(session_id);
        let _creation_guard = creation_lock.lock_owned().await;
        // 先发取消信号并摘除 Core。
        let _ = self.cancel_core(session_id);
        let core = self.take_core(session_id);
        // 等 Agent driver 真正退出（有活跃 turn 时等取消生效并收敛；空闲时立即返回）。
        let sid = session_id.to_string();
        let sid_for_err = sid.clone();
        tokio::task::spawn_blocking(move || {
            let _ = tiangong_core::shared_runtime::cancel_and_join(&sid);
            drop(core);
        })
        .await
        .map_err(|error| format!("等待会话 {sid_for_err} 的 worker 退出失败：{error}"))?;
        // worker 已退出，安全移文件到回收区。
        self.trash_session_file(session_id)?;
        Ok(())
    }
}
