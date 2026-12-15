//! 自制插件判据、对话内清单与能力指纹。
//!
//! local 发布者的能力经固定工具 + 清单提供（见 core_bridge 动态通道），
//! 不进 tools 声明与 system prompt；指纹只计入进入模型请求前缀的插件。

use super::*;

pub fn is_local_plugin(plugin_id: &str) -> bool {
    loaded_plugins()
        .lock()
        .ok()
        .and_then(|plugins| {
            plugins.get(plugin_id).map(|loaded| {
                loaded
                    .signed_release
                    .as_ref()
                    .is_some_and(|release| release.publisher == crate::trust::LOCAL_PUBLISHER)
            })
        })
        .unwrap_or(false)
}

/// 本机自制插件的对话内能力清单（JSON）的静态基线。
///
/// 纯 manifest 级信息（不实例化 WASM）：每个自制插件的版本、工具签名与
/// 静态 prompt。RuntimeCorePlugin 注入前会通过存活适配器补充动态 prompt。
/// 该清单经注入通道追加到会话历史（append-only，cache 前缀不受影响），
/// 模型据此填写 `call_local_plugin` 的 plugin_name / function_name。
pub fn local_plugin_inventory() -> serde_json::Value {
    let Ok(plugins) = loaded_plugins().lock() else {
        return serde_json::json!({ "plugins": [], "note": LIST_NOTE });
    };
    let mut entries: Vec<serde_json::Value> = plugins
        .iter()
        .filter(|(_, loaded)| {
            loaded.enabled
                && loaded
                    .signed_release
                    .as_ref()
                    .is_some_and(|release| release.publisher == crate::trust::LOCAL_PUBLISHER)
        })
        .map(|(id, loaded)| {
            let functions: Vec<serde_json::Value> = loaded
                .manifest
                .tools
                .as_deref()
                .unwrap_or_default()
                .iter()
                .map(|tool| {
                    serde_json::json!({
                        "name": tool.name,
                        "description": tool.description,
                        "args_schema": tool.input_schema,
                    })
                })
                .collect();
            let mut entry = serde_json::json!({
                "name": id,
                "version": loaded.manifest.version,
                "functions": functions,
            });
            // prompt 段落同样经清单注入对话（local 插件的段落不进 system
            // prompt，见 core_bridge 的分流），保持两头一致：装载时组装的
            // 快照（文本 / 文件 / sidecar 统一形态）即为注入内容。
            if let Some(sections) = loaded
                .prompt_sections
                .as_ref()
                .filter(|sections| !sections.is_empty())
            {
                entry["prompt"] = serde_json::json!(sections);
            }
            entry
        })
        .collect();
    entries.sort_by(|left, right| {
        left["name"]
            .as_str()
            .unwrap_or_default()
            .cmp(right["name"].as_str().unwrap_or_default())
    });
    serde_json::json!({ "plugins": entries, "note": LIST_NOTE })
}

/// 清单提示语：强调时效性（防翻旧清单）并指明权威查询通道——注入清单
/// 是尽力而为的加速缓存，压缩后可能不再出现在模型可见历史里。
const LIST_NOTE: &str =
    "本条为截至当前的清单，早前清单作废；如需确认可用 list_local_plugins 重新查询";

/// 判断插件是否向模型供应 tools 或 prompt（进入模型请求前缀）。
///
/// 不供应静态 tools、不供应动态 sidecar tools（`sidecar` + `capabilities.tools`、
/// 已验证 `tool:*` 或非空 `dynamic_tool_specs`）、也不供应 prompt 段落的插件
/// （如截屏输入、工作区文件浏览器等纯 UI / 辅助型插件）不会进入 Core，
/// 更新/启停/装卸均不得触发自动压缩会话。
fn supplies_model_prefix(loaded: &LoadedPlugin) -> bool {
    let has_static_tools = loaded
        .manifest
        .tools
        .as_ref()
        .is_some_and(|tools| !tools.is_empty());
    let has_dynamic_tools = (loaded.manifest.sidecar.is_some()
        && loaded
            .manifest
            .capabilities
            .as_ref()
            .is_some_and(|capabilities| capabilities.tools))
        || loaded
            .verified_sidecar
            .as_deref()
            .is_some_and(|capabilities| capabilities.iter().any(|c| c == "tool:*"))
        || loaded
            .dynamic_tool_specs
            .as_ref()
            .is_some_and(|specs| !specs.is_empty());
    let has_prompt = loaded
        .manifest
        .prompt
        .as_ref()
        .is_some_and(|prompts| !prompts.is_empty())
        || loaded
            .prompt_sections
            .as_ref()
            .is_some_and(|sections| !sections.is_empty());
    has_static_tools || has_dynamic_tools || has_prompt
}

