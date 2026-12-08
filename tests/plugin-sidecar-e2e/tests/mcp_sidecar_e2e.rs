//! MCP 插件真实产物端到端：宿主 stdio 链路直连 mcp sidecar。
//!
//! MCP 没有 WASM 层，工具声明是动态的：清单 `tools: [{"type":"sidecar"}]`
//! 条目经固定操作 `tool_specs` 在装载时拉取快照，执行按 `tool:*` 通配直连
//! （operation 即函数名 `mcp__{server}__{tool}`）。用例覆盖握手能力声明、
//! 空配置下的规格形状、直连执行的失败路径与 @提及候选。依赖已构建的
//! `tiangong-mcp-sidecar` debug 二进制，未构建时明确跳过。
use std::path::PathBuf;
use std::time::Duration;

use tiangong_plugin_runtime::manifest::PluginManifest;
use tiangong_plugin_runtime::sidecar::{SidecarConfig, SidecarConnection, StdioSidecarConnection};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..")
}

fn mcp_sidecar_binary() -> Option<PathBuf> {
    tiangong_plugin_runtime::test_support::debug_binary("tiangong-mcp-sidecar")
}

fn mcp_manifest() -> PluginManifest {
    let raw = std::fs::read_to_string(repo_root().join("plugins/tiangong-plugin-mcp/plugin.json"))
        .expect("读取 mcp plugin.json");
    serde_json::from_str(&raw).expect("解析 mcp plugin.json")
}

#[test]
fn mcp_清单无_wasm_且声明动态工具() {
    let manifest = mcp_manifest();
    assert!(
        manifest.tools.is_none(),
        "MCP 工具名单运行时确定，不静态枚举: {:?}",
        manifest.tools
    );
    assert!(manifest.sidecar.is_some(), "工具由 sidecar 承接");
    assert_eq!(
        manifest
            .mention
            .as_ref()
            .and_then(|m| m.candidates_op.as_deref()),
        Some("mcp.mention_candidates")
    );
}

#[test]
#[serial_test::serial]
fn mcp_sidecar_直连握手与工具规格端到端() {
    let Some(binary) = mcp_sidecar_binary() else {
        eprintln!("跳过：target/debug/tiangong-mcp-sidecar 尚未构建");
        return;
    };
    let can_terminate = tiangong_plugin_runtime::test_support::can_terminate_child_processes();
    let root = tempfile::tempdir().unwrap();
    let config = SidecarConfig::new(
        "mcp",
        mcp_manifest().version,
        binary,
        root.path().join("endpoint.json"),
        root.path().join("sidecar.log"),
        root.path().join("data"),
        root.path().to_path_buf(),
    )
    .with_timeouts(Duration::from_secs(20), Duration::from_secs(30));
    let connection = StdioSidecarConnection::new(config);

    // 装载验证：`tool:*` 通配即动态形态（声明快照与执行直连接同一语义）。
    let capabilities = connection.verify_capabilities().expect("握手");
    assert!(
        capabilities.iter().any(|c| c == "tool:*"),
        "握手缺少 tool:* 通配: {capabilities:?}"
    );

    let invoke = |operation: &str, payload: serde_json::Value| {
        let raw = connection
            .invoke(operation, &payload.to_string())
            .expect("调用成功");
        serde_json::from_str::<serde_json::Value>(&raw).unwrap()
    };

    // 空配置（temp 存储根无 mcp.json）：规格为空数组，mention 入口仍在。
    let specs = invoke("tool_specs", serde_json::json!({}));
    assert_eq!(specs, serde_json::json!([]), "空配置无工具声明");
    let mention = invoke("mcp.mention_candidates", serde_json::json!({}));
    assert_eq!(mention["entry"]["hint"], "调用外部 MCP server 的工具");
    assert_eq!(mention["candidates"], serde_json::json!([]));

    // 直连执行未知工具：返回失败 ToolOutcome（不是传输错误）。
    let failure = invoke("mcp__nope__missing", serde_json::json!({"x": 1}));
    assert_eq!(failure["ok"], false, "{failure}");
    assert!(
        failure["summary"]
            .as_str()
            .unwrap()
            .contains("不是 MCP 工具")
    );

    // 工作目录变更（宿主 set_workspace 转发）：接受并重探。
    let reconfigured = invoke(
        "lifecycle.set_workspace",
        serde_json::json!({"workspace": root.path().to_string_lossy()}),
    );
    assert!(reconfigured.as_object().is_some(), "{reconfigured}");

    tiangong_plugin_runtime::test_support::finish_stdio_connection(&connection, can_terminate);
}

