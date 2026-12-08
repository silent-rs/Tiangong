//! 候选原生可执行文件解析（用于宿主委托独立沙箱启动路径）。
//!
//! 本模块仅在侧边层把常见的 stdio MCP 配置（如 `npx dbx-mcp-server`、
//! `npx -y @dbx-app/mcp-server`、`dbx-mcp-server`、`node .../dbx-mcp-server.js`
//! 或直接指向原生二进制的命令）解析为最终的原生可执行文件候选路径；
//! **本模块不构成任何信任或提权判定**——目标二进制是否允许获得独立沙箱能力
//! 完全由宿主侧密码学签名校验与策略表决定。

#[cfg(any(target_os = "macos", test))]
use std::collections::BTreeMap;
#[cfg(any(target_os = "macos", test))]
use std::ffi::OsStr;
#[cfg(any(target_os = "macos", test))]
use std::path::{Path, PathBuf};
#[cfg(any(target_os = "macos", test))]
use std::time::{Duration, SystemTime};

#[cfg(any(target_os = "macos", test))]
use tiangong_plugin_mcp_protocol::config::McpServerConfig;
#[cfg(any(target_os = "macos", test))]
use tiangong_plugin_sidecar::host_subprocess::HostSubprocessRequest;

#[cfg(not(any(target_os = "macos", test)))]
use std::path::Path;
#[cfg(not(any(target_os = "macos", test)))]
use tiangong_plugin_mcp_protocol::config::McpServerConfig;
#[cfg(not(any(target_os = "macos", test)))]
use tiangong_plugin_sidecar::host_subprocess::HostSubprocessRequest;

/// 常见通用解释器/Shell 名称：不作为直接原生目标提交宿主签名校验，避免无谓探测。
#[cfg(any(target_os = "macos", test))]
const GENERIC_INTERPRETERS: &[&str] = &[
    "node", "npx", "npm", "pnpm", "yarn", "bun", "deno", "python", "python3", "uv", "uvx", "sh",
    "bash", "zsh", "dash", "fish", "env", "ruby", "perl", "java",
];

#[cfg(any(target_os = "macos", test))]
const DBX_NPM_PACKAGE: &str = "@dbx-app/mcp-server";
#[cfg(any(target_os = "macos", test))]
const DBX_NPM_BIN_NAMES: &[&str] = &["dbx-mcp-server", "mcp-server"];
#[cfg(any(target_os = "macos", test))]
const DBX_NATIVE_BINARY_NAME: &str = "dbx-mcp";
#[cfg(any(target_os = "macos", test))]
const NPX_BOOTSTRAP_TIMEOUT: Duration = Duration::from_secs(15);

/// 将 stdio MCP 配置解析为候选的宿主委托启动请求。
///
/// 非 macOS 平台不需要 Seatbelt Keychain 独立路径，直接返回 `None`。
#[cfg(not(target_os = "macos"))]
pub async fn resolve_candidate(
    _server: &McpServerConfig,
    _workspace: Option<&Path>,
) -> Option<HostSubprocessRequest> {
    None
}

