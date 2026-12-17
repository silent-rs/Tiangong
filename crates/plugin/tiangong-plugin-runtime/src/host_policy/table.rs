//! 宿主权威执行策略表：插件身份 → 沙箱与特权。
//!
//! 这是**产品策略**而非运行时机制：`host_policy` 只保留策略数据结构与注入
//! 点，「哪个插件 ID 获得哪些特权」集中在本表，由各宿主（桌面、CLI、Server、
//! e2e）在启动时经 [`install`] 注入。未注入时 runtime 按全沙箱零特权处理
//! （fail-closed）。
//!
//! 授权原则：特权只按**已验证的官方发布者签名 + 精确插件 ID** 授予；插件
//! 清单的自声明与调用载荷都不构成提权输入。
//!
//! 与运行时同 crate 维护：策略表是宿主与 runtime 之间唯一的产品知识，
//! 拆成独立 crate 只会多一层依赖而没有边界收益——真正需要机制化的部分
//! （数据结构、解析、fail-closed 默认）都在 `super`。

use std::sync::Arc;

use super::{HostExecutionPolicy, UserCredentialReadAccess, set_host_policy_provider};
use crate::launch_policy::{
    CAPABILITY_AUDIO_INPUT, CAPABILITY_BROWSER_RUNTIME, CAPABILITY_CREDENTIAL_SERVICES,
    CAPABILITY_METAL, CAPABILITY_PROCESS_INSPECTION, MacOsSandboxRules, ScopedWritableRule,
};

/// 安装本策略表为当前进程的宿主权威策略。
pub fn install() {
    set_host_policy_provider(Arc::new(execution_policy));
}

/// 解析插件在宿主侧的强制执行策略。
pub fn execution_policy(plugin_id: &str, official_signed: bool) -> HostExecutionPolicy {
    let official_terminal = official_signed && plugin_id == "terminal";
    let official_command = official_signed && plugin_id == "command";
    // Git/SSH/GitHub CLI 完整工作流：凭据目录只读 + 凭据服务 + 包缓存写。
    let git_workflow = official_terminal || official_command;
    // 插件开发目录写域：devkit 工具链在 terminal（命令通道手动构建/调试）
    // 与 plugin-creator（sidecar 内真实执行 init/build/add）两个执行位落地。
    let plugin_dev_write = official_signed && matches!(plugin_id, "terminal" | "plugin-creator");
    // 官方 computer-use 在所有平台都不进 OS 沙箱，必须与用户桌面处于同一
    // 权限级别，否则桌面控制能力整体失效：
    // - macOS：辅助功能授权归属于天工 App，再套 Seatbelt 时 AXIsProcessTrusted
    //   无法继承宿主授权；
    // - Windows：AppContainer 令牌为低完整性级别，SetCursorPos 被拒绝
    //   （0x80070005），跨进程 UI Automation 调用受 UIPI 限制而阻塞，且经它
    //   启动的应用会继承沙箱令牌；
    // - Linux：bubblewrap 隔离会切断 AT-SPI2 会话总线与图形会话访问。
    // 仅对已通过官方发布者签名校验的同名插件保留宿主直启；第三方、自签和
    // 本地插件不得按名称获得例外。通信仍固定使用 stdio，生命周期仍由宿主管理。
    let accessibility_host_child = official_signed && plugin_id == "computer-use";
    // macOS 官方浏览器自己承载图形窗口；仅已验证签名的原生 sidecar 可直启。
    let browser_window_slot = cfg!(target_os = "macos") && plugin_id == "browser";
    let browser_host_child = browser_window_slot && official_signed;
    // 命令执行位：每请求一次性进程（独立工作区与沙箱），且必须官方签名——
    // 未签名的同名插件在连接构造时即拒绝启动。
    let command_execution_slot = plugin_id == "command";

    // 所有插件（官方 / 自制 / 第三方）统一保留文件与密钥隔离（工作区写白名单、
    // ~/.tiangong/keys 与 ~/.ssh 禁读、跨插件数据隔离），但不再按插件 ID 硬编码
    // 区分硬件与桌面 OS 通道——统一放行系统硬件/桌面 Mach 与 TCC 服务通道，
    // 实际是否允许录屏、截图、录音、摄像头或访问钥匙串完全交由操作系统（macOS TCC /
    // Keychain ACL）按用户授予天工的权限把关。
    let mut policy = HostExecutionPolicy::sandboxed_default()
        .with_user_credential_reads(if git_workflow {
            UserCredentialReadAccess {
                ssh: true,
                github_cli: true,
            }
        } else {
            UserCredentialReadAccess::default()
        })
        .with_capability(CAPABILITY_AUDIO_INPUT)
        .with_capability(CAPABILITY_METAL)
        .with_capability(CAPABILITY_PROCESS_INSPECTION)
        .with_capability(CAPABILITY_CREDENTIAL_SERVICES)
        .with_macos_rules(macos_unified_os_permission_rules());
    policy.allow_user_cache_write = git_workflow;
    policy.plugin_dev_write = plugin_dev_write;
    policy.sandbox = !(accessibility_host_child || browser_host_child);
    policy.ephemeral_sidecar = command_execution_slot;
    policy.require_official_signature = command_execution_slot || browser_window_slot;
    // 官方 terminal / command 额外保留无头浏览器运行时（org.chromium.*）及
    // terminal 的顶层文件型钥匙串受限写入原语（不放行 <UUID> 本地/iCloud 子目录）。
    if official_terminal {
        policy = policy.with_capability(CAPABILITY_BROWSER_RUNTIME);
        if let Some(rule) = macos_terminal_keychain_write_rule() {
            policy = policy.with_scoped_writable(rule);
        }
    } else if official_command {
        policy = policy.with_capability(CAPABILITY_BROWSER_RUNTIME);
    }
    policy
}

