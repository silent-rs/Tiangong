//! 全局模型 Token 用量扫描与多维过滤聚合。
//!
//! 从 `{storage_root}/sessions/` 与 `{storage_root}/central/sessions/` 轻量扫描
//! 会话 JSON（跳过正文、推理、工具参数、上下文摘要等大字段），并按文件
//! `(modified_time, file_size)` 缓存单文件解析结果，避免重复全量解析历史会话。

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

use chrono::{DateTime, Datelike, Local, NaiveDate, NaiveDateTime, NaiveTime, Timelike, Weekday};
use serde::{Deserialize, Serialize};
use tiangong_types::{TokenUsage, TurnStatus};
use tracing::warn;

const UNKNOWN_MODEL_LABEL: &str = "未知模型";
const LEGACY_UNKNOWN_MODEL_LABEL: &str = "历史会话（未记录模型）";
const UNKNOWN_TIME_BUCKET: &str = "unknown";
const UNKNOWN_TIME_LABEL: &str = "未知时间";

type FileStamp = (Option<SystemTime>, u64);
type FileUsageCache = HashMap<PathBuf, (FileStamp, Vec<UsageRecord>)>;

static FILE_CACHE: OnceLock<Mutex<FileUsageCache>> = OnceLock::new();

fn file_cache() -> &'static Mutex<FileUsageCache> {
    FILE_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// 时间聚合粒度。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TimeGranularity {
    Hour,
    #[default]
    Day,
    Week,
    Month,
}

/// Token 用量过滤与聚合查询参数。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct TokenUsageQuery {
    /// 起始时间（本地时间，支持 `YYYY-MM-DD` / `YYYY-MM-DD HH:MM:SS` / RFC3339），含边界。
    pub start_time: Option<String>,
    /// 结束时间（本地时间，支持 `YYYY-MM-DD` / `YYYY-MM-DD HH:MM:SS` / RFC3339），含边界。
    pub end_time: Option<String>,
    /// 模型过滤（为空表示全部模型）。
    pub models: Vec<String>,
    /// 来源过滤（如 `react` / `context_summary` / `legacy`；为空表示全部来源）。
    pub sources: Vec<String>,
    /// 状态过滤（`success` / `failed` / `cancelled` / `processing`；为空表示全部状态）。
    pub statuses: Vec<String>,
    /// 时间聚合粒度。
    pub granularity: TimeGranularity,
}

/// 单个聚合桶的统计结果。
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
pub struct TokenUsageBucketStats {
    pub call_count: usize,
    pub session_count: usize,
    pub prompt_tokens: usize,
    pub completion_tokens: usize,
    pub total_tokens: usize,
    pub prompt_cache_hit_tokens: Option<usize>,
    pub prompt_cache_miss_tokens: Option<usize>,
    pub cache_hit_rate: Option<f64>,
    pub avg_ttft_ms: Option<f64>,
    pub p50_ttft_ms: Option<u64>,
    pub min_ttft_ms: Option<u64>,
    pub max_ttft_ms: Option<u64>,
    pub ttft_sample_count: usize,
    pub avg_tps: Option<f64>,
}

/// 按模型聚合的单行统计。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct ModelTokenUsageRow {
    pub model: String,
    #[serde(flatten)]
    pub stats: TokenUsageBucketStats,
    pub first_used_at: Option<String>,
    pub last_used_at: Option<String>,
}

/// 按时间桶聚合的单行统计（附带该时间段内各模型的拆分）。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TimeTokenUsageBucket {
    pub bucket: String,
    pub label: String,
    #[serde(flatten)]
    pub stats: TokenUsageBucketStats,
    pub models: Vec<ModelTokenUsageRow>,
}

/// Token 统计完整查询响应。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct TokenUsageReport {
    pub granularity: TimeGranularity,
    /// 全量（未过滤）汇总，用于配置页展示总计及计算筛选占比。
    pub global_summary: TokenUsageBucketStats,
    /// 当前过滤条件下的汇总。
    pub summary: TokenUsageBucketStats,
    /// 按模型聚合（默认按总 token 降序）。
    pub by_model: Vec<ModelTokenUsageRow>,
    /// 按时间段聚合（按时间升序），每个时间段附带模型拆分。
    pub by_time: Vec<TimeTokenUsageBucket>,
    /// 全量数据中出现过的所有模型（按总 token 降序）。
    pub all_models: Vec<String>,
    /// 全量数据中出现过的所有调用来源。
    pub all_sources: Vec<String>,
    /// 全量数据中最早/最晚的本地时间。
    pub earliest_at: Option<String>,
    pub latest_at: Option<String>,
}

