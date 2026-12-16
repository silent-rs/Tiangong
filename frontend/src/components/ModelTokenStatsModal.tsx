import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import {
  ArrowDownUp,
  BarChart3,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Database,
  Filter,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
  X,
} from 'lucide-react';
import {
  api,
  type ModelTokenUsageRow,
  type ModelsConfigView,
  type TimeGranularity,
  type TimeTokenUsageBucket,
  type TokenUsageBucketStats,
  type TokenUsageReport,
} from '@/api/tauri';
import { Button } from './ui/button';
import { Badge } from './ui/badge';
import { Input } from './ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select';
import {
  AGGREGATION_OPTIONS,
  CHART_METRIC_OPTIONS,
  GRANULARITY_OPTIONS,
  TIME_RANGE_OPTIONS,
  buildModelProviderMap,
  colorForModel,
  compactNumber,
  defaultGranularityForPreset,
  exactNumber,
  formatAvgTps,
  formatAvgTtft,
  formatCacheHitRate,
  formatLocalDate,
  formatMetricValue,
  formatSourceLabel,
  formatStatusLabel,
  metricValueOf,
  resolveTimeRange,
  sortModelRows,
  type AggregationMode,
  type ChartMetric,
  type ModelSortKey,
  type SortDirection,
  type TimeRangePreset,
} from './modelTokenStatsUtils';

export interface ModelTokenStatsModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  modelsConfig?: ModelsConfigView;
  onGlobalSummaryChange?: (summary: TokenUsageBucketStats) => void;
}

const MATRIX_MAX_MODEL_COLUMNS = 6;
const OTHER_MODEL_KEY = '__other__';

