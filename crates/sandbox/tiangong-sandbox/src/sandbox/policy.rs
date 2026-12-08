//! 沙箱策略：平台无关的中间表示（IR）。
//!
//! command 工具的宿主调用上下文最终归一为 [`SandboxPolicy`]；插件载荷和
//! manifest 不参与安全策略决策。

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

/// 沙箱模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SandboxMode {
    /// 全盘只读，无任何可写路径。
    ReadOnly,
    /// 读全盘放行、写限白名单（工作区 + 临时目录 + 额外可写）、网络默认禁。
    WorkspaceWrite,
    /// 仅供宿主显式特殊路径表示无沙箱；当前 Launcher 始终拒绝该模式。
    FullAccess,
}

/// 沙箱特殊能力（Launcher 内置的封闭集合）。
///
/// 每项能力对应的平台规则只由签名的 Launcher 维护，宿主只决定授予与否。
/// 未知值在反序列化时即失败，Launcher 因此拒绝启动（fail-closed），
/// 不会静默忽略新能力。
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, serde::Serialize, serde::Deserialize,
)]
#[serde(rename_all = "snake_case")]
pub enum SandboxCapability {
    /// 宿主系统凭据服务（macOS Keychain、OpenDirectory）。Git/SSH/GitHub CLI
    /// 依赖它解析用户身份与读取凭据；证书验证由 `allow_network` 独立授权。
    CredentialServices,
    /// 结构化策略原语支持标记（`scoped_writable` 与 `macos` 结构化系统原语）。
    /// 宿主在下发结构化原语时同步声明本能力，确保不支持原语的旧版 Launcher（≤ v0.18）
    /// fail-closed 拒绝启动并提示升级，而非静默忽略新字段；升级后新增系统服务或
    /// 受限写域无需再次修改和发布 Launcher。
    PolicyPrimitives,
    /// 系统音频输入服务（macOS CoreAudio HAL 与麦克风数据）。麦克风隐私
    /// 授权（TCC）仍由系统按宿主 App 独立把关。
    AudioInput,
    /// 运行无头浏览器（Chrome/Chromium）：macOS 上放行 IOKit 与
    /// `org.chromium.*` 的 mach 注册/查询（MachPortRendezvous）。
    BrowserRuntime,
    /// 进程表查询服务（macOS `com.apple.sysmond`）：`pgrep` / `pkill` 经
    /// libsysmon 向它查询进程列表。只读进程信息，不扩大信号或文件权限。
    ProcessInspection,
    /// Metal GPU 与着色器编译服务：macOS 上放行 IOKit 与
    /// `com.apple.MTLCompilerService` 的 mach 查询。
    Metal,
    /// 按目录授权：策略携带 `readable_roots`，Windows 上翻译为只读 ACE，
    /// 宿主据此保持 AppContainer 默认全禁、只对需要的目录授权。macOS 与
    /// Linux 读侧默认放行，该字段不产生规则。
    PathAuthorization,
}

impl SandboxCapability {
    /// 全部已定义能力。
    pub const ALL: [Self; 7] = [
        Self::CredentialServices,
        Self::PolicyPrimitives,
        Self::AudioInput,
        Self::BrowserRuntime,
        Self::ProcessInspection,
        Self::Metal,
        Self::PathAuthorization,
    ];

    /// 序列化名（与 JSON 表示一致）。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::CredentialServices => "credential_services",
            Self::PolicyPrimitives => "policy_primitives",
            Self::AudioInput => "audio_input",
            Self::BrowserRuntime => "browser_runtime",
            Self::ProcessInspection => "process_inspection",
            Self::Metal => "metal",
            Self::PathAuthorization => "path_authorization",
        }
    }

    /// 当前平台的 Launcher 是否实现了该能力。
    ///
    /// macOS Seatbelt 为每项能力编译精确的系统服务与设备规则。bubblewrap
    /// 与 AppContainer 不按 mach 服务等维度隔离，这些能力在其上本就没有
    /// 额外限制需要解除，视为支持（授予与否不改变生成的规则）。新增能力时
    /// 必须逐平台显式判定，不得默认放行。
    pub fn supported_on_current_platform(self) -> bool {
        match self {
            Self::CredentialServices
            | Self::PolicyPrimitives
            | Self::AudioInput
            | Self::BrowserRuntime
            | Self::ProcessInspection
            | Self::Metal => true,
            // 按目录授权的 Windows 后端尚未实现：实现并经自检之前不对外上报
            // 支持，宿主因此不会切换到新清单（fail-closed）。
            Self::PathAuthorization => false,
        }
    }
}