/// 内存中缓存的单条调用记录（极简结构，只保留聚合所需字段）。
#[derive(Debug, Clone)]
struct UsageRecord {
    session_id: String,
    model: String,
    source: String,
    status: String,
    timestamp: Option<NaiveDateTime>,
    tokens: TokenUsage,
    ttft_ms: Option<u64>,
    text_elapsed_ms: Option<u64>,
    text_tps: Option<f64>,
}

/// 轻量反序列化会话文件：serde 自动跳过 `content` / `reasoning_content` /
/// `tool_calls` / `context_summary` 等重字段，不构造完整 DOM。
#[derive(Deserialize)]
struct RawSessionFile {
    #[serde(default)]
    id: String,
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    updated_at: String,
    #[serde(default)]
    model_ref: Option<String>,
    #[serde(default)]
    token_usage: Option<RawTokenUsage>,
    #[serde(default)]
    messages: Vec<RawMessage>,
}

#[derive(Deserialize)]
struct RawTokenUsage {
    #[serde(default)]
    prompt_tokens: usize,
    #[serde(default)]
    completion_tokens: usize,
    #[serde(default)]
    total_tokens: usize,
    #[serde(default)]
    prompt_cache_hit_tokens: Option<usize>,
    #[serde(default)]
    prompt_cache_miss_tokens: Option<usize>,
}

impl RawTokenUsage {
    fn into_token_usage(self) -> TokenUsage {
        let total_tokens = if self.total_tokens > 0 {
            self.total_tokens
        } else {
            self.prompt_tokens.saturating_add(self.completion_tokens)
        };
        TokenUsage {
            prompt_tokens: self.prompt_tokens,
            completion_tokens: self.completion_tokens,
            total_tokens,
            prompt_cache_hit_tokens: self.prompt_cache_hit_tokens,
            prompt_cache_miss_tokens: self.prompt_cache_miss_tokens,
        }
    }
}

#[derive(Deserialize)]
struct RawCallUsage {
    #[serde(default)]
    prompt_tokens: usize,
    #[serde(default)]
    completion_tokens: usize,
    #[serde(default)]
    total_tokens: usize,
    #[serde(default)]
    prompt_cache_hit_tokens: Option<usize>,
    #[serde(default)]
    prompt_cache_miss_tokens: Option<usize>,
    #[serde(default)]
    model: String,
    #[serde(default)]
    source: String,
    #[serde(default)]
    status: Option<TurnStatus>,
}

impl RawCallUsage {
    fn to_token_usage(&self) -> TokenUsage {
        let total_tokens = if self.total_tokens > 0 {
            self.total_tokens
        } else {
            self.prompt_tokens.saturating_add(self.completion_tokens)
        };
        TokenUsage {
            prompt_tokens: self.prompt_tokens,
            completion_tokens: self.completion_tokens,
            total_tokens,
            prompt_cache_hit_tokens: self.prompt_cache_hit_tokens,
            prompt_cache_miss_tokens: self.prompt_cache_miss_tokens,
        }
    }
}

#[derive(Deserialize)]
struct RawMessage {
    #[serde(default)]
    created_at: String,
    #[serde(default)]
    usage: Option<RawCallUsage>,
    #[serde(default)]
    ttft_ms: Option<u64>,
    #[serde(default)]
    text_elapsed_ms: Option<u64>,
    #[serde(default)]
    text_tps: Option<f64>,
}

fn status_name(status: TurnStatus) -> &'static str {
    match status {
        TurnStatus::Processing => "processing",
        TurnStatus::Success => "success",
        TurnStatus::Failed => "failed",
        TurnStatus::Cancelled => "cancelled",
    }
}

/// 解析会话/消息时间戳为本地 `NaiveDateTime`。
///
/// 兼容：
/// - 天工默认本地时间：`2026-12-16 19:28:17.123456` / `2026-12-16 19:28:17`
/// - RFC3339 / ISO8601（带时区或 `Z`）：转换为本地时间
/// - 无时区 ISO8601：`2026-12-16T19:28:17(.fff)`
/// - 纯日期：`2026-12-16`（按当天 00:00:00）
fn parse_local_timestamp(raw: &str) -> Option<NaiveDateTime> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Local).naive_local());
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S%.f",
        "%Y-%m-%d %H:%M:%S",
        "%Y-%m-%dT%H:%M:%S%.f",
        "%Y-%m-%dT%H:%M:%S",
    ] {
        if let Ok(dt) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return Some(dt);
        }
    }
    if let Ok(date) = NaiveDate::parse_from_str(trimmed, "%Y-%m-%d") {
        return date.and_hms_opt(0, 0, 0);
    }
    None
}

