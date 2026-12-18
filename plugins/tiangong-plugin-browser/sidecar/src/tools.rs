use std::time::Duration;

use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

use super::Service;
use crate::protocol::InstanceKey;

pub(super) const NAMES: &[&str] = &[
    "browser_open",
    "browser_navigate",
    "browser_close",
    "browser_eval",
    "web_fetch",
    "web_page_text",
    "web_query_dom",
    "web_click",
    "web_form_extract",
    "web_form_fill",
    "web_locate_element",
];

pub(super) async fn execute(service: &Service, name: &str, args: Value) -> Result<Value> {
    let context = tiangong_plugin_sidecar::invocation_context().context("缺少宿主会话上下文")?;
    execute_in_session(service, name, args, &context.session_id, false).await
}

// The preview substitutes only App lifecycle callbacks; browser operations are shared.
pub(super) async fn execute_in_session(
    service: &Service,
    name: &str,
    args: Value,
    session: &str,
    preview: bool,
) -> Result<Value> {
    if name == "browser_close" {
        let id = args["tab_id"].as_str();
        let payload = if let Some(id) = id {
            json!({"session_id":session,"instance_id":id})
        } else {
            json!({"session_id":session,"all":true})
        };
        if preview {
            service
                .call(
                    if id.is_some() {
                        "instanceClosed"
                    } else {
                        "closeSession"
                    },
                    payload,
                )
                .await?;
        } else {
            notify_host("app.close", payload).await;
        }
        return Ok(outcome("已请求关闭浏览器标签"));
    }

    let open =
        name == "browser_open" || (name == "web_fetch" && args["open"].as_bool() == Some(true));
    let navigation = matches!(name, "browser_open" | "browser_navigate" | "web_fetch");
    let active = service
        .call("activeInstance", json!({"session_id":session}))
        .await?;
    let existing = if name == "browser_open" || name == "web_fetch" {
        None
    } else {
        active["instance_id"].as_str()
    };
    let created = existing.is_none();
    let id = if let Some(id) = existing {
        id.to_string()
    } else if navigation {
        scru128::new().to_string()
    } else {
        bail!("当前会话没有浏览器标签");
    };
    InstanceKey {
        session_id: session.to_owned(),
        instance_id: id.clone(),
    }
    .check()?;
    let mut scope = json!({"session_id":session,"instance_id":id});
    if navigation {
        scope["url"] = json!(
            crate::protocol::normalize_url(args["url"].as_str().context("缺少网址")?)?.as_str()
        );
        scope["background"] = json!(name == "web_fetch" && !open);
        if created && !preview {
            // Reserve the host tab before allocating its resource, so reconciliation cannot
            // see a new orphan. Background fetch does not steal focus.
            let mut payload = json!({"session_id":session,"instance_id":id});
            if !open && name == "web_fetch" {
                payload["mode"] = json!("background");
            }
            notify_host("app.open", payload).await;
        }
        if preview {
            scope["show"] = json!(open || (created && name == "browser_navigate"));
        }
        let navigated = service.call("navigateTab", scope.clone()).await?;
        if name != "web_fetch" {
            return Ok(outcome(&format!(
                "浏览器标签 {id} 已开始导航至 {}",
                navigated["url"].as_str().unwrap_or_default()
            )));
        }
        let revision = navigated["navigation"].as_u64().context("缺少导航编号")?;
        let ready = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                let tab = service.call("tabStatus", scope.clone()).await?;
                ensure!(
                    tab["navigation"].as_u64() == Some(revision),
                    "网页已被其他导航替换"
                );
                if tab["loaded"].as_bool() == Some(true) {
                    return Ok::<_, anyhow::Error>(());
                }
                tokio::time::sleep(Duration::from_millis(120)).await;
            }
        })
        .await
        .context("网页在 30 秒内未加载完成")?;
        ready?;
        scope["navigation"] = json!(revision);
    }
    scope["js"] = json!(script(name, &args)?);
    let value = service.call("evaluatePage", scope).await?;
    page_outcome(name, &id, value)
}

fn page_outcome(name: &str, id: &str, value: Value) -> Result<Value> {
    let (summary, ok) = match name {
        "web_fetch" => (
            value["text"].as_str().context("网页未返回正文")?.to_owned(),
            true,
        ),
        "browser_eval" => (
            value
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| value.to_string()),
            true,
        ),
        _ => {
            ensure!(value.is_object(), "网页工具未返回有效结果");
            (
                json!({"tab_id": id, "result": value}).to_string(),
                value["ok"] != false,
            )
        }
    };
    Ok(
        json!({"ok":ok,"summary":summary.chars().take(200_000).collect::<String>(),"exit_code":if ok {0} else {1}}),
    )
}

