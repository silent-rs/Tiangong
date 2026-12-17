//! Volcengine sidecar 业务服务（Agent Plan）。
//!
//! 读取插件自有配置 → 组织火山方舟请求（见 [`crate::ark`]）或豆包语音请求
//!（见 [`crate::speech`]）→ 归档 / 落盘 → 返回结果。本机录音与播放见 [`crate::audio`]。
//! 模型名由用户在设置页手动填写（候选见套餐概览），插件不查询模型列表。

use anyhow::{Context, Result, bail};
use base64::Engine;
use serde_json::Value;
use tiangong_plugin_sidecar::protocol::{
    ErrorCode, HANDSHAKE_OPERATION, HandshakeResponse, PROTOCOL_VERSION, Request, Response,
    ServiceStatus,
};
use tiangong_plugin_volcengine_protocol::{
    ASR_PARTIAL_CHANNEL, Ack, Empty, GENERATE_IMAGE_OPERATION, GENERATE_VIDEO_OPERATION,
    GET_CONFIG_OPERATION, GeneratedImage, ImageRequest, ImageResponse, LIST_VOICES_OPERATION,
    ListVoicesResponse, MENTION_CANDIDATES_OPERATION, PLAN_ARK_BASE_URL, PLAN_SPEECH_BASE_URL,
    PLAY_OPERATION, PLAY_STATUS_OPERATION, PLUGIN_ID, PLUGIN_VERSION, PlayRequest,
    PlayStatusResponse, RECORD_CANCEL_OPERATION, RECORD_START_OPERATION, RECORD_STOP_OPERATION,
    REPLY_FINAL_CHANNEL, RecordControlRequest, RecordStartRequest, SET_CONFIG_OPERATION,
    STOP_OPERATION, SYNTHESIZE_OPERATION, SynthesizeRequest, SynthesizeResponse,
    TOOL_SPEECH_TO_TEXT, TOOL_TEXT_TO_SPEECH, TRANSCRIBE_OPERATION, TURN_FINISHED_OPERATION,
    TranscribeRequest, TranscribeResponse, TurnFinishedRequest, VOLCENGINE_PROTOCOL_VERSION,
    VideoRequest, VideoResponse, VideoStatus, VoiceInfo, VolcengineConfig, VolcengineConfigView,
};

use crate::ark::{self, Endpoint, VideoOptions};
use crate::speech::{self, SpeechEndpoint, TtsOptions};
use crate::{audio, config};
use tiangong_plugin_volcengine_protocol::{
    LIFECYCLE_TURN_FINISHED_OPERATION, SPEAK_OPERATION, SpeakRequest, SpeakResponse,
};

pub struct VolcengineService;

#[async_trait::async_trait]
impl tiangong_plugin_sidecar::SidecarService for VolcengineService {
    async fn dispatch(&self, request: Request) -> Response {
        let request_id = request.request_id.clone();
        if request.protocol_version != PROTOCOL_VERSION {
            return Response::error(
                &request_id,
                ErrorCode::ProtocolMismatch,
                format!(
                    "Volcengine 协议版本不匹配: expected={PROTOCOL_VERSION}, actual={}",
                    request.protocol_version
                ),
                false,
            );
        }
        match dispatch_operation(&request.operation, request.payload).await {
            Ok(payload) => Response::success(&request_id, payload),
            Err(error) => Response::error(
                &request_id,
                ErrorCode::ServiceError,
                format!("{error:#}"),
                false,
            ),
        }
    }
}

