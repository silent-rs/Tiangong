import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MessageUsage, TokenUsage } from '@/api/tauri';
import { cacheHitRate, sumUsage } from '@/components/message/usage';
import { CallUsageDetails } from '@/components/message/CallUsageDetails';
import type { MessageItem } from '@/components/message/types';
import { MessageActions } from '@/components/message/MessageActions';
import { formatTtft } from '@/components/message/utils';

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
  vi.unstubAllGlobals();
});

async function openUsage(messages: MessageItem[]) {
  await act(async () => root.render(<CallUsageDetails messages={messages} />));
  const trigger = container.querySelector('button')!;
  await act(async () => trigger.click());
  return document.querySelector('[role="dialog"]')!;
}

function usage(input: number, hit: number | null): TokenUsage {
  return { prompt_tokens: input, completion_tokens: 10, total_tokens: input + 10,
    prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: hit == null ? null : input - hit };
}

function message(
  id: string,
  tokens: TokenUsage,
  extra?: { ttft_ms?: number | null; text_elapsed_ms?: number | null; text_tps?: number | null },
): MessageItem {
  const call: MessageUsage = { ...tokens, model: 'test-model', agent_id: 'agent-1', turn_id: 'turn-1', source: 'react', status: 'success' };
  return {
    id,
    role: 'assistant',
    usage: call,
    content: [{ type: 'text', text: '回复' }],
    created_at: new Date().toISOString(),
    ...extra,
  };
}

describe('模型调用用量', () => {
  it('按输入量加权计算汇总命中率', () => {
    const total = sumUsage([usage(100, 100), usage(900, 0)]);
    expect(total.prompt_tokens).toBe(1000);
    expect(total.total_tokens).toBe(1020);
    expect(cacheHitRate(total)).toBe(0.1);
  });

  it('区分零命中、缺失和不完整统计', () => {
    expect(cacheHitRate(usage(100, 0))).toBe(0);
    expect(cacheHitRate(usage(100, null))).toBeNull();
    expect(cacheHitRate(usage(0, 0))).toBeNull();
    expect(cacheHitRate(sumUsage([usage(100, 80), usage(900, null)]))).toBeNull();
  });

  it('重新加载消息后在弹窗展示调用明细和加权汇总', async () => {
    const messages: MessageItem[] = JSON.parse(JSON.stringify([message('a', usage(100, 100)), message('b', usage(900, 0))]));
    const html = (await openUsage(messages)).innerHTML;
    expect(html).toContain('2');
    expect(html).toContain('1,000');
    expect(html).toContain('10.0%');
    expect(html).toContain('100.0%');
    expect(html).toContain('0.0%');
    expect(html).toContain('test-model');
  });

  it('旧消息不补造用量，未知缓存数据不展示为零', async () => {
    const old = message('old', usage(100, 80));
    if (old.role === 'assistant') delete old.usage;
    expect(renderToStaticMarkup(<CallUsageDetails messages={[old]} />)).toBe('');
    const html = (await openUsage([message('new', usage(100, null))])).innerHTML;
    expect(html).toContain('未知');
    expect(html).not.toContain('0.0%');
  });

  it('生成度量合并块位于时间之后、时长之前（速度位置与流式行对齐），弹窗支持关闭', async () => {
    await act(async () => root.render(<MessageActions text="回复" showTts={false} durationMs={9000} usageMessages={[message('a', usage(100, 80))]} />));
    const duration = container.querySelector('[title="本轮执行总时长"]')!;
    const trigger = container.querySelector('[aria-label="查看调用用量详情"]') as HTMLButtonElement;
    // 合并块（速度 + 用量徽标）在时长之前：完成后仅在速度右侧追加
    // 时长，速度位置与流式行一致。
    const mergedBlock = trigger.closest('span') as HTMLElement | null;
    expect(mergedBlock).not.toBeNull();
    expect(mergedBlock!.contains(trigger)).toBe(true);
    expect((mergedBlock as HTMLElement).className).not.toContain('ml-auto');
    expect(duration.previousElementSibling).toBe(mergedBlock);
    expect(container.querySelector('[title="回复生成耗时"]')).toBeNull();
    expect(trigger.querySelector('[aria-label="输入 100"] .lucide-arrow-up')).not.toBeNull();
    expect(trigger.querySelector('[aria-label="输出 10"] .lucide-arrow-down')).not.toBeNull();
    expect(trigger.querySelector('[aria-label="缓存命中 80"] .lucide-database')).not.toBeNull();
    expect(container.querySelector('details')).toBeNull();
    expect(document.querySelector('table')).toBeNull();
    await act(async () => trigger.click());
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await act(async () => trigger.click());
    await act(async () => (document.querySelector('[aria-label="关闭调用用量详情"]') as HTMLButtonElement).click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it('在调用用量统计列表与汇总区展示每条调用的 TTFT 信息及平均 TTFT', async () => {
    const messages: MessageItem[] = [
      message('a', usage(100, 80), { ttft_ms: 420, text_elapsed_ms: 2000, text_tps: 50 }),
      message('b', usage(200, 100), { ttft_ms: 1450, text_elapsed_ms: 3000, text_tps: 40 }),
      message('c', usage(300, null), { ttft_ms: null }),
    ];
    const dialog = await openUsage(messages);
    const headers = Array.from(dialog.querySelectorAll('thead th')).map((th) => th.textContent?.trim());
    expect(headers).toContain('TTFT');
    const html = dialog.innerHTML;
    // 汇总行显示平均 TTFT：(420 + 1450) / 2 = 935ms
    expect(html).toContain('平均 TTFT 935ms');
    // 列表逐行显示 TTFT（420ms / 1.45秒 / 缺失时展示 —）
    expect(html).toContain('420ms');
    expect(html).toContain('1.45秒');
    const rows = Array.from(dialog.querySelectorAll('tbody tr'));
    const ttftColIndex = headers.indexOf('TTFT');
    expect(rows[0].querySelectorAll('td')[ttftColIndex]?.textContent).toBe('420ms');
    expect(rows[1].querySelectorAll('td')[ttftColIndex]?.textContent).toBe('1.45秒');
    expect(rows[2].querySelectorAll('td')[ttftColIndex]?.textContent).toBe('—');
  });

  it('formatTtft 按延迟量级保留清晰精度', () => {
    expect(formatTtft(0)).toBe('0ms');
    expect(formatTtft(420)).toBe('420ms');
    expect(formatTtft(1450)).toBe('1.45秒');
    expect(formatTtft(12340)).toBe('12.3秒');
    expect(formatTtft(65000)).toBe('1分05秒');
  });
});
