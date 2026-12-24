import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, type ModelsConfigView, type TokenUsageQuery, type TokenUsageReport } from '@/api/tauri';
import { ModelTokenStatsModal } from '@/components/ModelTokenStatsModal';
import { LLMSettings } from '@/components/SettingsDialog';
import { ToastProvider } from '@/components/Toast';
import {
  buildModelProviderMap,
  defaultGranularityForPreset,
  formatMetricValue,
  resolveTimeRange,
  sortModelRows,
} from '@/components/modelTokenStatsUtils';

function sampleReport(overrides?: Partial<TokenUsageReport>): TokenUsageReport {
  const deepseek = {
    model: 'deepseek-chat',
    call_count: 8,
    session_count: 3,
    prompt_tokens: 12_000,
    completion_tokens: 3_000,
    total_tokens: 15_000,
    prompt_cache_hit_tokens: 9_000,
    prompt_cache_miss_tokens: 3_000,
    cache_hit_rate: 0.75,
    avg_ttft_ms: 480,
    p50_ttft_ms: 450,
    min_ttft_ms: 300,
    max_ttft_ms: 900,
    ttft_sample_count: 8,
    avg_tps: 64.2,
    first_used_at: '2026-12-10 09:00:00',
    last_used_at: '2026-12-16 18:00:00',
  };
  const gpt = {
    model: 'gpt-5.4',
    call_count: 4,
    session_count: 2,
    prompt_tokens: 8_000,
    completion_tokens: 2_000,
    total_tokens: 10_000,
    prompt_cache_hit_tokens: 4_000,
    prompt_cache_miss_tokens: 4_000,
    cache_hit_rate: 0.5,
    avg_ttft_ms: 1320,
    p50_ttft_ms: 1200,
    min_ttft_ms: 900,
    max_ttft_ms: 1800,
    ttft_sample_count: 4,
    avg_tps: 82.5,
    first_used_at: '2026-12-14 10:00:00',
    last_used_at: '2026-12-16 15:00:00',
  };
  const summary = {
    call_count: 12,
    session_count: 4,
    prompt_tokens: 20_000,
    completion_tokens: 5_000,
    total_tokens: 25_000,
    prompt_cache_hit_tokens: 13_000,
    prompt_cache_miss_tokens: 7_000,
    cache_hit_rate: 0.65,
    avg_ttft_ms: 760,
    p50_ttft_ms: 680,
    min_ttft_ms: 300,
    max_ttft_ms: 1800,
    ttft_sample_count: 12,
    avg_tps: 70.1,
  };
  return {
    granularity: 'day',
    global_summary: summary,
    summary,
    by_model: [deepseek, gpt],
    by_time: [
      {
        bucket: '2026-12-15',
        label: '12-15',
        call_count: 5,
        session_count: 2,
        prompt_tokens: 9_000,
        completion_tokens: 2_000,
        total_tokens: 11_000,
        prompt_cache_hit_tokens: 6_000,
        prompt_cache_miss_tokens: 3_000,
        cache_hit_rate: 6_000 / 9_000,
        avg_ttft_ms: 600,
        p50_ttft_ms: 550,
        min_ttft_ms: 300,
        max_ttft_ms: 1000,
        ttft_sample_count: 5,
        avg_tps: 65,
        models: [deepseek],
      },
      {
        bucket: '2026-12-16',
        label: '12-16',
        call_count: 7,
        session_count: 3,
        prompt_tokens: 11_000,
        completion_tokens: 3_000,
        total_tokens: 14_000,
        prompt_cache_hit_tokens: 7_000,
        prompt_cache_miss_tokens: 4_000,
        cache_hit_rate: 7_000 / 11_000,
        avg_ttft_ms: 874.3,
        p50_ttft_ms: 800,
        min_ttft_ms: 400,
        max_ttft_ms: 1800,
        ttft_sample_count: 7,
        avg_tps: 74,
        models: [gpt, deepseek],
      },
    ],
    all_models: ['deepseek-chat', 'gpt-5.4'],
    all_sources: ['react', 'context_summary'],
    earliest_at: '2026-12-10 09:00:00',
    latest_at: '2026-12-16 18:00:00',
    ...overrides,
  };
}

const sampleModelsConfig: ModelsConfigView = {
  providers: {
    DeepSeek: { base_url: 'https://api.deepseek.com', api_key: 'sk-1', timeout_ms: 300000, protocol: 'deepseek' },
    ChatGPT: { base_url: 'https://api.openai.com/v1', api_key: 'sk-2', timeout_ms: 300000, protocol: 'openai' },
  },
  models: {
    'deepseek-chat': { provider: 'DeepSeek', model: 'deepseek-chat', options: {} },
    'gpt-5.4': { provider: 'ChatGPT', model: 'gpt-5.4', options: {} },
  },
  routing: {},
};

