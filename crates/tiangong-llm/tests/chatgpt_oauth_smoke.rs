//! ChatGPT 官方 OAuth（SIWC）直连 HTTP SSE 通路的手动冒烟（默认 `#[ignore]`，不参与常规测试）。
//!
//! ```bash
//! TIANGONG_STORAGE_ROOT=/tmp/tiangong-root \
//! cargo test -p tiangong-llm --test chatgpt_oauth_smoke -- --ignored --nocapture
//! ```
//!
//! 凭据：`$TIANGONG_STORAGE_ROOT/auth/chatgpt.json`（默认 `/tmp/tiangong-root`）。

use tiangong_llm::{ModelEndpoint, ProviderProtocol, SingleProviderClient};

fn storage_root() -> std::path::PathBuf {
    std::path::PathBuf::from(
        std::env::var("TIANGONG_STORAGE_ROOT").unwrap_or_else(|_| "/tmp/tiangong-root".to_string()),
    )
}

#[tokio::test]
#[ignore = "需要真实 ChatGPT OAuth（SIWC）登录态与联网的手动冒烟"]
async fn chatgpt_oauth_sse_stream_roundtrip() {
    let root = storage_root();
    assert!(
        root.join("auth/chatgpt.json").exists(),
        "缺少 ChatGPT OAuth 凭据：{}",
        root.join("auth/chatgpt.json").display()
    );
    // SAFETY: 单线程测试，在构造任何 provider（读取存储根）之前设置。
    unsafe { std::env::set_var("TIANGONG_STORAGE_ROOT", &root) };

    let endpoint = ModelEndpoint {
        base_url: tiangong_llm::providers::chatgpt::CHATGPT_BASE_URL.to_string(),
        model: "gpt-5.4".to_string(),
        protocol: ProviderProtocol::ChatGptOAuth,
        timeout_ms: 120_000,
        ..Default::default()
    };
    let models = SingleProviderClient::list_model_infos_async(&endpoint)
        .await
        .expect("应成功获取 ChatGPT 模型列表");
    println!("models count: {}", models.len());
    assert!(!models.is_empty(), "模型列表不应为空");

    let client = SingleProviderClient::new(ModelEndpoint {
        model: models[0].id.clone(),
        ..endpoint
    });
    let reply = client
        .with_options(tiangong_llm::Options {
            max_output_tokens: 200,
            reasoning_effort: tiangong_llm::ReasoningEffort::None,
            ..Default::default()
        })
        .stream(vec![
            tiangong_types::Message::new(tiangong_types::MessageRole::System, "简短回答"),
            tiangong_types::Message::new(tiangong_types::MessageRole::User, "只回复两个字：你好"),
        ])
        .unwrap()
        .collect_text()
        .await
        .expect("SIWC HTTP SSE 通路应返回内容");
    println!("reply: {reply:?}");
    assert!(!reply.trim().is_empty(), "SIWC HTTP SSE 通路返回空内容");
}
