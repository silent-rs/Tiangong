import * as Dialog from "@radix-ui/react-dialog";
import { ArrowUp, ArrowDown, Database, X } from "lucide-react";
import { messageTpsOf, textElapsedMsOf, ttftMsOf, usageOf } from "@/api/message";
import { formatDuration, formatMessageTime, formatTpsText, formatTtft } from "./utils";
import type { MessageItem } from "./types";
import { cacheHitRate, sumUsage } from "./usage";

const number = new Intl.NumberFormat("zh-CN");
const compactNumber = new Intl.NumberFormat("zh-CN", { notation: "compact", maximumFractionDigits: 1 });
const rateText = (rate: number | null) => rate == null ? "未知" : `${(rate * 100).toFixed(1)}%`;
const statuses = { processing: "进行中", success: "完成", failed: "失败", cancelled: "中断" };

export function CallUsageDetails({ messages }: { messages: MessageItem[] }) {
  const calls = messages.filter((message) => usageOf(message) != null);
  if (calls.length === 0) return null;
  const usage = sumUsage(calls.map((message) => usageOf(message)!));
  const ttftSamples = calls
    .map((message) => ttftMsOf(message))
    .filter((value): value is number => value != null && Number.isFinite(value) && value >= 0);
  const avgTtftMs = ttftSamples.length > 0
    ? ttftSamples.reduce((sum, value) => sum + value, 0) / ttftSamples.length
    : null;
  const minTtftMs = ttftSamples.length > 0 ? Math.min(...ttftSamples) : null;
  const maxTtftMs = ttftSamples.length > 0 ? Math.max(...ttftSamples) : null;
  const ttftSummaryTitle = avgTtftMs != null
    ? ttftSamples.length === 1
      ? `首字延迟 ${formatTtft(avgTtftMs)}（${number.format(Math.round(avgTtftMs))}ms，含排队与 prefill）`
      : `平均首字延迟 ${formatTtft(avgTtftMs)}（最小 ${formatTtft(minTtftMs!)} · 最大 ${formatTtft(maxTtftMs!)} · 共 ${ttftSamples.length}/${calls.length} 次含统计）`
    : undefined;
  return (
    <Dialog.Root>
      <Dialog.Trigger asChild>
        <button type="button" aria-label="查看调用用量详情"
          className="inline-flex shrink-0 items-center gap-2 rounded px-1 py-0.5 text-[11px] text-muted-foreground/70 tabular-nums hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
          <span className="inline-flex items-center gap-0.5" title={`输入 ${number.format(usage.prompt_tokens)} tokens`} aria-label={`输入 ${number.format(usage.prompt_tokens)}`}>
            <ArrowUp className="h-3 w-3" aria-hidden="true" /><span>{compactNumber.format(usage.prompt_tokens)}</span>
          </span>
          <span className="inline-flex items-center gap-0.5" title={`输出 ${number.format(usage.completion_tokens)} tokens`} aria-label={`输出 ${number.format(usage.completion_tokens)}`}>
            <ArrowDown className="h-3 w-3" aria-hidden="true" /><span>{compactNumber.format(usage.completion_tokens)}</span>
          </span>
          <span className="inline-flex items-center gap-0.5" title={`缓存命中${cacheHitRate(usage) == null && usage.prompt_cache_hit_tokens != null ? "（部分统计）" : ""}：${usage.prompt_cache_hit_tokens == null ? "未知" : number.format(usage.prompt_cache_hit_tokens) + " tokens"}`} aria-label={`缓存命中 ${usage.prompt_cache_hit_tokens == null ? "未知" : number.format(usage.prompt_cache_hit_tokens)}`}>
            <Database className="h-3 w-3" aria-hidden="true" /><span>{usage.prompt_cache_hit_tokens == null ? "未知" : compactNumber.format(usage.prompt_cache_hit_tokens)}</span>
          </span>
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[70] bg-black/50" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-[71] flex max-h-[85vh] w-[calc(100%_-_2rem)] max-w-4xl -translate-x-1/2 -translate-y-1/2 flex-col gap-4 rounded-lg border bg-background p-4 shadow-lg sm:p-6">
          <div className="pr-8">
            <Dialog.Title className="text-base font-semibold">调用用量</Dialog.Title>
            <Dialog.Description className="mt-1 text-xs text-muted-foreground">{calls.length} 次调用 · 合计 {number.format(usage.total_tokens)} tokens</Dialog.Description>
          </div>
          <Dialog.Close className="absolute right-3 top-3 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label="关闭调用用量详情" title="关闭">
            <X className="h-4 w-4" />
          </Dialog.Close>
          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums">
            <span>输入 {number.format(usage.prompt_tokens)}</span>
            <span>输出 {number.format(usage.completion_tokens)}</span>
            <span>缓存命中 {rateText(cacheHitRate(usage))}</span>
            {avgTtftMs != null && (
              <span title={ttftSummaryTitle}>
                {ttftSamples.length === 1 ? "TTFT" : "平均 TTFT"} {formatTtft(avgTtftMs)}
              </span>
            )}
          </div>
          <div className="min-h-0 overflow-auto text-xs text-muted-foreground tabular-nums">
            <table className="w-full min-w-[840px] text-left">
              <thead><tr className="border-b border-border/60">
                {[
                  { label: "时间" },
                  { label: "模型 / 调用" },
                  { label: "状态" },
                  { label: "输入" },
                  { label: "输出" },
                  { label: "TTFT", title: "首字延迟（Time To First Token，含排队与 prefill）" },
                  { label: "耗时", title: "输出阶段实测耗时（不含排队）" },
                  { label: "速度" },
                  { label: "缓存命中" },
                  { label: "命中率" },
                ].map((col) => (
                  <th key={col.label} className="px-2 py-1 font-medium whitespace-nowrap" title={col.title}>
                    {col.label}
                  </th>
                ))}
              </tr></thead>
              <tbody>{calls.map((message) => {
                const entry = usageOf(message)!;
                // 速度优先读消息持久化的 text_tps（历史回看直接复现），
                // 旧数据由 messageTpsOf 按 usage/耗时折算兼容；TTFT 为独立
                // 延迟指标（不参与 TPS 分母），单独成列展示。
                const tps = messageTpsOf(message);
                const elapsedMs = textElapsedMsOf(message);
                const ttftMs = ttftMsOf(message);
                const speedTitle = [
                  tps != null && elapsedMs != null ? `输出 ${number.format(entry.completion_tokens)} tokens（含思考）· 生成耗时 ${formatDuration(elapsedMs)}（不含排队）` : null,
                  ttftMs != null ? `首字延迟 ${formatTtft(ttftMs)}（含排队与 prefill）` : null,
                ].filter(Boolean).join(" · ") || (tps != null ? "输出速度（含思考）" : "无输出耗时数据");
                return <tr key={message.id} className="border-b border-border/30">
                  <td className="whitespace-nowrap px-2 py-1 text-muted-foreground/80" title={message.created_at}>{formatMessageTime(message.created_at) || "—"}</td>
                  <td className="max-w-48 break-all px-2 py-1" title={message.created_at}>{entry.model}<span className="block whitespace-nowrap opacity-70">{entry.source === "context_summary" ? "压缩" : "对话"}</span></td>
                  <td className="whitespace-nowrap px-2 py-1">{statuses[entry.status]}</td>
                  <td className="px-2 py-1">{number.format(entry.prompt_tokens)}</td>
                  <td className="px-2 py-1">{number.format(entry.completion_tokens)}</td>
                  <td
                    className="whitespace-nowrap px-2 py-1"
                    title={ttftMs != null ? `首字延迟 ${formatTtft(ttftMs)}（${number.format(ttftMs)}ms，含排队与 prefill）` : "无首字延迟数据"}
                  >
                    {ttftMs != null ? formatTtft(ttftMs) : "—"}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1" title={elapsedMs != null ? `输出阶段实测耗时（不含排队）；首字延迟 ${ttftMs != null ? formatTtft(ttftMs) : "未知"}` : "无输出耗时数据"}>
                    {elapsedMs != null ? formatDuration(elapsedMs) : "—"}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1" title={speedTitle}>
                    {tps != null ? formatTpsText(tps) : "—"}
                  </td>
                  <td className="px-2 py-1">{entry.prompt_cache_hit_tokens == null ? "未知" : number.format(entry.prompt_cache_hit_tokens)}</td>
                  <td className="px-2 py-1">{rateText(cacheHitRate(entry))}</td>
                </tr>;
              })}</tbody>
            </table>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