/// 解析查询时间边界：`YYYY-MM-DD` 对起止边界分别展开为当天首刻与末刻。
fn parse_query_bound(raw: Option<&str>, is_end: bool) -> Result<Option<NaiveDateTime>, String> {
    let Some(text) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    if let Ok(date) = NaiveDate::parse_from_str(text, "%Y-%m-%d") {
        let time = if is_end {
            NaiveTime::from_hms_nano_opt(23, 59, 59, 999_999_999)
        } else {
            NaiveTime::from_hms_opt(0, 0, 0)
        };
        return Ok(time.map(|t| NaiveDateTime::new(date, t)));
    }
    parse_local_timestamp(text)
        .map(Some)
        .ok_or_else(|| format!("无法解析时间参数：{text}"))
}

fn format_naive_datetime(dt: NaiveDateTime) -> String {
    dt.format("%Y-%m-%d %H:%M:%S").to_string()
}

fn parse_session_records(
    path: &Path,
    content: &[u8],
) -> Result<Vec<UsageRecord>, serde_json::Error> {
    let raw: RawSessionFile = serde_json::from_slice(content)?;
    let session_id = if !raw.id.trim().is_empty() {
        raw.id
    } else {
        path.file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or_default()
            .to_string()
    };
    let session_fallback_time =
        parse_local_timestamp(&raw.updated_at).or_else(|| parse_local_timestamp(&raw.created_at));

    let mut records = Vec::new();
    for msg in raw.messages {
        let Some(usage) = msg.usage else {
            continue;
        };
        let tokens = usage.to_token_usage();
        if !tokens.has_usage() {
            continue;
        }
        let model = usage.model.trim();
        let model = if model.is_empty() {
            UNKNOWN_MODEL_LABEL.to_string()
        } else {
            model.to_string()
        };
        let source = usage.source.trim();
        let source = if source.is_empty() {
            "react".to_string()
        } else {
            source.to_string()
        };
        let status = status_name(usage.status.unwrap_or(TurnStatus::Success)).to_string();
        let timestamp = parse_local_timestamp(&msg.created_at).or(session_fallback_time);
        records.push(UsageRecord {
            session_id: session_id.clone(),
            model,
            source,
            status,
            timestamp,
            tokens,
            ttft_ms: msg.ttft_ms,
            text_elapsed_ms: msg.text_elapsed_ms,
            text_tps: msg.text_tps.filter(|v| v.is_finite() && *v > 0.0),
        });
    }

    // 兼容早于消息级 MessageUsage 的旧会话：若消息均无 usage，回退读取会话级 token_usage。
    if records.is_empty() {
        if let Some(raw_usage) = raw.token_usage {
            let tokens = raw_usage.into_token_usage();
            if tokens.has_usage() {
                let model = raw
                    .model_ref
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| LEGACY_UNKNOWN_MODEL_LABEL.to_string());
                records.push(UsageRecord {
                    session_id,
                    model,
                    source: "legacy".to_string(),
                    status: "success".to_string(),
                    timestamp: session_fallback_time,
                    tokens,
                    ttft_ms: None,
                    text_elapsed_ms: None,
                    text_tps: None,
                });
            }
        }
    }

    Ok(records)
}

fn scan_dirs(storage_root: &Path) -> [PathBuf; 2] {
    [
        storage_root.join("sessions"),
        storage_root.join("central").join("sessions"),
    ]
}

fn load_all_usage_records(storage_root: &Path) -> Vec<UsageRecord> {
    let dirs = scan_dirs(storage_root);
    let mut cache = file_cache()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut seen_paths = HashSet::new();
    let mut all_records = Vec::new();

    for dir in &dirs {
        let Ok(entries) = std::fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let path = entry.path();
            if path.extension() != Some(std::ffi::OsStr::new("json")) {
                continue;
            }
            let stamp: FileStamp = (meta.modified().ok(), meta.len());
            seen_paths.insert(path.clone());

            if let Some((cached_stamp, cached_records)) = cache.get(&path) {
                if *cached_stamp == stamp && stamp.0.is_some() {
                    all_records.extend(cached_records.iter().cloned());
                    continue;
                }
            }

            let content = match std::fs::read(&path) {
                Ok(bytes) => bytes,
                Err(error) => {
                    cache.remove(&path);
                    warn!(path = %path.display(), %error, "跳过无法读取的会话文件");
                    continue;
                }
            };
            match parse_session_records(&path, &content) {
                Ok(records) => {
                    all_records.extend(records.iter().cloned());
                    cache.insert(path, (stamp, records));
                }
                Err(error) => {
                    cache.remove(&path);
                    warn!(path = %path.display(), %error, "跳过损坏的会话文件（token 统计）");
                }
            }
        }
    }

    // 仅清理当前 storage_root 下已删除的文件，避免影响其他目录或并行测试。
    cache.retain(|path, _| {
        let under_scanned_dir = dirs.iter().any(|dir| path.starts_with(dir));
        !under_scanned_dir || seen_paths.contains(path)
    });

    all_records
}