/// 当前平台 Launcher 支持的能力集合（自检上报与启动校验共用）。
pub fn supported_capabilities() -> BTreeSet<SandboxCapability> {
    SandboxCapability::ALL
        .into_iter()
        .filter(|capability| capability.supported_on_current_platform())
        .collect()
}

/// 受限目录写入规则：只放行指定目录内匹配文件名简单通配模式的写入，不放行整棵目录树。
///
/// 典型用途：macOS `~/Library/Keychains/` 顶层仅放行 `*.keychain*` / `.fl*` / `lck~*`
/// （`recursive: false` 彻底隔绝 `<UUID>/` 本地/iCloud 钥匙串子目录）。
/// - `ReadOnly` 模式下本规则不生效；
/// - `protected_paths` 始终后置覆盖本规则，保证宿主防篡改优先级最高；
/// - `filename_globs` 只接受不含路径分隔符与控制字符的简单通配（`*` / `?`），
///   由 Launcher 自行转义编译为平台规则，绝不接受原始 SBPL 或任意正则。
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, serde::Serialize, serde::Deserialize)]
pub struct ScopedWritableRule {
    /// 目标目录绝对路径。
    pub root: PathBuf,
    /// 是否允许匹配子目录内文件；`false` 表示仅限 `root` 直接子项（不含任何子目录）。
    #[serde(default)]
    pub recursive: bool,
    /// 允许写入的文件名简单通配模式列表（`*` 匹配任意非 `/` 字符，`?` 匹配单个非 `/` 字符）。
    /// 非空；为空时 Launcher 拒绝策略（fail-closed）。
    pub filename_globs: Vec<String>,
}

/// macOS Seatbelt 结构化内核/系统服务原语（宿主按需声明，Launcher 校验并安全编译）。
///
/// 非 macOS 平台忽略这些字段（Linux bubblewrap / Windows AppContainer 无对应 mach/IOKit 维度）。
/// 所有字段均为结构化数据，绝不接受原始 SBPL 文本；允许任意合法系统服务名（含 `com.apple.*`），
/// 系统敏感权限的最终用户授权仍由 macOS TCC / Keychain ACL 把关。
#[derive(Debug, Clone, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct MacOsSandboxRules {
    /// 精确放行的 `mach-lookup` 全局服务名（如 `com.apple.SecurityServer`、`com.apple.MTLCompilerService`）。
    #[serde(default)]
    pub mach_lookup_services: BTreeSet<String>,
    /// 按前缀放行的 `mach-lookup` 全局服务前缀（须非空且含 `.` 分隔，防止误传空前缀等价全放行）。
    #[serde(default)]
    pub mach_lookup_prefixes: BTreeSet<String>,
    /// 按前缀放行的 `mach-register` 全局服务前缀（如 `org.chromium.`；须非空且含 `.` 分隔）。
    #[serde(default)]
    pub mach_register_prefixes: BTreeSet<String>,
    /// 精确放行的 POSIX 共享内存名称（`ipc-posix-shm-read-data` / `write-data` / `write-create`）。
    #[serde(default)]
    pub posix_shm_names: BTreeSet<String>,
    /// 放行 IOKit（显式类别语义下输出 `iokit-open` 与 `iokit-get-properties`）。
    #[serde(default)]
    pub allow_iokit: bool,
    /// 放行麦克风设备访问（`device-microphone`；TCC 隐私授权仍由 macOS 系统把关）。
    #[serde(default)]
    pub allow_microphone: bool,
    /// 放行摄像头设备访问（`device-camera`；TCC 隐私授权仍由 macOS 系统把关）。
    #[serde(default)]
    pub allow_camera: bool,
}

impl MacOsSandboxRules {
    /// 是否未声明任何 macOS 结构化原语规则。
    pub fn is_empty(&self) -> bool {
        self.mach_lookup_services.is_empty()
            && self.mach_lookup_prefixes.is_empty()
            && self.mach_register_prefixes.is_empty()
            && self.posix_shm_names.is_empty()
            && !self.allow_iokit
            && !self.allow_microphone
            && !self.allow_camera
    }
}

