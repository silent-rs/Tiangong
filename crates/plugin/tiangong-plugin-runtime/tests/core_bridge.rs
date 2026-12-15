//! runtime 聚合桥（`RuntimeCorePlugin`）的差量语义验证。
//!
//! Core 只持有桥这一个编译期插件成员；已安装插件的能力经桥聚合可见。
//! 本文件验证：新装插件下一次聚合自然出现、卸载后消失、并发聚合收敛
//! 到同一实例、聚合结果跨次稳定（Core 视角的「稳定插件集合」）。

use std::path::Path;
use std::sync::Arc;

use tiangong_core::tools::extension::{PromptSectionProvider, ToolSpecProvider};
use tiangong_plugin_runtime::RuntimeCorePlugin;
use tiangong_plugin_runtime::registry::RuntimeKind;

/// 全局插件注册表是进程级单例，本文件用例经此锁串行执行。
static REGISTRY_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn ensure_config() {
    if tiangong_config::registry::try_models().is_none() {
        tiangong_config::registry::init_from_dir(Path::new("/nonexistent"));
    }
}

/// 造一个纯 manifest 的 Desktop TS 工具插件（无 wasm/sidecar）。
/// 校验链：schema v2 + entrypoints 仅 desktop + tool.provide 权限 +
/// capabilities.tools。
fn stage_ts_tool_plugin(root: &Path, id: &str, tool: &str) {
    let dir = root.join("plugins").join(id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("plugin.json"),
        format!(
            r#"{{"schema_version":2,"id":"{id}","version":"0.1.0","entrypoints":["desktop"],"permissions":["tool.provide"],"capabilities":{{"tools":true}},"tools":[{{"name":"{tool}","description":"测试工具","input_schema":{{"type":"object"}}}}]}}"#
        ),
    )
    .unwrap();
}

fn tool_names(plugin: &RuntimeCorePlugin) -> Vec<String> {
    let mut names = plugin
        .tool_specs()
        .into_iter()
        .map(|spec| spec.name)
        .collect::<Vec<_>>();
    names.sort();
    names
}

#[test]
fn 桥聚合_新装插件下一轮可见且卸载后消失() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    stage_ts_tool_plugin(root.path(), "bridge-view-a", "bridge_a_tool");
    assert!(
        tiangong_plugin_runtime::registry::preload_installed_plugins(root.path()) >= 1,
        "插件 A 应装入注册表"
    );

    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-test-session",
    );
    // 固定通道工具（call_local_plugin/list_local_plugins）恒在声明中，
    // 逐项断言插件工具的存在性而非全集相等。
    let has = |names: &[String], expect: &str| names.iter().any(|n| n == expect);
    assert!(
        has(&tool_names(&bridge), "bridge-view-a__bridge_a_tool"),
        "首轮聚合应见 A 工具"
    );

    // 模拟新装插件 B：registry 出现新记录，下一次聚合即交付（无需通知）。
    stage_ts_tool_plugin(root.path(), "bridge-view-b", "bridge_b_tool");
    tiangong_plugin_runtime::registry::preload_installed_plugins(root.path());
    let after_install = tool_names(&bridge);
    assert!(
        has(&after_install, "bridge-view-a__bridge_a_tool")
            && has(&after_install, "bridge-view-b__bridge_b_tool")
    );

    // prompt 段落聚合为空（两个插件都不声明 prompt），不 panic。
    assert!(bridge.prompt_sections().is_empty());

    // 模拟卸载 B：registry 记录消失，下一次聚合不再交付。
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "bridge-view-b", false)
        .expect("卸载测试插件 B");
    let after_uninstall = tool_names(&bridge);
    assert!(
        has(&after_uninstall, "bridge-view-a__bridge_a_tool")
            && !has(&after_uninstall, "bridge-view-b__bridge_b_tool"),
        "卸载后 B 工具消失、其余不受影响"
    );
    // 注册表是进程级全局，preload 只增量合并：测试插件必须各自卸载，
    // 否则残留条目污染后续测试的清单/指纹断言。
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "bridge-view-a", false)
        .expect("清理测试插件 A");
}

