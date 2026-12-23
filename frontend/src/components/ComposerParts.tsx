// Pure views shared by ordinary conversations and opt-in plugin mounts. No session/store imports.
import { useId, useMemo, useRef, type CSSProperties, type ComponentProps, type ReactNode, type Ref, type RefObject } from 'react';
import { formatTps, round1 } from '@/utils/tps';
import { Zap, Circle, Clock, Cpu, Brain, Paperclip, Square, Send, MessageSquarePlus } from 'lucide-react';
import { MentionEditor, type MentionEditorHandle } from './MentionEditor';
import { Button } from './ui/button';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from './ui/select';
export const MOD_KEY_LABEL = navigator.platform.toUpperCase().includes('MAC') ? 'Cmd+Enter' : 'Ctrl+Enter';
/** 「跟随路由默认」的哨兵值：Radix Select 不接受空字符串作为选项值。 */
export const MODEL_DEFAULT_VALUE = '__default__';


interface ComposerProps {
  toolbar: ToolbarProps;
  editor: ComponentProps<typeof MentionEditor>;
  actions: ComponentProps<typeof ComposerActions>;
  area?: Pick<ComponentProps<'div'>, 'ref' | 'onDragOver' | 'onDragLeave' | 'onDrop'>;
  panel?: ReactNode;
  editorRef?: RefObject<MentionEditorHandle>;
  containerRef?: Ref<HTMLDivElement>;
  contentRef?: Ref<HTMLDivElement>;
  editorContentRef?: Ref<HTMLDivElement>;
  interactionVisible?: boolean;
  overlayVisible?: boolean;
  overlay?: ReactNode;
  beforeInput?: ReactNode;
  attachments?: ReactNode;
  footer: ReactNode;
}