/// 面向全部沙箱插件的统一 macOS 系统硬件与桌面 Mach/TCC 规则：
/// - 放行 `com.apple.*` 系统服务查询（WindowServer、ScreenCapture、TCC、CoreAudio、
///   CMIO、Metal、SecurityServer 等）与 `com.apple.screencapture.` 交互截图单实例注册；
/// - 放行 IOKit、麦克风与摄像头设备通道，实际隐私权限统一由 macOS TCC 按用户授予天工的权限把关；
/// - 不放松任何文件读写或密钥/凭据目录隔离（由 `denied_read_paths` 与 `protected_paths` 独立强制）。
#[cfg(target_os = "macos")]
fn macos_unified_os_permission_rules() -> MacOsSandboxRules {
    let mut rules = MacOsSandboxRules {
        allow_iokit: true,
        allow_microphone: true,
        allow_camera: true,
        ..MacOsSandboxRules::default()
    };
    rules.mach_lookup_prefixes.insert("com.apple.".to_string());
    rules
        .mach_register_prefixes
        .insert("com.apple.screencapture.".to_string());
    rules
}

#[cfg(not(target_os = "macos"))]
fn macos_unified_os_permission_rules() -> MacOsSandboxRules {
    MacOsSandboxRules::default()
}

/// macOS 官方 terminal 的受限钥匙串写入原语：按真实 UID 系统账户记录（`getpwuid_r`，
/// 不信任 `$HOME`）定位 `~/Library/Keychains`，仅放行顶层文件型钥匙串数据库与 CSSM 锁文件
/// （`recursive: false` 彻底隔绝 `<UUID>/` 本地/iCloud 钥匙串子目录与目录内无关文件）。
#[cfg(target_os = "macos")]
fn macos_terminal_keychain_write_rule() -> Option<ScopedWritableRule> {
    let home = current_macos_user_home_dir()?;
    let keychains_dir = crate::launch_policy::canonical_or_keep(&home.join("Library/Keychains"));
    Some(ScopedWritableRule {
        root: keychains_dir,
        recursive: false,
        filename_globs: vec![
            "*.keychain*".to_string(),
            ".fl*".to_string(),
            "lck~*".to_string(),
        ],
    })
}

#[cfg(not(target_os = "macos"))]
fn macos_terminal_keychain_write_rule() -> Option<ScopedWritableRule> {
    None
}