/// 造一个仅声明 prompt 段落的 Desktop 插件（无 wasm/sidecar/tools）。
fn stage_prompt_only_plugin(root: &Path, id: &str, marker: &str) {
    let dir = root.join("plugins").join(id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("plugin.json"),
        format!(
            r#"{{"schema_version":2,"id":"{id}","version":"0.1.0","entrypoints":["desktop"],"prompt":["{marker}"]}}"#
        ),
    )
    .unwrap();
}

/// 段落聚合顺序回归：必须按 core_plugin_ids 的（prompt 置顶 + id 字典序）
/// 输出，而非 `delivered` HashMap 的遍历序（每进程随机，会改写 system
/// prompt 前缀）。7 个插件乱序装载，固定代码下顺序确定；旧实现靠随机
/// 碰巧满足的概率仅 1/5040。
#[test]
fn 桥聚合_prompt段落顺序为prompt置顶加字典序() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    let staged = [
        ("sz-order-e", "E"),
        ("sz-order-c", "C"),
        ("prompt", "IDENTITY"),
        ("sz-order-a", "A"),
        ("sz-order-d", "D"),
        ("sz-order-b", "B"),
    ];
    for (id, marker) in staged {
        stage_prompt_only_plugin(root.path(), id, marker);
    }
    assert!(
        tiangong_plugin_runtime::registry::preload_installed_plugins(root.path()) >= 6,
        "六个顺序测试插件应全部装入注册表"
    );

    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-order-test-session",
    );
    let sections = bridge.prompt_sections();
    assert_eq!(
        sections,
        vec!["IDENTITY", "A", "B", "C", "D", "E"],
        "段落顺序必须为 prompt 置顶 + id 字典序，与 prepare_plugins 一致"
    );

    for (id, _) in staged {
        tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), id, false)
            .unwrap_or_else(|error| panic!("清理顺序测试插件 {id} 失败：{error}"));
    }
}

/// 并发聚合首见同一新插件：装载在锁外进行，双方结果一致且线程不卡死。
#[test]
fn 桥聚合_并发首见收敛() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    stage_ts_tool_plugin(root.path(), "bridge-view-c", "bridge_c_tool");
    tiangong_plugin_runtime::registry::preload_installed_plugins(root.path());

    let bridge = Arc::new(RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-test-session",
    ));
    let (tx, rx) = std::sync::mpsc::channel();
    let mut handles = Vec::new();
    for _ in 0..4 {
        let bridge = bridge.clone();
        let tx = tx.clone();
        handles.push(std::thread::spawn(move || {
            let names = tool_names(&bridge);
            tx.send(names).expect("回传聚合结果");
        }));
    }
    drop(tx);
    let first = rx.recv().expect("至少一个结果");
    for names in rx {
        assert_eq!(names, first, "并发聚合结果必须一致");
    }
    for handle in handles {
        handle.join().expect("并发聚合线程不得 panic 或卡死");
    }
    assert!(
        first.iter().any(|n| n == "bridge-view-c__bridge_c_tool"),
        "并发聚合应交付 C 工具（固定通道工具亦在声明中）：{first:?}"
    );
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "bridge-view-c", false)
        .expect("清理测试插件 C");
}

// ── 自制插件动态调用通道（local 签名 → 固定工具 + 对话内清单）──

use tiangong_core::session::Session;
use tiangong_core::tools::extension::ToolOverrideHandler;
use tiangong_llm::tool::ToolCall;
use tiangong_plugin_runtime::registry::{
    is_local_plugin, local_plugin_inventory, preload_installed_plugins,
};
use tiangong_plugin_runtime::signature::{
    SIGNED_RELEASE_FILE, SIGNED_RELEASE_SCHEMA_VERSION, SignedArtifact, SignedPluginRelease,
};
use tiangong_plugin_runtime::trust::{
    LOCAL_PUBLISHER, ensure_user_signing_key, sign_with_user_key,
};

fn sha256_of(path: &std::path::Path) -> String {
    use sha2::Digest;
    hex::encode(sha2::Sha256::digest(std::fs::read(path).unwrap()))
}

/// 造一个 local 签名的纯 TS 工具插件（用户密钥签名，publisher=local）。
fn stage_local_signed_plugin(root: &std::path::Path, id: &str, tool: &str) {
    stage_local_signed_manifest(
        root,
        id,
        &format!(
            r#"{{"schema_version":2,"id":"{id}","version":"0.1.0","entrypoints":["desktop"],"permissions":["tool.provide"],"capabilities":{{"tools":true}},"tools":[{{"name":"{tool}","description":"测试工具","input_schema":{{"type":"object"}}}}]}}"#
        ),
    );
}

