import type {
  ModelTokenUsageRow,
  ModelsConfigView,
  TimeGranularity,
  TokenUsageBucketStats,
} from '@/api/tauri';
import { formatTpsText, formatTtft } from './message/utils';

export type TimeRangePreset = 'today' | '7d' | '30d' | 'month' | 'all' | 'custom';
export type AggregationMode = 'by_model' | 'by_time' | 'by_model_time';
export type ChartMetric =
  | 'total_tokens'
  | 'prompt_tokens'
  | 'completion_tokens'
  | 'prompt_cache_hit_tokens'
  | 'call_count'
  | 'avg_ttft_ms';

export type ModelSortKey =
  | 'model'
  | 'call_count'
  | 'total_tokens'
  | 'prompt_tokens'
  | 'completion_tokens'
  | 'prompt_cache_hit_tokens'
  | 'cache_hit_rate'
  | 'avg_ttft_ms'
  | 'avg_tps';

export type SortDirection = 'asc' | 'desc';

export const TIME_RANGE_OPTIONS: { value: TimeRangePreset; label: string }[] = [
  { value: 'today', label: '今天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
  { value: 'month', label: '本月' },
  { value: 'all', label: '全部' },
  { value: 'custom', label: '自定义' },
];

export const GRANULARITY_OPTIONS: { value: TimeGranularity; label: string }[] = [
  { value: 'hour', label: '按小时' },
  { value: 'day', label: '按天' },
  { value: 'week', label: '按周' },
  { value: 'month', label: '按月' },
];

export const AGGREGATION_OPTIONS: { value: AggregationMode; label: string }[] = [
  { value: 'by_model', label: '按模型汇总' },
  { value: 'by_time', label: '按时间趋势' },
  { value: 'by_model_time', label: '模型 × 时间' },
];

export const CHART_METRIC_OPTIONS: { value: ChartMetric; label: string }[] = [
  { value: 'total_tokens', label: '总 Token' },
  { value: 'prompt_tokens', label: '输入 Token' },
  { value: 'completion_tokens', label: '输出 Token' },
  { value: 'prompt_cache_hit_tokens', label: '缓存命中' },
  { value: 'call_count', label: '调用次数' },
  { value: 'avg_ttft_ms', label: '平均 TTFT' },
];

/** 模型图表配色板（兼顾浅色与深色主题对比度）。 */
export const MODEL_PALETTE = [
  '#3b82f6', // blue
  '#10b981', // emerald
  '#f59e0b', // amber
  '#8b5cf6', // violet
  '#ec4899', // pink
  '#06b6d4', // cyan
  '#f97316', // orange
  '#6366f1', // indigo
];

export const exactNumber = new Intl.NumberFormat('zh-CN');
export const compactNumber = new Intl.NumberFormat('zh-CN', {
  notation: 'compact',
  maximumFractionDigits: 1,
});

export function formatLocalDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function resolveTimeRange(
  preset: TimeRangePreset,
  customStart: string,
  customEnd: string,
  now: Date = new Date(),
): { start_time: string | null; end_time: string | null } {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayStr = formatLocalDate(today);
  switch (preset) {
    case 'today':
      return { start_time: todayStr, end_time: todayStr };
    case '7d': {
      const start = new Date(today);
      start.setDate(start.getDate() - 6);
      return { start_time: formatLocalDate(start), end_time: todayStr };
    }
    case '30d': {
      const start = new Date(today);
      start.setDate(start.getDate() - 29);
      return { start_time: formatLocalDate(start), end_time: todayStr };
    }
    case 'month': {
      const start = new Date(today.getFullYear(), today.getMonth(), 1);
      return { start_time: formatLocalDate(start), end_time: todayStr };
    }
    case 'custom':
      return {
        start_time: customStart.trim() || null,
        end_time: customEnd.trim() || null,
      };
    case 'all':
    default:
      return { start_time: null, end_time: null };
  }
}

export function defaultGranularityForPreset(preset: TimeRangePreset): TimeGranularity {
  if (preset === 'today') return 'hour';
  return 'day';
}

export function formatCacheHitRate(rate?: number | null): string {
  return rate == null ? '未知' : `${(rate * 100).toFixed(1)}%`;
}

export function formatSourceLabel(source: string): string {
  switch (source) {
    case 'react':
      return '对话';
    case 'context_summary':
      return '上下文压缩';
    case 'legacy':
      return '历史会话';
    default:
      return source;
  }
}

export function formatStatusLabel(status: string): string {
  switch (status) {
    case 'success':
      return '完成';
    case 'failed':
      return '失败';
    case 'cancelled':
      return '中断';
    case 'processing':
      return '进行中';
    default:
      return status;
  }
}

export function metricValueOf(stats: TokenUsageBucketStats, metric: ChartMetric): number | null {
  switch (metric) {
    case 'total_tokens':
      return stats.total_tokens;
    case 'prompt_tokens':
      return stats.prompt_tokens;
    case 'completion_tokens':
      return stats.completion_tokens;
    case 'prompt_cache_hit_tokens':
      return stats.prompt_cache_hit_tokens ?? 0;
    case 'call_count':
      return stats.call_count;
    case 'avg_ttft_ms':
      return stats.avg_ttft_ms ?? null;
  }
}

export function formatMetricValue(
  value: number | null | undefined,
  metric: ChartMetric,
  compact = false,
): string {
  if (value == null || !Number.isFinite(value)) return '—';
  if (metric === 'avg_ttft_ms') return formatTtft(value);
  if (metric === 'call_count') return `${exactNumber.format(value)} 次`;
  return compact ? compactNumber.format(value) : exactNumber.format(value);
}

export function formatAvgTps(tps?: number | null): string {
  if (tps == null || !Number.isFinite(tps) || tps <= 0) return '—';
  return formatTpsText(tps);
}

export function formatAvgTtft(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return '—';
  return formatTtft(ms);
}

export function buildModelProviderMap(config?: ModelsConfigView): Map<string, string> {
  const map = new Map<string, string>();
  if (!config) return map;
  for (const [key, entry] of Object.entries(config.models)) {
    if (!entry?.provider) continue;
    if (!map.has(entry.model)) map.set(entry.model, entry.provider);
    if (!map.has(key)) map.set(key, entry.provider);
  }
  return map;
}

export function sortModelRows(
  rows: ModelTokenUsageRow[],
  sortKey: ModelSortKey,
  sortDir: SortDirection,
): ModelTokenUsageRow[] {
  const sign = sortDir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (sortKey === 'model') {
      return a.model.localeCompare(b.model) * sign;
    }
    const left = a[sortKey];
    const right = b[sortKey];
    const leftMissing = left == null || !Number.isFinite(left);
    const rightMissing = right == null || !Number.isFinite(right);
    if (leftMissing && rightMissing) return a.model.localeCompare(b.model);
    if (leftMissing) return 1;
    if (rightMissing) return -1;
    if (left === right) return a.model.localeCompare(b.model);
    return ((left as number) - (right as number)) * sign;
  });
}

export function colorForModel(model: string, orderedModels: string[]): string {
  const index = orderedModels.indexOf(model);
  if (index >= 0) return MODEL_PALETTE[index % MODEL_PALETTE.length];
  let hash = 0;
  for (let i = 0; i < model.length; i += 1) {
    hash = (hash * 31 + model.charCodeAt(i)) >>> 0;
  }
  return MODEL_PALETTE[hash % MODEL_PALETTE.length];
}