#[cfg(target_os = "macos")]
fn current_macos_user_home_dir() -> Option<std::path::PathBuf> {
    use std::ffi::{CStr, OsStr};
    use std::os::unix::ffi::OsStrExt;

    let uid = unsafe { libc::getuid() };
    let mut pwd = std::mem::MaybeUninit::<libc::passwd>::uninit();
    let mut buf_len = match unsafe { libc::sysconf(libc::_SC_GETPW_R_SIZE_MAX) } {
        n if n > 0 => n as usize,
        _ => 4096,
    };
    for _ in 0..4 {
        let mut buf = vec![0u8; buf_len];
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let rc = unsafe {
            libc::getpwuid_r(
                uid,
                pwd.as_mut_ptr(),
                buf.as_mut_ptr().cast::<libc::c_char>(),
                buf.len(),
                &mut result,
            )
        };
        if rc == 0 {
            if result.is_null() {
                return None;
            }
            let dir_ptr = unsafe { (*result).pw_dir };
            if dir_ptr.is_null() {
                return None;
            }
            let bytes = unsafe { CStr::from_ptr(dir_ptr).to_bytes() };
            if bytes.is_empty() {
                return None;
            }
            let path = std::path::PathBuf::from(OsStr::from_bytes(bytes));
            return path.is_absolute().then_some(path);
        }
        if rc == libc::ERANGE {
            buf_len = buf_len.saturating_mul(2);
            continue;
        }
        return None;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::super::{SidecarTransport, clear_host_policy_provider};
    use super::*;

    const OFFICIAL_IDS: &[&str] = &[
        "terminal",
        "command",
        "computer-use",
        "volcengine",
        "plugin-creator",
        "fetch",
        "fs",
        "mcp",
        "memory",
        "scheduler",
        "screenshot-input",
        "index",
    ];

    #[test]
    fn 默认全沙箱走_stdio() {
        for id in OFFICIAL_IDS.iter().chain(["unknown-third-party"].iter()) {
            let policy = execution_policy(id, true);
            assert_eq!(
                policy.transport,
                SidecarTransport::Stdio,
                "{id} 沙箱形态走 stdio"
            );
            assert!(policy.allow_network, "{id} 沙箱开启即网络全放行");
        }
        for id in ["fetch", "fs", "mcp", "unknown-third-party"] {
            assert!(execution_policy(id, true).sandbox, "{id} 默认必须进沙箱");
        }
    }

    #[test]
    fn git_工作流只授予官方_terminal_与_command() {
        for id in ["terminal", "command"] {
            let policy = execution_policy(id, true);
            assert!(policy.user_credential_reads.ssh, "{id} 官方需读 SSH");
            assert!(policy.user_credential_reads.github_cli);
            assert!(policy.allow_user_cache_write);
        }
        for id in ["terminal", "command"] {
            let third_party = execution_policy(id, false);
            assert!(
                !third_party.user_credential_reads.ssh,
                "{id} 第三方不得读凭据"
            );
            assert!(!third_party.allow_user_cache_write);
        }
        for id in ["coding", "fetch", "mcp", "unknown-third-party"] {
            let policy = execution_policy(id, true);
            assert!(!policy.user_credential_reads.ssh, "{id} 官方也不得读凭据");
            assert!(!policy.allow_user_cache_write);
        }
    }

    #[test]
    fn computer_use_免沙箱例外只认官方签名() {
        assert!(!execution_policy("computer-use", true).sandbox);
        assert!(execution_policy("computer-use", false).sandbox);
        for id in ["terminal", "command", "mcp", "unknown-third-party"] {
            assert!(execution_policy(id, true).sandbox, "官方 {id} 不应获得例外");
        }
    }

    #[test]
    fn browser_gui_host_child_requires_official_macos_package() {
        let verified = execution_policy("browser", true);
        let unsigned = execution_policy("browser", false);
        assert_eq!(verified.sandbox, !cfg!(target_os = "macos"));
        assert_eq!(
            unsigned.require_official_signature,
            cfg!(target_os = "macos")
        );
        assert!(unsigned.sandbox);
        assert!(execution_policy("browser-lookalike", true).sandbox);
    }

    #[test]
    fn 系统硬件与桌面通道对所有插件统一放行_文件与凭据目录隔离不变() {
        for (id, official) in [
            ("screenshot-input", true),
            ("screenshot-input", false),
            ("volcengine", true),
            ("volcengine", false),
            ("mcp", true),
            ("mcp", false),
            ("unknown-third-party", false),
            ("fetch", true),
        ] {
            let policy = execution_policy(id, official);
            assert!(
                policy.sandbox,
                "{id}（official={official}）仍必须运行在沙箱内"
            );
            assert!(policy.has(CAPABILITY_AUDIO_INPUT));
            assert!(policy.has(CAPABILITY_METAL));
            assert!(policy.has(CAPABILITY_PROCESS_INSPECTION));
            assert!(policy.has(CAPABILITY_CREDENTIAL_SERVICES));
            assert!(
                !policy.user_credential_reads.ssh && !policy.user_credential_reads.github_cli,
                "{id} 不得隐式获得 ~/.ssh 或 ~/.config/gh 凭据目录读取"
            );
            assert!(
                policy.scoped_writable.is_empty(),
                "{id} 不授予钥匙串文件写入原语"
            );
            #[cfg(target_os = "macos")]
            {
                assert!(
                    policy
                        .macos_rules
                        .mach_lookup_prefixes
                        .contains("com.apple.")
                );
                assert!(
                    policy
                        .macos_rules
                        .mach_register_prefixes
                        .contains("com.apple.screencapture.")
                );
                assert!(policy.macos_rules.allow_iokit);
                assert!(policy.macos_rules.allow_microphone);
                assert!(policy.macos_rules.allow_camera);
            }
        }
    }

    #[test]
    fn 无头浏览器与钥匙串文件写入原语仅授予官方_terminal_与_command() {
        for id in ["terminal", "command"] {
            let policy = execution_policy(id, true);
            assert!(
                policy.has(CAPABILITY_BROWSER_RUNTIME),
                "{id} 需跑无头浏览器"
            );
        }
        for id in ["terminal", "command"] {
            let third_party = execution_policy(id, false);
            assert!(!third_party.has(CAPABILITY_BROWSER_RUNTIME));
            assert!(third_party.scoped_writable.is_empty());
        }
        assert!(
            execution_policy("command", true).scoped_writable.is_empty(),
            "command 处于淘汰序列，不新增钥匙串写入原语"
        );
        for id in [
            "volcengine",
            "computer-use",
            "screenshot-input",
            "fetch",
            "mcp",
            "unknown-third-party",
        ] {
            let policy = execution_policy(id, true);
            assert!(!policy.has(CAPABILITY_BROWSER_RUNTIME));
            assert!(policy.scoped_writable.is_empty());
        }
        #[cfg(target_os = "macos")]
        {
            let official_terminal = execution_policy("terminal", true);
            assert_eq!(official_terminal.scoped_writable.len(), 1);
            let rule = &official_terminal.scoped_writable[0];
            assert!(!rule.recursive, "钥匙串写入原语不得递归到 <UUID> 子目录");
            assert!(
                rule.root.ends_with("Library/Keychains"),
                "应指向用户 Library/Keychains: {}",
                rule.root.display()
            );
            assert_eq!(rule.filename_globs, vec!["*.keychain*", ".fl*", "lck~*"]);
        }
    }

    #[test]
    fn 插件开发写域只授予官方_terminal_与_plugin_creator() {
        for id in ["terminal", "plugin-creator"] {
            assert!(
                execution_policy(id, true).plugin_dev_write,
                "{id} 需要开发写域"
            );
        }
        for (id, official) in [
            ("terminal", false),
            ("plugin-creator", false),
            ("command", true),
            ("fetch", true),
        ] {
            assert!(
                !execution_policy(id, official).plugin_dev_write,
                "{id}（official={official}）不应获得开发写域"
            );
        }
    }

    #[test]
    fn 命令执行位采用一次性进程且要求官方签名() {
        let command = execution_policy("command", true);
        assert!(command.ephemeral_sidecar, "command 需每请求一次性进程");
        assert!(command.require_official_signature, "command 必须官方签名");
        for id in ["terminal", "fetch", "fs", "unknown-third-party"] {
            let policy = execution_policy(id, true);
            assert!(!policy.ephemeral_sidecar, "{id} 不应采用一次性进程");
            assert!(!policy.require_official_signature, "{id} 不应强制官方签名");
        }
    }

    #[test]
    fn 同一身份解析稳定() {
        for id in OFFICIAL_IDS {
            assert_eq!(execution_policy(id, true), execution_policy(id, true));
            assert_eq!(execution_policy(id, false), execution_policy(id, false));
        }
    }

    #[test]
    #[serial_test::serial]
    fn install_后运行时按本表解析() {
        install();
        let policy = super::super::resolve("terminal", true);
        assert!(policy.plugin_dev_write);
        assert!(policy.user_credential_reads.ssh);
        clear_host_policy_provider();
        let default = super::super::resolve("terminal", true);
        assert!(!default.plugin_dev_write, "未注入时必须 fail-closed");
    }
}