/// 造一个 local 签名插件，manifest 内容自定义（签名流程与上方一致）。
fn stage_local_signed_manifest(root: &std::path::Path, id: &str, manifest_body: &str) {
    let dir = root.join("plugins").join(id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("plugin.json"), manifest_body).unwrap();
    let manifest =
        tiangong_plugin_runtime::manifest::PluginManifest::load(&dir.join("plugin.json")).unwrap();
    ensure_user_signing_key(root).unwrap();
    let release = SignedPluginRelease {
        schema_version: SIGNED_RELEASE_SCHEMA_VERSION,
        id: id.to_string(),
        version: manifest.version.clone(),
        publisher: LOCAL_PUBLISHER.to_string(),
        permissions: manifest.permissions.clone(),
        manifest: SignedArtifact {
            path: "plugin.json".into(),
            sha256: sha256_of(&dir.join("plugin.json")),
        },
        wasm: None,
        ui: Vec::new(),
        sidecar: None,
        content_manifest: None,
    };
    std::fs::write(
        dir.join(SIGNED_RELEASE_FILE),
        serde_json::to_vec_pretty(&release).unwrap(),
    )
    .unwrap();
    sign_with_user_key(root, &dir.join(SIGNED_RELEASE_FILE)).unwrap();
}

fn local_call(plugin: &str, function: &str) -> ToolCall {
    ToolCall {
        id: format!("t_{}", scru128::new()),
        name: "call_local_plugin".to_string(),
        arguments: serde_json::json!({
            "plugin_name": plugin,
            "function_name": function,
            "args": {}
        }),
    }
}

#[test]
fn 固定通道_自制插件不进声明_清单与判据正确() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    stage_local_signed_plugin(root.path(), "local-bridge-a", "local_a_tool");
    stage_ts_tool_plugin(root.path(), "unsigned-bridge-b", "unsigned_b_tool");
    assert!(
        preload_installed_plugins(root.path()) >= 2,
        "两个测试插件都应装入注册表"
    );

    // 判据：local 签名 vs 未签名。
    assert!(
        is_local_plugin("local-bridge-a"),
        "local 签名插件应命中判据"
    );
    assert!(
        !is_local_plugin("unsigned-bridge-b"),
        "未签名插件不走固定通道"
    );

    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-test-session",
    );
    let names = tool_names(&bridge);
    // 固定通道工具在声明中（description 恒定）。
    assert!(names.iter().any(|n| n == "call_local_plugin"));
    assert!(names.iter().any(|n| n == "list_local_plugins"));
    // 自制插件的方法不进 tools 声明（保护 KV cache 前缀）。
    assert!(
        !names.iter().any(|n| n.ends_with("local_a_tool")),
        "自制插件方法不得进入 tools 声明"
    );
    // 未签名插件逐个声明（按插件前缀暴露）。
    assert!(
        names
            .iter()
            .any(|n| n == "unsigned-bridge-b__unsigned_b_tool"),
        "未签名插件保持独立声明"
    );

    // 清单：只含自制插件，含版本与方法签名。
    let inventory = local_plugin_inventory();
    let plugins = inventory["plugins"].as_array().unwrap();
    assert_eq!(plugins.len(), 1, "清单只含自制插件：{inventory}");
    assert_eq!(plugins[0]["name"], "local-bridge-a");
    assert_eq!(plugins[0]["functions"][0]["name"], "local_a_tool");
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "local-bridge-a", false)
        .expect("清理测试插件 A");
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "unsigned-bridge-b", false)
        .expect("清理测试插件 B");
}