/// 平台无关的沙箱策略（可序列化，经 Launcher 协议传输）。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(from = "compat::PolicyWire")]
pub struct SandboxPolicy {
    pub mode: SandboxMode,
    /// 会话工作区（WorkspaceWrite 模式下的主可写根）。
    pub workspace: PathBuf,
    /// 额外可写根（插件数据目录等）。
    #[serde(default)]
    pub extra_writable: Vec<PathBuf>,
    /// 受限目录写入规则（按目录与文件名简单通配精细收窄写权限）。
    #[serde(default)]
    pub scoped_writable: Vec<ScopedWritableRule>,
    /// 只读根：Windows 上授予读与执行权限；其余平台读侧默认放行，不产生规则。
    #[serde(default)]
    pub readable_roots: Vec<PathBuf>,
    /// 即使位于可写根内也保持只读的宿主敏感路径。
    #[serde(default)]
    pub protected_paths: Vec<PathBuf>,
    /// 沙箱内不可读取的宿主敏感路径（用户凭据等）。
    #[serde(default)]
    pub denied_read_paths: Vec<PathBuf>,
    /// 是否放行出网（默认 false；放行走宿主代理体系，见 RFC D16）。
    #[serde(default)]
    pub allow_network: bool,
    /// 宿主授予的特殊能力（默认为空；仅宿主按已验证插件身份授予）。
    /// 含未知能力的策略无法解析，含本平台不支持能力的策略被 Launcher
    /// 拒绝，均不会静默降级。
    #[serde(default)]
    pub capabilities: BTreeSet<SandboxCapability>,
    /// macOS Seatbelt 结构化内核/系统服务原语（非 macOS 平台忽略）。
    #[serde(default)]
    pub macos: MacOsSandboxRules,
    /// 单次 command 的资源上限。
    #[serde(default)]
    pub resource_limits: SandboxResourceLimits,
}

/// 单次 command 进程树的资源上限。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct SandboxResourceLimits {
    /// 整次命令可消耗的 CPU 时间上限（秒）。
    pub max_cpu_time_seconds: u64,
    /// Unix 为单进程地址空间上限，Windows 为整个 Job 的提交内存上限。
    pub max_memory_bytes: u64,
    /// Linux 与 Windows 的进程数量上限。
    pub max_processes: u32,
}

impl Default for SandboxResourceLimits {
    fn default() -> Self {
        Self {
            max_cpu_time_seconds: 300,
            max_memory_bytes: 2 * 1024 * 1024 * 1024,
            max_processes: 64,
        }
    }
}

impl SandboxPolicy {
    /// 命令执行位的默认策略：workspace-write、禁网。
    pub fn workspace_write(workspace: impl Into<PathBuf>) -> Self {
        Self {
            mode: SandboxMode::WorkspaceWrite,
            workspace: workspace.into(),
            extra_writable: Vec::new(),
            scoped_writable: Vec::new(),
            readable_roots: Vec::new(),
            protected_paths: Vec::new(),
            denied_read_paths: Vec::new(),
            allow_network: false,
            capabilities: BTreeSet::new(),
            macos: MacOsSandboxRules::default(),
            resource_limits: SandboxResourceLimits::default(),
        }
    }

    pub fn full_access() -> Self {
        Self {
            mode: SandboxMode::FullAccess,
            workspace: PathBuf::new(),
            extra_writable: Vec::new(),
            scoped_writable: Vec::new(),
            readable_roots: Vec::new(),
            protected_paths: Vec::new(),
            denied_read_paths: Vec::new(),
            allow_network: true,
            capabilities: SandboxCapability::ALL.into_iter().collect(),
            macos: MacOsSandboxRules::default(),
            resource_limits: SandboxResourceLimits::default(),
        }
    }

    /// 是否授予了指定能力。
    pub fn has(&self, capability: SandboxCapability) -> bool {
        self.capabilities.contains(&capability)
    }

    /// 按布尔值授予或撤销能力。
    pub fn set_capability(&mut self, capability: SandboxCapability, granted: bool) {
        if granted {
            self.capabilities.insert(capability);
        } else {
            self.capabilities.remove(&capability);
        }
    }