fn outcome(summary: &str) -> Value {
    json!({"ok":true,"summary":summary,"exit_code":0})
}

async fn notify_host(method: &str, payload: Value) {
    tiangong_plugin_sidecar::emit_progress(
        json!({"host_action":{"method":method,"payload":payload}}).to_string(),
    )
    .await;
}

fn script(name: &str, args: &Value) -> Result<String> {
    let string = |name: &str| {
        args[name]
            .as_str()
            .with_context(|| format!("缺少参数 {name}"))
    };
    let number = |name: &str, default: u64, min: u64, max: u64| {
        args[name].as_u64().unwrap_or(default).clamp(min, max)
    };
    let calls = match name {
        "browser_eval" => return Ok(string("js")?.to_owned()),
        "web_fetch" => format!("getFullText({})", number("max_chars", 12_000, 1, 200_000)),
        "web_page_text" => format!(
            "pageText({},{},{})",
            number("offset", 0, 0, 1_000_000_000),
            number("max_chars", 8000, 1, 20_000),
            json!(args["keyword"].as_str().unwrap_or(""))
        ),
        "web_query_dom" => format!(
            "queryDom({},{})",
            json!(string("selector")?),
            number("max_results", 20, 1, 100)
        ),
        "web_click" => format!("clickElement({})", json!(string("selector")?)),
        "web_form_extract" => "extractForms()".into(),
        "web_form_fill" => {
            // The public bridge strategy is the DOM/event path named paste in the page helper.
            let strategy = match args["strategy"].as_str().unwrap_or("auto") {
                "bridge" => "paste",
                other => other,
            };
            format!(
                "fillToolField({},{},{})",
                json!(string("selector")?),
                json!(string("value")?),
                json!(strategy),
            )
        }
        "web_locate_element" => format!("locateElementInfo({})", json!(string("query")?)),
        _ => bail!("未知浏览器工具 {name}"),
    };
    Ok(format!("window.__tiangong_bridge.{calls}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn manifest_and_sidecar_declare_exactly_the_same_tools() {
        let manifest: Value = serde_json::from_str(include_str!("../../plugin.json")).unwrap();
        let mut declared: Vec<_> = manifest["tools"]
            .as_array()
            .unwrap()
            .iter()
            .map(|tool| tool["name"].as_str().unwrap())
            .collect();
        let mut dispatched = NAMES.to_vec();
        declared.sort_unstable();
        dispatched.sort_unstable();
        assert_eq!(declared, dispatched);
        assert!(dispatched.windows(2).all(|pair| pair[0] != pair[1]));
    }

    #[test]
    fn locator_passes_a_string_to_the_serializable_bridge_method() {
        assert_eq!(
            script("web_locate_element", &json!({"query":"#demo-action"})).unwrap(),
            r##"window.__tiangong_bridge.locateElementInfo("#demo-action")"##,
        );
    }

    #[test]
    fn fill_strategies_match_the_page_bridge() {
        for (strategy, expected) in [
            (None, "auto"),
            (Some("native"), "native"),
            (Some("bridge"), "paste"),
        ] {
            let args = json!({"selector":"#demo-name", "value":"tool suite", "strategy":strategy});
            assert_eq!(
                script("web_form_fill", &args).unwrap(),
                format!(
                    r##"window.__tiangong_bridge.fillToolField("#demo-name","tool suite","{expected}")"##
                ),
            );
        }
    }

    #[test]
    fn page_failure_preserves_candidates_and_eval_preserves_arbitrary_objects() {
        let data = json!({"ok":false,"ambiguous":true,"error":"multiple","candidates":[{"selector":"#first"}]});
        let result = page_outcome("web_locate_element", "tab-1", data.clone()).unwrap();
        assert_eq!(result["ok"], false);
        assert_eq!(result["exit_code"], 1);
        let summary: Value = serde_json::from_str(result["summary"].as_str().unwrap()).unwrap();
        assert_eq!(summary, json!({"tab_id":"tab-1","result":data}));
        let result = page_outcome("browser_eval", "tab-1", data.clone()).unwrap();
        assert_eq!(result["ok"], true);
        assert_eq!(result["summary"], data.to_string());
        assert!(page_outcome("web_fetch", "tab-1", json!({})).is_err());
        assert!(page_outcome("web_query_dom", "tab-1", json!("")).is_err());
    }

    #[test]
    fn selector_is_serialized_as_data() {
        assert_eq!(
            script("web_click", &json!({"selector":"a\"); throw 1; //"})).unwrap(),
            r#"window.__tiangong_bridge.clickElement("a\"); throw 1; //")"#
        );
    }
}