#[tokio::test]
// std 锁跨 await 是刻意的串行保护：同二进制内持锁者即本测试，
// 运行路径无死锁；测试代码允许局部豁免。
#[allow(clippy::await_holding_lock)]
async fn 固定通道_方法不存在返回可用方法() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    stage_local_signed_plugin(root.path(), "local-bridge-c", "local_c_tool");
    preload_installed_plugins(root.path());

    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-test-session",
    );
    let mut session = Session::new("local-call-missing-fn");
    let result = bridge
        .handle(
            &local_call("local-bridge-c", "no_such_fn"),
            &mut session,
            "test",
        )
        .await
        .expect("固定通道应拦截并返回结果");
    assert!(!result.ok);
    assert!(
        result.stderr.contains("无方法 no_such_fn"),
        "{}",
        result.stderr
    );
    assert!(
        result.stderr.contains("可用方法：local_c_tool"),
        "错误信息应带可用方法：{}",
        result.stderr
    );
    // 注册表是进程级全局：测试插件必须真正卸载，否则残留条目会污染
    // 后续测试的清单断言（preload 只增量合并，不清理扫描不到的插件）。
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "local-bridge-c", false)
        .unwrap();
}

#[tokio::test]
// std 锁跨 await 是刻意的串行保护：同二进制内持锁者即本测试，
// 运行路径无死锁；测试代码允许局部豁免。
#[allow(clippy::await_holding_lock)]
async fn 固定通道_插件卸载后实时返回清单() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    stage_local_signed_plugin(root.path(), "local-bridge-d", "local_d_tool");
    preload_installed_plugins(root.path());

    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-test-session",
    );
    // 卸载后路由实时感知（不依赖聚合缓存）。
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "local-bridge-d", false)
        .unwrap();
    let mut session = Session::new("local-call-gone");
    let result = bridge
        .handle(
            &local_call("local-bridge-d", "local_d_tool"),
            &mut session,
            "test",
        )
        .await
        .expect("固定通道应拦截并返回结果");
    assert!(!result.ok);
    assert!(
        result.stderr.contains("local-bridge-d 已不存在"),
        "{}",
        result.stderr
    );
}

#[tokio::test]
// std 锁跨 await 是刻意的串行保护：同二进制内持锁者即本测试，
// 运行路径无死锁；测试代码允许局部豁免。
#[allow(clippy::await_holding_lock)]
async fn 固定通道_查询工具返回清单() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    stage_local_signed_plugin(root.path(), "local-bridge-e", "local_e_tool");
    preload_installed_plugins(root.path());

    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-test-session",
    );
    let mut session = Session::new("local-list");
    let call = ToolCall {
        id: "t_list".to_string(),
        name: "list_local_plugins".to_string(),
        arguments: serde_json::json!({}),
    };
    let result = bridge
        .handle(&call, &mut session, "test")
        .await
        .expect("查询工具应返回结果");
    assert!(result.ok);
    assert!(
        result.stdout.contains("local-bridge-e"),
        "{}",
        result.stdout
    );
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "local-bridge-e", false)
        .expect("清理测试插件 E");
}

// ── 压缩链路口径回归：指纹只计入进入模型请求前缀的插件 ──

use tiangong_plugin_runtime::registry::enabled_plugin_fingerprint;

/// 未签名（官方/三方通道）纯 manifest 插件，内容自定义。
fn stage_unsigned_manifest(root: &Path, id: &str, manifest_body: &str) {
    let dir = root.join("plugins").join(id);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("plugin.json"), manifest_body).unwrap();
}