/// 当前会**进入模型请求前缀**的插件集合能力指纹（id@version 的稳定摘要）。
///
/// 插件的装卸、升级、启停全部经本注册表，因此「插件是否发生变化」由
/// runtime 自己回答最准确——调用方无需了解启用判定、版本字段回落顺序
/// 或摘要算法，只比较两次取值是否相同即可。
///
/// 指纹只计入**实际向模型供应 tools 或 prompt** 的启用插件（见
/// [`supplies_model_prefix`]）：
///
/// - **本机自制插件（local 发布者）不计入**：其工具与 prompt 经固定工具
///   `call_local_plugin` + 对话内清单提供（见 `local_plugin_inventory`），
///   装卸迭代不改变 tools 声明与 system prompt 段落，不该触发上下文交接；
/// - **tools 与 prompt 供应均为空的插件不计入**：即使插件自带 sidecar
///   （如截屏输入、工作区文件浏览器），只要既不声明静态/动态工具也不声明
///   prompt 段落，就不进入 Core、对模型请求前缀零影响，更新/启停/装卸均
///   不改变指纹、不触发自动压缩会话。
///
/// 键排序去重后参与摘要——加载顺序与运行期抖动（如 sidecar 临时掉线）
/// 不构成能力变化；反之供应 tools/prompt 的插件升级即使工具名不变也会改变
/// 指纹，因为历史里按旧版本产生的调用与新版本行为可能已不一致。
///
/// 凭据与运行参数不参与：前者绝不落盘，后者不属于插件能力。
pub fn enabled_plugin_fingerprint() -> String {
    let Ok(plugins) = loaded_plugins().lock() else {
        // 锁中毒时返回空集合指纹：调用方据此判定为「与任何已定档值不同」，
        // 宁可多做一次处理也不要漏掉真实变化。
        return fingerprint_of(&[]);
    };
    let keys: Vec<String> = plugins
        .iter()
        .filter(|(_, loaded)| {
            loaded.enabled
                && !loaded
                    .signed_release
                    .as_ref()
                    .is_some_and(|release| release.publisher == crate::trust::LOCAL_PUBLISHER)
                && supplies_model_prefix(loaded)
        })
        .map(|(id, loaded)| {
            let version = loaded.manifest.version.clone();
            // 动态 prompt 段落内容计入键：装载时组装、通知重取更新——内容
            // 变化即能力变化，触发上下文交接（与版本升级同链路）。
            let prompt_digest = loaded
                .prompt_sections
                .as_ref()
                .map(|sections| prompt_sections_digest(sections));
            match (version.is_empty(), prompt_digest) {
                (true, None) => id.clone(),
                (true, Some(digest)) => format!("{id}#{digest}"),
                (false, None) => format!("{id}@{version}"),
                (false, Some(digest)) => format!("{id}@{version}#{digest}"),
            }
        })
        .collect();
    fingerprint_of(&keys)
}

/// prompt 段落集合的内容摘要（32 bit 截断）：**保持顺序与重复**——
/// 段落列表是有序声明，复用键集合的 sort+dedup 会把顺序变化与重复
/// 段落漏判为未变化。长度前缀避免相邻段落的拼接歧义。
fn prompt_sections_digest(sections: &[String]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    for section in sections {
        hasher.update((section.len() as u64).to_le_bytes());
        hasher.update(section.as_bytes());
    }
    let mut digest: String = hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    digest.truncate(8);
    digest
}

/// 插件键集合的稳定摘要：排序去重后以分隔符拼接求 SHA-256。
pub(super) fn fingerprint_of(plugin_keys: &[String]) -> String {
    use sha2::{Digest, Sha256};
    let mut keys = plugin_keys.to_vec();
    keys.sort();
    keys.dedup();
    let mut hasher = Sha256::new();
    for key in keys {
        hasher.update(key.as_bytes());
        // 分隔符不可省略：否则 ["ab","c"] 与 ["a","bc"] 会拼成同一串。
        hasher.update(b"\x1f");
    }
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}