#[derive(Default)]
struct BucketAccumulator {
    call_count: usize,
    sessions: HashSet<String>,
    usage: TokenUsage,
    ttft_values: Vec<u64>,
    tps_tokens: usize,
    tps_elapsed_ms: u128,
    fallback_tps_sum: f64,
    fallback_tps_count: usize,
    first_used: Option<NaiveDateTime>,
    last_used: Option<NaiveDateTime>,
}

impl BucketAccumulator {
    fn push(&mut self, record: &UsageRecord) {
        self.call_count += 1;
        if !record.session_id.is_empty() {
            self.sessions.insert(record.session_id.clone());
        }
        self.usage.accumulate(&record.tokens);
        if let Some(ttft) = record.ttft_ms {
            self.ttft_values.push(ttft);
        }
        if let Some(elapsed) = record.text_elapsed_ms.filter(|ms| *ms > 0) {
            if record.tokens.completion_tokens > 0 {
                self.tps_tokens = self
                    .tps_tokens
                    .saturating_add(record.tokens.completion_tokens);
                self.tps_elapsed_ms = self.tps_elapsed_ms.saturating_add(u128::from(elapsed));
            }
        } else if let Some(tps) = record.text_tps {
            self.fallback_tps_sum += tps;
            self.fallback_tps_count += 1;
        }
        if let Some(ts) = record.timestamp {
            self.first_used = Some(match self.first_used {
                Some(prev) => prev.min(ts),
                None => ts,
            });
            self.last_used = Some(match self.last_used {
                Some(prev) => prev.max(ts),
                None => ts,
            });
        }
    }

    fn finish(mut self) -> (TokenUsageBucketStats, Option<String>, Option<String>) {
        let ttft_sample_count = self.ttft_values.len();
        let (avg_ttft_ms, p50_ttft_ms, min_ttft_ms, max_ttft_ms) = if ttft_sample_count > 0 {
            self.ttft_values.sort_unstable();
            let sum: u128 = self.ttft_values.iter().map(|&v| u128::from(v)).sum();
            let avg = ((sum as f64 / ttft_sample_count as f64) * 10.0).round() / 10.0;
            let mid = ttft_sample_count / 2;
            let p50 = if ttft_sample_count % 2 == 1 {
                self.ttft_values[mid]
            } else {
                ((u128::from(self.ttft_values[mid - 1]) + u128::from(self.ttft_values[mid])) / 2)
                    as u64
            };
            (
                Some(avg),
                Some(p50),
                self.ttft_values.first().copied(),
                self.ttft_values.last().copied(),
            )
        } else {
            (None, None, None, None)
        };

        let avg_tps = if self.tps_elapsed_ms > 0 && self.tps_tokens > 0 {
            let raw = self.tps_tokens as f64 * 1000.0 / self.tps_elapsed_ms as f64;
            Some((raw * 10.0).round() / 10.0)
        } else if self.fallback_tps_count > 0 {
            let raw = self.fallback_tps_sum / self.fallback_tps_count as f64;
            Some((raw * 10.0).round() / 10.0)
        } else {
            None
        };

        let stats = TokenUsageBucketStats {
            call_count: self.call_count,
            session_count: self.sessions.len(),
            prompt_tokens: self.usage.prompt_tokens,
            completion_tokens: self.usage.completion_tokens,
            total_tokens: self.usage.total_tokens,
            prompt_cache_hit_tokens: self.usage.prompt_cache_hit_tokens,
            prompt_cache_miss_tokens: self.usage.prompt_cache_miss_tokens,
            cache_hit_rate: self.usage.cache_hit_rate(),
            avg_ttft_ms,
            p50_ttft_ms,
            min_ttft_ms,
            max_ttft_ms,
            ttft_sample_count,
            avg_tps,
        };

        (
            stats,
            self.first_used.map(format_naive_datetime),
            self.last_used.map(format_naive_datetime),
        )
    }
}