#[test]
fn 指纹只计入进入模型前缀的插件() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    // 基线：未签名带工具插件计入指纹。
    stage_ts_tool_plugin(root.path(), "unsigned-fp-a", "unsigned_fp_tool");
    preload_installed_plugins(root.path());
    let base = enabled_plugin_fingerprint();

    // local 签名工具插件：能力经对话内清单提供，不进 tools 声明与
    // system prompt → 装卸不得改变交接指纹。
    stage_local_signed_plugin(root.path(), "local-fp-b", "local_fp_tool");
    preload_installed_plugins(root.path());
    assert_eq!(
        enabled_plugin_fingerprint(),
        base,
        "自制插件装卸不得触发上下文交接"
    );
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "local-fp-b", false).unwrap();
    assert_eq!(enabled_plugin_fingerprint(), base);

    // 纯 UI 插件（无 tools 无 prompt，与发布者无关）：对模型请求零影响。
    stage_unsigned_manifest(
        root.path(),
        "unsigned-fp-ui",
        r#"{"schema_version":2,"id":"unsigned-fp-ui","version":"0.1.0","entrypoints":["desktop"],"permissions":["tool.provide"],"capabilities":{"tools":true},"tools":[]}"#,
    );
    preload_installed_plugins(root.path());
    assert_eq!(
        enabled_plugin_fingerprint(),
        base,
        "纯 UI 插件不得触发上下文交接"
    );

    // 不供应 tools 与 prompt 的辅助型 sidecar 插件（如截屏输入、工作区文件浏览器）：
    // 安装、升级、停用、卸载均不得改变指纹、不得触发自动压缩会话。
    let ui_sidecar_dir = root.path().join("plugins").join("sidecar-ui-helper");
    std::fs::create_dir_all(ui_sidecar_dir.join("sidecar")).unwrap();
    std::fs::write(ui_sidecar_dir.join("sidecar/main.mjs"), "// helper").unwrap();
    let ui_sidecar_manifest = |version: &str| {
        format!(
            r#"{{"schema_version":2,"id":"sidecar-ui-helper","version":"{version}","entrypoints":["desktop"],"permissions":["bridge.call","session.write","sidecar.invoke"],"sidecar":{{"runtime":"node","entry":"sidecar/main.mjs"}}}}"#
        )
    };
    std::fs::write(
        ui_sidecar_dir.join("plugin.json"),
        ui_sidecar_manifest("0.3.3"),
    )
    .unwrap();
    preload_installed_plugins(root.path());
    assert_eq!(
        enabled_plugin_fingerprint(),
        base,
        "tools 与 prompt 供应均为空的 sidecar 插件安装不得触发上下文交接"
    );
    std::fs::write(
        ui_sidecar_dir.join("plugin.json"),
        ui_sidecar_manifest("0.4.0"),
    )
    .unwrap();
    tiangong_plugin_runtime::registry::reload_plugin(root.path(), "sidecar-ui-helper").unwrap();
    assert_eq!(
        enabled_plugin_fingerprint(),
        base,
        "tools 与 prompt 供应均为空的 sidecar 插件升级不得触发上下文交接"
    );
    tiangong_plugin_runtime::registry::set_plugin_enabled(root.path(), "sidecar-ui-helper", false)
        .unwrap();
    assert_eq!(enabled_plugin_fingerprint(), base);
    // 升级后若新增了工具供应，必须立刻计入指纹。
    tiangong_plugin_runtime::registry::set_plugin_enabled(root.path(), "sidecar-ui-helper", true)
        .unwrap();
    std::fs::write(
        ui_sidecar_dir.join("plugin.json"),
        r#"{"schema_version":2,"id":"sidecar-ui-helper","version":"0.5.0","entrypoints":["desktop"],"permissions":["sidecar.invoke","tool.provide"],"capabilities":{"tools":true},"tools":[{"name":"capture_now","description":"截屏工具","input_schema":{"type":"object"}}],"sidecar":{"runtime":"node","entry":"sidecar/main.mjs"}}"#,
    )
    .unwrap();
    tiangong_plugin_runtime::registry::reload_plugin(root.path(), "sidecar-ui-helper").unwrap();
    assert_ne!(
        enabled_plugin_fingerprint(),
        base,
        "插件升级新增工具供应后必须改变指纹"
    );
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "sidecar-ui-helper", false)
        .unwrap();
    assert_eq!(enabled_plugin_fingerprint(), base);

    // 动态工具 sidecar 插件（如 MCP：无静态 tools 数组，但声明 sidecar +
    // capabilities.tools）：工具运行时经握手/tool_specs 注入模型前缀，必须计入指纹。
    let sidecar_dir = root.path().join("plugins").join("sidecar-fp");
    std::fs::create_dir_all(sidecar_dir.join("sidecar")).unwrap();
    std::fs::write(sidecar_dir.join("sidecar/main.mjs"), "// empty").unwrap();
    std::fs::write(
        sidecar_dir.join("plugin.json"),
        r#"{"id":"sidecar-fp","version":"0.1.0","permissions":["sidecar.invoke","tool.provide"],"capabilities":{"tools":true},"sidecar":{"runtime":"node","entry":"sidecar/main.mjs"}}"#,
    )
    .unwrap();
    preload_installed_plugins(root.path());
    assert_ne!(
        enabled_plugin_fingerprint(),
        base,
        "动态工具 sidecar 插件必须计入指纹"
    );
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "sidecar-fp", false).unwrap();
    assert_eq!(
        enabled_plugin_fingerprint(),
        base,
        "卸载动态工具 sidecar 插件后指纹复原"
    );

    // 动态 prompt sidecar 插件（如 prompt 插件：无 tools，但声明 sidecar prompt 条目）：
    // 进入 system prompt，必须计入指纹。
    let prompt_sidecar_dir = root.path().join("plugins").join("sidecar-prompt-fp");
    std::fs::create_dir_all(prompt_sidecar_dir.join("sidecar")).unwrap();
    std::fs::write(prompt_sidecar_dir.join("sidecar/main.mjs"), "// prompt").unwrap();
    std::fs::write(
        prompt_sidecar_dir.join("plugin.json"),
        r#"{"schema_version":2,"id":"sidecar-prompt-fp","version":"0.3.0","permissions":["sidecar.invoke"],"sidecar":{"runtime":"node","entry":"sidecar/main.mjs"},"prompt":[{"type":"sidecar"}]}"#,
    )
    .unwrap();
    preload_installed_plugins(root.path());
    assert_ne!(
        enabled_plugin_fingerprint(),
        base,
        "声明 sidecar prompt 的插件必须计入指纹"
    );
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "sidecar-prompt-fp", false)
        .unwrap();
    assert_eq!(enabled_plugin_fingerprint(), base);

    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "unsigned-fp-ui", false)
        .unwrap();
    assert_eq!(enabled_plugin_fingerprint(), base);

    // 对照：未签名工具插件的装卸仍如实改变指纹。
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "unsigned-fp-a", false)
        .unwrap();
    assert_ne!(
        enabled_plugin_fingerprint(),
        base,
        "进入请求前缀的插件变化必须反映到指纹"
    );
}