    /// 授予但当前平台 Launcher 不支持的能力（非空时 Launcher 必须拒绝启动）。
    pub fn unsupported_capabilities(&self) -> Vec<SandboxCapability> {
        self.capabilities
            .iter()
            .copied()
            .filter(|capability| !capability.supported_on_current_platform())
            .collect()
    }

    /// 全部可写根（已规范化去重）：工作区、临时目录、额外可写。
    pub fn writable_roots(&self) -> Vec<PathBuf> {
        if self.mode != SandboxMode::WorkspaceWrite {
            return Vec::new();
        }
        // 不自动放行全局系统临时目录（审查修订）：每次执行的专用临时目录
        // 由宿主创建并经 extra_writable 显式传入。
        let mut roots = vec![self.workspace.clone()];
        roots.extend(self.extra_writable.iter().cloned());
        let mut seen: Vec<PathBuf> = Vec::new();
        roots
            .into_iter()
            .filter(|p| p.is_absolute())
            .map(|p| canonical_or_keep(&p))
            .filter(|p| {
                if seen.contains(p) {
                    false
                } else {
                    seen.push(p.clone());
                    true
                }
            })
            .collect()
    }

    /// 全部只读根（已规范化去重）。位于可写根内的条目已随可写根获得读写，
    /// 不重复授权。
    pub fn readable_roots(&self) -> Vec<PathBuf> {
        let writable = self.writable_roots();
        let mut seen: Vec<PathBuf> = Vec::new();
        self.readable_roots
            .iter()
            .filter(|p| p.is_absolute())
            .map(|p| canonical_or_keep(p))
            .filter(|p| !writable.iter().any(|root| p.starts_with(root)))
            .filter(|p| {
                if seen.contains(p) {
                    false
                } else {
                    seen.push(p.clone());
                    true
                }
            })
            .collect()
    }

    /// 防篡改段：宿主敏感路径保持只读。
    ///
    /// 当敏感根是工作区的祖先时不能整体锁死，否则默认的
    /// `<storage>/workspaces/<session>` 会失去写权限。白名单外本就默认禁写，
    /// 因此此时跳过祖先根仍会保护其它会话和宿主文件。
    /// 工作区内 `.git` 不在此列（用户裁定 2026-08-30）：agent 需要完整
    /// git 工作流，`.git` 与源码同等对待——可写。
    pub fn read_only_roots(&self) -> Vec<PathBuf> {
        let writable = self.writable_roots();
        let mut paths = self
            .protected_paths
            .iter()
            .map(|path| canonical_or_keep(path))
            .filter(|protected| {
                !writable
                    .iter()
                    .any(|root| root != protected && root.starts_with(protected))
            })
            .collect::<Vec<_>>();
        paths.sort();
        paths.dedup();
        paths
    }

    /// 校验结构化原语规则（`scoped_writable` 与 `macos`）的合法性，防止非法路径、
    /// 空通配、控制字符或语法注入进入平台规则编译器（fail-closed）。
    pub fn validate_primitives(&self) -> Result<(), String> {
        for rule in &self.scoped_writable {
            if !rule.root.is_absolute() {
                return Err(format!(
                    "受限写入规则根路径必须是绝对路径: {}",
                    rule.root.display()
                ));
            }
            let Some(root_text) = rule.root.to_str() else {
                return Err(format!("受限写入规则根路径不是有效 UTF-8: {:?}", rule.root));
            };
            if root_text.chars().any(char::is_control) {
                return Err(format!("受限写入规则根路径包含控制字符: {root_text:?}"));
            }
            if root_text.trim_end_matches('/').is_empty() {
                return Err("受限写入规则根路径不能为根目录 '/'".to_string());
            }
            if rule.filename_globs.is_empty() {
                return Err(format!(
                    "受限写入规则缺少文件名模式: {}",
                    rule.root.display()
                ));
            }
            for glob in &rule.filename_globs {
                if glob.is_empty()
                    || glob == "."
                    || glob == ".."
                    || glob.contains('/')
                    || glob.contains('\\')
                    || glob.chars().any(char::is_control)
                {
                    return Err(format!("受限写入规则文件名模式非法: {glob:?}"));
                }
            }
        }
        for service in &self.macos.mach_lookup_services {
            if !is_valid_mach_name(service) {
                return Err(format!("非法的 macOS mach-lookup 服务名: {service:?}"));
            }
        }
        for prefix in &self.macos.mach_lookup_prefixes {
            if !is_valid_mach_prefix(prefix) {
                return Err(format!("非法的 macOS mach-lookup 服务前缀: {prefix:?}"));
            }
        }
        for prefix in &self.macos.mach_register_prefixes {
            if !is_valid_mach_prefix(prefix) {
                return Err(format!("非法的 macOS mach-register 服务前缀: {prefix:?}"));
            }
        }
        for shm in &self.macos.posix_shm_names {
            if !is_valid_posix_shm_name(shm) {
                return Err(format!("非法的 macOS POSIX 共享内存名: {shm:?}"));
            }
        }
        Ok(())
    }

