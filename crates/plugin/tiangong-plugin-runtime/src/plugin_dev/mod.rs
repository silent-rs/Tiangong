//! plugin-dev 受限桥接服务（plugin creator 的宿主承载，外置化后的瘦形态）。
//!
//! 业务工具链（init / validate / build / run / logs）已外置到 npm 包
//! `@silent-ai/plugin-creator`（devkit CLI），由 Agent 经命令通道执行
//! `npx -y @silent-ai/plugin-creator@<版本> <命令>`——沙箱、联网审批、
//! 会话信任复用命令通道现成机制。宿主只保留必须落在宿主侧的操作：
//!
//! - `install`：构建产物写入 plugins/ 注册表 + 原生确认（fail-closed）
//!   ——插件无法自行完成安装与授权，用户是唯一授权主体；
//! - `list` / `status`：纯只读查询（开发目录的元数据与版本状态）。
//!
//! 写范围锁定开发目录 `~/.tiangong/plugins-dev/`，不可触达信任库、公钥库
//! 与宿主设置。服务保持插件中立，任何声明 `plugin-dev.use` 权限的插件
//! 均可复用本通道。

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

use crate::manifest::PluginManifest;

mod trust;

use trust::ensure_install_authorized;
pub use trust::{
    ImportSummary, InstallerIdentity, TrustedInstallerHandler, content_manifest_fingerprint,
    note_trusted_build, set_plugin_dev_import_confirm, set_plugin_dev_trusted_installer,
    trusted_build_fingerprint,
};
pub(crate) use trust::{
    clear_plugin_dev_import_confirm_for_test, clear_plugin_dev_trusted_installer_for_test,
};

/// 开发目录名（目录契约见 [`crate::storage_layout`]；此处保留公开路径）。
pub use crate::storage_layout::{DEV_DIR as PLUGIN_DEV_DIR, INBOX_DIR as PLUGIN_INBOX_DIR};
/// 项目元数据文件名（位于项目目录根部）。
pub(crate) const PROJECT_META_FILE: &str = ".plugin-dev.json";

pub fn call(plugin_id: &str, method: &str, payload: &str) -> Result<String> {
    let install_dir = crate::registry::plugin_install_directory(plugin_id)
        .ok_or_else(|| anyhow::anyhow!("plugin-dev 调用方插件 {plugin_id} 未加载"))?;
    let storage_root = storage_root_of(&install_dir)?;
    let operation = method.strip_prefix("plugin-dev.").unwrap_or_default();
    let result = match operation {
        "install" => {
            let request: IdRequest = parse_payload(payload)?;
            let expected_fingerprint =
                ensure_install_authorized(&storage_root, plugin_id, &request.id)?;
            let result = install(
                &storage_root,
                &request.id,
                Some((plugin_id, &expected_fingerprint)),
            )?;
            // 安装成功即消费登记：一次构建只授予一次安装资格，再次安装需
            // 重新构建（防止旧登记被无限复用）。
            note_trusted_build(plugin_id, &request.id, None);
            serde_json::to_value(result)?
        }
        "list" => serde_json::to_value(list(&storage_root)?)?,
        "import" => {
            let request: IdRequest = parse_payload(payload)?;
            let result = import_from_inbox(&storage_root, plugin_id, &request.id)?;
            serde_json::to_value(result)?
        }
        "status" => {
            let request: IdRequest = parse_payload(payload)?;
            serde_json::to_value(status(&storage_root, &request.id)?)?
        }
        _ => bail!(
            "plugin-dev 未知方法 {method}（宿主仅提供 install/import/list/status；\
             init/validate/build/run/logs 经命令通道执行 @silent-ai/plugin-creator devkit）"
        ),
    };
    serde_json::to_string(&result).context("序列化 plugin-dev 结果失败")
}

fn parse_payload<T: for<'de> Deserialize<'de>>(payload: &str) -> Result<T> {
    serde_json::from_str(payload).context("plugin-dev 请求负载必须是合法 JSON 对象")
}