async fn dispatch_operation(operation: &str, payload: Value) -> Result<Value> {
    match operation {
        HANDSHAKE_OPERATION => serde_json::to_value(HandshakeResponse {
            plugin_id: PLUGIN_ID.to_string(),
            plugin_version: PLUGIN_VERSION.to_string(),
            sidecar_version: env!("CARGO_PKG_VERSION").to_string(),
            protocol_version: PROTOCOL_VERSION.to_string(),
            business_protocol: VOLCENGINE_PROTOCOL_VERSION,
            capabilities: vec![
                "image_generation".to_string(),
                "video_generation".to_string(),
                "text_to_speech".to_string(),
                "speech_to_text".to_string(),
                format!(
                    "tool:{}",
                    tiangong_plugin_volcengine_protocol::TOOL_GENERATE_IMAGE
                ),
                format!(
                    "tool:{}",
                    tiangong_plugin_volcengine_protocol::TOOL_GENERATE_VIDEO
                ),
                format!(
                    "tool:{}",
                    tiangong_plugin_volcengine_protocol::TOOL_TEXT_TO_SPEECH
                ),
                format!(
                    "tool:{}",
                    tiangong_plugin_volcengine_protocol::TOOL_SPEECH_TO_TEXT
                ),
            ],
            instance_id: format!("volcengine-sidecar-{}", std::process::id()),
            status: ServiceStatus::Ready,
        })
        .context("序列化握手响应失败"),

        // 宿主清单直连（v2 无 wasm 桥接）：操作名与工具名相同，返回
        // ToolOutcome 形状；结果文案沿用原 WASM 桥接。
        GENERATE_IMAGE_OPERATION => {
            let request: ImageRequest =
                serde_json::from_value(payload).context("解析 generate_image 请求失败")?;
            let response = generate_image(request).await?;
            let markdown = response
                .images
                .iter()
                .enumerate()
                .map(|(index, image)| format!("![图片 {}]({})", index + 1, image.reference))
                .collect::<Vec<_>>()
                .join("\n");
            Ok(serde_json::json!({
                "ok": true,
                "summary": format!("图片生成成功（模型：{}）", response.model),
                "stdout": markdown,
                "stderr": "",
                "exit_code": 0,
            }))
        }
        GENERATE_VIDEO_OPERATION => {
            let request: VideoRequest =
                serde_json::from_value(payload).context("解析 generate_video 请求失败")?;
            let response = generate_video(request).await?;
            let model = &response.model;
            let task_id = &response.task_id;
            Ok(match response.status {
                VideoStatus::Succeeded {
                    video_url,
                    duration,
                } => {
                    let duration_line = duration
                        .map(|seconds| format!("\nDuration: {seconds:.1}s"))
                        .unwrap_or_default();
                    serde_json::json!({
                        "ok": true,
                        "summary": format!("视频生成成功（模型：{model}）"),
                        "stdout": format!("Video URL: {video_url}{duration_line}"),
                        "stderr": "",
                        "exit_code": 0,
                    })
                }
                VideoStatus::Running { status } => serde_json::json!({
                    "ok": true,
                    "summary": format!("视频生成任务仍在处理（模型：{model}）"),
                    "stdout": format!("Task ID: {task_id}\nStatus: {status}"),
                    "stderr": "",
                    "exit_code": 0,
                }),
                VideoStatus::Failed { error } => serde_json::json!({
                    "ok": false,
                    "summary": format!("视频生成失败：{error}"),
                    "stdout": format!("Task ID: {task_id}"),
                    "stderr": error,
                    "exit_code": 1,
                }),
            })
        }

        GET_CONFIG_OPERATION => {
            let _: Empty = serde_json::from_value(payload).unwrap_or_default();
            let loaded = config::load()?;
            serde_json::to_value(VolcengineConfigView::from(&loaded)).context("序列化配置失败")
        }

        SET_CONFIG_OPERATION => {
            let submitted: VolcengineConfig =
                serde_json::from_value(payload).context("解析配置失败")?;
            let existing = config::load()?;
            let merged = merge_preserved_secret(submitted, &existing);
            let normalized = normalize_config(merged);
            if normalized.api_key.is_empty() {
                bail!("请填写 Agent Plan API Key");
            }
            config::save(&normalized)?;
            serde_json::to_value(Ack {}).context("序列化响应失败")
        }

        SYNTHESIZE_OPERATION => {
            let request: SynthesizeRequest =
                serde_json::from_value(payload).context("解析 synthesize 请求失败")?;
            serde_json::to_value(synthesize(request).await?).context("序列化 synthesize 响应失败")
        }

        LIST_VOICES_OPERATION => {
            let _: Empty = serde_json::from_value(payload).unwrap_or_default();
            serde_json::to_value(list_voices()?).context("序列化 list_voices 响应失败")
        }

        SPEAK_OPERATION => {
            let request: SpeakRequest =
                serde_json::from_value(payload).context("解析 speak 请求失败")?;
            serde_json::to_value(speak(request).await?).context("序列化 speak 响应失败")
        }

        PLAY_OPERATION => {
            let request: PlayRequest =
                serde_json::from_value(payload).context("解析 play 请求失败")?;
            serde_json::to_value(audio::play(request)?).context("序列化 play 响应失败")
        }

        PLAY_STATUS_OPERATION => {
            let _: Empty = serde_json::from_value(payload).unwrap_or_default();
            serde_json::to_value(PlayStatusResponse {
                playing: audio::play_running(),
                error: audio::take_playback_error(),
            })
            .context("序列化 play_status 响应失败")
        }

        STOP_OPERATION => {
            let _: Empty = serde_json::from_value(payload).unwrap_or_default();
            audio::stop_playback();
            serde_json::to_value(Empty {}).context("序列化 stop 响应失败")
        }

        TRANSCRIBE_OPERATION => {
            let request: TranscribeRequest =
                serde_json::from_value(payload).context("解析 transcribe 请求失败")?;
            serde_json::to_value(transcribe(request).await?).context("序列化 transcribe 响应失败")
        }

        RECORD_START_OPERATION => {
            let request: RecordStartRequest =
                serde_json::from_value(payload).context("解析 record_start 请求失败")?;
            serde_json::to_value(record_start(request)?).context("序列化 record_start 响应失败")
        }

        RECORD_STOP_OPERATION => {
            let request: RecordControlRequest =
                serde_json::from_value(payload).context("解析 record_stop 请求失败")?;
            serde_json::to_value(record_stop(request).await?).context("序列化 record_stop 响应失败")
        }

        RECORD_CANCEL_OPERATION => {
            let request: RecordControlRequest =
                serde_json::from_value(payload).context("解析 record_cancel 请求失败")?;
            abort_live_asr(Some(&request.session_id));
            audio::record_cancel(request);
            serde_json::to_value(Empty {}).context("序列化 record_cancel 响应失败")
        }

        // 工具直连：text_to_speech / speech_to_text（UI 继续用 synthesize/transcribe）
        TOOL_TEXT_TO_SPEECH => {
            let request: SynthesizeRequest =
                serde_json::from_value(payload).context("解析 text_to_speech 请求失败")?;
            let response = synthesize(request).await?;
            let duration = response
                .duration
                .map(|seconds| format!("，时长 {seconds:.1}s"))
                .unwrap_or_default();
            Ok(serde_json::json!({
                "ok": true,
                "summary": format!("语音合成成功（{}{duration}）", response.model),
                "stdout": format!("音频文件已保存到：{}", response.file_path),
                "stderr": "",
                "exit_code": 0,
            }))
        }
        TOOL_SPEECH_TO_TEXT => {
            let request: TranscribeRequest =
                serde_json::from_value(payload).context("解析 speech_to_text 请求失败")?;
            let response = transcribe(request).await?;
            let language = response
                .language
                .as_deref()
                .map(|language| format!("，语言：{language}"))
                .unwrap_or_default();
            let duration = response
                .duration
                .map(|seconds| format!("，音频时长：{seconds:.1}s"))
                .unwrap_or_default();
            Ok(serde_json::json!({
                "ok": true,
                "summary": format!("语音识别成功（{}{language}{duration}）", response.model),
                "stdout": response.text,
                "stderr": "",
                "exit_code": 0,
            }))
        }
        // 宿主生命周期钩子转发（capabilities.lifecycle）：轮次结束提取
        // 最终答复交给自动朗读（无最终答复时静默，与原 WASM 桥接一致）。
        LIFECYCLE_TURN_FINISHED_OPERATION => {
            let session_json = payload.to_string();
            if let Some(reply) = tiangong_plugin_volcengine_protocol::final_reply(&session_json) {
                let body = serde_json::to_string(&reply).context("序列化最终答复失败")?;
                tiangong_plugin_sidecar::server::emit_notification(REPLY_FINAL_CHANNEL, body);
            }
            Ok(serde_json::json!({}))
        }
        TURN_FINISHED_OPERATION => {
            let request: TurnFinishedRequest =
                serde_json::from_value(payload).context("解析 turn_finished 请求失败")?;
            // 最终答复经通知推送给自动朗读 UI（无订阅者时静默丢弃）。
            let body = serde_json::to_string(&request).context("序列化最终答复失败")?;
            tiangong_plugin_sidecar::server::emit_notification(REPLY_FINAL_CHANNEL, body);
            serde_json::to_value(Empty {}).context("序列化 turn_finished 响应失败")
        }

        // ── @提及（内容由 sidecar 提供：entry 的 hint/mark + 候选数组）──
        // 操作名与清单 mention.candidates_op 一致（含插件前缀），缺前缀会被
        // 宿主原样发送、sidecar 拒绝。
        MENTION_CANDIDATES_OPERATION => serde_json::to_value(serde_json::json!({
            "entry": {
                "hint": "火山引擎：生成图片或视频、语音合成与语音识别",
                "mark": "火山",
            },
            "candidates": [],
        }))
        .context("序列化 mention_candidates 响应失败"),

        other => bail!("未知的 Volcengine 操作: {other}"),
    }
}