    /// 不可读取路径（规范化、去重，只保留绝对路径）。
    pub fn denied_read_roots(&self) -> Vec<PathBuf> {
        let mut paths = self
            .denied_read_paths
            .iter()
            .filter(|path| path.is_absolute())
            .map(|path| canonical_or_keep(path))
            .collect::<Vec<_>>();
        paths.sort();
        paths.dedup();
        paths
    }
}

/// 校验精确 Mach 服务名（允许任意 `com.apple.*` 等合法 reverse-DNS / XPC 名称）。
fn is_valid_mach_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().any(|ch| ch.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'@' | b':'))
}

/// 校验 Mach 服务前缀（须非空、含至少一个 `.` 与字母数字，防止误传空前缀或 `"."` 等价全放行）。
fn is_valid_mach_prefix(prefix: &str) -> bool {
    is_valid_mach_name(prefix) && prefix.contains('.')
}

/// 校验 POSIX 共享内存名。
fn is_valid_posix_shm_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().any(|ch| ch.is_ascii_alphanumeric())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-' | b'/'))
}

/// 规范化路径：能解析则用真实路径（macOS 上 `/var` → `/private/var`），
/// 解析失败（路径不存在）保留原样。
pub fn canonical_or_keep(path: &Path) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| normalize(path))
}

/// 旧策略格式兼容层（临时）。
///
/// 已发布的 App（≤ v0.17.5）以 `allow_credential_services` /
/// `allow_audio_input` / `allow_browser_runtime` 布尔字段授予特殊能力。
/// 先升级 Launcher、后升级 App 的过渡期内，Launcher 必须继续理解这些
/// 字段：解析时把为 true 的布尔并入 `capabilities`（与新字段取并集），
/// 序列化只输出新格式。旧 App 全部退出支持后可删除本模块与
/// `#[serde(from)]`，或决定永久保留。
mod compat {
    use super::*;

    #[derive(serde::Deserialize)]
    pub(super) struct PolicyWire {
        mode: SandboxMode,
        workspace: PathBuf,
        #[serde(default)]
        extra_writable: Vec<PathBuf>,
        #[serde(default)]
        scoped_writable: Vec<ScopedWritableRule>,
        #[serde(default)]
        readable_roots: Vec<PathBuf>,
        #[serde(default)]
        protected_paths: Vec<PathBuf>,
        #[serde(default)]
        denied_read_paths: Vec<PathBuf>,
        #[serde(default)]
        allow_network: bool,
        #[serde(default)]
        capabilities: BTreeSet<SandboxCapability>,
        #[serde(default)]
        macos: MacOsSandboxRules,
        #[serde(default)]
        resource_limits: SandboxResourceLimits,
        #[serde(default)]
        allow_credential_services: bool,
        #[serde(default)]
        allow_audio_input: bool,
        #[serde(default)]
        allow_browser_runtime: bool,
    }

    impl From<PolicyWire> for SandboxPolicy {
        fn from(wire: PolicyWire) -> Self {
            let mut capabilities = wire.capabilities;
            for (granted, capability) in [
                (
                    wire.allow_credential_services,
                    SandboxCapability::CredentialServices,
                ),
                (wire.allow_audio_input, SandboxCapability::AudioInput),
                (
                    wire.allow_browser_runtime,
                    SandboxCapability::BrowserRuntime,
                ),
            ] {
                if granted {
                    capabilities.insert(capability);
                }
            }
            Self {
                mode: wire.mode,
                workspace: wire.workspace,
                extra_writable: wire.extra_writable,
                scoped_writable: wire.scoped_writable,
                readable_roots: wire.readable_roots,
                protected_paths: wire.protected_paths,
                denied_read_paths: wire.denied_read_paths,
                allow_network: wire.allow_network,
                capabilities,
                macos: wire.macos,
                resource_limits: wire.resource_limits,
            }
        }
    }
}