function clickButtonByText(rootEl: ParentNode, text: string) {
  const buttons = Array.from(rootEl.querySelectorAll('button'));
  const target = buttons.find((btn) => btn.textContent?.trim() === text);
  if (!target) {
    throw new Error(`未找到文本为 "${text}" 的按钮`);
  }
  target.click();
}

describe('modelTokenStatsUtils', () => {
  it('按本地日期正确解析各时间预设范围与默认粒度', () => {
    const now = new Date(2026, 11, 16, 19, 30, 0); // 2026-12-16
    expect(resolveTimeRange('today', '', '', now)).toEqual({ start_time: '2026-12-16', end_time: '2026-12-16' });
    expect(resolveTimeRange('7d', '', '', now)).toEqual({ start_time: '2026-12-10', end_time: '2026-12-16' });
    expect(resolveTimeRange('30d', '', '', now)).toEqual({ start_time: '2026-11-17', end_time: '2026-12-16' });
    expect(resolveTimeRange('month', '', '', now)).toEqual({ start_time: '2026-12-01', end_time: '2026-12-16' });
    expect(resolveTimeRange('all', '', '', now)).toEqual({ start_time: null, end_time: null });
    expect(resolveTimeRange('custom', '2026-12-02', '2026-12-08', now)).toEqual({
      start_time: '2026-12-02',
      end_time: '2026-12-08',
    });

    expect(defaultGranularityForPreset('today')).toBe('hour');
    expect(defaultGranularityForPreset('7d')).toBe('day');
    expect(defaultGranularityForPreset('all')).toBe('day');
  });

  it('按指标排序时缺失值始终置后并格式化各类指标', () => {
    const base = sampleReport().by_model;
    const withNull = [
      ...base,
      { ...base[0], model: 'no-ttft-model', avg_ttft_ms: null, total_tokens: 100 },
    ];
    const asc = sortModelRows(withNull, 'avg_ttft_ms', 'asc');
    expect(asc.map((r) => r.model)).toEqual(['deepseek-chat', 'gpt-5.4', 'no-ttft-model']);

    const desc = sortModelRows(withNull, 'avg_ttft_ms', 'desc');
    expect(desc.map((r) => r.model)).toEqual(['gpt-5.4', 'deepseek-chat', 'no-ttft-model']);

    expect(formatMetricValue(1450, 'avg_ttft_ms')).toBe('1.45秒');
    expect(formatMetricValue(12, 'call_count')).toBe('12 次');
    expect(formatMetricValue(null, 'avg_ttft_ms')).toBe('—');

    const map = buildModelProviderMap(sampleModelsConfig);
    expect(map.get('deepseek-chat')).toBe('DeepSeek');
    expect(map.get('gpt-5.4')).toBe('ChatGPT');
  });
});