#[test]
fn 自制插件prompt不进系统段落_随清单注入() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    // local 签名的 prompt-only 插件：prompt 段落不进 system prompt（装卸
    // 会打穿 KV cache 前缀），内容随清单注入对话历史。
    stage_local_signed_manifest(
        root.path(),
        "local-prompt-a",
        r#"{"schema_version":2,"id":"local-prompt-a","version":"0.1.0","entrypoints":["desktop"],"permissions":["tool.provide"],"capabilities":{"tools":true},"tools":[],"prompt":["自制插件专属段落"]}"#,
    );
    // 未签名的 prompt-only 插件：保持现状——prompt 进 system prompt、
    // 计入指纹（官方/三方通道未变）。
    stage_unsigned_manifest(
        root.path(),
        "unsigned-prompt-b",
        r#"{"schema_version":2,"id":"unsigned-prompt-b","version":"0.1.0","entrypoints":["desktop"],"permissions":["tool.provide"],"capabilities":{"tools":true,"prompt":true},"tools":[],"prompt":["未签名插件段落"]}"#,
    );
    assert!(
        preload_installed_plugins(root.path()) >= 2,
        "两个 prompt 插件都应装入注册表"
    );

    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-test-session",
    );
    let sections = bridge.prompt_sections();
    assert!(
        !sections.iter().any(|s| s.contains("自制插件专属段落")),
        "自制插件 prompt 不得进入 system prompt：{sections:?}"
    );
    assert!(
        sections.iter().any(|s| s.contains("未签名插件段落")),
        "未签名插件 prompt 保持现状进入 system prompt：{sections:?}"
    );

    // 清单携带 prompt 内容：纯 prompt 的自制插件也出现在清单里，
    // 与「不进 system prompt」的分流两头一致。
    let inventory = local_plugin_inventory();
    let entry = inventory["plugins"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["name"] == "local-prompt-a")
        .expect("纯 prompt 自制插件应出现在清单");
    assert_eq!(
        entry["prompt"][0], "自制插件专属段落",
        "清单应携带 prompt 内容：{entry}"
    );
    // 注册表是进程级全局，preload 只增量合并：残留插件会污染其他测试
    // 的 prompt/清单断言，各自卸载。
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "local-prompt-a", false)
        .expect("清理自制 prompt 插件");
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "unsigned-prompt-b", false)
        .expect("清理未签名 prompt 插件");
}

