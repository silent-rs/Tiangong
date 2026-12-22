//! 对明确的具名项目进度请求先取证，不依赖模型能否从旧的失败历史中恢复工具调用。
use serde_json::{Value, json};
use tiangong_plugin_sidecar::host_tools;

// 仅识别短、单行且明确要求继续/查看项目进度的消息，不把附件或路径当作检索词。
pub fn query(text: &str) -> Option<&str> {
    if text.len() > 512
        || text.contains(['\n', '\r', '/', '\\'])
        || [
            "不要",
            "不用",
            "别查",
            "无需",
            "不查",
            "不需要",
            "不要读",
            "【资料：",
        ]
        .iter()
        .any(|s| text.contains(s))
    {
        return None;
    }
    let (prefix, _) = text.split_once("项目")?;
    let prefix = prefix
        .trim_end()
        .trim_end_matches("这个")
        .trim_end_matches('的')
        .trim_end();
    let (_, name) = [
        "继续开发",
        "继续做",
        "继续",
        "查看",
        "查一下",
        "查询",
        "看看",
        "检查",
        "推进",
        "接着做",
    ]
    .into_iter()
    .filter_map(|verb| prefix.rsplit_once(verb))
    .min_by_key(|(before, _)| before.len())?;
    let name = name
        .trim()
        .trim_matches(['“', '”', '「', '」', '《', '》', '`', '"', '\''])
        .trim();
    if name.is_empty()
        || name.len() > 128
        || matches!(
            name,
            "这个" | "该" | "上个" | "之前" | "上次" | "当前" | "一下" | "我的"
        )
        || !name.chars().any(char::is_alphanumeric)
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, ' ' | '-' | '_' | '.'))
    {
        return None;
    }
    Some(name)
}

pub enum Lookup {
    Evidence { path: String, text: String },
    Missing(&'static str),
    Stopped(&'static str),
}
fn normalized(name: &str) -> String {
    name.chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}
fn priority(path: &str) -> usize {
    let stem = path
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .split('.')
        .next()
        .unwrap_or_default()
        .to_lowercase();
    match stem.as_str() {
        "progress" | "进度" => 0,
        "status" => 1,
        "todo" => 2,
        "plan" | "计划" => 3,
        "roadmap" => 4,
        "readme" => 5,
        _ => 6,
    }
}
async fn session_lookup(name: &str) -> Lookup {
    let Ok(found) = host_tools::invoke("session_search", json!({"query":name})).await else {
        return Lookup::Stopped(
            "会话检索未获授权或不可用，已停止。可在右上角「项目资料」手动选择。",
        );
    };
    let Some([hit]) = found.as_array().map(Vec::as_slice) else {
        return Lookup::Missing(
            "授权工作区中未找到项目，历史会话也无法唯一定位。请选择项目目录或进度文件。",
        );
    };
    let (Some(id), Some(title)) = (hit["session"].as_str(), hit["title"].as_str()) else {
        return Lookup::Stopped("会话引用无效，未读取正文。");
    };
    let Ok(history) = host_tools::invoke("session_history", json!({"session":id})).await else {
        return Lookup::Stopped(
            "会话读取未获授权或不可用，已停止。可在右上角「项目资料」手动选择。",
        );
    };
    if !history.as_array().is_some_and(|rows| !rows.is_empty()) {
        return Lookup::Missing("匹配的会话中没有可用的项目记录，请选择进度文件。");
    }
    Lookup::Evidence {
        path: format!("历史会话：{title}（非当前文件）"),
        text: history.to_string(),
    }
}

pub async fn lookup(name: String, allow_history: bool) -> Lookup {
    let Ok(rows) = host_tools::invoke("workspace_search", json!({"query":name})).await else {
        return Lookup::Stopped(
            "项目搜索未获授权或服务不可用，未继续读取。可在右上角「项目资料」手动选择。",
        );
    };
    let Some(rows) = rows.as_array() else {
        return Lookup::Stopped("宿主没有返回有效的项目列表。");
    };
    if rows.is_empty() {
        if allow_history {
            return session_lookup(&name).await;
        }
        return Lookup::Missing(
            "默认和已确认工作区中没有找到该项目。请选择项目目录或进度文件，检查草稿后发送。",
        );
    }
    let key = normalized(&name);
    let mut exact = rows
        .iter()
        .filter(|v| v["project"].as_str().is_some_and(|p| normalized(p) == key));
    let (Some(hit), None) = (exact.next(), exact.next()) else {
        return Lookup::Missing("无法唯一确定目标项目。请选择要继续的项目目录或进度文件。");
    };
    let Some(path) = hit["documents"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .min_by_key(|s| priority(s))
    else {
        return Lookup::Missing("找到了项目，但没有可读取的进度文档。请手动选择存档或说明文件。");
    };
    let Ok(doc) = host_tools::invoke(
        "workspace_read",
        json!({"workspace":hit["workspace"],"path":path}),
    )
    .await
    else {
        return Lookup::Stopped(
            "文档读取未获授权或文件不可用，已停止查询。可在右上角「项目资料」手动选择。",
        );
    };
    match doc["text"]
        .as_str()
        .filter(|s| !s.trim().is_empty() && s.len() <= 32768)
    {
        Some(text) if doc["path"] == path => Lookup::Evidence {
            path: path.to_string(),
            text: text.into(),
        },
        _ => Lookup::Missing("没有取得有效的进度正文，请手动选择文件。"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn explicit_named_requests_only() {
        for (text, name) in [
            (
                "我想继续 gaming life 这个项目，帮我看看接下来应该进行什么阶段了？",
                "gaming life",
            ),
            ("请继续开发「星河」项目", "星河"),
            ("查看 demo-kit 的项目进度", "demo-kit"),
        ] {
            assert_eq!(query(text), Some(name));
        }
        for text in [
            "继续",
            "继续这个项目",
            "不要查看 demo 项目",
            "继续 /tmp/demo 项目",
            "继续 demo 项目\n【资料：TODO.md】",
            "项目是什么意思？",
        ] {
            assert_eq!(query(text), None);
        }
    }
}