/// 保存时 `api_key` 留空则沿用磁盘中已保存的原密钥；填入非空值时覆盖。
fn merge_preserved_secret(
    mut submitted: VolcengineConfig,
    existing: &VolcengineConfig,
) -> VolcengineConfig {
    if submitted.api_key.trim().is_empty() && !existing.api_key.trim().is_empty() {
        submitted.api_key = existing.api_key.clone();
    }
    submitted
}

/// 保存前规范化：去除首尾空白，空值回落默认值，轮询上限至少 30 秒。
fn normalize_config(mut config: VolcengineConfig) -> VolcengineConfig {
    let defaults = VolcengineConfig::default();
    let or_default = |value: &str, fallback: &str| {
        let value = value.trim();
        if value.is_empty() {
            fallback.to_string()
        } else {
            value.to_string()
        }
    };
    config.api_key = config.api_key.trim().to_string();
    config.image_model = config.image_model.trim().to_string();
    config.video_model = config.video_model.trim().to_string();
    config.video_poll_timeout_secs = config.video_poll_timeout_secs.max(30);
    config.tts_model = or_default(&config.tts_model, &defaults.tts_model);
    config.tts_speaker = or_default(&config.tts_speaker, &defaults.tts_speaker);
    config.asr_model = or_default(&config.asr_model, &defaults.asr_model);
    config
}