fn storage_root_of(install_dir: &Path) -> Result<PathBuf> {
    install_dir
        .parent()
        .and_then(|plugins_dir| plugins_dir.parent())
        .map(Path::to_path_buf)
        .context("无法定位插件存储根")
}

// ── 请求/响应类型 ──

#[derive(Debug, Deserialize)]
struct IdRequest {
    id: String,
}

#[derive(Debug, Serialize)]
struct ProjectEntry {
    id: String,
    name: String,
    template: String,
    /// 项目源码 plugin.json 版本（源码态）。
    source_version: Option<String>,
    /// release/ 构建产物版本（None 表示尚未构建）。
    release_version: Option<String>,
    /// 已安装版本（None 表示未安装）。
    installed_version: Option<String>,
    created_at: Option<String>,
}

#[derive(Debug, Serialize)]
pub(crate) struct InstallResult {
    pub(crate) plugin_id: String,
    version: String,
    state: String,
    enabled: bool,
}

#[derive(Debug, Serialize)]
struct StatusResult {
    exists: bool,
    template: Option<String>,
    name: Option<String>,
    source_version: Option<String>,
    release_version: Option<String>,
    installed_version: Option<String>,
    /// release 产物与源码版本一致且已安装同版本。
    up_to_date: bool,
}

// ── list ──

fn list(storage_root: &Path) -> Result<Vec<ProjectEntry>> {
    let dev_root = crate::storage_layout::StorageLayout::new(storage_root).dev_root();
    let mut entries = Vec::new();
    let Ok(read_dir) = std::fs::read_dir(&dev_root) else {
        return Ok(entries);
    };
    for entry in read_dir.flatten() {
        let path = entry.path();
        if !path.is_dir() || !path.join(PROJECT_META_FILE).is_file() {
            continue;
        }
        let Ok(meta) = read_project_meta(&path) else {
            continue;
        };
        let id = meta.plugin_id;
        let source_version = read_manifest_version(&path.join("plugin.json"));
        let release_version = read_manifest_version(&path.join("release/plugin.json"));
        let installed_version =
            installed_plugin_manifest(storage_root, &id).map(|manifest| manifest.version);
        entries.push(ProjectEntry {
            name: meta.name,
            template: meta.template,
            created_at: meta.created_at,
            source_version,
            release_version,
            installed_version,
            id,
        });
    }
    entries.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(entries)
}

#[derive(Debug, Deserialize)]
struct ProjectMeta {
    plugin_id: String,
    name: String,
    template: String,
    #[serde(default)]
    created_at: Option<String>,
}

fn read_project_meta(project_dir: &Path) -> Result<ProjectMeta> {
    let content =
        std::fs::read_to_string(project_dir.join(PROJECT_META_FILE)).with_context(|| {
            format!(
                "读取项目元数据失败：{}",
                project_dir.join(PROJECT_META_FILE).display()
            )
        })?;
    Ok(serde_json::from_str(&content)?)
}

fn read_manifest_version(path: &Path) -> Option<String> {
    PluginManifest::load(path)
        .ok()
        .map(|manifest| manifest.version)
}

fn installed_plugin_manifest(storage_root: &Path, plugin_id: &str) -> Option<PluginManifest> {
    PluginManifest::load(
        &storage_root
            .join("plugins")
            .join(plugin_id)
            .join("plugin.json"),
    )
    .ok()
}

// ── install ──

/// 指纹核验期望：`(发起受信插件 ID, 登记的产物指纹)`。直调（测试/内部
/// 流程）传 None 跳过核验。
pub(crate) type TrustedBuildExpectation<'a> = Option<(&'a str, &'a str)>;

