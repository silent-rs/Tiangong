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

use super::{
    DelegatedExecutablePolicy, ExecutableSignaturePolicy, HostExecutionPolicy,
    UserCredentialReadAccess, set_host_policy_provider,
};
use crate::launch_policy::{
    CAPABILITY_AUDIO_INPUT, CAPABILITY_BROWSER_RUNTIME, CAPABILITY_CREDENTIAL_SERVICES,
    CAPABILITY_METAL, CAPABILITY_PROCESS_INSPECTION,
};

/// 官方签名 DBX MCP 二进制（macOS）的 Apple Developer ID 代码签名要求：
/// 锚定 Apple 根证书 + Developer ID 中间/叶证书 + 固定 Team ID 与签名标识。
/// 宿主仅按此签名校验最终执行的原生二进制，不按服务名、命令串或目录信任。
pub const DBX_MCP_MACOS_CODESIGN_REQUIREMENT: &str = concat!(
    r#"=identifier "com.dbx.app.mcp" and anchor apple generic "#,
    r#"and certificate 1[field.1.2.840.113635.100.6.2.6] exists "#,
    r#"and certificate leaf[field.1.2.840.113635.100.6.1.13] exists "#,
    r#"and certificate leaf[subject.OU] = "TVDM965TDL""#,
);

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
    // 官方 terminal 统一赋权：浏览器运行时、进程表查询与 Metal GPU/着色器编译；
    // command 处于淘汰序列，只保留既有两项能力，不新增授权。
    if official_terminal {
        policy = policy
            .with_capability(CAPABILITY_BROWSER_RUNTIME)
            .with_capability(CAPABILITY_PROCESS_INSPECTION)
            .with_capability(CAPABILITY_METAL);
    } else if official_command {
        policy = policy
            .with_capability(CAPABILITY_BROWSER_RUNTIME)
            .with_capability(CAPABILITY_PROCESS_INSPECTION);
    }
    if audio_input {
        policy = policy.with_capability(CAPABILITY_AUDIO_INPUT);
    }
    // 官方 mcp 插件在 macOS 上可通过独立沙箱路径委托宿主启动官方签名的
    // dbx-mcp：只向该已验签二进制授予 CredentialServices（读取用户已在钥匙串
    // 中授权的 DBX 密钥），通用 mcp sidecar 与其他 MCP 子进程不继承该能力。
    if official_signed && plugin_id == "mcp" {
        policy = policy.with_delegated_executable(DelegatedExecutablePolicy {
            name: "official-dbx-mcp".to_string(),
            signature: ExecutableSignaturePolicy::MacOsCodeSignRequirement(
                DBX_MCP_MACOS_CODESIGN_REQUIREMENT.to_string(),
            ),
            capabilities: [CAPABILITY_CREDENTIAL_SERVICES.to_string()]
                .into_iter()
                .collect(),
            denied_args: vec![
                "--authorize-keychain".to_string(),
                "--verify-keychain-access".to_string(),
                "--http-host".to_string(),
                "--http-port".to_string(),
                "--http-path".to_string(),
                "--http-allow-remote".to_string(),
            ],
            constrained_arg_values: vec![("--transport".to_string(), vec!["stdio".to_string()])],
            denied_env_keys: vec![
                "DBX_MCP_HTTP_HOST".to_string(),
                "DBX_MCP_HTTP_PORT".to_string(),
                "DBX_MCP_HTTP_PATH".to_string(),
                "DBX_MCP_HTTP_ALLOW_REMOTE".to_string(),
                "DBX_MCP_HTTP_ALLOWED_HOSTS".to_string(),
                "DBX_MCP_HTTP_ALLOWED_ORIGINS".to_string(),
            ],
            constrained_env_values: vec![(
                "DBX_MCP_TRANSPORT".to_string(),
                vec!["stdio".to_string()],
            )],
        });
    }
    policy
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
        }
        for id in ["volcengine", "computer-use", "fetch", "unknown-third-party"] {
            assert!(!execution_policy(id, true).has(CAPABILITY_BROWSER_RUNTIME));
            assert!(!execution_policy(id, true).has(CAPABILITY_PROCESS_INSPECTION));
            assert!(!execution_policy(id, true).has(CAPABILITY_METAL));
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
    fn dbx_mcp_独立委托启动能力只授予官方_mcp_且不赋予通用_sidecar() {
        let official_mcp = execution_policy("mcp", true);
        assert!(
            official_mcp.sandbox,
            "官方 mcp sidecar 本身必须继续保持沙箱"
        );
        assert!(
            !official_mcp.has(CAPABILITY_CREDENTIAL_SERVICES),
            "通用 mcp sidecar 不得直接继承 CredentialServices"
        );
        assert!(
            official_mcp.capabilities.is_empty(),
            "通用 mcp sidecar 不得获得任何特殊沙箱能力"
        );
        assert_eq!(official_mcp.delegated_executables.len(), 1);
        let rule = &official_mcp.delegated_executables[0];
        assert_eq!(rule.name, "official-dbx-mcp");
        assert_eq!(
            rule.signature,
            ExecutableSignaturePolicy::MacOsCodeSignRequirement(
                DBX_MCP_MACOS_CODESIGN_REQUIREMENT.to_string()
            )
        );
        assert_eq!(
            rule.capabilities,
            [CAPABILITY_CREDENTIAL_SERVICES.to_string()]
                .into_iter()
                .collect()
        );
        // stdio 参数与环境变量约束校验
        assert!(rule.validate_args(&[]).is_ok());
        assert!(
            rule.validate_args(&["--transport".into(), "stdio".into()])
                .is_ok()
        );
        assert!(rule.validate_args(&["--transport=stdio".into()]).is_ok());
        assert!(
            rule.validate_args(&["--authorize-keychain".into()])
                .is_err()
        );
        assert!(
            rule.validate_args(&["--verify-keychain-access".into()])
                .is_err()
        );
        assert!(
            rule.validate_args(&["--transport".into(), "http".into()])
                .is_err()
        );
        assert!(rule.validate_args(&["--transport=http".into()]).is_err());
        assert!(rule.validate_args(&["--http-port=8080".into()]).is_err());

        let mut ok_env = std::collections::BTreeMap::new();
        ok_env.insert("DBX_MCP_TRANSPORT".to_string(), "stdio".to_string());
        ok_env.insert("DBX_MCP_SCOPE_DATABASE".to_string(), "test".to_string());
        assert!(rule.validate_env(&ok_env).is_ok());

        let mut bad_transport_env = std::collections::BTreeMap::new();
        bad_transport_env.insert("DBX_MCP_TRANSPORT".to_string(), "http".to_string());
        assert!(rule.validate_env(&bad_transport_env).is_err());

        let mut bad_http_env = std::collections::BTreeMap::new();
        bad_http_env.insert("DBX_MCP_HTTP_ALLOW_REMOTE".to_string(), "1".to_string());
        assert!(rule.validate_env(&bad_http_env).is_err());

        // 未签名同名 mcp 与其他官方插件均不得获得委托启动规则。
        assert!(
            execution_policy("mcp", false)
                .delegated_executables
                .is_empty(),
            "第三方/未签名 mcp 不得获得委托启动能力"
        );
        for id in OFFICIAL_IDS
            .iter()
            .copied()
            .filter(|id| *id != "mcp")
            .chain(["unknown-third-party"])
        {
            assert!(
                execution_policy(id, true).delegated_executables.is_empty(),
                "{id} 不应获得 dbx 委托启动能力"
            );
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