#[test]
fn 桥聚合_插件工具全部按插件前缀暴露并路由到各自插件() {
    use tiangong_core::tools::extension::ToolOverrideHandler;
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    stage_ts_tool_plugin(root.path(), "dup-alpha", "dup_tool");
    stage_ts_tool_plugin(root.path(), "dup-beta", "dup_tool");
    stage_ts_tool_plugin(root.path(), "dup-gamma", "gamma_tool");
    tiangong_plugin_runtime::registry::preload_installed_plugins(root.path());

    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-test-session",
    );
    let names = tool_names(&bridge);
    assert!(
        names.contains(&"dup-alpha__dup_tool".to_string()),
        "{names:?}"
    );
    assert!(
        names.contains(&"dup-beta__dup_tool".to_string()),
        "{names:?}"
    );
    assert!(
        names.contains(&"dup-gamma__gamma_tool".to_string()),
        "不重名的工具同样加插件前缀：{names:?}"
    );
    assert!(
        !names.contains(&"dup_tool".to_string()) && !names.contains(&"gamma_tool".to_string()),
        "原名不应再暴露：{names:?}"
    );

    let call = |name: &str| tiangong_llm::tool::ToolCall {
        id: "c".to_string(),
        name: name.to_string(),
        arguments: serde_json::json!({}),
    };
    assert_eq!(
        bridge
            .result_header(&call("dup-beta__dup_tool"), true)
            .as_deref(),
        Some("调用插件 dup-beta 的 dup_tool：成功"),
        "抬头应落到实际插件与原名"
    );
    assert_eq!(
        bridge
            .result_header(&call("dup-gamma__gamma_tool"), false)
            .as_deref(),
        Some("调用插件 dup-gamma 的 gamma_tool：失败")
    );
    assert_eq!(
        bridge
            .result_header(
                &tiangong_llm::tool::ToolCall {
                    id: "c".to_string(),
                    name: "call_local_plugin".to_string(),
                    arguments: serde_json::json!({"plugin_name": "demo", "function_name": "greet"}),
                },
                true
            )
            .as_deref(),
        Some("调用插件 demo 的 greet：成功"),
        "自制插件通道的抬头落到实际插件方法"
    );

    for id in ["dup-alpha", "dup-beta", "dup-gamma"] {
        tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), id, false).unwrap();
    }
}

#[test]
fn 工具图标_插件声明优先_不合法声明不影响装载() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();

    // 未声明图标的插件：回落 runtime 内置表。
    stage_ts_tool_plugin(root.path(), "icon-plain", "run_shell");
    // 声明图标的插件：含合法资源、插件默认图标与不合法条目。
    let dir = root.path().join("plugins").join("icon-rich");
    std::fs::create_dir_all(dir.join("icons")).unwrap();
    for icon in ["speak", "folder", "read"] {
        std::fs::write(
            dir.join(format!("icons/{icon}.svg")),
            "<svg xmlns='http://www.w3.org/2000/svg'/>",
        )
        .unwrap();
    }
    std::fs::write(
        dir.join("plugin.json"),
        r#"{"schema_version":2,"id":"icon-rich","version":"0.1.0","entrypoints":["desktop"],"permissions":["tool.provide"],"capabilities":{"tools":true},
            "tools":[
              {"name":"speak","description":"测试","input_schema":{"type":"object"}},
              {"name":"read_file","description":"测试","input_schema":{"type":"object"}},
              {"name":"run_shell","description":"测试","input_schema":{"type":"object"}},
              {"name":"other_tool","description":"测试","input_schema":{"type":"object"}},
              {"name":"file_read","description":"测试","input_schema":{"type":"object"}}
            ],
            "tool_icons":{"speak":"icons/speak.svg","read_file":"../escape.svg","*":"flame",
              "file_read":"icons/read.svg","file_read:action=list":"icons/folder.svg"}}"#,
    )
    .unwrap();
    tiangong_plugin_runtime::registry::preload_installed_plugins(root.path());

    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "bridge-test-session",
    );
    let names = tool_names(&bridge);
    assert!(
        names.contains(&"icon-rich__speak".to_string()),
        "声明图标的插件应正常装载：{names:?}"
    );

    let table = tiangong_plugin_runtime::registry::list_tool_icons();
    assert_eq!(table["speak"].icon, "icons/speak.svg");
    assert_eq!(table["icon-rich__speak"].icon, "icons/speak.svg");
    assert_eq!(table["speak"].plugin_id.as_deref(), Some("icon-rich"));
    assert_eq!(table["other_tool"].icon, "flame", "插件默认图标");
    assert_eq!(
        table["icon-rich__read_file"].icon, "flame",
        "不合法条目被忽略，落到插件默认图标"
    );
    assert!(
        !table.contains_key("icon-plain__run_shell"),
        "未声明即不在表中，前端用默认图标"
    );
    assert_eq!(
        table["icon-rich__run_shell"].icon, "flame",
        "同名工具各自按插件解析"
    );

    let file_read = &table["icon-rich__file_read"];
    assert_eq!(file_read.icon, "icons/read.svg", "通用图标");
    assert_eq!(file_read.variants["action"]["list"], "icons/folder.svg");
    assert_eq!(
        file_read.icon_for_args(&serde_json::json!({"action": "list"})),
        "icons/folder.svg",
        "特指图标"
    );
    assert!(
        !table.contains_key("file_read:action=list"),
        "特指键不单独成为工具"
    );
    assert!(
        tiangong_plugin_runtime::registry::read_plugin_tool_icon("icon-rich", "icons/folder.svg")
            .is_ok(),
        "特指声明的资源图标可读取"
    );
    let (bytes, mime) =
        tiangong_plugin_runtime::registry::read_plugin_tool_icon("icon-rich", "icons/speak.svg")
            .unwrap();
    assert_eq!(mime, "image/svg+xml");
    assert!(!bytes.is_empty());
    assert!(
        tiangong_plugin_runtime::registry::read_plugin_tool_icon("icon-rich", "plugin.json")
            .is_err(),
        "未声明的文件不可读取"
    );
    assert!(
        tiangong_plugin_runtime::registry::read_plugin_tool_icon("icon-rich", "../escape.svg")
            .is_err()
    );

    for id in ["icon-plain", "icon-rich"] {
        tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), id, false).unwrap();
    }
}