pub(crate) fn install(
    storage_root: &Path,
    project_id: &str,
    trusted_build: TrustedBuildExpectation<'_>,
) -> Result<InstallResult> {
    let project_dir = dev_project_dir(storage_root, project_id)?;
    let release_dir = project_dir.join("release");
    let release_manifest = release_dir.join("plugin.json");
    if !release_manifest.is_file() {
        bail!(
            "项目 {project_id} 尚无构建产物（{} 不存在），先执行构建\
            （npx -y @silent-ai/plugin-creator@1.0.0 build {project_id}）",
            release_manifest.display()
        );
    }
    // 先暂存（不可变事务副本），确认与导入都作用于这份副本——外置化后
    // devkit 是独立进程，宿主无法锁住 release/ 的变化；若先确认后暂存，
    // 用户确认窗口期内 release/ 可被替换，形成"确认内容 ≠ 安装内容"。
    // StagedPlugin 的 Drop 保证用户拒绝/任意失败路径自动清理暂存目录。
    let staged = crate::artifacts::stage_local_plugin(storage_root, &release_dir)?;
    let staged_manifest = staged.path().join("plugin.json");
    let manifest = PluginManifest::load(&staged_manifest)
        .with_context(|| format!("构建产物清单无效: {}", staged_manifest.display()))?;
    if manifest.id != project_id {
        bail!(
            "构建产物清单 ID {} 与项目 ID {project_id} 不一致，请检查 plugin.json",
            manifest.id
        );
    }
    // 统一签名信任：创作链安装免交互——宿主以本机用户密钥为**全部自制
    // 插件**（sidecar / 纯工具 / UI 模板）自动签发签名清单（发布者
    // local），导入时经与官方/三方完全相同的签名验证路径（内容清单全树
    // 校验）。签名也是自制插件动态调用通道的分流判据（is_local_plugin
    // 按 publisher == local 判定）——漏签一类模板等于把它排除在通道外。
    // 受信构建指纹核验（全部模板产物，含纯 UI / 工具 / sidecar 形态）：
    // 暂存副本的内容清单哈希必须与构建登记一致——授权对象是「真实构建
    // 出的那份内容」，构建后替换 release/（哪怕重算内容清单）都无法安装。
    // 直调（测试）传 None 跳过，生产路径必经 call 层携带登记指纹。
    if let Some((_installer, expected_fingerprint)) = trusted_build {
        let actual_fingerprint = content_manifest_fingerprint(staged.path())?;
        if !actual_fingerprint.eq_ignore_ascii_case(expected_fingerprint) {
            bail!(
                "项目 {project_id} 构建产物与受信构建登记不一致（构建后产物被修改？），\
                 请重新构建后再安装"
            );
        }
    }
    sign_staged_with_user_key(storage_root, staged.path(), &manifest)?;
    // 暂存/导入事务由安装链的 LOAD_OPERATION 全局锁串行化。
    let status = crate::registry::import_staged_plugin(storage_root, staged.path())?;
    tracing::info!(plugin = %status.id, version = %status.manifest_version, "plugin-dev 安装完成");
    Ok(InstallResult {
        plugin_id: status.id,
        version: status.manifest_version,
        state: status.state,
        enabled: status.enabled,
    })
}

/// 以用户密钥为暂存的自制插件签发签名清单：构造 `SignedPluginRelease`
/// （发布者 local，锚定内容清单）并签名落盘。导入链的
/// `verify_signed_release` 会按 local 路由到用户公钥完成同款验证。
/// 适用于全部模板形态（sidecar / 纯工具 / UI）：wasm 与 sidecar 条目
/// 按实际制品填写（纯 TS 工具为 None），UI 制品逐条哈希。
fn sign_staged_with_user_key(
    storage_root: &Path,
    staged_path: &Path,
    manifest: &PluginManifest,
) -> Result<()> {
    let manifest_path = staged_path.join(crate::manifest::MANIFEST_FILE);
    let content_manifest_path = staged_path.join(crate::content_manifest::CONTENT_MANIFEST_FILE);
    // 签名前先双向校验内容清单（与旧本地信任落锚同款前置），不完整清单
    // 在安装时即拒绝。
    crate::content_manifest::verify(&content_manifest_path, staged_path)?;
    let artifact = |path: &Path| -> Result<crate::signature::SignedArtifact> {
        Ok(crate::signature::SignedArtifact {
            path: path
                .strip_prefix(staged_path)
                .with_context(|| "签名制品路径推算失败")?
                .to_path_buf(),
            sha256: {
                use sha2::Digest;
                hex::encode(sha2::Sha256::digest(std::fs::read(path)?))
            },
        })
    };
    let release = crate::signature::SignedPluginRelease {
        schema_version: crate::signature::SIGNED_RELEASE_SCHEMA_VERSION,
        id: manifest.id.clone(),
        version: manifest.version.clone(),
        publisher: crate::trust::LOCAL_PUBLISHER.to_string(),
        permissions: manifest.permissions.clone(),
        manifest: artifact(&manifest_path)?,
        wasm: None,
        ui: manifest
            .ui_contributions()
            .into_iter()
            .map(|contribution| artifact(&staged_path.join(contribution.entry)))
            .collect::<Result<Vec<_>>>()?,
        sidecar: None,
        content_manifest: Some(artifact(&content_manifest_path)?),
    };
    let release_path = staged_path.join(crate::signature::SIGNED_RELEASE_FILE);
    std::fs::write(&release_path, serde_json::to_vec_pretty(&release)?)?;
    crate::trust::sign_with_user_key(storage_root, &release_path)?;
    Ok(())
}

