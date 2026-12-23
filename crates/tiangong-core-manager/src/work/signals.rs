use super::WorkActivity;
use tiangong_types::StreamEvent;
/// 流事件 → 活动信号：`(活动状态值, 最近动作文案)`。
///
/// 覆盖 Worker 会话的全部「正在做事」证据：输出（回复 / 过程文本 / 思考）、
/// 请求轮次、工具、上下文压缩、模型切换、重试、子代理。`TurnElapsed`
/// （每秒计时）、`TokenUsage`、`UserMessage` 等不计——它们不证明模型或工具
/// 在工作；`Done / Error` 是终态，走回报路径。
pub fn classify_signal(event: &StreamEvent) -> Option<(WorkActivity, String)> {
    let (activity, detail) = match event {
        StreamEvent::Delta { .. } | StreamEvent::SummaryText { .. } => {
            (WorkActivity::Responding, "回复中".to_string())
        }
        StreamEvent::ReactText { .. } => (WorkActivity::Responding, "输出中".to_string()),
        StreamEvent::Reasoning { .. } => (WorkActivity::Reasoning, "思考中".to_string()),
        StreamEvent::PhaseChanged { phase, iteration } => (
            WorkActivity::Requesting,
            format!("阶段 {phase}（第 {iteration} 轮）"),
        ),
        StreamEvent::ToolCalls { names, .. } => (
            WorkActivity::ToolRunning,
            if names.is_empty() {
                "调用工具".to_string()
            } else {
                format!("调用 {}", names.join("、"))
            },
        ),
        StreamEvent::ToolStart { name, .. } => (WorkActivity::ToolRunning, format!("执行 {name}")),
        StreamEvent::ToolFinished { name, ok, .. } | StreamEvent::ToolResult { name, ok, .. } => (
            WorkActivity::ToolRunning,
            format!("{name} {}", if *ok { "完成" } else { "失败" }),
        ),
        StreamEvent::ContextCompressing { .. } => {
            (WorkActivity::Compressing, "压缩上下文".to_string())
        }
        StreamEvent::ContextCompressed { action, .. } => {
            let detail = match action {
                tiangong_types::stream::ContextCompressAction::Failed => "上下文压缩失败",
                tiangong_types::stream::ContextCompressAction::Cancelled => "上下文压缩已取消",
                tiangong_types::stream::ContextCompressAction::Noop => "无需压缩上下文",
                tiangong_types::stream::ContextCompressAction::Clear => "上下文清理完成",
                tiangong_types::stream::ContextCompressAction::Compress
                | tiangong_types::stream::ContextCompressAction::Auto => "上下文压缩完成",
            };
            (WorkActivity::Requesting, detail.to_string())
        }
        StreamEvent::ModelSwitchStarted { model_name } => (
            WorkActivity::SwitchingModel,
            format!("切换模型（{model_name}）"),
        ),
        StreamEvent::ModelSwitched { model_name } => (
            WorkActivity::Requesting,
            format!("模型已切换（{model_name}）"),
        ),
        StreamEvent::Retry {
            attempt,
            max_attempts,
            ..
        } => (
            WorkActivity::Retrying,
            format!("重试模型请求（{attempt}/{max_attempts}）"),
        ),
        StreamEvent::AgentCreated { label, .. } | StreamEvent::AgentStatusChanged { label, .. } => {
            (WorkActivity::Subagent, format!("子代理 {label}"))
        }
        StreamEvent::AgentMessage {
            from_agent_label, ..
        } => (WorkActivity::Subagent, format!("子代理 {from_agent_label}")),
        StreamEvent::AgentNotification {
            agent_id,
            agent_label,
            ..
        } => {
            // 系统通知（如手动压缩失败）不是子代理活动证据。
            if agent_id == "system" {
                return None;
            }
            (WorkActivity::Subagent, format!("子代理 {agent_label}"))
        }
        _ => return None,
    };
    Some((activity, detail))
}
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classify_covers_activity_and_ignores_timer_noise() {
        let delta = StreamEvent::Delta {
            message_id: "m1".to_string(),
            content: "x".to_string(),
            tokens: None,
        };
        assert_eq!(
            classify_signal(&delta),
            Some((WorkActivity::Responding, "回复中".to_string()))
        );
        assert_eq!(
            classify_signal(&StreamEvent::TurnElapsed { seconds: 9 }),
            None
        );
        assert_eq!(
            classify_signal(&StreamEvent::TitleChanged {
                title: "t".to_string()
            }),
            None
        );
        // 免锁快速通道的事件也必须被采集
        assert_eq!(
            classify_signal(&StreamEvent::ContextCompressing {
                summary_up_to: 0,
                total_messages: 1
            })
            .unwrap()
            .0,
            WorkActivity::Compressing
        );
        let retry = classify_signal(&StreamEvent::Retry {
            message: "timeout".to_string(),
            attempt: 3,
            max_attempts: 3,
        })
        .unwrap();
        assert_eq!(
            retry,
            (WorkActivity::Retrying, "重试模型请求（3/3）".to_string())
        );
        let tool = classify_signal(&StreamEvent::ToolStart {
            name: "cargo".to_string(),
            args_summary: String::new(),
        })
        .unwrap();
        assert_eq!(tool, (WorkActivity::ToolRunning, "执行 cargo".to_string()));
        assert_eq!(
            classify_signal(&StreamEvent::ContextCompressed {
                action: tiangong_types::stream::ContextCompressAction::Failed,
                summary_up_to: 2,
                remaining_messages: 3,
            }),
            Some((WorkActivity::Requesting, "上下文压缩失败".to_string()))
        );
        assert_eq!(
            classify_signal(&StreamEvent::AgentNotification {
                agent_id: "system".into(),
                agent_label: "系统".into(),
                content: "压缩失败".into(),
                level: "warning".into(),
            }),
            None
        );
        assert_eq!(
            classify_signal(&StreamEvent::ModelSwitchStarted {
                model_name: "k3-pro".into(),
            }),
            Some((
                WorkActivity::SwitchingModel,
                "切换模型（k3-pro）".to_string()
            ))
        );
    }
}