fn time_bucket_key(dt: Option<NaiveDateTime>, granularity: TimeGranularity) -> String {
    let Some(dt) = dt else {
        return UNKNOWN_TIME_BUCKET.to_string();
    };
    match granularity {
        TimeGranularity::Hour => format!(
            "{:04}-{:02}-{:02} {:02}:00",
            dt.year(),
            dt.month(),
            dt.day(),
            dt.hour()
        ),
        TimeGranularity::Day => format!("{:04}-{:02}-{:02}", dt.year(), dt.month(), dt.day()),
        TimeGranularity::Week => {
            let monday = dt.date().week(Weekday::Mon).first_day();
            format!(
                "{:04}-{:02}-{:02}",
                monday.year(),
                monday.month(),
                monday.day()
            )
        }
        TimeGranularity::Month => format!("{:04}-{:02}", dt.year(), dt.month()),
    }
}

fn time_bucket_label(
    bucket: &str,
    granularity: TimeGranularity,
    same_day: bool,
    same_year: bool,
) -> String {
    if bucket == UNKNOWN_TIME_BUCKET {
        return UNKNOWN_TIME_LABEL.to_string();
    }
    match granularity {
        TimeGranularity::Hour => {
            // bucket = YYYY-MM-DD HH:00
            if same_day && bucket.len() >= 16 {
                bucket[11..16].to_string()
            } else if same_year && bucket.len() >= 16 {
                bucket[5..16].to_string()
            } else {
                bucket.to_string()
            }
        }
        TimeGranularity::Day => {
            if same_year && bucket.len() >= 10 {
                bucket[5..10].to_string()
            } else {
                bucket.to_string()
            }
        }
        TimeGranularity::Week => {
            if let Ok(monday) = NaiveDate::parse_from_str(bucket, "%Y-%m-%d") {
                let sunday = monday.week(Weekday::Mon).last_day();
                if same_year && monday.year() == sunday.year() {
                    format!(
                        "{:02}-{:02} ~ {:02}-{:02}",
                        monday.month(),
                        monday.day(),
                        sunday.month(),
                        sunday.day()
                    )
                } else {
                    format!(
                        "{:04}-{:02}-{:02} ~ {:04}-{:02}-{:02}",
                        monday.year(),
                        monday.month(),
                        monday.day(),
                        sunday.year(),
                        sunday.month(),
                        sunday.day()
                    )
                }
            } else {
                bucket.to_string()
            }
        }
        TimeGranularity::Month => bucket.to_string(),
    }
}

fn finalize_model_rows(map: HashMap<String, BucketAccumulator>) -> Vec<ModelTokenUsageRow> {
    let mut rows: Vec<ModelTokenUsageRow> = map
        .into_iter()
        .map(|(model, acc)| {
            let (stats, first_used_at, last_used_at) = acc.finish();
            ModelTokenUsageRow {
                model,
                stats,
                first_used_at,
                last_used_at,
            }
        })
        .collect();
    rows.sort_by(|a, b| {
        b.stats
            .total_tokens
            .cmp(&a.stats.total_tokens)
            .then_with(|| b.stats.call_count.cmp(&a.stats.call_count))
            .then_with(|| a.model.cmp(&b.model))
    });
    rows
}