// ── import（inbox 收件箱）──

/// 从收件箱导入插件：暂存 → 校验清单与现有签名 → 摘要用户确认 → 导入。
/// 已签包保留验证过的签名，只有未签包才由宿主以用户密钥签名。
///
/// 与 [`install`] 的授权差异：install 的免确认依据是「宿主观察到的真实
/// 构建指纹」；inbox 产物来源不受控（沙箱内进程也能写入收件箱），因此
/// 授权点必须是用户本人在宿主原生对话框上对**暂存副本摘要**的批准
/// （fail-closed：未注入回调、拒绝或超时均拒绝导入）。摘要与导入作用于
/// 同一份暂存副本，防「确认内容 ≠ 安装内容」。
fn import_from_inbox(
    storage_root: &Path,
    caller_plugin_id: &str,
    plugin_id: &str,
) -> Result<InstallResult> {
    trust::ensure_trusted_installer(storage_root, caller_plugin_id)?;
    import_confirmed_inbox(storage_root, plugin_id, trust::confirm_import)
}

fn import_confirmed_inbox(
    storage_root: &Path,
    plugin_id: &str,
    confirm: impl FnOnce(&trust::ImportSummary) -> Result<()>,
) -> Result<InstallResult> {
    // 插件 ID 即收件箱子目录名；复用数据目录同款路径段校验，拒绝
    // `..`/`/` 等以收件箱为跳板的路径逃逸。
    let mut components = std::path::Path::new(plugin_id).components();
    if !matches!(
        (components.next(), components.next()),
        (Some(std::path::Component::Normal(_)), None)
    ) {
        bail!("插件 ID 不能作为收件箱目录名: {plugin_id}");
    }
    let inbox_dir = crate::storage_layout::StorageLayout::new(storage_root).inbox_plugin(plugin_id);
    if !inbox_dir.join("plugin.json").is_file() {
        bail!(
            "收件箱中没有插件 {plugin_id} 的产物（{} 不含 plugin.json）",
            inbox_dir.display()
        );
    }
    // 先暂存不可变副本：收件箱是沙箱可写区，确认窗口期内原目录可能被
    // 替换；摘要与导入都必须基于副本（与 install 的 staging 同款理由）。
    let staged = crate::artifacts::stage_local_plugin(storage_root, &inbox_dir)?;
    let staged_manifest = staged.path().join("plugin.json");
    let manifest = PluginManifest::load(&staged_manifest)
        .with_context(|| format!("收件箱产物清单无效: {}", staged_manifest.display()))?;
    if manifest.id != plugin_id {
        bail!(
            "收件箱产物清单 ID {} 与请求导入的 {plugin_id} 不一致，请检查目录名与 plugin.json",
            manifest.id
        );
    }
    let publisher = inbox_publisher(staged.path(), &manifest)?;
    let (file_count, total_bytes) = count_tree(staged.path());
    let summary = trust::ImportSummary {
        plugin_id: manifest.id.clone(),
        version: manifest.version.clone(),
        name: manifest.name.clone(),
        permissions: manifest.permissions.clone(),
        publisher: publisher.clone(),
        file_count,
        total_bytes,
        source: inbox_dir.clone(),
    };
    confirm(&summary)?;
    // 已签包不改变信任来源；验签失败也不能降级为本机签名。
    if publisher.is_none() {
        sign_staged_with_user_key(storage_root, staged.path(), &manifest)?;
    }
    let status = crate::registry::import_staged_plugin(storage_root, staged.path())?;
    tracing::info!(
        plugin = %status.id,
        version = %status.manifest_version,
        "plugin-dev 收件箱导入完成"
    );
    Ok(InstallResult {
        plugin_id: status.id,
        version: status.manifest_version,
        state: status.state,
        enabled: status.enabled,
    })
}