/// 无需文件系统访问的路径规范化：拆段、处理 `.` 与 `..`、去尾部 `/`。
fn normalize(path: &Path) -> PathBuf {
    let mut parts: Vec<std::ffi::OsString> = Vec::new();
    for comp in path.components() {
        use std::path::Component;
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                parts.pop();
            }
            other => parts.push(other.as_os_str().to_os_string()),
        }
    }
    let mut out = PathBuf::new();
    for part in parts {
        out.push(part);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writable_roots_are_canonical_and_deduped() {
        let root = tempfile::tempdir().unwrap();
        let policy = SandboxPolicy::workspace_write(root.path().join("workspace"));
        let roots = policy.writable_roots();
        // 不自动包含全局系统临时目录：可写根 = 工作区 + 显式 extra。
        assert_eq!(roots.len(), 1);
        let mut policy = policy;
        policy.extra_writable = vec![root.path().join("exec-tmp")];
        assert_eq!(policy.writable_roots().len(), 2);
    }

    #[test]
    fn full_access_has_no_writable_roots() {
        assert!(SandboxPolicy::full_access().writable_roots().is_empty());
    }

    #[test]
    fn readable_roots_are_canonical_and_skip_writable_descendants() {
        let root = tempfile::tempdir().unwrap();
        // 以规范化后的真实路径为基准：临时目录可能经由符号链接访问（macOS 的
        // /var → /private/var），不存在的子路径不会被规范化，比较时会错位。
        let base = root.path().canonicalize().unwrap();
        let workspace = base.join("workspace");
        std::fs::create_dir_all(&workspace).unwrap();
        let mut policy = SandboxPolicy::workspace_write(&workspace);
        policy.readable_roots = vec![
            base.join("sessions"),
            workspace.join("nested"),
            PathBuf::from("relative/path"),
            base.join("sessions"),
        ];
        // 规范化去重；位于可写根内的条目随可写根获得读写，不重复授权；
        // 相对路径丢弃。
        assert_eq!(policy.readable_roots(), vec![base.join("sessions")]);
    }

    #[test]
    fn readable_roots_default_to_empty_for_old_policies() {
        let mut value = serde_json::to_value(SandboxPolicy::workspace_write("/workspace")).unwrap();
        value.as_object_mut().unwrap().remove("readable_roots");
        let decoded: SandboxPolicy = serde_json::from_value(value).unwrap();
        assert!(decoded.readable_roots.is_empty());
    }

    #[test]
    fn protected_storage_root_does_not_shadow_nested_workspace() {
        let root = tempfile::tempdir().unwrap();
        let workspace = root.path().join("workspaces/session");
        std::fs::create_dir_all(&workspace).unwrap();
        let mut policy = SandboxPolicy::workspace_write(&workspace);
        policy.protected_paths = vec![root.path().to_path_buf()];

        assert!(
            !policy
                .read_only_roots()
                .contains(&canonical_or_keep(root.path()))
        );
        assert_eq!(policy.writable_roots(), vec![canonical_or_keep(&workspace)]);
    }

    #[test]
    fn protected_storage_root_remains_locked_for_broad_workspace() {
        let root = tempfile::tempdir().unwrap();
        let mut policy = SandboxPolicy::workspace_write(root.path().parent().unwrap());
        policy.protected_paths = vec![root.path().to_path_buf()];

        assert!(
            policy
                .read_only_roots()
                .contains(&canonical_or_keep(root.path()))
        );
    }

    #[test]
    fn policy_serialization_is_platform_stable() {
        let mut policy = SandboxPolicy::workspace_write("/workspace");
        policy.extra_writable = vec!["/execution/tmp".into()];
        policy.protected_paths = vec!["/workspace/.git".into()];
        policy.denied_read_paths = vec!["/home/user/.ssh".into()];

        let value = serde_json::to_value(&policy).unwrap();
        assert_eq!(value["mode"], "workspace_write");
        assert_eq!(value["workspace"], "/workspace");
        assert_eq!(value["allow_network"], false);
        assert_eq!(value["capabilities"], serde_json::json!([]));
        // 只读根默认为空：未携带该字段的旧宿主与旧 Launcher 互相兼容。
        assert_eq!(value["readable_roots"], serde_json::json!([]));
        assert_eq!(value["resource_limits"]["max_cpu_time_seconds"], 300);
        assert_eq!(value["resource_limits"]["max_processes"], 64);

        let decoded: SandboxPolicy = serde_json::from_value(value).unwrap();
        assert_eq!(decoded, policy);

        policy.set_capability(SandboxCapability::BrowserRuntime, true);
        policy.set_capability(SandboxCapability::CredentialServices, true);
        let value = serde_json::to_value(&policy).unwrap();
        // 有序集合：序列化顺序稳定，与授予顺序无关。
        assert_eq!(
            value["capabilities"],
            serde_json::json!(["credential_services", "browser_runtime"])
        );
        let decoded: SandboxPolicy = serde_json::from_value(value).unwrap();
        assert_eq!(decoded, policy);
    }

    #[test]
    fn unknown_capability_fails_to_parse() {
        // 新能力的旧 Launcher 必须拒绝启动，而不是静默忽略。
        let mut value = serde_json::to_value(SandboxPolicy::workspace_write("/workspace")).unwrap();
        value["capabilities"] = serde_json::json!(["browser_runtime", "future_capability"]);
        assert!(serde_json::from_value::<SandboxPolicy>(value).is_err());
    }

    #[test]
    fn legacy_boolean_grants_merge_into_capabilities() {
        // 已发布 App（≤ v0.17.5）发出的旧格式策略仍可解析，布尔授予并入能力集合。
        let mut value = serde_json::to_value(SandboxPolicy::workspace_write("/workspace")).unwrap();
        let object = value.as_object_mut().unwrap();
        object.remove("capabilities");
        object.insert("allow_credential_services".into(), true.into());
        object.insert("allow_audio_input".into(), false.into());
        object.insert("allow_browser_runtime".into(), true.into());
        let decoded: SandboxPolicy = serde_json::from_value(value.clone()).unwrap();
        let mut expected = SandboxPolicy::workspace_write("/workspace");
        expected.set_capability(SandboxCapability::CredentialServices, true);
        expected.set_capability(SandboxCapability::BrowserRuntime, true);
        assert_eq!(decoded, expected);
        // 新旧字段并存时取并集。
        value["capabilities"] = serde_json::json!(["audio_input"]);
        let decoded: SandboxPolicy = serde_json::from_value(value).unwrap();
        assert!(decoded.has(SandboxCapability::AudioInput));
        assert!(decoded.has(SandboxCapability::BrowserRuntime));
        // 序列化只输出新格式。
        let encoded = serde_json::to_value(&decoded).unwrap();
        assert!(encoded.get("allow_browser_runtime").is_none());
        // 全部旧布尔为 false 与缺省等价：不授予任何能力。
        let mut value = serde_json::to_value(SandboxPolicy::workspace_write("/workspace")).unwrap();
        let object = value.as_object_mut().unwrap();
        object.remove("capabilities");
        object.insert("allow_audio_input".into(), false.into());
        let decoded: SandboxPolicy = serde_json::from_value(value).unwrap();
        assert!(decoded.capabilities.is_empty());
    }

    #[test]
    fn capability_names_match_serialization() {
        for capability in SandboxCapability::ALL {
            assert_eq!(
                serde_json::to_value(capability).unwrap(),
                serde_json::Value::String(capability.as_str().to_string())
            );
        }
        assert_eq!(
            supported_capabilities().len(),
            SandboxCapability::ALL
                .iter()
                .filter(|capability| capability.supported_on_current_platform())
                .count()
        );
    }

    #[test]
    fn set_capability_grants_and_revokes() {
        let mut policy = SandboxPolicy::workspace_write("/workspace");
        assert!(!policy.has(SandboxCapability::AudioInput));
        policy.set_capability(SandboxCapability::AudioInput, true);
        assert!(policy.has(SandboxCapability::AudioInput));
        policy.set_capability(SandboxCapability::AudioInput, false);
        assert!(policy.capabilities.is_empty());
        assert!(policy.unsupported_capabilities().is_empty());
    }

    #[test]
    fn git_metadata_is_writable_in_workspace() {
        let workspace = tempfile::tempdir().unwrap();
        let git_file = workspace.path().join(".git");
        std::fs::write(&git_file, "gitdir: ../metadata").unwrap();
        let policy = SandboxPolicy::workspace_write(workspace.path());

        // .git 与源码同等对待（用户裁定 2026-08-30）：agent 需要完整 git
        // 工作流，不得出现在只读根中。
        assert!(
            !policy
                .read_only_roots()
                .contains(&canonical_or_keep(&git_file))
        );
    }

    #[test]
    fn structured_primitives_round_trip_and_validate() {
        let mut policy = SandboxPolicy::workspace_write("/workspace");
        policy.set_capability(SandboxCapability::PolicyPrimitives, true);
        policy.scoped_writable.push(ScopedWritableRule {
            root: PathBuf::from("/Users/tester/Library/Keychains"),
            recursive: false,
            filename_globs: vec!["*.keychain*".into(), ".fl*".into(), "lck~*".into()],
        });
        policy
            .macos
            .mach_lookup_services
            .insert("com.apple.CoreAuthentication.agent".into());
        policy
            .macos
            .mach_lookup_prefixes
            .insert("com.apple.audio.".into());
        policy
            .macos
            .mach_register_prefixes
            .insert("org.chromium.".into());
        policy
            .macos
            .posix_shm_names
            .insert("com.apple.AppleDatabaseChanged".into());
        policy.macos.allow_iokit = true;
        policy.macos.allow_microphone = true;
        policy.macos.allow_camera = true;

        assert!(policy.validate_primitives().is_ok());
        let encoded = serde_json::to_value(&policy).unwrap();
        let decoded: SandboxPolicy = serde_json::from_value(encoded).unwrap();
        assert_eq!(decoded, policy);

        // 非法原语均须 fail-closed 拒绝。
        let mut bad_root = SandboxPolicy::workspace_write("/workspace");
        bad_root.scoped_writable.push(ScopedWritableRule {
            root: PathBuf::from("relative/dir"),
            recursive: false,
            filename_globs: vec!["*.keychain*".into()],
        });
        assert!(bad_root.validate_primitives().is_err());

        let mut bad_slash_root = SandboxPolicy::workspace_write("/workspace");
        bad_slash_root.scoped_writable.push(ScopedWritableRule {
            root: PathBuf::from("/"),
            recursive: false,
            filename_globs: vec!["*.keychain*".into()],
        });
        assert!(bad_slash_root.validate_primitives().is_err());

        let mut empty_globs = SandboxPolicy::workspace_write("/workspace");
        empty_globs.scoped_writable.push(ScopedWritableRule {
            root: PathBuf::from("/Users/tester/Library/Keychains"),
            recursive: false,
            filename_globs: Vec::new(),
        });
        assert!(empty_globs.validate_primitives().is_err());

        for bad_glob in ["", ".", "..", "a/b", "a\\b", "bad\nline"] {
            let mut bad = SandboxPolicy::workspace_write("/workspace");
            bad.scoped_writable.push(ScopedWritableRule {
                root: PathBuf::from("/Users/tester/Library/Keychains"),
                recursive: false,
                filename_globs: vec![bad_glob.into()],
            });
            assert!(bad.validate_primitives().is_err(), "{bad_glob:?}");
        }

        for bad_service in ["", " ", "com.apple.\n(allow default)", "com.apple.*"] {
            let mut bad = SandboxPolicy::workspace_write("/workspace");
            bad.macos.mach_lookup_services.insert(bad_service.into());
            assert!(bad.validate_primitives().is_err(), "{bad_service:?}");
        }

        for bad_prefix in ["", ".", "com", "com.apple.*"] {
            let mut bad = SandboxPolicy::workspace_write("/workspace");
            bad.macos.mach_lookup_prefixes.insert(bad_prefix.into());
            assert!(bad.validate_primitives().is_err(), "{bad_prefix:?}");
        }

        for bad_shm in ["", " ", "bad\nname", "bad\"quote"] {
            let mut bad = SandboxPolicy::workspace_write("/workspace");
            bad.macos.posix_shm_names.insert(bad_shm.into());
            assert!(bad.validate_primitives().is_err(), "{bad_shm:?}");
        }
    }
}