/// 解析 Agent Plan 专属 API Key；未配置时给出指向设置页的提示。
fn plan_api_key(config: &VolcengineConfig) -> Result<String> {
    let api_key = config::resolve_api_key(&config.api_key);
    if api_key.is_empty() {
        bail!("未配置 Agent Plan API Key，请在「设置 → 火山引擎」中填写后保存");
    }
    Ok(api_key)
}

/// 读取配置并解析出端点与目标模型。
fn prepare(
    pick_model: fn(&VolcengineConfig) -> &str,
    label: &str,
) -> Result<(VolcengineConfig, Endpoint, String)> {
    let config = config::load()?;
    let api_key = plan_api_key(&config)?;
    let model = pick_model(&config).trim().to_string();
    if model.is_empty() {
        bail!("未填写{label}模型，请在「设置 → 火山引擎」中填写模型名称后保存");
    }
    let endpoint = Endpoint {
        base_url: PLAN_ARK_BASE_URL.to_string(),
        api_key,
    };
    Ok((config, endpoint, model))
}

async fn generate_image(request: ImageRequest) -> Result<ImageResponse> {
    if request.prompt.trim().is_empty() {
        bail!("prompt 不能为空");
    }
    let (config, endpoint, model) = prepare(|config| &config.image_model, "图片生成")?;
    let images = request
        .images
        .iter()
        .map(|image| image_input(image))
        .collect::<Result<Vec<_>>>()?;
    let body = ark::image_body(
        &model,
        &request.prompt,
        request.size.as_deref(),
        &images,
        config.watermark,
    );
    let raw_images = ark::generate_image(&endpoint, body).await?;

    let mut images = Vec::with_capacity(raw_images.len());
    for raw in &raw_images {
        let reference = match tiangong_media_archive::archive_image_reference(raw, None, None) {
            Ok(archived) => archived.path().to_string(),
            Err(error) => {
                let trimmed = raw.trim();
                if trimmed.starts_with("http://") || trimmed.starts_with("https://") {
                    tracing::warn!(%error, "图片归档失败，保留原始 HTTP(S) 链接");
                    trimmed.to_string()
                } else {
                    bail!("保存生成图片到本地失败：{error}");
                }
            }
        };
        images.push(GeneratedImage { reference });
    }
    Ok(ImageResponse { images, model })
}

async fn generate_video(request: VideoRequest) -> Result<VideoResponse> {
    if request.prompt.trim().is_empty() {
        bail!("prompt 不能为空");
    }
    let (config, endpoint, model) = prepare(|config| &config.video_model, "视频生成")?;
    let image = request.image.as_deref().map(image_input).transpose()?;
    let options = VideoOptions {
        duration: request.duration,
        resolution: request.resolution.as_deref(),
        ratio: request.ratio.as_deref(),
        image: image.as_deref(),
        watermark: config.watermark,
    };
    let task_id = ark::create_video_task(
        &endpoint,
        ark::video_body(&model, &request.prompt, &options),
    )
    .await?;
    tiangong_plugin_sidecar::emit_progress(format!("视频任务已提交（{task_id}），等待生成..."))
        .await;
    let timeout = std::time::Duration::from_secs(config.video_poll_timeout_secs);
    let status = ark::wait_video_task(&endpoint, &task_id, timeout).await?;
    Ok(VideoResponse {
        task_id,
        model,
        status,
    })
}