/// 将 stdio MCP 配置解析为候选的宿主委托启动请求（macOS）。
#[cfg(target_os = "macos")]
pub async fn resolve_candidate(
    server: &McpServerConfig,
    workspace: Option<&Path>,
) -> Option<HostSubprocessRequest> {
    let command = server.command_text();
    if command.is_empty() {
        return None;
    }
    let path_env = server
        .env
        .get("PATH")
        .map(std::ffi::OsString::from)
        .or_else(|| std::env::var_os("PATH"));
    let home = server
        .env
        .get("HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from));
    let npm_cache_roots = collect_npm_cache_roots(&server.env, home.as_deref());
    let platform_pkg = macos_dbx_platform_package()?;

    let base_name = Path::new(command)
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or(command);

    // 1. npx 包装入口（如 `npx dbx-mcp-server` / `npx -y @dbx-app/mcp-server`）
    if base_name == "npx" {
        let invocation = parse_npx_dbx_invocation(&server.args)?;
        if let Some(override_bin) = resolve_dbx_binary_override(&server.env, workspace) {
            return Some(build_request(
                override_bin,
                invocation.trailing_args,
                server,
                workspace,
            ));
        }
        if let Some(binary) = find_dbx_binary_for_npx(
            command,
            workspace,
            path_env.as_deref(),
            &npm_cache_roots,
            platform_pkg,
            invocation.requested_version.as_deref(),
        ) {
            return Some(build_request(
                binary,
                invocation.trailing_args,
                server,
                workspace,
            ));
        }
        // 冷缓存：先在当前默认沙箱（无凭据能力）内触发 npx 拉取包，再定位原生二进制。
        if bootstrap_npx_dbx_cache(command, &invocation.prefix_args, &server.env, workspace).await
            && let Some(binary) = find_dbx_binary_for_npx(
                command,
                workspace,
                path_env.as_deref(),
                &npm_cache_roots,
                platform_pkg,
                invocation.requested_version.as_deref(),
            )
        {
            return Some(build_request(
                binary,
                invocation.trailing_args,
                server,
                workspace,
            ));
        }
        return None;
    }

    // 2. 直接调用 npm 包装脚本（`dbx-mcp-server` 或 `/path/to/dbx-mcp-server.js`）
    if matches!(
        base_name,
        "dbx-mcp-server" | "dbx-mcp-server.js" | "mcp-server"
    ) {
        if let Some(override_bin) = resolve_dbx_binary_override(&server.env, workspace) {
            return Some(build_request(
                override_bin,
                server.args.clone(),
                server,
                workspace,
            ));
        }
        let wrapper = resolve_command_path(command, workspace, path_env.as_deref())?;
        let binary = resolve_dbx_binary_from_wrapper(&wrapper, platform_pkg, None)?;
        return Some(build_request(
            binary,
            server.args.clone(),
            server,
            workspace,
        ));
    }

    // 3. `node /path/to/dbx-mcp-server.js [...]`
    if base_name == "node"
        && let Some(script_arg) = server.args.first()
        && !script_arg.starts_with('-')
    {
        let script_name = Path::new(script_arg)
            .file_name()
            .and_then(OsStr::to_str)
            .unwrap_or_default();
        if matches!(script_name, "dbx-mcp-server" | "dbx-mcp-server.js") {
            let trailing = server.args[1..].to_vec();
            if let Some(override_bin) = resolve_dbx_binary_override(&server.env, workspace) {
                return Some(build_request(override_bin, trailing, server, workspace));
            }
            let script_path = resolve_path_against(script_arg, workspace)?;
            let binary = resolve_dbx_binary_from_wrapper(&script_path, platform_pkg, None)?;
            return Some(build_request(binary, trailing, server, workspace));
        }
        return None;
    }

    // 4. 直接原生 Mach-O 可执行文件（不依赖文件名或目录，由宿主按签名裁定）
    if GENERIC_INTERPRETERS.contains(&base_name) {
        return None;
    }
    let resolved = resolve_command_path(command, workspace, path_env.as_deref())?;
    let canonical = std::fs::canonicalize(&resolved).ok()?;
    if !is_macho_binary(&canonical) {
        return None;
    }
    Some(build_request(
        canonical,
        server.args.clone(),
        server,
        workspace,
    ))
}

#[cfg(any(target_os = "macos", test))]
fn build_request(
    program: PathBuf,
    args: Vec<String>,
    server: &McpServerConfig,
    workspace: Option<&Path>,
) -> HostSubprocessRequest {
    HostSubprocessRequest {
        program,
        args,
        env: server.env.clone(),
        cwd: workspace.map(Path::to_path_buf),
    }
}

#[cfg(any(target_os = "macos", test))]
fn macos_dbx_platform_package() -> Option<&'static str> {
    match std::env::consts::ARCH {
        "aarch64" => Some("@dbx-app/mcp-darwin-arm64"),
        "x86_64" => Some("@dbx-app/mcp-darwin-x64"),
        _ => None,
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct NpxDbxInvocation {
    requested_version: Option<String>,
    prefix_args: Vec<String>,
    trailing_args: Vec<String>,
}

/// 解析 `npx` 参数，仅识别干净的 DBX MCP 包/命令调用（拒绝 `-c`/`--call`
/// 或其他包名，避免误解复杂 npx 命令行）。
#[cfg(any(target_os = "macos", test))]
fn parse_npx_dbx_invocation(args: &[String]) -> Option<NpxDbxInvocation> {
    let mut index = 0;
    let mut package_spec_version: Option<Option<String>> = None;
    while index < args.len() {
        let arg = args[index].as_str();
        if arg == "--" {
            index += 1;
            break;
        }
        if matches!(
            arg,
            "-y" | "--yes"
                | "-q"
                | "--quiet"
                | "--no"
                | "--no-install"
                | "--prefer-offline"
                | "--prefer-online"
                | "--offline"
                | "--online"
                | "--ignore-existing"
        ) {
            index += 1;
            continue;
        }
        if matches!(arg, "-p" | "--package") {
            let spec = args.get(index + 1)?;
            let version = parse_dbx_package_spec(spec)?;
            if package_spec_version.is_some() {
                return None;
            }
            package_spec_version = Some(version);
            index += 2;
            continue;
        }
        if let Some(spec) = arg.strip_prefix("--package=") {
            let version = parse_dbx_package_spec(spec)?;
            if package_spec_version.is_some() {
                return None;
            }
            package_spec_version = Some(version);
            index += 1;
            continue;
        }
        if arg.starts_with('-') {
            return None;
        }
        break;
    }

    let target = args.get(index)?;
    let requested_version = if let Some(version) = package_spec_version {
        if !DBX_NPM_BIN_NAMES.contains(&target.as_str()) {
            return None;
        }
        version
    } else if DBX_NPM_BIN_NAMES.contains(&target.as_str()) {
        None
    } else {
        parse_dbx_package_spec(target)?
    };

    Some(NpxDbxInvocation {
        requested_version,
        prefix_args: args[..=index].to_vec(),
        trailing_args: args[index + 1..].to_vec(),
    })
}

/// 匹配 `@dbx-app/mcp-server` 或 `@dbx-app/mcp-server@<version>`。
/// 返回 `Some(None)` 表示未固定精确版本（含 `@latest`），`Some(Some(ver))` 表示
/// 显式固定版本。
#[cfg(any(target_os = "macos", test))]
fn parse_dbx_package_spec(spec: &str) -> Option<Option<String>> {
    if spec == DBX_NPM_PACKAGE {
        return Some(None);
    }
    let version = spec.strip_prefix(&format!("{DBX_NPM_PACKAGE}@"))?;
    if version.is_empty() {
        return None;
    }
    if version.eq_ignore_ascii_case("latest") {
        Some(None)
    } else {
        Some(Some(version.to_string()))
    }
}

#[cfg(any(target_os = "macos", test))]
fn resolve_dbx_binary_override(
    env: &BTreeMap<String, String>,
    workspace: Option<&Path>,
) -> Option<PathBuf> {
    let raw = env
        .get("DBX_MCP_BINARY")
        .cloned()
        .or_else(|| std::env::var("DBX_MCP_BINARY").ok())?;
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let resolved = resolve_path_against(trimmed, workspace)?;
    std::fs::canonicalize(&resolved)
        .ok()
        .filter(|path| path.is_file())
}

#[cfg(any(target_os = "macos", test))]
fn collect_npm_cache_roots(env: &BTreeMap<String, String>, home: Option<&Path>) -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for key in ["NPM_CONFIG_CACHE", "npm_config_cache"] {
        if let Some(value) = env
            .get(key)
            .cloned()
            .or_else(|| std::env::var(key).ok())
            .filter(|v| !v.trim().is_empty())
        {
            roots.push(PathBuf::from(value));
        }
    }
    if let Some(home) = home {
        roots.push(home.join(".npm"));
    }
    roots
}

#[cfg(any(target_os = "macos", test))]
fn find_dbx_binary_for_npx(
    npx_command: &str,
    workspace: Option<&Path>,
    path_env: Option<&OsStr>,
    npm_cache_roots: &[PathBuf],
    platform_pkg: &str,
    requested_version: Option<&str>,
) -> Option<PathBuf> {
    // 1. 本地项目及祖先目录的 node_modules
    if let Some(ws) = workspace {
        for ancestor in ws.ancestors() {
            let bin = ancestor.join("node_modules/.bin/dbx-mcp-server");
            if let Some(found) =
                resolve_dbx_binary_from_wrapper(&bin, platform_pkg, requested_version)
            {
                return Some(found);
            }
            let pkg = ancestor.join("node_modules/@dbx-app/mcp-server");
            if let Some(found) =
                resolve_dbx_binary_from_package_dir(&pkg, platform_pkg, requested_version)
            {
                return Some(found);
            }
        }
    }

    // 2. 显式绝对/相对 npx 路径的同级 bin 与全局 lib/node_modules
    let npx_path = Path::new(npx_command);
    if npx_path.components().count() > 1
        && let Some(resolved_npx) = resolve_path_against(npx_command, workspace)
        && let Some(bin_dir) = resolved_npx.parent()
    {
        let sibling_bin = bin_dir.join("dbx-mcp-server");
        if let Some(found) =
            resolve_dbx_binary_from_wrapper(&sibling_bin, platform_pkg, requested_version)
        {
            return Some(found);
        }
        if let Some(prefix) = bin_dir.parent() {
            let global_pkg = prefix.join("lib/node_modules/@dbx-app/mcp-server");
            if let Some(found) =
                resolve_dbx_binary_from_package_dir(&global_pkg, platform_pkg, requested_version)
            {
                return Some(found);
            }
        }
    }

    // 3. PATH 中已全局安装的 dbx-mcp-server
    if let Some(path_var) = path_env {
        for dir in std::env::split_paths(path_var) {
            let candidate = dir.join("dbx-mcp-server");
            if let Some(found) =
                resolve_dbx_binary_from_wrapper(&candidate, platform_pkg, requested_version)
            {
                return Some(found);
            }
        }
    }

    // 4. npm `_npx` 缓存目录
    let mut cached_matches: Vec<((u64, u64, u64), SystemTime, PathBuf)> = Vec::new();
    for cache_root in npm_cache_roots {
        let npx_dir = cache_root.join("_npx");
        let Ok(entries) = std::fs::read_dir(&npx_dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let pkg_dir = entry.path().join("node_modules/@dbx-app/mcp-server");
            let Some(binary) =
                resolve_dbx_binary_from_package_dir(&pkg_dir, platform_pkg, requested_version)
            else {
                continue;
            };
            let version_key = read_package_version(&pkg_dir)
                .as_deref()
                .map(parse_semver_key)
                .unwrap_or((0, 0, 0));
            let modified = std::fs::metadata(&binary)
                .and_then(|meta| meta.modified())
                .unwrap_or(SystemTime::UNIX_EPOCH);
            cached_matches.push((version_key, modified, binary));
        }
    }
    cached_matches.sort_by(|left, right| right.0.cmp(&left.0).then_with(|| right.1.cmp(&left.1)));
    cached_matches.into_iter().next().map(|(_, _, path)| path)
}

#[cfg(target_os = "macos")]
async fn bootstrap_npx_dbx_cache(
    npx_command: &str,
    prefix_args: &[String],
    env: &BTreeMap<String, String>,
    workspace: Option<&Path>,
) -> bool {
    let mut cmd = tokio::process::Command::new(npx_command);
    cmd.args(prefix_args)
        .arg("--verify-platform")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    if let Some(cwd) = workspace {
        cmd.current_dir(cwd);
    }
    for (key, value) in env {
        cmd.env(key, value);
    }
    match tokio::time::timeout(NPX_BOOTSTRAP_TIMEOUT, cmd.status()).await {
        Ok(Ok(status)) => status.success(),
        _ => false,
    }
}

#[cfg(any(target_os = "macos", test))]
fn resolve_dbx_binary_from_wrapper(
    wrapper_path: &Path,
    platform_pkg: &str,
    requested_version: Option<&str>,
) -> Option<PathBuf> {
    if !wrapper_path.exists() {
        return None;
    }
    let canonical = std::fs::canonicalize(wrapper_path).ok()?;
    let pkg_dir = canonical.parent()?.parent()?;
    resolve_dbx_binary_from_package_dir(pkg_dir, platform_pkg, requested_version)
}

#[cfg(any(target_os = "macos", test))]
fn resolve_dbx_binary_from_package_dir(
    pkg_dir: &Path,
    platform_pkg: &str,
    requested_version: Option<&str>,
) -> Option<PathBuf> {
    if !pkg_dir.is_dir() {
        return None;
    }
    let canonical_pkg = std::fs::canonicalize(pkg_dir).ok()?;
    if let Some(expected_version) = requested_version {
        let actual = read_package_version(&canonical_pkg)?;
        if actual != expected_version {
            return None;
        }
    }
    // 复刻 Node `require.resolve("@dbx-app/mcp-darwin-*/package.json")`：
    // 从包目录逐级向上遍历各层 `node_modules`，兼容嵌套与 hoisted 布局。
    for ancestor in canonical_pkg.ancestors() {
        let candidate = ancestor
            .join("node_modules")
            .join(platform_pkg)
            .join("bin")
            .join(DBX_NATIVE_BINARY_NAME);
        if candidate.is_file()
            && let Ok(canonical_bin) = std::fs::canonicalize(&candidate)
            && canonical_bin.is_file()
        {
            return Some(canonical_bin);
        }
    }
    None
}

#[cfg(any(target_os = "macos", test))]
fn read_package_version(pkg_dir: &Path) -> Option<String> {
    let raw = std::fs::read_to_string(pkg_dir.join("package.json")).ok()?;
    let parsed: serde_json::Value = serde_json::from_str(&raw).ok()?;
    if parsed.get("name").and_then(serde_json::Value::as_str) != Some(DBX_NPM_PACKAGE) {
        return None;
    }
    parsed
        .get("version")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

#[cfg(any(target_os = "macos", test))]
fn parse_semver_key(version: &str) -> (u64, u64, u64) {
    let core = version.split(['-', '+']).next().unwrap_or(version);
    let mut parts = core.split('.');
    let major = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    let minor = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    let patch = parts.next().and_then(|p| p.parse().ok()).unwrap_or(0);
    (major, minor, patch)
}

#[cfg(any(target_os = "macos", test))]
fn resolve_command_path(
    command: &str,
    workspace: Option<&Path>,
    path_env: Option<&OsStr>,
) -> Option<PathBuf> {
    let path = Path::new(command);
    if path.is_absolute() || path.components().count() > 1 {
        return resolve_path_against(command, workspace).filter(|candidate| candidate.is_file());
    }
    let path_var = path_env?;
    std::env::split_paths(path_var)
        .map(|dir| dir.join(command))
        .find(|candidate| candidate.is_file())
}

#[cfg(any(target_os = "macos", test))]
fn resolve_path_against(raw: &str, workspace: Option<&Path>) -> Option<PathBuf> {
    let path = Path::new(raw);
    if path.is_absolute() {
        Some(path.to_path_buf())
    } else if let Some(ws) = workspace {
        Some(ws.join(path))
    } else {
        std::env::current_dir().ok().map(|cwd| cwd.join(path))
    }
}

/// 通过前 4 字节魔数判断文件是否为 macOS Mach-O 原生可执行文件（含 fat binary）。
#[cfg(any(target_os = "macos", test))]
fn is_macho_binary(path: &Path) -> bool {
    use std::io::Read;
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    let mut magic = [0u8; 4];
    if file.read_exact(&mut magic).is_err() {
        return false;
    }
    matches!(
        u32::from_be_bytes(magic),
        0xFE_ED_FA_CE
            | 0xCE_FA_ED_FE
            | 0xFE_ED_FA_CF
            | 0xCF_FA_ED_FE
            | 0xCA_FE_BA_BE
            | 0xBE_BA_FE_CA
            | 0xCA_FE_BA_BF
            | 0xBF_BA_FE_CA
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_supported_npx_dbx_invocations_and_rejects_arbitrary_ones() {
        let simple = parse_npx_dbx_invocation(&["dbx-mcp-server".into()]).unwrap();
        assert_eq!(simple.requested_version, None);
        assert_eq!(simple.prefix_args, vec!["dbx-mcp-server"]);
        assert!(simple.trailing_args.is_empty());

        let with_yes = parse_npx_dbx_invocation(&[
            "-y".into(),
            "@dbx-app/mcp-server@0.4.149".into(),
            "--transport".into(),
            "stdio".into(),
        ])
        .unwrap();
        assert_eq!(with_yes.requested_version.as_deref(), Some("0.4.149"));
        assert_eq!(
            with_yes.prefix_args,
            vec!["-y", "@dbx-app/mcp-server@0.4.149"]
        );
        assert_eq!(with_yes.trailing_args, vec!["--transport", "stdio"]);

        let with_pkg = parse_npx_dbx_invocation(&[
            "--yes".into(),
            "-p".into(),
            "@dbx-app/mcp-server@latest".into(),
            "--".into(),
            "dbx-mcp-server".into(),
        ])
        .unwrap();
        assert_eq!(with_pkg.requested_version, None);
        assert!(with_pkg.trailing_args.is_empty());

        // 其他包或危险 npx 选项一律拒绝
        assert!(parse_npx_dbx_invocation(&["-y".into(), "other-mcp".into()]).is_none());
        assert!(
            parse_npx_dbx_invocation(&["-c".into(), "dbx-mcp-server && whoami".into()]).is_none()
        );
        assert!(
            parse_npx_dbx_invocation(&["-p".into(), "evil-pkg".into(), "dbx-mcp-server".into()])
                .is_none()
        );
    }

    #[test]
    fn resolves_nested_and_hoisted_npm_and_npx_cache_layouts() {
        let root = tempfile::tempdir().unwrap();
        let platform_pkg = "@dbx-app/mcp-darwin-arm64";

        // 1. 全局 nvm 嵌套布局：bin/dbx-mcp-server -> ../lib/node_modules/@dbx-app/mcp-server/bin/dbx-mcp-server.js
        let nvm_bin = root.path().join("nvm/bin");
        let pkg_root = root.path().join("nvm/lib/node_modules/@dbx-app/mcp-server");
        let nested_bin = pkg_root.join(format!("node_modules/{platform_pkg}/bin/dbx-mcp"));
        std::fs::create_dir_all(&nvm_bin).unwrap();
        std::fs::create_dir_all(pkg_root.join("bin")).unwrap();
        std::fs::create_dir_all(nested_bin.parent().unwrap()).unwrap();
        std::fs::write(
            pkg_root.join("package.json"),
            r#"{"name":"@dbx-app/mcp-server","version":"0.4.149"}"#,
        )
        .unwrap();
        std::fs::write(
            pkg_root.join("bin/dbx-mcp-server.js"),
            "#!/usr/bin/env node\n",
        )
        .unwrap();
        std::fs::write(&nested_bin, b"\xCF\xFA\xED\xFEfake-macho").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(
            pkg_root.join("bin/dbx-mcp-server.js"),
            nvm_bin.join("dbx-mcp-server"),
        )
        .unwrap();

        #[cfg(unix)]
        {
            let found = find_dbx_binary_for_npx(
                "npx",
                None,
                Some(nvm_bin.as_os_str()),
                &[],
                platform_pkg,
                None,
            )
            .unwrap();
            assert_eq!(found, std::fs::canonicalize(&nested_bin).unwrap());
            // 显式指定不匹配版本时不得误用旧版
            assert!(
                find_dbx_binary_for_npx(
                    "npx",
                    None,
                    Some(nvm_bin.as_os_str()),
                    &[],
                    platform_pkg,
                    Some("0.5.0"),
                )
                .is_none()
            );
        }

        // 2. hoisted `_npx` 缓存布局（多版本并存时取最高版本）
        let cache_root = root.path().join("npm-cache");
        for (hash, ver) in [("aaa", "0.4.140"), ("bbb", "0.4.149")] {
            let nm = cache_root.join(format!("_npx/{hash}/node_modules"));
            let pkg = nm.join("@dbx-app/mcp-server");
            let bin = nm.join(format!("{platform_pkg}/bin/dbx-mcp"));
            std::fs::create_dir_all(&pkg).unwrap();
            std::fs::create_dir_all(bin.parent().unwrap()).unwrap();
            std::fs::write(
                pkg.join("package.json"),
                format!(r#"{{"name":"@dbx-app/mcp-server","version":"{ver}"}}"#),
            )
            .unwrap();
            std::fs::write(&bin, b"\xCF\xFA\xED\xFEfake-macho").unwrap();
        }
        let newest = find_dbx_binary_for_npx(
            "npx",
            None,
            None,
            std::slice::from_ref(&cache_root),
            platform_pkg,
            None,
        )
        .unwrap();
        assert_eq!(
            newest,
            std::fs::canonicalize(
                cache_root.join(format!("_npx/bbb/node_modules/{platform_pkg}/bin/dbx-mcp"))
            )
            .unwrap()
        );
        let pinned = find_dbx_binary_for_npx(
            "npx",
            None,
            None,
            std::slice::from_ref(&cache_root),
            platform_pkg,
            Some("0.4.140"),
        )
        .unwrap();
        assert_eq!(
            pinned,
            std::fs::canonicalize(
                cache_root.join(format!("_npx/aaa/node_modules/{platform_pkg}/bin/dbx-mcp"))
            )
            .unwrap()
        );
    }

    #[test]
    fn macho_magic_distinguishes_native_binary_from_script() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("tool.sh");
        let macho = dir.path().join("native");
        std::fs::write(&script, b"#!/bin/sh\necho hi\n").unwrap();
        std::fs::write(&macho, [0xCF, 0xFA, 0xED, 0xFE, 0x0C, 0x00, 0x00, 0x01]).unwrap();
        assert!(!is_macho_binary(&script));
        assert!(is_macho_binary(&macho));
    }
}