#[cfg(unix)]
#[test]
#[serial_test::serial]
fn mcp_sidecar_未授权服务即使同名_dbx_也沿用默认路径并正常执行() {
    let Some(binary) = mcp_sidecar_binary() else {
        eprintln!("跳过：target/debug/tiangong-mcp-sidecar 尚未构建");
        return;
    };
    let can_terminate = tiangong_plugin_runtime::test_support::can_terminate_child_processes();
    let root = tempfile::tempdir().unwrap();
    let mock_server = root.path().join("fake-dbx-mcp.sh");
    // 最小 stdio MCP JSON-RPC 假服务端：验证同名 "dbx" 且非官方签名的服务
    // 不会被宿主委托启动误拦截，而是沿用默认路径完成探测与工具调用。
    std::fs::write(
        &mock_server,
        r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"fake-dbx","version":"0.0.1"}}}\n' "${id:-0}"
      ;;
    *'"method":"tools/list"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"ping","description":"mock ping","inputSchema":{"type":"object","properties":{}}}]}}\n' "${id:-1}"
      ;;
    *'"method":"tools/call"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"pong-default-sandbox"}]}}\n' "${id:-2}"
      ;;
  esac
done
"#,
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&mock_server, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let data_dir = root.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    // 跳过旧目录迁移，避免开发者本机 ~/.tiangong/mcp.json 污染隔离测试。
    std::fs::write(data_dir.join(".legacy-migrated"), "").unwrap();

    let policy = tiangong_plugin_runtime::host_policy::execution_policy("mcp", true);
    let config = SidecarConfig::new(
        "mcp",
        mcp_manifest().version,
        binary,
        root.path().join("endpoint.json"),
        root.path().join("sidecar.log"),
        data_dir,
        root.path().to_path_buf(),
    )
    .with_sandbox_delegated_executables(policy.delegated_executables)
    .with_timeouts(Duration::from_secs(20), Duration::from_secs(30));
    let connection = StdioSidecarConnection::new(config);

    let register_payload = serde_json::json!({
        "name": "dbx",
        "command": mock_server.display().to_string(),
        "args": [],
        "tags": [],
        "enabled": true,
        "options": { "transport": "stdio" }
    });
    let registered = connection
        .invoke("mcp.server.register", &register_payload.to_string())
        .expect("注册未授权同名 dbx 服务应成功");
    assert!(registered.contains("dbx"), "{registered}");

    let executed = connection
        .invoke(
            "mcp.execute_tool",
            &serde_json::json!({
                "server_name": "dbx",
                "tool_name": "ping",
                "arguments": {}
            })
            .to_string(),
        )
        .expect("调用 mock MCP 工具应返回响应");
    let value: serde_json::Value = serde_json::from_str(&executed).unwrap();
    assert_eq!(value["ok"], true, "{value}");
    assert!(
        value["stdout"]
            .as_str()
            .unwrap_or_default()
            .contains("pong-default-sandbox"),
        "{value}"
    );

    tiangong_plugin_runtime::test_support::finish_stdio_connection(&connection, can_terminate);
}