export function ModelTokenStatsModal({
  open,
  onOpenChange,
  modelsConfig,
  onGlobalSummaryChange,
}: ModelTokenStatsModalProps) {
  const todayStr = useMemo(() => formatLocalDate(new Date()), []);
  const thirtyDaysAgoStr = useMemo(() => {
    const d = new Date();
    d.setDate(d.getDate() - 29);
    return formatLocalDate(d);
  }, []);

  const [preset, setPreset] = useState<TimeRangePreset>('all');
  const [customStart, setCustomStart] = useState(thirtyDaysAgoStr);
  const [customEnd, setCustomEnd] = useState(todayStr);
  const [granularity, setGranularity] = useState<TimeGranularity>('day');
  const [aggregation, setAggregation] = useState<AggregationMode>('by_model');
  const [selectedModels, setSelectedModels] = useState<string[]>([]);
  const [sourceFilter, setSourceFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<string>('all');
  const [chartMetric, setChartMetric] = useState<ChartMetric>('total_tokens');
  const [sortKey, setSortKey] = useState<ModelSortKey>('total_tokens');
  const [sortDir, setSortDir] = useState<SortDirection>('desc');
  const [matrixLayout, setMatrixLayout] = useState<'matrix' | 'detail'>('matrix');
  const [expandedBuckets, setExpandedBuckets] = useState<Set<string>>(() => new Set());
  const [timeTableDescending, setTimeTableDescending] = useState(true);
  const [modelMenuOpen, setModelMenuOpen] = useState(false);

  const [report, setReport] = useState<TokenUsageReport | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  const providerMap = useMemo(() => buildModelProviderMap(modelsConfig), [modelsConfig]);

  const query = useMemo(() => {
    const { start_time, end_time } = resolveTimeRange(preset, customStart, customEnd);
    return {
      start_time,
      end_time,
      models: selectedModels,
      sources: sourceFilter === 'all' ? [] : [sourceFilter],
      statuses: statusFilter === 'all' ? [] : [statusFilter],
      granularity,
    };
  }, [preset, customStart, customEnd, selectedModels, sourceFilter, statusFilter, granularity]);

  const loadReport = useCallback(async () => {
    const seq = ++requestSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const next = await api.getTokenUsageStats(query);
      if (seq !== requestSeqRef.current) return;
      setReport(next);
      onGlobalSummaryChange?.(next.global_summary);
    } catch (err) {
      if (seq !== requestSeqRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeqRef.current) setLoading(false);
    }
  }, [query, onGlobalSummaryChange]);

  useEffect(() => {
    if (!open) {
      setModelMenuOpen(false);
      return;
    }
    void loadReport();
  }, [open, loadReport]);

  const handlePresetChange = (nextPreset: TimeRangePreset) => {
    setPreset(nextPreset);
    setGranularity(defaultGranularityForPreset(nextPreset));
  };

  const toggleModelFilter = (model: string) => {
    setSelectedModels((prev) =>
      prev.includes(model) ? prev.filter((item) => item !== model) : [...prev, model],
    );
  };

  const resetFilters = () => {
    setPreset('all');
    setGranularity('day');
    setSelectedModels([]);
    setSourceFilter('all');
    setStatusFilter('all');
  };

  const hasActiveFilters =
    preset !== 'all' ||
    selectedModels.length > 0 ||
    sourceFilter !== 'all' ||
    statusFilter !== 'all';

  const handleSort = (key: ModelSortKey) => {
    if (sortKey === key) {
      setSortDir((prev) => (prev === 'desc' ? 'asc' : 'desc'));
    } else {
      setSortKey(key);
      setSortDir(key === 'model' ? 'asc' : 'desc');
    }
  };

  const toggleBucketExpand = (bucket: string) => {
    setExpandedBuckets((prev) => {
      const next = new Set(prev);
      if (next.has(bucket)) next.delete(bucket);
      else next.add(bucket);
      return next;
    });
  };

  const orderedModels = report?.all_models ?? [];
  const sortedModelRows = useMemo(
    () => (report ? sortModelRows(report.by_model, sortKey, sortDir) : []),
    [report, sortKey, sortDir],
  );

  const timeTableRows = useMemo(() => {
    if (!report) return [];
    return timeTableDescending ? [...report.by_time].reverse() : report.by_time;
  }, [report, timeTableDescending]);

  // 交叉矩阵 / 堆叠图展示的模型列：取当前过滤后总 Token 排名前 N 的模型。
  const activeModelsForMatrix = useMemo(() => {
    if (!report) return { primary: [] as string[], hasOther: false };
    const top = report.by_model.map((row) => row.model);
    if (top.length <= MATRIX_MAX_MODEL_COLUMNS) {
      return { primary: top, hasOther: false };
    }
    return {
      primary: top.slice(0, MATRIX_MAX_MODEL_COLUMNS),
      hasOther: true,
    };
  }, [report]);

  const scopeDescription = useMemo(() => {
    const rangeLabel =
      preset === 'custom'
        ? `${customStart || '不限'} 至 ${customEnd || '不限'}`
        : TIME_RANGE_OPTIONS.find((item) => item.value === preset)?.label ?? '全部';
    const modelLabel =
      selectedModels.length === 0
        ? '全部模型'
        : selectedModels.length === 1
          ? selectedModels[0]
          : `已选 ${selectedModels.length} 个模型`;
    const parts = [rangeLabel, modelLabel];
    if (sourceFilter !== 'all') parts.push(`来源：${formatSourceLabel(sourceFilter)}`);
    if (statusFilter !== 'all') parts.push(`状态：${formatStatusLabel(statusFilter)}`);
    return parts.join(' · ');
  }, [preset, customStart, customEnd, selectedModels, sourceFilter, statusFilter]);

  const summary = report?.summary;
  const globalTotal = report?.global_summary.total_tokens ?? 0;
  const filteredSharePct =
    summary && globalTotal > 0 ? ((summary.total_tokens / globalTotal) * 100).toFixed(1) : null;

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[80] bg-black/50" />
        <Dialog.Content
          aria-label="模型 Token 总计"
          onEscapeKeyDown={(event) => {
            if (modelMenuOpen) {
              event.preventDefault();
              setModelMenuOpen(false);
            }
          }}
          className="fixed left-1/2 top-1/2 z-[81] flex h-[88vh] max-h-[860px] w-[calc(100%_-_2rem)] max-w-5xl -translate-x-1/2 -translate-y-1/2 flex-col overflow-hidden rounded-lg border bg-background shadow-xl"
        >
          {/* 顶部标题栏 */}
          <div className="flex shrink-0 items-start justify-between gap-4 border-b px-5 py-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <BarChart3 className="h-4 w-4 text-primary shrink-0" />
                <Dialog.Title className="text-base font-semibold">模型 Token 总计</Dialog.Title>
                {report && (
                  <Badge variant="secondary" className="text-[11px] font-normal tabular-nums">
                    全量 {exactNumber.format(report.global_summary.total_tokens)} tokens
                  </Badge>
                )}
              </div>
              <Dialog.Description className="mt-1 text-xs text-muted-foreground">
                统计范围：{scopeDescription}
                {hasActiveFilters && filteredSharePct != null && (
                  <span className="ml-2 tabular-nums">（占全量 {filteredSharePct}%）</span>
                )}
              </Dialog.Description>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="h-8 w-8"
                onClick={() => void loadReport()}
                disabled={loading}
                aria-label="刷新 Token 统计"
                title="刷新统计"
              >
                <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              </Button>
              <Dialog.Close
                className="rounded p-1.5 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                aria-label="关闭模型 Token 总计"
                title="关闭"
              >
                <X className="h-4 w-4" />
              </Dialog.Close>
            </div>
          </div>

          {/* 过滤与聚合工具栏 */}
          <div className="shrink-0 space-y-2.5 border-b bg-muted/20 px-5 py-3">
            {/* 第一行：时间段预设 + 自定义日期 + 粒度 */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground shrink-0">
                <Calendar className="h-3.5 w-3.5" />
                时间段
              </span>
              <div className="inline-flex flex-wrap items-center rounded-md border bg-background p-0.5">
                {TIME_RANGE_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => handlePresetChange(opt.value)}
                    aria-pressed={preset === opt.value}
                    className={`rounded px-2.5 py-1 text-xs transition-colors ${
                      preset === opt.value
                        ? 'bg-primary text-primary-foreground font-medium'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              {preset === 'custom' && (
                <div className="flex items-center gap-1.5">
                  <Input
                    type="date"
                    aria-label="起始日期"
                    value={customStart}
                    onChange={(e) => setCustomStart(e.target.value)}
                    className="h-7 w-36 text-xs"
                  />
                  <span className="text-xs text-muted-foreground">至</span>
                  <Input
                    type="date"
                    aria-label="结束日期"
                    value={customEnd}
                    onChange={(e) => setCustomEnd(e.target.value)}
                    className="h-7 w-36 text-xs"
                  />
                </div>
              )}

              <div className="ml-auto flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">时间粒度</span>
                <div className="inline-flex items-center rounded-md border bg-background p-0.5">
                  {GRANULARITY_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => setGranularity(opt.value)}
                      aria-pressed={granularity === opt.value}
                      className={`rounded px-2 py-1 text-xs transition-colors ${
                        granularity === opt.value
                          ? 'bg-secondary text-secondary-foreground font-medium'
                          : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* 第二行：聚合方式 + 维度筛选 + 指标选择 */}
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1 text-xs text-muted-foreground shrink-0">
                <Layers className="h-3.5 w-3.5" />
                聚合方式
              </span>
              <div className="inline-flex items-center rounded-md border bg-background p-0.5">
                {AGGREGATION_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setAggregation(opt.value)}
                    aria-pressed={aggregation === opt.value}
                    className={`rounded px-2.5 py-1 text-xs transition-colors ${
                      aggregation === opt.value
                        ? 'bg-primary text-primary-foreground font-medium'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Filter className="h-3.5 w-3.5 text-muted-foreground shrink-0" />
                {orderedModels.length > 0 && (
                  <ModelMultiSelect
                    models={orderedModels}
                    selectedModels={selectedModels}
                    providerMap={providerMap}
                    open={modelMenuOpen}
                    onOpenChange={setModelMenuOpen}
                    onToggle={toggleModelFilter}
                    onClear={() => setSelectedModels([])}
                  />
                )}
                <Select value={sourceFilter} onValueChange={setSourceFilter}>
                  <SelectTrigger aria-label="按调用来源筛选" className="h-7 w-28 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="z-[90]">
                    <SelectItem value="all">全部来源</SelectItem>
                    {(report?.all_sources ?? ['react', 'context_summary']).map((src) => (
                      <SelectItem key={src} value={src}>
                        {formatSourceLabel(src)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>

                <Select value={statusFilter} onValueChange={setStatusFilter}>
                  <SelectTrigger aria-label="按调用状态筛选" className="h-7 w-24 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="z-[90]">
                    <SelectItem value="all">全部状态</SelectItem>
                    <SelectItem value="success">完成</SelectItem>
                    <SelectItem value="failed">失败</SelectItem>
                    <SelectItem value="cancelled">中断</SelectItem>
                  </SelectContent>
                </Select>

                <Select value={chartMetric} onValueChange={(v) => setChartMetric(v as ChartMetric)}>
                  <SelectTrigger aria-label="切换图表指标" className="h-7 w-28 text-xs">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="z-[90]">
                    {CHART_METRIC_OPTIONS.map((opt) => (
                      <SelectItem key={opt.value} value={opt.value}>
                        {opt.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {hasActiveFilters && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="ml-auto h-7 px-2 text-xs text-muted-foreground"
                  onClick={resetFilters}
                >
                  <RotateCcw className="mr-1 h-3 w-3" />
                  重置筛选
                </Button>
              )}
            </div>
          </div>

          {/* 主体滚动区 */}
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {error && (
              <div className="flex items-center justify-between rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
                <span>加载 Token 统计失败：{error}</span>
                <Button type="button" size="sm" variant="outline" className="h-6 text-xs" onClick={() => void loadReport()}>
                  重试
                </Button>
              </div>
            )}

            {loading && !report ? (
              <div className="flex items-center justify-center py-16 text-sm text-muted-foreground">
                <Loader2 className="mr-2 h-4 w-4 animate-spin text-primary" />
                正在统计历史会话 Token 用量...
              </div>
            ) : !report || report.summary.call_count === 0 ? (
              <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed py-16 text-center">
                <BarChart3 className="h-8 w-8 text-muted-foreground/40" />
                <div className="text-sm font-medium text-muted-foreground">
                  {hasActiveFilters ? '当前筛选条件下暂无 Token 用量记录' : '暂无历史 Token 用量记录'}
                </div>
                <p className="text-xs text-muted-foreground/80">
                  {hasActiveFilters
                    ? '可尝试放宽时间段、模型或状态筛选条件。'
                    : '完成对话调用后，系统将自动汇总各模型的 Token 消耗与 TTFT 指标。'}
                </p>
                {hasActiveFilters && (
                  <Button type="button" size="sm" variant="outline" className="mt-2 h-7 text-xs" onClick={resetFilters}>
                    <RotateCcw className="mr-1 h-3 w-3" />
                    查看全部数据
                  </Button>
                )}
              </div>
            ) : (
              <div className={`space-y-4 transition-opacity ${loading ? 'opacity-60' : 'opacity-100'}`}>
                {/* 总览 KPI 卡片 */}
                <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                  <SummaryKpiCard
                    label="总 Token"
                    value={exactNumber.format(report.summary.total_tokens)}
                    sub={`输入 ${compactNumber.format(report.summary.prompt_tokens)} · 输出 ${compactNumber.format(report.summary.completion_tokens)}`}
                    title={`输入 ${exactNumber.format(report.summary.prompt_tokens)} · 输出 ${exactNumber.format(report.summary.completion_tokens)}`}
                  />
                  <SummaryKpiCard
                    label="调用 / 会话"
                    value={`${exactNumber.format(report.summary.call_count)} 次`}
                    sub={`${exactNumber.format(report.summary.session_count)} 个会话 · ${report.by_model.length} 个模型`}
                  />
                  <SummaryKpiCard
                    icon={<Database className="h-3.5 w-3.5 text-muted-foreground" />}
                    label="缓存命中率"
                    value={formatCacheHitRate(report.summary.cache_hit_rate)}
                    sub={
                      report.summary.prompt_cache_hit_tokens != null
                        ? `命中 ${compactNumber.format(report.summary.prompt_cache_hit_tokens)} tokens${report.summary.cache_hit_rate == null ? '（部分统计）' : ''}`
                        : '无缓存统计'
                    }
                  />
                  <SummaryKpiCard
                    icon={<Clock className="h-3.5 w-3.5 text-muted-foreground" />}
                    label="平均 TTFT"
                    value={formatAvgTtft(report.summary.avg_ttft_ms)}
                    sub={
                      [
                        report.summary.p50_ttft_ms != null ? `P50 ${formatAvgTtft(report.summary.p50_ttft_ms)}` : null,
                        report.summary.avg_tps != null ? `均值 ${formatAvgTps(report.summary.avg_tps)}` : null,
                      ]
                        .filter(Boolean)
                        .join(' · ') || '暂无延迟与速度统计'
                    }
                    title={
                      report.summary.ttft_sample_count > 0
                        ? `基于 ${report.summary.ttft_sample_count} 次含 TTFT 调用（最小 ${formatAvgTtft(report.summary.min_ttft_ms)} · 最大 ${formatAvgTtft(report.summary.max_ttft_ms)}）`
                        : undefined
                    }
                  />
                </div>

                {/* 聚合视图 1：按模型汇总 */}
                {aggregation === 'by_model' && (
                  <ByModelAggregationView
                    rows={sortedModelRows}
                    summary={report.summary}
                    orderedModels={orderedModels}
                    providerMap={providerMap}
                    chartMetric={chartMetric}
                    sortKey={sortKey}
                    sortDir={sortDir}
                    onSort={handleSort}
                    onSelectModel={(model) => setSelectedModels([model])}
                  />
                )}

                {/* 聚合视图 2：按时间趋势 */}
                {aggregation === 'by_time' && (
                  <ByTimeAggregationView
                    chartBuckets={report.by_time}
                    tableBuckets={timeTableRows}
                    chartMetric={chartMetric}
                    orderedModels={orderedModels}
                    expandedBuckets={expandedBuckets}
                    onToggleExpand={toggleBucketExpand}
                    timeTableDescending={timeTableDescending}
                    onToggleTimeOrder={() => setTimeTableDescending((prev) => !prev)}
                  />
                )}

                {/* 聚合视图 3：模型 × 时间 */}
                {aggregation === 'by_model_time' && (
                  <ByModelTimeAggregationView
                    chartBuckets={report.by_time}
                    tableBuckets={timeTableRows}
                    primaryModels={activeModelsForMatrix.primary}
                    hasOther={activeModelsForMatrix.hasOther}
                    orderedModels={orderedModels}
                    chartMetric={chartMetric}
                    layout={matrixLayout}
                    onLayoutChange={setMatrixLayout}
                    timeTableDescending={timeTableDescending}
                    onToggleTimeOrder={() => setTimeTableDescending((prev) => !prev)}
                  />
                )}
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function ModelMultiSelect({
  models,
  selectedModels,
  providerMap,
  open,
  onOpenChange,
  onToggle,
  onClear,
}: {
  models: string[];
  selectedModels: string[];
  providerMap: Map<string, string>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onToggle: (model: string) => void;
  onClear: () => void;
}) {
  const [keyword, setKeyword] = useState('');
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setKeyword('');
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        onOpenChange(false);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [open, onOpenChange]);

  const filteredModels = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    if (!q) return models;
    return models.filter((model) => {
      if (model.toLowerCase().includes(q)) return true;
      const provider = providerMap.get(model);
      return provider ? provider.toLowerCase().includes(q) : false;
    });
  }, [models, keyword, providerMap]);

  const selectedCount = selectedModels.length;
  const triggerTitle =
    selectedCount === 0
      ? `全部模型（共 ${models.length} 个）`
      : `已选 ${selectedCount} 个模型：${selectedModels.join('、')}`;

  return (
    <div ref={containerRef} className="relative inline-flex items-center">
      <button
        type="button"
        aria-label="筛选模型"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={triggerTitle}
        onClick={() => onOpenChange(!open)}
        className={`inline-flex h-7 items-center gap-1.5 border bg-background px-2.5 text-xs transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
          selectedCount > 0
            ? 'rounded-l-md border-primary/50 bg-primary/5 text-foreground font-medium'
            : 'rounded-md border-input text-foreground'
        }`}
      >
        {selectedCount === 0 ? (
          <>
            <span>全部模型</span>
            <span className="text-[11px] text-muted-foreground tabular-nums">({models.length})</span>
          </>
        ) : selectedCount === 1 ? (
          <>
            <span
              className="h-2 w-2 shrink-0 rounded-full"
              style={{ backgroundColor: colorForModel(selectedModels[0], models) }}
              aria-hidden="true"
            />
            <span className="max-w-36 truncate">{selectedModels[0]}</span>
          </>
        ) : (
          <>
            <span className="inline-flex items-center -space-x-1" aria-hidden="true">
              {selectedModels.slice(0, 3).map((model) => (
                <span
                  key={model}
                  className="h-2 w-2 rounded-full ring-1 ring-background"
                  style={{ backgroundColor: colorForModel(model, models) }}
                />
              ))}
            </span>
            <span className="tabular-nums">已选 {selectedCount} 个模型</span>
          </>
        )}
        <ChevronDown className={`h-3.5 w-3.5 text-muted-foreground transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {selectedCount > 0 && (
        <button
          type="button"
          aria-label="清空模型筛选"
          title="清空模型筛选"
          onClick={onClear}
          className="inline-flex h-7 items-center rounded-r-md border border-l-0 border-primary/50 bg-primary/5 px-1.5 text-muted-foreground hover:bg-primary/10 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <X className="h-3 w-3" />
        </button>
      )}

      {open && (
        <div
          role="listbox"
          aria-label="模型多选列表"
          aria-multiselectable="true"
          className="absolute left-0 top-full z-[90] mt-1 w-72 overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-lg"
        >
          <div className="flex items-center gap-1.5 border-b px-2.5 py-1.5">
            <Search className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <input
              type="text"
              value={keyword}
              onChange={(e) => setKeyword(e.target.value)}
              placeholder={`搜索模型（共 ${models.length} 个）...`}
              aria-label="搜索模型"
              autoFocus
              className="h-6 w-full bg-transparent text-xs outline-none placeholder:text-muted-foreground"
            />
            {keyword && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setKeyword('')}
                className="text-muted-foreground hover:text-foreground"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>

          <div className="flex items-center justify-between border-b bg-muted/20 px-2.5 py-1 text-[11px]">
            <button
              type="button"
              onClick={onClear}
              className={`inline-flex items-center gap-1 hover:text-foreground ${
                selectedCount === 0 ? 'font-medium text-primary' : 'text-muted-foreground'
              }`}
            >
              <span>全部模型</span>
              <span className="tabular-nums">({models.length})</span>
            </button>
            {selectedCount > 0 && (
              <button
                type="button"
                onClick={onClear}
                className="text-muted-foreground hover:text-foreground"
              >
                清空已选 ({selectedCount})
              </button>
            )}
          </div>

          <div className="max-h-56 overflow-y-auto p-1">
            {filteredModels.length === 0 ? (
              <div className="py-6 text-center text-xs text-muted-foreground">未找到匹配的模型</div>
            ) : (
              filteredModels.map((model) => {
                const selected = selectedModels.includes(model);
                const provider = providerMap.get(model);
                return (
                  <button
                    key={model}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    onClick={() => onToggle(model)}
                    className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs transition-colors ${
                      selected ? 'bg-primary/10 text-foreground' : 'hover:bg-muted/70'
                    }`}
                  >
                    <span
                      className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-sm border ${
                        selected
                          ? 'border-primary bg-primary text-primary-foreground'
                          : 'border-muted-foreground/40'
                      }`}
                    >
                      {selected && <Check className="h-2.5 w-2.5" />}
                    </span>
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: colorForModel(model, models) }}
                      aria-hidden="true"
                    />
                    <span className="min-w-0 flex-1 truncate" title={model}>
                      {model}
                    </span>
                    {provider && (
                      <Badge variant="outline" className="h-4 shrink-0 px-1 text-[10px] font-normal">
                        {provider}
                      </Badge>
                    )}
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function SummaryKpiCard({
  label,
  value,
  sub,
  icon,
  title,
}: {
  label: string;
  value: string;
  sub: string;
  icon?: React.ReactNode;
  title?: string;
}) {
  return (
    <div className="rounded-lg border bg-card px-3.5 py-2.5" title={title}>
      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
        {icon}
        <span>{label}</span>
      </div>
      <div className="mt-1 truncate text-lg font-semibold tabular-nums">{value}</div>
      <div className="mt-0.5 truncate text-[11px] text-muted-foreground tabular-nums">{sub}</div>
    </div>
  );
}

function ByModelAggregationView({
  rows,
  summary,
  orderedModels,
  providerMap,
  chartMetric,
  sortKey,
  sortDir,
  onSort,
  onSelectModel,
}: {
  rows: ModelTokenUsageRow[];
  summary: TokenUsageBucketStats;
  orderedModels: string[];
  providerMap: Map<string, string>;
  chartMetric: ChartMetric;
  sortKey: ModelSortKey;
  sortDir: SortDirection;
  onSort: (key: ModelSortKey) => void;
  onSelectModel: (model: string) => void;
}) {
  const metricLabel = CHART_METRIC_OPTIONS.find((item) => item.value === chartMetric)?.label ?? '总 Token';
  const metricValues = rows.map((row) => metricValueOf(row, chartMetric) ?? 0);
  const maxVal = Math.max(...metricValues, 1);
  const sumTokens = summary.total_tokens || 1;
  const isAdditiveMetric = chartMetric !== 'avg_ttft_ms';
  const totalMetric = metricValues.reduce((acc, v) => acc + v, 0) || 1;

  const sortHeader = (key: ModelSortKey, label: string, title?: string) => (
    <th key={key} className="whitespace-nowrap px-2.5 py-2 font-medium" title={title}>
      <button
        type="button"
        onClick={() => onSort(key)}
        className="inline-flex items-center gap-1 hover:text-foreground"
      >
        <span>{label}</span>
        {sortKey === key && (
          <span className="text-[10px] text-primary">{sortDir === 'desc' ? '↓' : '↑'}</span>
        )}
      </button>
    </th>
  );

  return (
    <div className="space-y-4">
      {/* 占比分布条 */}
      <div className="rounded-lg border bg-card p-3.5 space-y-3">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium">各模型分布（{metricLabel}）</span>
          <span className="text-muted-foreground tabular-nums">共 {rows.length} 个模型</span>
        </div>

        {isAdditiveMetric && rows.length > 1 && (
          <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-muted">
            {rows.map((row) => {
              const val = metricValueOf(row, chartMetric) ?? 0;
              if (val <= 0) return null;
              const pct = (val / totalMetric) * 100;
              return (
                <div
                  key={row.model}
                  style={{
                    width: `${pct}%`,
                    backgroundColor: colorForModel(row.model, orderedModels),
                  }}
                  title={`${row.model}: ${formatMetricValue(val, chartMetric)} (${pct.toFixed(1)}%)`}
                />
              );
            })}
          </div>
        )}

        <div className="space-y-2">
          {rows.slice(0, 8).map((row) => {
            const val = metricValueOf(row, chartMetric);
            const widthPct = val != null && val > 0 ? Math.max((val / maxVal) * 100, 1.5) : 0;
            const sharePct = isAdditiveMetric && val != null ? (val / totalMetric) * 100 : null;
            return (
              <div key={row.model} className="space-y-1">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span
                      className="h-2.5 w-2.5 shrink-0 rounded-full"
                      style={{ backgroundColor: colorForModel(row.model, orderedModels) }}
                    />
                    <button
                      type="button"
                      onClick={() => onSelectModel(row.model)}
                      className="truncate font-medium hover:text-primary hover:underline"
                      title={`点击仅查看 ${row.model}`}
                    >
                      {row.model}
                    </button>
                    {providerMap.get(row.model) && (
                      <Badge variant="outline" className="h-4 px-1.5 text-[10px] font-normal">
                        {providerMap.get(row.model)}
                      </Badge>
                    )}
                  </div>
                  <div className="shrink-0 text-muted-foreground tabular-nums">
                    {formatMetricValue(val, chartMetric)}
                    {sharePct != null && <span className="ml-1.5 opacity-75">({sharePct.toFixed(1)}%)</span>}
                  </div>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted/70">
                  <div
                    className="h-full rounded-full transition-all"
                    style={{
                      width: `${widthPct}%`,
                      backgroundColor: colorForModel(row.model, orderedModels),
                    }}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* 按模型明细表 */}
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full min-w-[820px] text-left text-xs tabular-nums">
          <thead className="border-b bg-muted/40 text-muted-foreground">
            <tr>
              {sortHeader('model', '模型')}
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">占比</th>
              {sortHeader('call_count', '调用')}
              {sortHeader('total_tokens', '总 Token')}
              {sortHeader('prompt_tokens', '输入')}
              {sortHeader('completion_tokens', '输出')}
              {sortHeader('prompt_cache_hit_tokens', '缓存命中')}
              {sortHeader('cache_hit_rate', '命中率')}
              {sortHeader('avg_ttft_ms', '平均 TTFT', '首字延迟均值（含排队与 prefill）')}
              {sortHeader('avg_tps', '平均速度', '加权 decode 吞吐（tokens/s）')}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const share = (row.total_tokens / sumTokens) * 100;
              const provider = providerMap.get(row.model);
              return (
                <tr key={row.model} className="border-b border-border/40 hover:bg-muted/30">
                  <td className="max-w-56 px-2.5 py-2">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: colorForModel(row.model, orderedModels) }}
                      />
                      <button
                        type="button"
                        onClick={() => onSelectModel(row.model)}
                        className="truncate font-medium hover:text-primary hover:underline"
                        title={
                          row.last_used_at
                            ? `${row.model} · 最近使用 ${row.last_used_at}（点击聚焦）`
                            : `${row.model}（点击聚焦）`
                        }
                      >
                        {row.model}
                      </button>
                      {provider && (
                        <Badge variant="secondary" className="h-4 px-1 text-[10px] font-normal shrink-0">
                          {provider}
                        </Badge>
                      )}
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{share.toFixed(1)}%</td>
                  <td className="whitespace-nowrap px-2.5 py-2">{exactNumber.format(row.call_count)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 font-medium">{exactNumber.format(row.total_tokens)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{exactNumber.format(row.prompt_tokens)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{exactNumber.format(row.completion_tokens)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">
                    {row.prompt_cache_hit_tokens == null ? '未知' : exactNumber.format(row.prompt_cache_hit_tokens)}
                  </td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{formatCacheHitRate(row.cache_hit_rate)}</td>
                  <td
                    className="whitespace-nowrap px-2.5 py-2"
                    title={
                      row.ttft_sample_count > 0
                        ? `P50 ${formatAvgTtft(row.p50_ttft_ms)} · 最小 ${formatAvgTtft(row.min_ttft_ms)} · 最大 ${formatAvgTtft(row.max_ttft_ms)}（${row.ttft_sample_count} 次）`
                        : '无首字延迟数据'
                    }
                  >
                    {formatAvgTtft(row.avg_ttft_ms)}
                  </td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{formatAvgTps(row.avg_tps)}</td>
                </tr>
              );
            })}
          </tbody>
          <tfoot className="border-t bg-muted/30 font-medium">
            <tr>
              <td className="px-2.5 py-2">合计（{rows.length} 个模型）</td>
              <td className="px-2.5 py-2">100.0%</td>
              <td className="px-2.5 py-2">{exactNumber.format(summary.call_count)}</td>
              <td className="px-2.5 py-2">{exactNumber.format(summary.total_tokens)}</td>
              <td className="px-2.5 py-2">{exactNumber.format(summary.prompt_tokens)}</td>
              <td className="px-2.5 py-2">{exactNumber.format(summary.completion_tokens)}</td>
              <td className="px-2.5 py-2">
                {summary.prompt_cache_hit_tokens == null ? '未知' : exactNumber.format(summary.prompt_cache_hit_tokens)}
              </td>
              <td className="px-2.5 py-2">{formatCacheHitRate(summary.cache_hit_rate)}</td>
              <td className="px-2.5 py-2">{formatAvgTtft(summary.avg_ttft_ms)}</td>
              <td className="px-2.5 py-2">{formatAvgTps(summary.avg_tps)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  );
}

function ByTimeAggregationView({
  chartBuckets,
  tableBuckets,
  chartMetric,
  orderedModels,
  expandedBuckets,
  onToggleExpand,
  timeTableDescending,
  onToggleTimeOrder,
}: {
  chartBuckets: TimeTokenUsageBucket[];
  tableBuckets: TimeTokenUsageBucket[];
  chartMetric: ChartMetric;
  orderedModels: string[];
  expandedBuckets: Set<string>;
  onToggleExpand: (bucket: string) => void;
  timeTableDescending: boolean;
  onToggleTimeOrder: () => void;
}) {
  const metricLabel = CHART_METRIC_OPTIONS.find((item) => item.value === chartMetric)?.label ?? '总 Token';
  const values = chartBuckets.map((bucket) => metricValueOf(bucket, chartMetric) ?? 0);
  const maxVal = Math.max(...values, 1);

  return (
    <div className="space-y-4">
      {/* 时间柱状趋势图 */}
      <div className="rounded-lg border bg-card p-3.5 space-y-2.5">
        <div className="flex items-center justify-between text-xs">
          <span className="font-medium">时间趋势（{metricLabel}）</span>
          <span className="text-muted-foreground tabular-nums">
            共 {chartBuckets.length} 个时间段 · 峰值 {formatMetricValue(maxVal, chartMetric, true)}
          </span>
        </div>
        <div className="overflow-x-auto pb-1">
          <div className="flex h-40 min-w-full items-end gap-1.5 pt-4">
            {chartBuckets.map((bucket) => {
              const val = metricValueOf(bucket, chartMetric);
              const heightPct = val != null && val > 0 ? Math.max((val / maxVal) * 100, 3) : 0;
              const tooltip = [
                `${bucket.bucket} (${bucket.label})`,
                `${metricLabel}: ${formatMetricValue(val, chartMetric)}`,
                `调用 ${bucket.call_count} 次 · 活跃模型 ${bucket.models.length} 个`,
                bucket.avg_ttft_ms != null ? `平均 TTFT ${formatAvgTtft(bucket.avg_ttft_ms)}` : null,
              ]
                .filter(Boolean)
                .join('\n');
              return (
                <div
                  key={bucket.bucket}
                  className="group flex h-full min-w-[36px] flex-1 flex-col items-center justify-end gap-1"
                  title={tooltip}
                >
                  <div className="flex w-full flex-1 items-end justify-center">
                    <div
                      className="w-full max-w-9 rounded-t bg-primary/80 transition-colors group-hover:bg-primary"
                      style={{ height: `${heightPct}%` }}
                    />
                  </div>
                  <span className="w-full truncate text-center text-[10px] text-muted-foreground tabular-nums">
                    {bucket.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 按时间段明细表（支持展开查看该时段各模型构成） */}
      <div className="overflow-x-auto rounded-lg border">
        <table className="w-full min-w-[820px] text-left text-xs tabular-nums">
          <thead className="border-b bg-muted/40 text-muted-foreground">
            <tr>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">
                <button
                  type="button"
                  onClick={onToggleTimeOrder}
                  className="inline-flex items-center gap-1 hover:text-foreground"
                  title="切换时间排序"
                >
                  <span>时间段</span>
                  <ArrowDownUp className="h-3 w-3" />
                  <span className="text-[10px]">{timeTableDescending ? '最新优先' : '时间升序'}</span>
                </button>
              </th>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">模型数</th>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">调用</th>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">总 Token</th>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">输入</th>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">输出</th>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">缓存命中</th>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">命中率</th>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">平均 TTFT</th>
              <th className="whitespace-nowrap px-2.5 py-2 font-medium">平均速度</th>
            </tr>
          </thead>
          <tbody>
            {tableBuckets.map((bucket) => {
              const expanded = expandedBuckets.has(bucket.bucket);
              return (
                <Fragment key={bucket.bucket}>
                  <tr
                    className="cursor-pointer border-b border-border/40 hover:bg-muted/30"
                    onClick={() => onToggleExpand(bucket.bucket)}
                  >
                    <td className="whitespace-nowrap px-2.5 py-2 font-medium" title={bucket.bucket}>
                      <span className="inline-flex items-center gap-1">
                        {expanded ? (
                          <ChevronDown className="h-3.5 w-3.5 text-muted-foreground" />
                        ) : (
                          <ChevronRight className="h-3.5 w-3.5 text-muted-foreground" />
                        )}
                        {bucket.label}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{bucket.models.length}</td>
                    <td className="whitespace-nowrap px-2.5 py-2">{exactNumber.format(bucket.call_count)}</td>
                    <td className="whitespace-nowrap px-2.5 py-2 font-medium">{exactNumber.format(bucket.total_tokens)}</td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{exactNumber.format(bucket.prompt_tokens)}</td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{exactNumber.format(bucket.completion_tokens)}</td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">
                      {bucket.prompt_cache_hit_tokens == null ? '未知' : exactNumber.format(bucket.prompt_cache_hit_tokens)}
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{formatCacheHitRate(bucket.cache_hit_rate)}</td>
                    <td className="whitespace-nowrap px-2.5 py-2">{formatAvgTtft(bucket.avg_ttft_ms)}</td>
                    <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{formatAvgTps(bucket.avg_tps)}</td>
                  </tr>
                  {expanded &&
                    bucket.models.map((row) => (
                      <tr key={`${bucket.bucket}::${row.model}`} className="border-b border-border/20 bg-muted/15 text-muted-foreground">
                        <td className="whitespace-nowrap py-1.5 pl-7 pr-2.5" colSpan={2}>
                          <span className="inline-flex items-center gap-1.5">
                            <span
                              className="h-2 w-2 shrink-0 rounded-full"
                              style={{ backgroundColor: colorForModel(row.model, orderedModels) }}
                            />
                            <span className="text-foreground">{row.model}</span>
                          </span>
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5">{exactNumber.format(row.call_count)}</td>
                        <td className="whitespace-nowrap px-2.5 py-1.5">{exactNumber.format(row.total_tokens)}</td>
                        <td className="whitespace-nowrap px-2.5 py-1.5">{exactNumber.format(row.prompt_tokens)}</td>
                        <td className="whitespace-nowrap px-2.5 py-1.5">{exactNumber.format(row.completion_tokens)}</td>
                        <td className="whitespace-nowrap px-2.5 py-1.5">
                          {row.prompt_cache_hit_tokens == null ? '未知' : exactNumber.format(row.prompt_cache_hit_tokens)}
                        </td>
                        <td className="whitespace-nowrap px-2.5 py-1.5">{formatCacheHitRate(row.cache_hit_rate)}</td>
                        <td className="whitespace-nowrap px-2.5 py-1.5">{formatAvgTtft(row.avg_ttft_ms)}</td>
                        <td className="whitespace-nowrap px-2.5 py-1.5">{formatAvgTps(row.avg_tps)}</td>
                      </tr>
                    ))}
                </Fragment>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function ByModelTimeAggregationView({
  chartBuckets,
  tableBuckets,
  primaryModels,
  hasOther,
  orderedModels,
  chartMetric,
  layout,
  onLayoutChange,
  timeTableDescending,
  onToggleTimeOrder,
}: {
  chartBuckets: TimeTokenUsageBucket[];
  tableBuckets: TimeTokenUsageBucket[];
  primaryModels: string[];
  hasOther: boolean;
  orderedModels: string[];
  chartMetric: ChartMetric;
  layout: 'matrix' | 'detail';
  onLayoutChange: (layout: 'matrix' | 'detail') => void;
  timeTableDescending: boolean;
  onToggleTimeOrder: () => void;
}) {
  const metricLabel = CHART_METRIC_OPTIONS.find((item) => item.value === chartMetric)?.label ?? '总 Token';
  const isStacked = chartMetric !== 'avg_ttft_ms';
  const columnKeys = hasOther ? [...primaryModels, OTHER_MODEL_KEY] : primaryModels;
  const primarySet = useMemo(() => new Set(primaryModels), [primaryModels]);

  const bucketColumnValue = useCallback(
    (bucket: TimeTokenUsageBucket, colKey: string): number | null => {
      if (colKey !== OTHER_MODEL_KEY) {
        const match = bucket.models.find((m) => m.model === colKey);
        return match ? metricValueOf(match, chartMetric) : null;
      }
      const others = bucket.models.filter((m) => !primarySet.has(m.model));
      if (others.length === 0) return null;
      if (chartMetric === 'avg_ttft_ms') {
        const samples = others.filter((m) => m.avg_ttft_ms != null && m.ttft_sample_count > 0);
        if (samples.length === 0) return null;
        const weighted = samples.reduce((acc, m) => acc + (m.avg_ttft_ms ?? 0) * m.ttft_sample_count, 0);
        const count = samples.reduce((acc, m) => acc + m.ttft_sample_count, 0);
        return count > 0 ? weighted / count : null;
      }
      return others.reduce((acc, m) => acc + (metricValueOf(m, chartMetric) ?? 0), 0);
    },
    [chartMetric, primarySet],
  );

  const chartMax = useMemo(() => {
    let peak = 1;
    for (const bucket of chartBuckets) {
      if (isStacked) {
        const total = columnKeys.reduce((acc, key) => acc + (bucketColumnValue(bucket, key) ?? 0), 0);
        if (total > peak) peak = total;
      } else {
        for (const key of columnKeys) {
          const val = bucketColumnValue(bucket, key) ?? 0;
          if (val > peak) peak = val;
        }
      }
    }
    return peak;
  }, [chartBuckets, columnKeys, isStacked, bucketColumnValue]);

  const detailRows = useMemo(
    () =>
      tableBuckets.flatMap((bucket) =>
        bucket.models.map((modelRow) => ({
          bucket: bucket.bucket,
          label: bucket.label,
          modelRow,
        })),
      ),
    [tableBuckets],
  );

  const colorForColumn = (colKey: string) =>
    colKey === OTHER_MODEL_KEY ? '#94a3b8' : colorForModel(colKey, orderedModels);

  const labelForColumn = (colKey: string) => (colKey === OTHER_MODEL_KEY ? '其他模型' : colKey);

  return (
    <div className="space-y-4">
      {/* 堆叠 / 分组对比图 */}
      <div className="rounded-lg border bg-card p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-medium">
            模型 × 时间{isStacked ? '堆叠分布' : '分组对比'}（{metricLabel}）
          </span>
          <div className="flex flex-wrap items-center gap-2.5">
            {columnKeys.map((key) => (
              <span key={key} className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                <span
                  className="h-2 w-2 rounded-full"
                  style={{ backgroundColor: colorForColumn(key) }}
                />
                <span className="max-w-28 truncate">{labelForColumn(key)}</span>
              </span>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto pb-1">
          <div className="flex h-40 min-w-full items-end gap-2 pt-4">
            {chartBuckets.map((bucket) => {
              const segments = columnKeys
                .map((key) => ({
                  key,
                  label: labelForColumn(key),
                  color: colorForColumn(key),
                  value: bucketColumnValue(bucket, key),
                }))
                .filter((seg) => seg.value != null && seg.value > 0);
              const totalVal = segments.reduce((acc, s) => acc + (s.value ?? 0), 0);
              const tooltipLines = [
                `${bucket.bucket} (${bucket.label})`,
                ...segments.map((seg) => `${seg.label}: ${formatMetricValue(seg.value, chartMetric)}`),
              ];
              return (
                <div
                  key={bucket.bucket}
                  className="flex h-full min-w-[42px] flex-1 flex-col items-center justify-end gap-1"
                  title={tooltipLines.join('\n')}
                >
                  <div className="flex w-full flex-1 items-end justify-center">
                    {isStacked ? (
                      <div
                        className="flex w-full max-w-9 flex-col-reverse overflow-hidden rounded-t"
                        style={{ height: `${totalVal > 0 ? Math.max((totalVal / chartMax) * 100, 3) : 0}%` }}
                      >
                        {segments.map((seg) => (
                          <div
                            key={seg.key}
                            style={{
                              height: `${((seg.value ?? 0) / (totalVal || 1)) * 100}%`,
                              backgroundColor: seg.color,
                            }}
                          />
                        ))}
                      </div>
                    ) : (
                      <div className="flex h-full w-full items-end justify-center gap-0.5">
                        {segments.map((seg) => (
                          <div
                            key={seg.key}
                            className="w-2.5 rounded-t"
                            style={{
                              height: `${Math.max(((seg.value ?? 0) / chartMax) * 100, 4)}%`,
                              backgroundColor: seg.color,
                            }}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                  <span className="w-full truncate text-center text-[10px] text-muted-foreground tabular-nums">
                    {bucket.label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* 子视图切换：交叉矩阵 vs 完整明细 */}
      <div className="flex items-center justify-between gap-2">
        <div className="inline-flex items-center rounded-md border bg-background p-0.5">
          <button
            type="button"
            onClick={() => onLayoutChange('matrix')}
            aria-pressed={layout === 'matrix'}
            className={`rounded px-2.5 py-1 text-xs transition-colors ${
              layout === 'matrix'
                ? 'bg-secondary text-secondary-foreground font-medium'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            交叉矩阵（{metricLabel}）
          </button>
          <button
            type="button"
            onClick={() => onLayoutChange('detail')}
            aria-pressed={layout === 'detail'}
            className={`rounded px-2.5 py-1 text-xs transition-colors ${
              layout === 'detail'
                ? 'bg-secondary text-secondary-foreground font-medium'
                : 'text-muted-foreground hover:bg-muted hover:text-foreground'
            }`}
          >
            分组明细（{detailRows.length} 行）
          </button>
        </div>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-7 px-2 text-xs text-muted-foreground"
          onClick={onToggleTimeOrder}
        >
          <ArrowDownUp className="mr-1 h-3 w-3" />
          {timeTableDescending ? '最新优先' : '时间升序'}
        </Button>
      </div>

      {layout === 'matrix' ? (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[680px] text-left text-xs tabular-nums">
            <thead className="border-b bg-muted/40 text-muted-foreground">
              <tr>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">时间段</th>
                {columnKeys.map((colKey) => (
                  <th key={colKey} className="whitespace-nowrap px-2.5 py-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 rounded-full shrink-0"
                        style={{ backgroundColor: colorForColumn(colKey) }}
                      />
                      <span className="max-w-36 truncate">{labelForColumn(colKey)}</span>
                    </span>
                  </th>
                ))}
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">
                  {chartMetric === 'avg_ttft_ms' ? '整体均值' : '时段合计'}
                </th>
              </tr>
            </thead>
            <tbody>
              {tableBuckets.map((bucket) => (
                <tr key={bucket.bucket} className="border-b border-border/40 hover:bg-muted/30">
                  <td className="whitespace-nowrap px-2.5 py-2 font-medium" title={bucket.bucket}>
                    {bucket.label}
                  </td>
                  {columnKeys.map((colKey) => {
                    const val = bucketColumnValue(bucket, colKey);
                    return (
                      <td key={colKey} className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">
                        {formatMetricValue(val, chartMetric)}
                      </td>
                    );
                  })}
                  <td className="whitespace-nowrap px-2.5 py-2 font-medium">
                    {formatMetricValue(metricValueOf(bucket, chartMetric), chartMetric)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border">
          <table className="w-full min-w-[820px] text-left text-xs tabular-nums">
            <thead className="border-b bg-muted/40 text-muted-foreground">
              <tr>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">时间段</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">模型</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">调用</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">总 Token</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">输入</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">输出</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">命中率</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">平均 TTFT</th>
                <th className="whitespace-nowrap px-2.5 py-2 font-medium">平均速度</th>
              </tr>
            </thead>
            <tbody>
              {detailRows.map(({ bucket, label, modelRow }) => (
                <tr key={`${bucket}::${modelRow.model}`} className="border-b border-border/40 hover:bg-muted/30">
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground" title={bucket}>
                    {label}
                  </td>
                  <td className="whitespace-nowrap px-2.5 py-2 font-medium">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="h-2 w-2 shrink-0 rounded-full"
                        style={{ backgroundColor: colorForModel(modelRow.model, orderedModels) }}
                      />
                      {modelRow.model}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-2.5 py-2">{exactNumber.format(modelRow.call_count)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 font-medium">{exactNumber.format(modelRow.total_tokens)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{exactNumber.format(modelRow.prompt_tokens)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{exactNumber.format(modelRow.completion_tokens)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{formatCacheHitRate(modelRow.cache_hit_rate)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2">{formatAvgTtft(modelRow.avg_ttft_ms)}</td>
                  <td className="whitespace-nowrap px-2.5 py-2 text-muted-foreground">{formatAvgTps(modelRow.avg_tps)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
