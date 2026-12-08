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
    CAPABILITY_METAL, CAPABILITY_PROCESS_INSPECTION, ScopedWritableRule,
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
    // 官方 volcengine 提供按住说话录音，sidecar 需在沙箱内经 CoreAudio 打开
    // 麦克风；仅按已验证官方身份授予。
    let audio_input = official_signed && plugin_id == "volcengine";
    // 官方 mcp 需运行用户配置的已签名 stdio MCP 服务器（如官方 DBX MCP 读取本机
    // 已授权钥匙串条目）：仅放行系统凭据服务只读查询通道（SecurityServer / securityd），
    // 不授予钥匙串写入原语，也不放行 ~/.ssh / ~/.config/gh 凭据目录；具体条目解密与
    // 授权由操作系统代码签名 ACL 与用户授权把关。仅按已验证官方身份授予。
    let mcp_credential_services = official_signed && plugin_id == "mcp";
    // 命令执行位：每请求一次性进程（独立工作区与沙箱），且必须官方签名——
    // 未签名的同名插件在连接构造时即拒绝启动。
    let command_execution_slot = plugin_id == "command";

    let mut policy =
        HostExecutionPolicy::sandboxed_default().with_user_credential_reads(if git_workflow {
            UserCredentialReadAccess {
                ssh: true,
                github_cli: true,
            }
        } else {
            UserCredentialReadAccess::default()
        });
    policy.allow_user_cache_write = git_workflow;
    policy.plugin_dev_write = plugin_dev_write;
    policy.sandbox = !accessibility_host_child;
    policy.ephemeral_sidecar = command_execution_slot;
    policy.require_official_signature = command_execution_slot;
    // 官方 terminal 统一赋权：浏览器运行时、进程表查询、Metal GPU/着色器编译，以及
    // macOS 顶层文件型钥匙串受限写入原语（供沙箱内终端执行 `security`、`gh auth`、
    // `git-credential-osxkeychain`、`dbx-mcp --authorize-keychain` 等钥匙串授权与写入，
    // 不放行 `<UUID>` 本地/iCloud 钥匙串子目录）；command 处于淘汰序列，只保留既有两项能力。
    if official_terminal {
        policy = policy
            .with_capability(CAPABILITY_BROWSER_RUNTIME)
            .with_capability(CAPABILITY_PROCESS_INSPECTION)
            .with_capability(CAPABILITY_METAL);
        if let Some(rule) = macos_terminal_keychain_write_rule() {
            policy = policy.with_scoped_writable(rule);
        }
    } else if official_command {
        policy = policy
            .with_capability(CAPABILITY_BROWSER_RUNTIME)
            .with_capability(CAPABILITY_PROCESS_INSPECTION);
    }
    if audio_input {
        policy = policy.with_capability(CAPABILITY_AUDIO_INPUT);
    }
    if mcp_credential_services {
        policy = policy.with_capability(CAPABILITY_CREDENTIAL_SERVICES);
    }
    policy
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
    fn 录音能力只授予官方_volcengine() {
        assert!(
            execution_policy("volcengine", true).has(CAPABILITY_AUDIO_INPUT),
            "官方 volcengine 需要麦克风"
        );
        assert!(!execution_policy("volcengine", false).has(CAPABILITY_AUDIO_INPUT));
        for id in ["terminal", "command", "computer-use", "unknown-third-party"] {
            assert!(!execution_policy(id, true).has(CAPABILITY_AUDIO_INPUT));
        }
    }

    #[test]
    fn 系统凭据服务只读能力授予官方_mcp_且不附带凭据目录或写入() {
        let official_mcp = execution_policy("mcp", true);
        assert!(
            official_mcp.has(CAPABILITY_CREDENTIAL_SERVICES),
            "官方 mcp 需只读访问系统凭据服务（如官方签名 stdio MCP 读取已授权钥匙串）"
        );
        assert!(official_mcp.sandbox, "官方 mcp 仍必须运行在沙箱内");
        assert!(
            !official_mcp.user_credential_reads.ssh
                && !official_mcp.user_credential_reads.github_cli,
            "官方 mcp 不得隐式获得 ~/.ssh 或 ~/.config/gh 凭据目录读取"
        );
        assert!(!official_mcp.allow_user_cache_write);
        assert!(
            official_mcp.scoped_writable.is_empty(),
            "官方 mcp 不授予钥匙串写入原语"
        );
        assert!(official_mcp.macos_rules.is_empty());

        assert!(
            !execution_policy("mcp", false).has(CAPABILITY_CREDENTIAL_SERVICES),
            "未通过官方签名的 mcp 不得获得凭据服务能力"
        );
        for id in [
            "fetch",
            "fs",
            "memory",
            "volcengine",
            "computer-use",
            "unknown-third-party",
        ] {
            assert!(
                !execution_policy(id, true).has(CAPABILITY_CREDENTIAL_SERVICES),
                "官方 {id} 不应获得系统凭据服务能力"
            );
        }
    }

    #[test]
    fn 命令执行位能力只授予官方_terminal_与_command() {
        for id in ["terminal", "command"] {
            let policy = execution_policy(id, true);
            assert!(
                policy.has(CAPABILITY_BROWSER_RUNTIME),
                "{id} 需跑无头浏览器"
            );
            assert!(policy.has(CAPABILITY_PROCESS_INSPECTION), "{id} 需查进程表");
        }
        assert!(
            execution_policy("terminal", true).has(CAPABILITY_METAL),
            "官方 terminal 需支持 Metal"
        );
        assert!(
            !execution_policy("command", true).has(CAPABILITY_METAL),
            "command 处于淘汰序列，不新增 Metal 授权"
        );
        for id in ["terminal", "command"] {
            let third_party = execution_policy(id, false);
            assert!(!third_party.has(CAPABILITY_BROWSER_RUNTIME));
            assert!(!third_party.has(CAPABILITY_PROCESS_INSPECTION));
            assert!(!third_party.has(CAPABILITY_METAL));
            assert!(third_party.scoped_writable.is_empty());
            assert!(third_party.macos_rules.is_empty());
        }
        assert!(
            execution_policy("command", true).scoped_writable.is_empty(),
            "command 处于淘汰序列，不新增钥匙串写入原语"
        );
        for id in [
            "volcengine",
            "computer-use",
            "fetch",
            "mcp",
            "unknown-third-party",
        ] {
            let policy = execution_policy(id, true);
            assert!(!policy.has(CAPABILITY_BROWSER_RUNTIME));
            assert!(!policy.has(CAPABILITY_PROCESS_INSPECTION));
            assert!(!policy.has(CAPABILITY_METAL));
            assert!(policy.scoped_writable.is_empty());
            assert!(policy.macos_rules.is_empty());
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