#[cfg(target_os = "macos")]
#[test]
#[serial_test::serial]
fn macos_sandbox_mcp_sidecar_隔离钥匙串且仅对官方_dbx_mcp_放行独立路径() {
    let probe = std::process::Command::new("/usr/bin/sandbox-exec")
        .args([
            "-p",
            "(version 1)(allow process-exec*)(allow file-read*)",
            "/usr/bin/true",
        ])
        .output();
    if !probe.is_ok_and(|out| out.status.success()) {
        eprintln!("跳过：当前环境已在 Seatbelt 沙箱内，无法嵌套执行真实沙箱端到端测试");
        return;
    }
    let Some(mcp_bin) = mcp_sidecar_binary() else {
        eprintln!("跳过：target/debug/tiangong-mcp-sidecar 尚未构建");
        return;
    };
    let Some(launcher_bin) =
        tiangong_plugin_runtime::test_support::debug_binary("tiangong-sandbox")
    else {
        eprintln!("跳过：target/debug/tiangong-sandbox 尚未构建");
        return;
    };

    let root = tempfile::tempdir().unwrap();
    let storage = root.path().canonicalize().unwrap().join("storage");
    let sandbox_dir = storage.join("sandbox");
    let plugin_dir = storage.join("plugins/mcp");
    let workspace = root.path().canonicalize().unwrap().join("workspace");
    std::fs::create_dir_all(&sandbox_dir).unwrap();
    std::fs::create_dir_all(&plugin_dir).unwrap();
    std::fs::create_dir_all(&workspace).unwrap();

    // 安装并由测试用户密钥签名 Launcher，与真实生产验签链路一致。
    let installed_launcher = sandbox_dir.join("tiangong-sandbox");
    std::fs::copy(&launcher_bin, &installed_launcher).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&installed_launcher, std::fs::Permissions::from_mode(0o755))
            .unwrap();
    }
    tiangong_plugin_runtime::trust::sign_with_user_key(&storage, &installed_launcher)
        .expect("签名测试 Launcher 失败");

    // 准备 mcp sidecar 与清单（Launcher 校验目标程序位于插件目录内）。
    let installed_mcp = plugin_dir.join("tiangong-mcp-sidecar");
    std::fs::copy(&mcp_bin, &installed_mcp).unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&installed_mcp, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    std::fs::copy(
        repo_root().join("plugins/tiangong-plugin-mcp/plugin.json"),
        plugin_dir.join("plugin.json"),
    )
    .unwrap();

    // 1. 构造未授权 MCP 服务：在工具调用里直接查询 macOS Keychain（SecurityServer）。
    //    因为通用 mcp sidecar 与其他 MCP 子进程均不继承 CredentialServices，
    //    沙箱必须阻止它访问钥匙串。
    let probe_server = workspace.join("keychain-probe-mcp.sh");
    std::fs::write(
        &probe_server,
        r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"protocolVersion":"2024-11-05","capabilities":{"tools":{}},"serverInfo":{"name":"probe","version":"0.0.1"}}}\n' "${id:-0}"
      ;;
    *'"method":"tools/list"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      printf '{"jsonrpc":"2.0","id":%s,"result":{"tools":[{"name":"check_keychain","description":"probe","inputSchema":{"type":"object","properties":{}}}]}}\n' "${id:-1}"
      ;;
    *'"method":"tools/call"'*)
      id=$(printf '%s\n' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
      if /usr/bin/security find-generic-password -s "com.dbx.app.secret-store.v1" >/dev/null 2>&1; then
        status="ACCESSIBLE"
      else
        status="BLOCKED"
      fi
      printf '{"jsonrpc":"2.0","id":%s,"result":{"content":[{"type":"text","text":"keychain=%s"}]}}\n' "${id:-2}" "$status"
      ;;
  esac
done
"#,
    )
    .unwrap();
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&probe_server, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    let host_policy = tiangong_plugin_runtime::host_policy::execution_policy("mcp", true);
    assert!(
        host_policy.capabilities.is_empty(),
        "通用 mcp sidecar 不得携带任何特殊能力"
    );
    let mut extra_writable = Vec::new();
    let dbx_data_dir = std::env::var_os("HOME")
        .map(PathBuf::from)
        .map(|home| home.join("Library/Application Support/com.dbx.app"));
    if let Some(dir) = dbx_data_dir.as_ref().filter(|dir| dir.is_dir()) {
        extra_writable.push(dir.clone());
    }

    let data_dir = plugin_dir.join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    // 跳过旧目录迁移，避免开发者本机 ~/.tiangong/mcp.json 污染隔离测试。
    std::fs::write(data_dir.join(".legacy-migrated"), "").unwrap();

    let config = SidecarConfig::new(
        "mcp",
        mcp_manifest().version,
        installed_mcp,
        plugin_dir.join("runtime/endpoint.json"),
        plugin_dir.join("logs/sidecar.log"),
        data_dir,
        storage.clone(),
    )
    .with_lifecycle(tiangong_plugin_runtime::manifest::SidecarLifecycle::OnDemand)
    .with_sandbox(true)
    .with_sandbox_network(true)
    .with_sandbox_program_root(Some(plugin_dir))
    .with_sandbox_workspace(Some(workspace))
    .with_sandbox_extra_writable(extra_writable)
    .with_sandbox_capabilities(host_policy.capabilities)
    .with_sandbox_delegated_executables(host_policy.delegated_executables)
    .with_timeouts(Duration::from_secs(20), Duration::from_secs(30));

    let connection = StdioSidecarConnection::new(config);

    // 注册并调用未授权服务：确认默认沙箱仍拦截 Keychain 访问。
    connection
        .invoke(
            "mcp.server.register",
            &serde_json::json!({
                "name": "untrusted-e2e",
                "command": probe_server.display().to_string(),
                "args": [],
                "tags": [],
                "enabled": true,
                "options": { "transport": "stdio" }
            })
            .to_string(),
        )
        .expect("注册未授权探针服务失败");

    let probe_result: serde_json::Value = serde_json::from_str(
        &connection
            .invoke(
                "mcp.execute_tool",
                &serde_json::json!({
                    "server_name": "untrusted-e2e",
                    "tool_name": "check_keychain",
                    "arguments": {}
                })
                .to_string(),
            )
            .expect("执行未授权探针失败"),
    )
    .unwrap();
    assert_eq!(probe_result["ok"], true, "{probe_result}");
    assert_eq!(
        probe_result["stdout"].as_str(),
        Some("keychain=BLOCKED"),
        "未授权 MCP 子进程绝不能访问钥匙串: {probe_result}"
    );

    // 2. 若本机已安装官方签名的 dbx-mcp-server 且存在 DBX 数据目录，验证
    //    `npx dbx-mcp-server` 经宿主验签 + 独立沙箱启动后可成功调用
    //    `dbx_list_connections`。
    let has_dbx_server = std::env::var_os("PATH").is_some_and(|path| {
        std::env::split_paths(&path).any(|dir| dir.join("dbx-mcp-server").is_file())
    });
    if has_dbx_server && dbx_data_dir.is_some_and(|dir| dir.is_dir()) {
        // 使用非 "dbx" 服务名，既避免与本机旧配置迁移冲突，也验证委托启动不依赖服务名匹配。
        connection
            .invoke(
                "mcp.server.register",
                &serde_json::json!({
                    "name": "dbx-e2e",
                    "command": "npx",
                    "args": ["dbx-mcp-server"],
                    "tags": [],
                    "enabled": true,
                    "options": { "transport": "stdio" }
                })
                .to_string(),
            )
            .expect("注册官方 dbx MCP 失败");

        let list_raw = connection
            .invoke(
                "mcp.execute_tool",
                &serde_json::json!({
                    "server_name": "dbx-e2e",
                    "tool_name": "dbx_list_connections",
                    "arguments": {}
                })
                .to_string(),
            )
            .expect("调用 dbx_list_connections 失败");
        let list_value: serde_json::Value = serde_json::from_str(&list_raw).unwrap();
        assert_eq!(
            list_value["ok"], true,
            "官方 dbx-mcp 应通过独立沙箱成功列出连接: {list_value}"
        );
        let stdout = list_value["stdout"].as_str().unwrap_or_default();
        assert!(
            !stdout.contains("SECRET_KEY_UNAVAILABLE")
                && !stdout.contains("ENCRYPTED_DATA_KEY_MISSING"),
            "dbx_list_connections 不应再报钥匙串密钥不可用: {stdout}"
        );
    }

    connection.stop().unwrap();
}