fn inbox_publisher(staged_path: &Path, manifest: &PluginManifest) -> Result<Option<String>> {
    Ok(
        crate::signature::verify_signed_release(staged_path, manifest)?
            .map(|release| release.publisher),
    )
}

/// 递归统计目录的文件数与总字节数（摘要展示用；跟随普通目录，跳过
/// 符号链接本身）。
fn count_tree(root: &Path) -> (u64, u64) {
    let mut files = 0u64;
    let mut bytes = 0u64;
    fn walk(dir: &Path, files: &mut u64, bytes: &mut u64) {
        let Ok(entries) = std::fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_type.is_dir() {
                walk(&entry.path(), files, bytes);
            } else if file_type.is_file() {
                *files += 1;
                *bytes += entry.metadata().map(|meta| meta.len()).unwrap_or(0);
            }
        }
    }
    walk(root, &mut files, &mut bytes);
    (files, bytes)
}

// ── status ──

fn status(storage_root: &Path, project_id: &str) -> Result<StatusResult> {
    let project_dir = dev_project_dir(storage_root, project_id)?;
    if !project_dir.join(PROJECT_META_FILE).is_file() {
        return Ok(StatusResult {
            exists: false,
            template: None,
            name: None,
            source_version: None,
            release_version: None,
            installed_version: None,
            up_to_date: false,
        });
    }
    let meta = read_project_meta(&project_dir)?;
    let source_version = read_manifest_version(&project_dir.join("plugin.json"));
    let release_version = read_manifest_version(&project_dir.join("release/plugin.json"));
    let installed_version =
        installed_plugin_manifest(storage_root, &meta.plugin_id).map(|manifest| manifest.version);
    let up_to_date = source_version.is_some()
        && source_version == release_version
        && installed_version == source_version;
    Ok(StatusResult {
        exists: true,
        template: Some(meta.template),
        name: Some(meta.name),
        source_version,
        release_version,
        installed_version,
        up_to_date,
    })
}

// ── 公共防护 ──

/// 项目/插件 ID 白名单（与 manifest id 规则一致），防路径逃逸。
fn validate_project_id(id: &str) -> Result<()> {
    if id.is_empty()
        || id == "."
        || id == ".."
        || !id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.'))
    {
        bail!("插件 ID 只能包含 ASCII 字母数字与 - _ .：{id}");
    }
    Ok(())
}

/// 开发项目目录（canonicalize 校验仍在 plugins-dev 内）。
fn dev_project_dir(storage_root: &Path, project_id: &str) -> Result<PathBuf> {
    validate_project_id(project_id)?;
    let dev_root = crate::storage_layout::StorageLayout::new(storage_root).dev_root();
    std::fs::create_dir_all(&dev_root)
        .with_context(|| format!("创建开发根目录失败: {}", dev_root.display()))?;
    let project_dir =
        crate::storage_layout::StorageLayout::new(storage_root).dev_project(project_id);
    let canonical_root = dev_root.canonicalize().context("开发根目录规范化失败")?;
    if let Ok(canonical) = project_dir.canonicalize()
        && !canonical.starts_with(&canonical_root)
    {
        bail!("项目路径越界: {}", project_dir.display());
    }
    Ok(project_dir)
}

#[cfg(test)]
mod tests;