describe('ModelTokenStatsModal 与 LLMSettings 集成', () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('支持时间段过滤、模型筛选、时间粒度切换与三种聚合视图', async () => {
    const queries: TokenUsageQuery[] = [];
    vi.spyOn(api, 'getTokenUsageStats').mockImplementation(async (query) => {
      queries.push(query ?? {});
      return sampleReport({ granularity: query?.granularity ?? 'day' });
    });

    await act(async () => {
      root.render(
        <ModelTokenStatsModal
          open
          onOpenChange={() => {}}
          modelsConfig={sampleModelsConfig}
        />,
      );
    });

    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    // 默认展示按模型汇总与 KPI（含平均 TTFT）
    expect(dialog.textContent).toContain('模型 Token 总计');
    expect(dialog.textContent).toContain('25,000');
    expect(dialog.textContent).toContain('deepseek-chat');
    expect(dialog.textContent).toContain('gpt-5.4');
    expect(dialog.textContent).toContain('DeepSeek');
    expect(dialog.textContent).toContain('480ms');
    expect(dialog.textContent).toContain('1.32秒');

    // 切换时间段为「今天」：自动切换为按小时粒度并带上当天起止日期
    await act(async () => {
      clickButtonByText(dialog, '今天');
    });
    const todayQuery = queries[queries.length - 1];
    expect(todayQuery.granularity).toBe('hour');
    expect(todayQuery.start_time).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(todayQuery.end_time).toBe(todayQuery.start_time);

    // 手动切换时间粒度为「按周」
    await act(async () => {
      clickButtonByText(dialog, '按周');
    });
    expect(queries[queries.length - 1].granularity).toBe('week');

    // 通过紧凑模型筛选下拉搜索并勾选指定模型（不展开大面积标签墙）
    const modelTrigger = dialog.querySelector('[aria-label="筛选模型"]') as HTMLButtonElement;
    expect(modelTrigger).not.toBeNull();
    expect(modelTrigger.textContent).toContain('全部模型');
    expect(dialog.querySelector('[role="listbox"]')).toBeNull();

    await act(async () => {
      modelTrigger.click();
    });
    const searchInput = dialog.querySelector('[aria-label="搜索模型"]') as HTMLInputElement;
    expect(searchInput).not.toBeNull();
    await act(async () => {
      const valueSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      valueSetter.call(searchInput, 'gpt');
      searchInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const visibleOptions = Array.from(dialog.querySelectorAll('[role="option"]'));
    expect(visibleOptions.length).toBe(1);
    expect(visibleOptions[0].textContent).toContain('gpt-5.4');

    await act(async () => {
      (visibleOptions[0] as HTMLButtonElement).click();
    });
    expect(queries[queries.length - 1].models).toEqual(['gpt-5.4']);
    expect(modelTrigger.textContent).toContain('gpt-5.4');

    // 关闭下拉，避免遮挡后续视图切换
    await act(async () => {
      modelTrigger.click();
    });
    expect(dialog.querySelector('[role="listbox"]')).toBeNull();

    // 切换聚合方式：按时间趋势，并展开 12-16 查看模型拆分
    await act(async () => {
      clickButtonByText(dialog, '按时间趋势');
    });
    expect(dialog.textContent).toContain('时间趋势（总 Token）');
    const row1216 = Array.from(dialog.querySelectorAll('tbody tr')).find((tr) =>
      tr.textContent?.includes('12-16'),
    )!;
    await act(async () => {
      row1216.click();
    });
    expect(dialog.textContent).toContain('deepseek-chat');
    expect(dialog.textContent).toContain('gpt-5.4');

    // 切换聚合方式：模型 × 时间（交叉矩阵 → 分组明细）
    await act(async () => {
      clickButtonByText(dialog, '模型 × 时间');
    });
    expect(dialog.textContent).toContain('模型 × 时间堆叠分布');
    expect(dialog.textContent).toContain('时段合计');
    await act(async () => {
      const detailBtn = Array.from(dialog.querySelectorAll('button')).find((btn) =>
        btn.textContent?.includes('分组明细'),
      )!;
      detailBtn.click();
    });
    expect(dialog.querySelectorAll('tbody tr').length).toBe(3);

    // 点击重置筛选，回到全量按天查询
    await act(async () => {
      clickButtonByText(dialog, '重置筛选');
    });
    const resetQuery = queries[queries.length - 1];
    expect(resetQuery.start_time).toBeNull();
    expect(resetQuery.end_time).toBeNull();
    expect(resetQuery.models).toEqual([]);
    expect(resetQuery.granularity).toBe('day');
  });

  it('添加对话模型不需要选择多模态能力，仍能设置上下文窗口', async () => {
    vi.spyOn(api, 'getModelsConfig').mockResolvedValue(sampleModelsConfig);
    vi.spyOn(api, 'fetchProviderModels').mockResolvedValue([]);
    vi.spyOn(api, 'getTokenUsageStats').mockResolvedValue(sampleReport());
    vi.spyOn(api, 'resolveModelContextWindow').mockResolvedValue(65536);
    const save = vi.spyOn(api, 'setModelsConfig').mockResolvedValue(undefined);
    await act(async () => {
      root.render(<ToastProvider><LLMSettings onSaveStatusChange={() => {}} /></ToastProvider>);
    });
    await act(async () => clickButtonByText(container, '添加模型'));
    const dialog = document.body;
    expect(dialog.textContent).not.toContain('多模态');
    const input = dialog.querySelector('input[placeholder^="gpt-4o"]') as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'deepseek-flash');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(dialog.querySelector<HTMLInputElement>('input[placeholder="留空使用模型默认值"]')?.value).toBe('65536');
    vi.useFakeTimers();
    try {
      await act(async () => clickButtonByText(dialog, '添加'));
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      const model = save.mock.calls.at(-1)?.[0].models['deepseek-flash'];
      expect(model).toMatchObject({ model: 'deepseek-flash', context_window: 65536 });
      expect(model).not.toHaveProperty('capabilities');
    } finally {
      vi.useRealTimers();
    }
  });

  it('模型配置页展示 Token 总计入口并在点击后弹出统计 Modal', async () => {
    vi.spyOn(api, 'getModelsConfig').mockResolvedValue(sampleModelsConfig);
    vi.spyOn(api, 'fetchProviderModels').mockResolvedValue([]);
    vi.spyOn(api, 'getTokenUsageStats').mockResolvedValue(sampleReport());

    await act(async () => {
      root.render(
        <ToastProvider>
          <LLMSettings onSaveStatusChange={() => {}} />
        </ToastProvider>,
      );
    });

    const trigger = container.querySelector('[aria-label="查看模型 Token 总计"]') as HTMLButtonElement;
    expect(trigger).not.toBeNull();
    expect(trigger.textContent).toContain('Token 总计');
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await act(async () => {
      trigger.click();
    });

    const dialog = document.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('模型 Token 总计');
    expect(dialog!.textContent).toContain('25,000');
  });
});