// ── 语音 ──

fn speech_endpoint(config: &VolcengineConfig) -> Result<SpeechEndpoint> {
    Ok(SpeechEndpoint {
        base_url: PLAN_SPEECH_BASE_URL.to_string(),
        api_key: plan_api_key(config)?,
    })
}

async fn synthesize(request: SynthesizeRequest) -> Result<SynthesizeResponse> {
    let text = request.text.trim();
    if text.is_empty() {
        bail!("text 不能为空");
    }
    let config = config::load()?;
    let endpoint = speech_endpoint(&config)?;
    let speaker = request
        .voice
        .as_deref()
        .map(str::trim)
        .filter(|voice| !voice.is_empty())
        .unwrap_or(&config.tts_speaker)
        .to_string();
    let options = TtsOptions {
        model: &config.tts_model,
        speaker: &speaker,
        speed: request.speed,
    };
    let output = speech::synthesize(&endpoint, text, &options).await?;
    let file_path = audio::media_file_path("tts", output.extension)?;
    std::fs::write(&file_path, &output.audio)
        .with_context(|| format!("写入音频文件失败：{}", file_path.display()))?;
    Ok(SynthesizeResponse {
        file_path: file_path.display().to_string(),
        mime_type: output.mime_type.to_string(),
        duration: None,
        model: format!("{} / {speaker}", config.tts_model),
    })
}

/// 朗读：同一文本 + 音色 + 语速已合成过（缓存文件存在）时直接播放文件；
/// 否则请求 PCM 流式合成，首包到达即开始播放，同时写入 WAV 缓存，
/// 完整收完后登记，下次朗读同一内容直接复用。
async fn speak(request: SpeakRequest) -> Result<SpeakResponse> {
    let text = request.text.trim().to_string();
    if text.is_empty() {
        bail!("text 不能为空");
    }
    let config = config::load()?;
    let speaker = request
        .voice
        .as_deref()
        .map(str::trim)
        .filter(|voice| !voice.is_empty())
        .unwrap_or(&config.tts_speaker)
        .to_string();
    let cache = audio::tts_cache_path(&config.tts_model, &speaker, request.speed, &text)?;
    if cache.is_file() {
        let file_path = cache.display().to_string();
        audio::play(PlayRequest {
            file_path: file_path.clone(),
        })?;
        return Ok(SpeakResponse {
            streamed: false,
            file_path: Some(file_path),
        });
    }

    let endpoint = speech_endpoint(&config)?;
    let (feed, mut writer) = audio::start_stream_playback(speech::TTS_STREAM_SAMPLE_RATE, &cache)?;
    let model = config.tts_model.clone();
    tokio::spawn(async move {
        let mut feed = feed;
        let options = TtsOptions {
            model: &model,
            speaker: &speaker,
            speed: request.speed,
        };
        let result = speech::synthesize_stream(&endpoint, &text, &options, |chunk| {
            if feed.is_stopped() {
                return false;
            }
            feed.push_pcm16(chunk);
            writer.write(chunk);
            true
        })
        .await;
        // 先登记结果再结束输入：保证前端看到播放结束时已能读到失败原因。
        match result {
            // 完整收完才落为缓存；中途停止或失败丢弃半截文件。
            Ok(true) => writer.commit(),
            Ok(false) => writer.discard(),
            Err(error) => {
                tracing::warn!(error = %format!("{error:#}"), "流式语音合成失败");
                audio::set_playback_error(format!("{error:#}"));
                writer.discard();
            }
        }
        feed.finish();
    });
    Ok(SpeakResponse {
        streamed: true,
        file_path: None,
    })
}

/// 音色列表：已配置的默认音色置顶，其后为常用预设。
fn list_voices() -> Result<ListVoicesResponse> {
    let speaker = config::load()?.tts_speaker;
    let mut voices: Vec<VoiceInfo> = speech::VOICE_PRESETS
        .iter()
        .map(|(id, name, gender)| VoiceInfo {
            id: (*id).to_string(),
            name: (*name).to_string(),
            gender: Some((*gender).to_string()),
        })
        .collect();
    if !speaker.trim().is_empty() && !voices.iter().any(|voice| voice.id == speaker) {
        voices.insert(
            0,
            VoiceInfo {
                id: speaker.clone(),
                name: speaker,
                gender: None,
            },
        );
    }
    Ok(ListVoicesResponse { voices })
}