/// 按查询条件扫描并聚合 `{storage_root}` 下的全部模型 Token 用量。
pub fn query_token_usage(
    storage_root: &Path,
    query: TokenUsageQuery,
) -> Result<TokenUsageReport, String> {
    let start_bound = parse_query_bound(query.start_time.as_deref(), false)?;
    let end_bound = parse_query_bound(query.end_time.as_deref(), true)?;
    if let (Some(start), Some(end)) = (start_bound, end_bound) {
        if start > end {
            return Err("起始时间不能晚于结束时间".to_string());
        }
    }

    let model_filter: HashSet<&str> = query
        .models
        .iter()
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .collect();
    let source_filter: HashSet<&str> = query
        .sources
        .iter()
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .collect();
    let status_filter: HashSet<&str> = query
        .statuses
        .iter()
        .map(String::as_str)
        .filter(|s| !s.trim().is_empty())
        .collect();

    let all_records = load_all_usage_records(storage_root);

    let mut global_acc = BucketAccumulator::default();
    let mut global_model_totals: HashMap<String, usize> = HashMap::new();
    let mut all_sources_set: HashSet<String> = HashSet::new();

    let mut filtered_acc = BucketAccumulator::default();
    let mut model_accs: HashMap<String, BucketAccumulator> = HashMap::new();
    let mut time_accs: BTreeMap<String, (BucketAccumulator, HashMap<String, BucketAccumulator>)> =
        BTreeMap::new();
    let mut filtered_dates: HashSet<NaiveDate> = HashSet::new();
    let mut filtered_years: HashSet<i32> = HashSet::new();

    for record in &all_records {
        global_acc.push(record);
        *global_model_totals.entry(record.model.clone()).or_insert(0) += record.tokens.total_tokens;
        all_sources_set.insert(record.source.clone());

        if !model_filter.is_empty() && !model_filter.contains(record.model.as_str()) {
            continue;
        }
        if !source_filter.is_empty() && !source_filter.contains(record.source.as_str()) {
            continue;
        }
        if !status_filter.is_empty() && !status_filter.contains(record.status.as_str()) {
            continue;
        }
        if start_bound.is_some() || end_bound.is_some() {
            let Some(ts) = record.timestamp else {
                continue;
            };
            if let Some(start) = start_bound {
                if ts < start {
                    continue;
                }
            }
            if let Some(end) = end_bound {
                if ts > end {
                    continue;
                }
            }
        }

        filtered_acc.push(record);
        model_accs
            .entry(record.model.clone())
            .or_default()
            .push(record);

        if let Some(ts) = record.timestamp {
            filtered_dates.insert(ts.date());
            filtered_years.insert(ts.year());
        }
        let bucket = time_bucket_key(record.timestamp, query.granularity);
        let entry = time_accs
            .entry(bucket)
            .or_insert_with(|| (BucketAccumulator::default(), HashMap::new()));
        entry.0.push(record);
        entry
            .1
            .entry(record.model.clone())
            .or_default()
            .push(record);
    }

    let (global_summary, earliest_at, latest_at) = global_acc.finish();
    let (summary, _, _) = filtered_acc.finish();
    let by_model = finalize_model_rows(model_accs);

    let same_day = filtered_dates.len() <= 1;
    let same_year = filtered_years.len() <= 1;
    let mut unknown_bucket = None;
    let mut by_time = Vec::with_capacity(time_accs.len());
    for (bucket, (acc, per_model)) in time_accs {
        let label = time_bucket_label(&bucket, query.granularity, same_day, same_year);
        let (stats, _, _) = acc.finish();
        let item = TimeTokenUsageBucket {
            bucket: bucket.clone(),
            label,
            stats,
            models: finalize_model_rows(per_model),
        };
        if bucket == UNKNOWN_TIME_BUCKET {
            unknown_bucket = Some(item);
        } else {
            by_time.push(item);
        }
    }
    if let Some(unknown) = unknown_bucket {
        by_time.push(unknown);
    }

    let mut all_models: Vec<(String, usize)> = global_model_totals.into_iter().collect();
    all_models.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let all_models = all_models.into_iter().map(|(m, _)| m).collect();

    let mut all_sources: Vec<String> = all_sources_set.into_iter().collect();
    all_sources.sort();

    Ok(TokenUsageReport {
        granularity: query.granularity,
        global_summary,
        summary,
        by_model,
        by_time,
        all_models,
        all_sources,
        earliest_at,
        latest_at,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write_session(dir: &Path, subdir: &str, id: &str, body: serde_json::Value) {
        let target = dir.join(subdir);
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(
            target.join(format!("{id}.json")),
            serde_json::to_vec_pretty(&body).unwrap(),
        )
        .unwrap();
    }

    #[test]
    fn aggregates_across_regular_and_central_sessions_with_filters_and_granularities() {
        let root = tempfile::tempdir().unwrap();
        write_session(
            root.path(),
            "sessions",
            "s1",
            json!({
                "id": "s1",
                "created_at": "2026-12-10 09:00:00",
                "updated_at": "2026-12-15 11:00:00",
                "messages": [
                    {
                        "id": "m1",
                        "role": "assistant",
                        "created_at": "2026-12-10 09:15:00",
                        "content": [{"type": "text", "text": "hello"}],
                        "ttft_ms": 400,
                        "text_elapsed_ms": 2000,
                        "text_tps": 50.0,
                        "usage": {
                            "prompt_tokens": 1000,
                            "completion_tokens": 100,
                            "total_tokens": 1100,
                            "prompt_cache_hit_tokens": 800,
                            "prompt_cache_miss_tokens": 200,
                            "model": "deepseek-chat",
                            "agent_id": "s1",
                            "turn_id": "t1",
                            "source": "react",
                            "status": "success"
                        }
                    },
                    {
                        "id": "m2",
                        "role": "assistant",
                        "created_at": "2026-12-15 10:20:00",
                        "content": [{"type": "text", "text": "summary"}],
                        "ttft_ms": 1200,
                        "text_elapsed_ms": 1000,
                        "usage": {
                            "prompt_tokens": 2000,
                            "completion_tokens": 200,
                            "total_tokens": 2200,
                            "prompt_cache_hit_tokens": 1000,
                            "prompt_cache_miss_tokens": 1000,
                            "model": "gpt-5.4",
                            "agent_id": "s1",
                            "turn_id": "t2",
                            "source": "context_summary",
                            "status": "success"
                        }
                    }
                ]
            }),
        );
        // 中枢会话独立目录也应计入全局统计
        write_session(
            root.path(),
            "central/sessions",
            "central-hub",
            json!({
                "id": "central-hub",
                "created_at": "2026-12-15 14:00:00",
                "updated_at": "2026-12-15 14:05:00",
                "messages": [
                    {
                        "id": "c1",
                        "role": "assistant",
                        "created_at": "2026-12-15 14:05:00",
                        "ttft_ms": 800,
                        "text_elapsed_ms": 1000,
                        "usage": {
                            "prompt_tokens": 500,
                            "completion_tokens": 50,
                            "total_tokens": 550,
                            "prompt_cache_hit_tokens": 250,
                            "prompt_cache_miss_tokens": 250,
                            "model": "deepseek-chat",
                            "agent_id": "central-hub",
                            "source": "react",
                            "status": "failed"
                        }
                    }
                ]
            }),
        );

        let all = query_token_usage(root.path(), TokenUsageQuery::default()).unwrap();
        assert_eq!(all.global_summary.total_tokens, 3850);
        assert_eq!(all.summary.call_count, 3);
        assert_eq!(all.summary.session_count, 2);
        // 加权缓存命中率：(800 + 1000 + 250) / (1000 + 2000 + 500) = 2050 / 3500
        let rate = all.summary.cache_hit_rate.unwrap();
        assert!((rate - (2050.0 / 3500.0)).abs() < 1e-9);
        assert_eq!(all.summary.avg_ttft_ms, Some(800.0));
        assert_eq!(all.summary.p50_ttft_ms, Some(800));
        assert_eq!(all.summary.min_ttft_ms, Some(400));
        assert_eq!(all.summary.max_ttft_ms, Some(1200));
        // 加权速度：(100 + 200 + 50) tokens / 4s = 87.5 tok/s
        assert_eq!(all.summary.avg_tps, Some(87.5));
        assert_eq!(all.all_models, vec!["gpt-5.4", "deepseek-chat"]);
        assert_eq!(all.by_model.len(), 2);
        assert_eq!(all.by_model[0].model, "gpt-5.4");
        assert_eq!(all.by_model[0].stats.total_tokens, 2200);
        assert_eq!(all.by_model[1].model, "deepseek-chat");
        assert_eq!(all.by_model[1].stats.total_tokens, 1650);
        assert_eq!(all.by_model[1].stats.session_count, 2);

        // 按天聚合：12-10 和 12-15 两天，12-15 包含 2 个模型细分
        assert_eq!(all.by_time.len(), 2);
        assert_eq!(all.by_time[0].bucket, "2026-12-10");
        assert_eq!(all.by_time[0].models.len(), 1);
        assert_eq!(all.by_time[1].bucket, "2026-12-15");
        assert_eq!(all.by_time[1].models.len(), 2);

        // 过滤时间段 + 按小时聚合 + 模型过滤
        let filtered = query_token_usage(
            root.path(),
            TokenUsageQuery {
                start_time: Some("2026-12-15".to_string()),
                end_time: Some("2026-12-15".to_string()),
                models: vec!["deepseek-chat".to_string()],
                sources: vec![],
                statuses: vec![],
                granularity: TimeGranularity::Hour,
            },
        )
        .unwrap();
        assert_eq!(filtered.global_summary.total_tokens, 3850);
        assert_eq!(filtered.summary.total_tokens, 550);
        assert_eq!(filtered.by_time.len(), 1);
        assert_eq!(filtered.by_time[0].bucket, "2026-12-15 14:00");
        assert_eq!(filtered.by_time[0].label, "14:00");
        // all_models 仍保留全量列表供前端筛选切换
        assert_eq!(filtered.all_models, vec!["gpt-5.4", "deepseek-chat"]);

        // 按来源与状态过滤
        let only_summary = query_token_usage(
            root.path(),
            TokenUsageQuery {
                sources: vec!["context_summary".to_string()],
                statuses: vec!["success".to_string()],
                granularity: TimeGranularity::Month,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(only_summary.summary.total_tokens, 2200);
        assert_eq!(only_summary.by_time.len(), 1);
        assert_eq!(only_summary.by_time[0].bucket, "2026-12");
    }

    #[test]
    fn falls_back_to_legacy_session_usage_and_ignores_corrupted_files() {
        let root = tempfile::tempdir().unwrap();
        write_session(
            root.path(),
            "sessions",
            "legacy-1",
            json!({
                "id": "legacy-1",
                "created_at": "2026-11-01 10:00:00",
                "updated_at": "2026-11-02 10:00:00",
                "model_ref": "glm-5",
                "token_usage": {
                    "prompt_tokens": 300,
                    "completion_tokens": 50,
                    "total_tokens": 350
                },
                "messages": [{"id": "u1", "role": "user", "content": [{"type": "text", "text": "hi"}]}]
            }),
        );
        std::fs::write(root.path().join("sessions/broken.json"), b"{not json").unwrap();

        let report = query_token_usage(
            root.path(),
            TokenUsageQuery {
                granularity: TimeGranularity::Week,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(report.summary.total_tokens, 350);
        assert_eq!(report.by_model[0].model, "glm-5");
        assert_eq!(report.all_sources, vec!["legacy"]);
        // 2026-11-02 是周一
        assert_eq!(report.by_time[0].bucket, "2026-11-02");
        assert_eq!(report.by_time[0].label, "11-02 ~ 11-08");
    }

    #[test]
    fn rejects_invalid_time_range() {
        let root = tempfile::tempdir().unwrap();
        let err = query_token_usage(
            root.path(),
            TokenUsageQuery {
                start_time: Some("2026-12-20".to_string()),
                end_time: Some("2026-12-10".to_string()),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert!(err.contains("起始时间不能晚于结束时间"));
    }

    #[test]
    fn cache_tracks_file_modifications_deletions_and_partial_cache_hit_rate() {
        let root = tempfile::tempdir().unwrap();
        write_session(
            root.path(),
            "sessions",
            "s-cache",
            json!({
                "id": "s-cache",
                "messages": [{
                    "id": "m1",
                    "role": "assistant",
                    "created_at": "2026-12-16T02:00:00Z",
                    "ttft_ms": 600,
                    "usage": {
                        "prompt_tokens": 100,
                        "completion_tokens": 20,
                        "total_tokens": 120,
                        "prompt_cache_hit_tokens": 80,
                        "prompt_cache_miss_tokens": 20,
                        "model": "model-a",
                        "source": "react",
                        "status": "success"
                    }
                }]
            }),
        );

        let first = query_token_usage(root.path(), TokenUsageQuery::default()).unwrap();
        assert_eq!(first.summary.total_tokens, 120);
        assert_eq!(first.summary.cache_hit_rate, Some(0.8));

        // 覆盖写入不同大小的文件：新增一条不含缓存字段的调用，命中率应退回 None（避免部分统计误判）
        write_session(
            root.path(),
            "sessions",
            "s-cache",
            json!({
                "id": "s-cache",
                "messages": [
                    {
                        "id": "m1",
                        "role": "assistant",
                        "created_at": "2026-12-16 10:00:00",
                        "ttft_ms": 600,
                        "usage": {
                            "prompt_tokens": 100,
                            "completion_tokens": 20,
                            "total_tokens": 120,
                            "prompt_cache_hit_tokens": 80,
                            "prompt_cache_miss_tokens": 20,
                            "model": "model-a",
                            "source": "react",
                            "status": "success"
                        }
                    },
                    {
                        "id": "m2",
                        "role": "assistant",
                        "created_at": "2026-12-16 11:00:00",
                        "ttft_ms": 1000,
                        "usage": {
                            "prompt_tokens": 200,
                            "completion_tokens": 30,
                            "total_tokens": 230,
                            "model": "model-a",
                            "source": "react",
                            "status": "success"
                        }
                    }
                ]
            }),
        );
        let updated = query_token_usage(root.path(), TokenUsageQuery::default()).unwrap();
        assert_eq!(updated.summary.total_tokens, 350);
        assert_eq!(updated.summary.prompt_cache_hit_tokens, Some(80));
        assert_eq!(updated.summary.cache_hit_rate, None);
        assert_eq!(updated.summary.avg_ttft_ms, Some(800.0));
        assert_eq!(updated.summary.p50_ttft_ms, Some(800));

        // 删除文件后缓存应自动清理
        std::fs::remove_file(root.path().join("sessions/s-cache.json")).unwrap();
        let after_delete = query_token_usage(root.path(), TokenUsageQuery::default()).unwrap();
        assert_eq!(after_delete.summary.total_tokens, 0);
        assert_eq!(after_delete.summary.call_count, 0);
    }
}