/** 普通会话与独立实例使用同一编辑器、键盘规则和操作区。业务可以先消费按键（补全、排队）。 */
export function Composer(props: ComposerProps) {
  const { toolbar, editor, actions, area, overlayVisible } = props;
  const composing = useRef(false);
  return (
    <div ref={props.containerRef} data-chat-composer className="relative isolate border-t bg-background px-4 py-2.5">
      <div ref={props.contentRef} aria-hidden={props.interactionVisible} className="max-w-3xl mx-auto">
        <ComposerToolbar {...toolbar} />
        {props.beforeInput}
        <div className="relative" {...area}>
          {props.panel}
          <div ref={props.editorContentRef} className={overlayVisible ? 'invisible' : undefined}>
            {!overlayVisible && props.attachments}
            <MentionEditor {...editor} ref={props.editorRef} disabled={actions.disabled}
              className="min-h-[60px] max-h-[200px] resize-none pr-32 bg-muted/50 focus-visible:ring-ring"
              onCompositionStart={() => { composing.current = true; }}
              onCompositionEnd={() => { setTimeout(() => { composing.current = false; }, 0); }}
              onKeyDown={event => {
                if (actions.disabled || composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
                editor.onKeyDown?.(event);
                if (event.defaultPrevented || event.key !== 'Enter' || event.shiftKey) return;
                event.preventDefault();
                if (actions.canSend) actions.handleSend();
              }} />
            <ComposerActions {...actions} />
          </div>
          {props.overlay}
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">{props.footer}</div>
      </div>
    </div>
  );
}

interface ToolbarProps {
  children?: ReactNode;
  liveDurationLabel?: string;
  busy: boolean;
  status?: string;
  runSummary?: string | null;
  sessionModelRef: string | null;
  defaultModelLabel?: string;
  modelOptions: { key: string; label: string; provider: string }[];
  modelSelectorDisabled: boolean;
  modelSelectorTitle: string;
  modelUnavailable?: boolean;
  modelDisplay?: string;
  onModelChange: (value: string) => void;
  onModelOpen?: () => void;
  reasoningEffort: string;
  effortDisabled?: boolean;
  setReasoningEffort: (value: string) => void;
}
function ComposerToolbar({
  children, liveDurationLabel, busy, status, runSummary, sessionModelRef, defaultModelLabel,
  modelOptions, modelSelectorDisabled, modelSelectorTitle, modelUnavailable, modelDisplay,
  onModelChange, onModelOpen, reasoningEffort, setReasoningEffort, effortDisabled,
}: ToolbarProps) {
  // 普通会话与插件共用；保留目录顺序，不把跨供应商的同名模型合并。
  const modelGroups = useMemo(() => {
    const groups = new Map<string, typeof modelOptions>();
    for (const option of modelOptions) {
      const options = groups.get(option.provider);
      if (options) options.push(option);
      else groups.set(option.provider, [option]);
    }
    return Array.from(groups, ([provider, options]) => ({ provider, options }));
  }, [modelOptions]);
  return (
    <div className="mb-1 flex items-center justify-between text-xs text-muted-foreground">
      <div className="flex items-center gap-2 min-w-0">
        {liveDurationLabel && (
          <span className="inline-flex items-center gap-0.5 shrink-0 text-blue-500 tabular-nums" title="本轮已用时长">
            <Clock className="w-3 h-3" />
            {liveDurationLabel}
          </span>
        )}
        {status ? <span className="truncate">{status}</span> : busy ? (
          <span className="flex items-center gap-1 text-yellow-500 truncate" title={runSummary || '执行中'}>
            <Circle className="w-1.5 h-1.5 animate-pulse shrink-0" />
            <span className="truncate">{runSummary && runSummary.length > 30 ? runSummary.slice(0, 30) + '...' : (runSummary || '执行中')}</span>
          </span>
        ) : (
          <span className="flex items-center gap-1 text-green-500">
            <Circle className="w-1.5 h-1.5 fill-current shrink-0" />
            <span>就绪</span>
          </span>
        )}
      </div>
      <div className="flex items-center gap-0.5 min-w-0">
        {children}
        <Select
          value={sessionModelRef ?? MODEL_DEFAULT_VALUE}
          onValueChange={(value) => { void onModelChange(value); }}
          onOpenChange={(open) => { if (open) void onModelOpen?.(); }}
          disabled={modelSelectorDisabled}
        >
          <SelectTrigger
            title={modelSelectorTitle}
            className="h-6 w-auto min-w-0 gap-1 rounded-md border-none bg-transparent px-1.5 text-xs text-muted-foreground shadow-none transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus:ring-0 focus:ring-offset-0"
          >
            <Cpu className="w-3 h-3 shrink-0" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="min-w-max">
            <SelectItem value={MODEL_DEFAULT_VALUE} className="text-xs">{defaultModelLabel}</SelectItem>
            {modelGroups.map((group) => (
              <SelectGroup key={group.provider}>
                <SelectLabel className="text-[11px] text-muted-foreground/70">
                  {group.provider}
                </SelectLabel>
                {group.options.map((option) => (
                  <SelectItem key={option.key} value={option.key} className="text-xs">
                    {option.label}
                  </SelectItem>
                ))}
              </SelectGroup>
            ))}
            {modelUnavailable && sessionModelRef != null && (
              <SelectItem value={sessionModelRef} className="text-xs">
                {modelDisplay}
              </SelectItem>
            )}
          </SelectContent>
        </Select>
        <Select disabled={effortDisabled} value={reasoningEffort} onValueChange={setReasoningEffort}>
          <SelectTrigger
            title="思考强度"
            className="h-6 w-auto gap-1 rounded-md border-none bg-transparent px-1.5 text-xs text-muted-foreground shadow-none transition-colors hover:bg-accent hover:text-foreground focus:outline-none focus:ring-0 focus:ring-offset-0"
          >
            <Brain className="w-3 h-3 shrink-0" />
            <SelectValue />
          </SelectTrigger>
          <SelectContent className="min-w-max">
            <SelectItem value="none" className="text-xs">不思考</SelectItem>
            <SelectItem value="low" className="text-xs">低强度</SelectItem>
            <SelectItem value="medium" className="text-xs">中强度</SelectItem>
            <SelectItem value="high" className="text-xs">高强度</SelectItem>
            <SelectItem value="max" className="text-xs">最大强度</SelectItem>
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}

function ComposerActions({ children, isIdle, canSend, disabled, handleSend, handleCancel,
  handleAttachFiles, attachTitle = '添加图片、音视频或文件', allowGuide = true,
}: {
  children?: ReactNode; isIdle: boolean; canSend: boolean; disabled: boolean;
  handleSend: () => void; handleCancel: () => void; handleAttachFiles?: () => void;
  attachTitle?: string; allowGuide?: boolean;
}) {
  return (
    <div data-composer-actions className="absolute right-2 bottom-2 flex items-center gap-1">
      {children}
      {handleAttachFiles && <Button
        onClick={handleAttachFiles}
        disabled={disabled}
        size="icon"
        variant="ghost"
        className="h-8 w-8 rounded-md text-muted-foreground hover:text-foreground"
        title={attachTitle}
      >
        <Paperclip className="w-4 h-4" />
      </Button>}
      {!isIdle && (
        <Button
          onClick={handleCancel}
          size="icon"
          variant="ghost"
          className="h-8 w-8 rounded-md text-destructive hover:bg-destructive/10"
          title="取消执行"
        >
          <Square className="w-4 h-4" />
        </Button>
      )}
      {(isIdle || allowGuide) && <Button
        onClick={handleSend}
        disabled={!canSend}
        size="icon"
        className={`h-8 w-8 rounded-md ${
          canSend
            ? isIdle
              ? 'bg-green-600 hover:bg-green-700 text-white'
              : 'bg-blue-600 hover:bg-blue-700 text-white'
            : 'bg-muted text-muted-foreground'
        }`}
        title={isIdle ? '发送消息' : `立即引导 (${MOD_KEY_LABEL})`}
      >
        {isIdle ? (
          <Send className="w-4 h-4" />
        ) : (
          <MessageSquarePlus className="w-4 h-4" />
        )}
      </Button>}
    </div>
  );
}

export function ComposerStats({displayTps = 0, displayTokens = 0, totalTokens = 0, compressionThreshold = 0, compact}: {
  displayTps?: number; displayTokens?: number; totalTokens?: number; compressionThreshold?: number; compact?: boolean;
}) {
  const compressionProgress =
    compressionThreshold > 0 ? Math.min(100, (displayTokens / compressionThreshold) * 100) : 0;

  const showTps = displayTps > 0;
  const showTokens = displayTokens > 0 || totalTokens > 0;
  if (!showTps && !showTokens) return null;
  return (
    <div
      className="flex items-center gap-2 rounded-md bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground/70 tabular-nums"
      title={`当前 ${displayTokens.toLocaleString()} tokens\n压缩阈值 ${compressionThreshold.toLocaleString()} tokens\n总计 ${totalTokens.toLocaleString()} tokens`}
    >
      {showTps && (
        <span
          className="flex shrink-0 items-center gap-1"
          aria-label={`最近生成速度 ${formatTps(round1(displayTps))}`}
          title="最近一次生成的输出速度（实时样本优先；无实时样本时取最近一条完成消息的持久化速度）"
        >
          <Zap className="h-3 w-3 text-foreground/70" aria-hidden="true" />
          {formatTps(round1(displayTps))}
        </span>
      )}
      {showTps && showTokens && <span className="h-3 w-px bg-border/60" aria-hidden="true" />}
      {showTokens && (
        <>
          {compressionThreshold > 0 && <TokenRing progress={compressionProgress} />}
          {!compact && <span>总计 {formatTokenCount(totalTokens)}</span>}
        </>
      )}
    </div>
  );
}



/** token 数值紧凑显示（如 12345 -> 12.3k、1959320123 -> 1.9b），向下取整不进位；精确值由 title 提示展示。 */
const TOKEN_UNITS: Array<[divisor: number, unit: string]> = [
  [1_000_000_000, 'b'],
  [1_000_000, 'm'],
  [1_000, 'k'],
];

function formatTokenCount(value: number): string {
  if (value < 1000) return String(value);
  const [divisor, unit] = TOKEN_UNITS.find(([d]) => value >= d) ?? [1_000, 'k'];
  return `${Math.floor(value / (divisor / 10)) / 10}${unit}`;
}

/** token 用量环形进度条（设计稿 deepseek_html_20261028_046501）：
 *  0–50% 纯绿，50–75% 绿→黄，75–100% 黄→红；临近满格（≥95%，与原线性条
 *  「≥95% 危险区」同口径）时渐变层画满整圈、末端盖过 12 点方向的绿色起点
 *  并以红色圆头封口，环完全闭合不再露出缺口；具体数值由外层容器的
 *  title（hover 提示）完整展示。 */
function TokenRing({ progress }: { progress: number }) {
  // useId 含「:」等字符，需清洗后才能安全用于 url(#id) 引用。
  const maskId = `token-ring-${useId().replace(/[^a-zA-Z0-9-]/g, '')}`;
  const p = Math.min(100, Math.max(0, progress));
  // 临近满格时按闭合渲染：渐变层补满剩余缺口，环首尾盖住起点。
  const closed = p >= 95;
  // 纯绿层只画 0–50% 这一段；渐变层从 50% 起画到 p%（闭合时画满到 100%）。
  const greenLen = Math.min(p, 50);
  const gradLen = closed ? 50 : Math.max(0, p - 50);
  const maskCircleStyle = (length: number, offset: number, visible: boolean): CSSProperties => ({
    strokeDasharray: `${length} 100`,
    strokeDashoffset: offset,
    opacity: visible ? 1 : 0,
    transform: 'rotate(-90deg)',
    transformOrigin: '12.5px 12.5px',
    transition: 'stroke-dasharray .5s cubic-bezier(.4, 0, .2, 1), opacity .2s ease',
  });
  return (
    // 16px 与 text-xs 行高一致：环完全落在统计块行内，不撑高底栏；
    // 内部 viewBox 仍为 25 设计坐标系，整体等比缩放渲染。
    <span className="inline-block h-4 w-4 shrink-0" aria-hidden="true">
      <svg viewBox="0 0 25 25" className="block h-full w-full overflow-visible">
        <defs>
          <mask id={`${maskId}-green`}>
            <circle
              cx="12.5" cy="12.5" r="9" pathLength={100}
              fill="none" stroke="white" strokeWidth={5} strokeLinecap="round"
              style={maskCircleStyle(greenLen, 0, p > 0)}
            />
          </mask>
          <mask id={`${maskId}-grad`}>
            <circle
              cx="12.5" cy="12.5" r="9" pathLength={100}
              fill="none" stroke="white" strokeWidth={5} strokeLinecap="round"
              style={maskCircleStyle(gradLen, -50, p > 50)}
            />
          </mask>
        </defs>
        {/* 背景圈跟随主题（与原线性条轨道 bg-muted 同源），暗色下不发白。 */}
        <circle cx="12.5" cy="12.5" r="9" fill="none" strokeWidth={5} className="stroke-muted" />
        <foreignObject x="0" y="0" width="25" height="25" mask={`url(#${maskId}-green)`}>
          <div style={{ width: 25, height: 25, background: '#22c55e' }} />
        </foreignObject>
        <foreignObject x="0" y="0" width="25" height="25" mask={`url(#${maskId}-grad)`}>
          <div
            style={{
              width: 25,
              height: 25,
              background: 'conic-gradient(#22c55e 0deg, #22c55e 180deg, #eab308 270deg, #ef4444 360deg)',
            }}
          />
        </foreignObject>
        {/* 满格红盖：临近满格时盖住 12 点方向的绿色圆头，保证首尾闭合为红色。 */}
        <circle
          cx="12.5" cy="3.5" r="2.5" fill="#ef4444"
          style={{ opacity: closed ? 1 : 0, transition: 'opacity .2s ease' }}
        />
      </svg>
    </span>
  );
}