// ── 边录边识别 ──

/// 进行中的实时识别任务（与录音会话一一对应，同一时刻至多一路）。
struct LiveAsr {
    session_id: String,
    task: tokio::task::JoinHandle<Result<speech::AsrResult>>,
}

static LIVE_ASR: std::sync::Mutex<Option<LiveAsr>> = std::sync::Mutex::new(None);

fn live_asr_slot() -> std::sync::MutexGuard<'static, Option<LiveAsr>> {
    LIVE_ASR
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// 中止实时识别：`session_id` 为空时中止任意残留任务，否则只中止匹配的会话。
fn abort_live_asr(session_id: Option<&str>) {
    let mut slot = live_asr_slot();
    if slot
        .as_ref()
        .is_some_and(|live| session_id.is_none_or(|id| live.session_id == id))
        && let Some(live) = slot.take()
    {
        live.task.abort();
    }
}

/// 取出与会话匹配的实时识别任务。
fn take_live_asr(session_id: &str) -> Option<LiveAsr> {
    let mut slot = live_asr_slot();
    if slot
        .as_ref()
        .is_some_and(|live| live.session_id == session_id)
    {
        slot.take()
    } else {
        None
    }
}

/// 开始录音；开启 `transcribe` 时先建立实时识别任务，再把采集的 PCM 接入。
fn record_start(
    request: RecordStartRequest,
) -> Result<tiangong_plugin_volcengine_protocol::RecordStartResponse> {
    abort_live_asr(None);
    if !request.transcribe {
        return audio::record_start(request, None);
    }
    let config = config::load()?;
    let endpoint = speech_endpoint(&config)?;
    let (sender, receiver) = tokio::sync::mpsc::unbounded_channel();
    let model = config.asr_model.clone();
    let language = request.language.clone();
    let session_id = request.session_id.trim().to_string();
    // 中间结果经 sidecar 通知推给语音覆盖层实时显示（无订阅者时静默丢弃）。
    let (partial_tx, mut partial_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let notify_session = session_id.clone();
    tokio::spawn(async move {
        while let Some(text) = partial_rx.recv().await {
            let body = serde_json::json!({ "session_id": notify_session, "text": text });
            tiangong_plugin_sidecar::server::emit_notification(
                ASR_PARTIAL_CHANNEL,
                body.to_string(),
            );
        }
    });
    let task = tokio::spawn(async move {
        speech::recognize_stream(
            &endpoint,
            &model,
            speech::AsrFormat::Pcm,
            language.as_deref(),
            receiver,
            Some(partial_tx),
        )
        .await
    });
    match audio::record_start(request, Some(sender)) {
        Ok(response) => {
            *live_asr_slot() = Some(LiveAsr { session_id, task });
            Ok(response)
        }
        Err(error) => {
            task.abort();
            Err(error)
        }
    }
}

/// 停止录音；有实时识别时等待其最终结果，失败则回退为整段文件识别。
async fn record_stop(
    request: RecordControlRequest,
) -> Result<tiangong_plugin_volcengine_protocol::RecordStopResponse> {
    let live = take_live_asr(&request.session_id);
    let stopped = tokio::task::spawn_blocking(move || audio::record_stop(request))
        .await
        .context("等待录音收尾失败")?;
    let mut response = match stopped {
        Ok(response) => response,
        Err(error) => {
            if let Some(live) = live {
                live.task.abort();
            }
            return Err(error);
        }
    };
    let Some(live) = live else {
        return Ok(response);
    };
    let text = match live.task.await {
        Ok(Ok(result)) => result.text,
        Ok(Err(error)) => {
            tracing::warn!(error = %format!("{error:#}"), "实时识别失败，回退为整段识别");
            transcribe(TranscribeRequest {
                file_path: response.file_path.clone(),
                language: None,
            })
            .await?
            .text
        }
        Err(error) => bail!("实时识别任务异常：{error}"),
    };
    response.text = Some(text);
    Ok(response)
}

async fn transcribe(request: TranscribeRequest) -> Result<TranscribeResponse> {
    // 安全限制：仅允许读取媒体目录内的音频文件。
    let format = speech::asr_format(&request.file_path)?;
    let path = audio::resolve_media_audio(&request.file_path)?;
    let audio_data = std::fs::read(&path).context("读取音频文件失败")?;
    let config = config::load()?;
    let endpoint = speech_endpoint(&config)?;
    let result = speech::recognize(
        &endpoint,
        &config.asr_model,
        &audio_data,
        format,
        request.language.as_deref(),
    )
    .await?;
    Ok(TranscribeResponse {
        text: result.text,
        language: request.language,
        duration: result.duration,
        model: config.asr_model,
        audio_path: request.file_path,
    })
}

/// 参考图输入：http(s) / data URL 原样传递，本地文件读成 base64 data URL。
fn image_input(reference: &str) -> Result<String> {
    let trimmed = reference.trim();
    if trimmed.is_empty() {
        bail!("图片路径为空");
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") || lower.starts_with("data:") {
        return Ok(trimmed.to_string());
    }
    let bytes = std::fs::read(trimmed).with_context(|| format!("读取参考图片失败：{trimmed}"))?;
    let mime = tiangong_media_archive::image_mime_from_reference(trimmed)
        .unwrap_or_else(|| "image/png".to_string());
    let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
    Ok(format!("data:{mime};base64,{encoded}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn mention_op_matches_manifest_operation_name() {
        // 清单声明的是含插件前缀的完整名（volcengine.mention_candidates），
        // 分发臂必须匹配同一常量——曾因缺前缀被 sidecar 拒绝。
        let value = dispatch_operation(MENTION_CANDIDATES_OPERATION, serde_json::json!({}))
            .await
            .expect("完整操作名必须被分发");
        assert!(
            !value["entry"]["hint"]
                .as_str()
                .unwrap_or("")
                .trim()
                .is_empty()
        );
    }

    #[test]
    fn normalize_config_trims_and_defaults() {
        let config = normalize_config(VolcengineConfig {
            api_key: " key ".to_string(),
            image_model: " doubao-seedream-5.0-pro ".to_string(),
            video_model: String::new(),
            watermark: true,
            video_poll_timeout_secs: 1,
            tts_model: " ".to_string(),
            tts_speaker: " my_voice ".to_string(),
            asr_model: String::new(),
        });
        let defaults = VolcengineConfig::default();
        assert_eq!(config.api_key, "key");
        assert_eq!(config.image_model, "doubao-seedream-5.0-pro");
        assert_eq!(config.video_poll_timeout_secs, 30);
        assert!(config.watermark);
        assert_eq!(config.tts_model, defaults.tts_model);
        assert_eq!(config.tts_speaker, "my_voice");
        assert_eq!(config.asr_model, defaults.asr_model);
    }

    #[test]
    fn plan_api_key_is_required() {
        let error = plan_api_key(&VolcengineConfig::default())
            .unwrap_err()
            .to_string();
        assert!(error.contains("Agent Plan API Key"), "{error}");
        let endpoint = speech_endpoint(&VolcengineConfig {
            api_key: "k".to_string(),
            ..VolcengineConfig::default()
        })
        .unwrap();
        assert_eq!(endpoint.api_key, "k");
        assert_eq!(endpoint.base_url, PLAN_SPEECH_BASE_URL);
    }

    #[test]
    fn image_input_passes_urls_and_encodes_local_files() {
        assert_eq!(image_input(" https://a/b.png ").unwrap(), "https://a/b.png");
        assert_eq!(
            image_input("data:image/png;base64,AA").unwrap(),
            "data:image/png;base64,AA"
        );
        assert!(image_input(" ").is_err());
        assert!(image_input("/definitely/missing/volcengine.png").is_err());

        let path =
            std::env::temp_dir().join(format!("tiangong-volcengine-{}.jpg", std::process::id()));
        std::fs::write(&path, b"ABC").unwrap();
        let encoded = image_input(path.to_str().unwrap()).unwrap();
        std::fs::remove_file(&path).ok();
        assert_eq!(encoded, "data:image/jpeg;base64,QUJD");
    }

    #[test]
    fn merge_preserved_secret_keeps_existing_when_blank_and_overrides_when_provided() {
        let existing = VolcengineConfig {
            api_key: "ark-existing-key".to_string(),
            ..VolcengineConfig::default()
        };
        let kept = merge_preserved_secret(
            VolcengineConfig {
                api_key: "   ".to_string(),
                image_model: "doubao-seedream-5.0-pro".to_string(),
                ..VolcengineConfig::default()
            },
            &existing,
        );
        assert_eq!(kept.api_key, "ark-existing-key");
        assert_eq!(kept.image_model, "doubao-seedream-5.0-pro");

        let replaced = merge_preserved_secret(
            VolcengineConfig {
                api_key: "ark-new-key".to_string(),
                ..VolcengineConfig::default()
            },
            &existing,
        );
        assert_eq!(replaced.api_key, "ark-new-key");
    }

    #[tokio::test]
    async fn config_roundtrip_redacts_secret_and_preserves_on_empty_submit() {
        static ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
        let _guard = ENV_LOCK.lock().await;

        let dir = std::env::temp_dir().join(format!("tiangong-volc-cfg-{}", scru128::new()));
        std::fs::create_dir_all(&dir).unwrap();
        let prev = std::env::var_os(tiangong_plugin_sidecar::env::PLUGIN_DATA_DIR_ENV);
        // SAFETY: 串行锁保护仅本测试读写的插件数据目录环境变量。
        unsafe { std::env::set_var(tiangong_plugin_sidecar::env::PLUGIN_DATA_DIR_ENV, &dir) };

        let result: Result<()> = async {
            // 1) 未保存前 get_config 返回 has_api_key=false，不含 api_key 字段。
            let initial = dispatch_operation(GET_CONFIG_OPERATION, serde_json::json!({})).await?;
            assert_eq!(initial["has_api_key"], false);
            assert!(initial.get("api_key").is_none());

            // 2) 未保存密钥且提交空密钥应拒绝。
            let missing = dispatch_operation(
                SET_CONFIG_OPERATION,
                serde_json::json!({ "api_key": "   ", "image_model": "doubao-seedream-5.0-pro" }),
            )
            .await
            .unwrap_err()
            .to_string();
            assert!(missing.contains("Agent Plan API Key"), "{missing}");

            // 3) 首次保存写入密钥；再次 get_config 仅返回 has_api_key=true 不回传明文。
            dispatch_operation(
                SET_CONFIG_OPERATION,
                serde_json::json!({
                    "api_key": "  ark-secret-v1  ",
                    "image_model": "doubao-seedream-5.0-pro",
                    "video_model": "doubao-seedance-2.0",
                    "watermark": true,
                    "video_poll_timeout_secs": 120,
                    "tts_model": "doubao-seed-tts-2.0",
                    "tts_speaker": "zh_female_vv_uranus_bigtts",
                    "asr_model": "doubao-seed-asr-2.0"
                }),
            )
            .await?;
            let view = dispatch_operation(GET_CONFIG_OPERATION, serde_json::json!({})).await?;
            assert_eq!(view["has_api_key"], true);
            assert!(view.get("api_key").is_none());
            assert!(!view.to_string().contains("ark-secret-v1"));
            assert_eq!(view["video_poll_timeout_secs"], 120);
            assert_eq!(view["watermark"], true);

            // 4) 修改音色、留空 api_key：原密钥保留在磁盘。
            dispatch_operation(
                SET_CONFIG_OPERATION,
                serde_json::json!({
                    "api_key": "",
                    "image_model": "doubao-seedream-5.0-pro",
                    "video_model": "",
                    "watermark": false,
                    "video_poll_timeout_secs": 15,
                    "tts_model": "",
                    "tts_speaker": "zh_male_m191_uranus_bigtts",
                    "asr_model": ""
                }),
            )
            .await?;
            let persisted = config::load()?;
            assert_eq!(persisted.api_key, "ark-secret-v1");
            assert_eq!(persisted.tts_speaker, "zh_male_m191_uranus_bigtts");
            assert_eq!(persisted.video_poll_timeout_secs, 30);
            assert_eq!(persisted.tts_model, VolcengineConfig::default().tts_model);

            // 5) 填入新密钥时覆盖。
            dispatch_operation(
                SET_CONFIG_OPERATION,
                serde_json::json!({ "api_key": "ark-secret-v2" }),
            )
            .await?;
            assert_eq!(config::load()?.api_key, "ark-secret-v2");
            Ok(())
        }
        .await;

        // SAFETY: 恢复环境变量。
        unsafe {
            match prev {
                Some(value) => {
                    std::env::set_var(tiangong_plugin_sidecar::env::PLUGIN_DATA_DIR_ENV, value)
                }
                None => std::env::remove_var(tiangong_plugin_sidecar::env::PLUGIN_DATA_DIR_ENV),
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
        result.unwrap();
    }
}