#[test]
fn 工具视图_贡献的工具键与模型可见的对外名一致() {
    let _guard = REGISTRY_LOCK.lock().unwrap();
    ensure_config();
    let root = tempfile::TempDir::new().unwrap();
    let dir = root.path().join("plugins").join("view-fs");
    std::fs::create_dir_all(dir.join("app")).unwrap();
    std::fs::write(dir.join("app/tool-view.html"), "<div></div>").unwrap();
    std::fs::write(
        dir.join("plugin.json"),
        r#"{"schema_version":2,"id":"view-fs","version":"0.1.0","entrypoints":["desktop"],"permissions":["tool.provide"],"capabilities":{"tools":true},
            "tools":[
              {"name":"file_read","description":"测试","input_schema":{"type":"object"}},
              {"name":"file_write","description":"测试","input_schema":{"type":"object"}}
            ],
            "ui":{"sandbox":"shadow","contributions":[{"slot":"session.message-item","id":"tool-view","entry":"app/tool-view.html",
              "context":["session","message"],"render":"replace","tools":["file_read","file_write:action=replace"],
              "titles":{"file_read":"读取文件","file_read:action=list":"列出目录"}}]}}"#,
    )
    .unwrap();
    tiangong_plugin_runtime::registry::preload_installed_plugins(root.path());
    let bridge = RuntimeCorePlugin::new(
        RuntimeKind::Desktop,
        root.path().to_path_buf(),
        "tool-view-session",
    );
    let names = tool_names(&bridge);
    assert!(
        names.contains(&"view-fs__file_read".to_string()),
        "{names:?}"
    );

    let view = tiangong_plugin_runtime::registry::list_slot_contributions("session.message-item")
        .into_iter()
        .find(|item| item.plugin_id == "view-fs")
        .expect("工具视图贡献");
    assert_eq!(
        view.tools,
        vec!["view-fs__file_read", "view-fs__file_write:action=replace"],
        "贡献的工具键须换成带插件前缀的对外名，与模型调用名一致"
    );
    assert_eq!(
        view.titles["view-fs__file_read"], "读取文件",
        "标题键同样换成对外名"
    );
    assert_eq!(view.titles["view-fs__file_read:action=list"], "列出目录");
    for key in &view.tools {
        let tool = key.split(':').next().unwrap();
        assert!(
            names.iter().any(|name| name == tool),
            "{key} 未对应任何对外工具：{names:?}"
        );
    }
    tiangong_plugin_runtime::registry::uninstall_plugin(root.path(), "view-fs", false).unwrap();
}
