// 繁星工作区内独立挂载，普通会话的输入、消息和状态不参与绑定。
export { mountHistory } from './messages';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { Button } from '../../frontend/src/components/ui/button';
import { AudioLines, Paperclip, Send, Square } from 'lucide-react';
import { Toolbar, Stats } from 'virtual:composer';
import { hostStyles } from './messages';
import { LiveTpsTracker } from '../../frontend/src/utils/tps';

type Marker = { draft?: string; model?: string; effort?: string };
type StarsUI = {
  update(name: string, fields: Record<string, string | boolean>): void;
  query(address: string): HTMLElement | null;
  handlers(actions: Record<string, (event: { value?: string }) => void>): void;
};
type Options = {
  ui?: StarsUI;
  back?(): void;
  marker: Marker;
  refreshModels?(): void;
  saveSettings?(model: string, effort: string): Promise<void>;
  send(text: string): Promise<boolean>;
  stop(): void;
  voice(): void;
  notify(text: string): void;
  refresh(): void;
};
type View = {
  liveAvailable?: boolean; connected: boolean; busy: boolean; talking: boolean; isolated: boolean;
  models?: {key:string; label:string; provider?:string}[]; saving?: boolean;
  status?: string; usage?: { tps?: number; total?: number;
    sample?: { id: string; first: number; tokens: number; ms: number } };

};
export function mount(node: HTMLElement, options: Options) {
  const { marker, refresh, notify, ui } = options;
  let disposed = false;
  let sending = false;
  let busy = false;
  let isolated = false;
  let publicDraft = '';
  let previousTalking = false;
  let previousDraft: string | undefined;
  hostStyles(node);
  const bar = document.createElement('div');
  bar.className = 'bot-input max-w-3xl mx-auto';
  bar.innerHTML = `<div class="bot-selects"></div>
    <div class="bot-field relative">
      <textarea aria-label="输入消息" rows="2" placeholder="输入消息..."></textarea>
      <div class="bot-actions absolute right-2 bottom-2 flex items-center gap-1"></div>
    </div>
    <div class="bot-footer mt-1.5 flex items-center justify-between gap-2 text-xs text-muted-foreground">
      <div class="ml-auto flex items-center gap-2 shrink-0">
        <div class="bot-usage"></div><span class="bot-hint">Enter 发送 · Shift+Enter 换行</span>
      </div>
    </div>`;
  node.append(bar);
  const toolbar = createRoot(bar.querySelector('.bot-selects')!);
  const stats = createRoot(bar.querySelector('.bot-usage')!);
  const actions = createRoot(bar.querySelector('.bot-actions')!);
  let canSend = false;
  const editor = bar.querySelector('textarea')!;
  const slot = node.querySelector<HTMLSlotElement>('slot[name="botEditor"]');
  if (slot && ui) editor.before(slot);
  function currentEditor() {
    const copy = slot && ui?.query('botEditor:textarea');
    return copy instanceof HTMLTextAreaElement ? copy : editor;
  }
  const tracker = new LiveTpsTracker();
  let stream = '', lastMs = -1, lastCount = 0;
  function speed(data: View['usage']) {
    const sample = data?.sample;
    if (!sample || stream !== sample.id || sample.ms < lastMs || sample.tokens < lastCount) {
      tracker.reset(stream);
      stream = sample?.id || '';
      lastMs = -1;
      if (sample) tracker.record(stream, sample.first, 0);
    }
    if (!sample) return data?.tps;
    if (lastMs !== sample.ms || lastCount !== sample.tokens) {
      tracker.record(stream, sample.tokens, sample.ms);
      lastMs = sample.ms;
      lastCount = sample.tokens;
    }
    tracker.setLastTps(stream, data?.tps);
    return tracker.snapshot(stream, sample.ms).tps;
  }
  // 副本在独立 ShadowRoot 中，外层选择器不生效。只改副本，不碰宿主原件。
  // 使用主题变量而非 Stars 挂载时的颜色快照，避免切换深浅色后残留旧颜色。
  function styleEditor(field: HTMLTextAreaElement) {
    Object.assign(field.style, {
      boxSizing:'border-box', width:'100%', minHeight:'60px', maxHeight:'200px',
      resize:'none', margin:'0', padding:'8px var(--action-space) 8px 12px',
      font:'inherit', fontSize:'14px', lineHeight:'20px', color:'hsl(var(--foreground))',
      background:'hsl(var(--muted) / .5)', border:'1px solid hsl(var(--input))',
      borderRadius:'calc(var(--radius, 8px) - 2px)', outline:'none', boxShadow:'0 1px 2px #0000000d',
    });
  }
  styleEditor(editor);
  function fit() {
    const field = currentEditor();
    const scroll = field.scrollTop;
    field.style.height = '60px';
    field.style.height = `${Math.min(200, Math.max(60, field.scrollHeight + 2))}px`;
    field.scrollTop = scroll;
  }
  // 组件重绘或来源暂缺时 Stars 会替换副本；重新设置样式并恢复高度。
  const copies = new MutationObserver(() => {
    if (disposed) return;
    styleEditor(currentEditor());
    fit();
  });
  if (slot && ui) copies.observe(slot, { childList:true });
  let lastWidth = -1;
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
    const width = (node.parentElement || bar).clientWidth;
    if (disposed || lastWidth === width) return;
    const wasCompact = lastWidth > 0 && lastWidth < 500;
    lastWidth = width;
    fit();
    if (wasCompact !== (lastWidth > 0 && lastWidth < 500)) refresh();
  });
  resize?.observe(node.parentElement || bar);
  function send() {
    if (disposed || sending || editor.disabled || !canSend) return;
    const text = currentEditor().value;
    if (!text.trim()) return;
    if (!marker.model) return notify('请先选择中枢对话模型');
    if (tooLong(text)) return notify('消息过长，请缩短至 64 KB 以内');
    const publicTurn = isolated;
    sending = true;
    currentEditor().focus({preventScroll:true});
    void options.send(text).then(accepted => {
      if (disposed || !accepted) return;
      if (publicTurn && publicDraft === text) publicDraft = '';
      if (!publicTurn && marker.draft === text) marker.draft = '';
    }).finally(() => { sending = false; if (!disposed) refresh(); });
  }
  function edit(text: string) {
    if (disposed) return;
    if (isolated) publicDraft = text;
    else marker.draft = text;
    refresh();
  }
  if (slot && ui) {
    ui.handlers({
      botEdit: event => { if (event.value !== undefined) edit(event.value); },
      botSend: () => { if (!busy) send(); },
      botBack: () => options.back?.(),
    });
  }
  editor.oninput = () => edit(editor.value);
  editor.onkeydown = event => {
    if (event.key !== 'Enter' || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !busy) send();
  };
  const file = document.createElement('input');
  file.type = 'file'; file.hidden = true; file.accept = '.txt,.md,.csv,.json,.log';
  file.multiple = true;
  const folder = document.createElement('input');
  folder.type = 'file'; folder.hidden = true; folder.multiple = true;
  folder.setAttribute('webkitdirectory', '');
  node.append(file, folder);
  const tooLong = (value: string) => new TextEncoder().encode(value).length > 65536;
  // 目录模式只取根目录及 docs 的进度文档，不读取源码、隐藏目录、日志和配置。
  let questionForPicker = '';
  function pick(source: HTMLInputElement, question = '') {
    if (disposed || isolated) return;
    questionForPicker = question;
    source.click();
  }
  async function insert(source: HTMLInputElement) {
    const originalQuestion = questionForPicker;
    questionForPicker = '';
    const items = Array.from(source.files || []);
    source.value = '';
    if (!items.length || disposed || isolated) return;
    const project = source === folder;
    const selected = project ? items.filter(item => {
      const parts = item.webkitRelativePath.split('/');
      return !parts[0].startsWith('.') && (parts.length === 2 || (parts.length === 3 && parts[1] === 'docs'))
        && /^(todo|progress|status|plan|roadmap|readme|进度|计划)\.(md|txt)$/i.test(item.name);
    }).sort((a,b) => Number(/^readme\./i.test(a.name)) - Number(/^readme\./i.test(b.name)) || b.lastModified - a.lastModified) : items;
    if (!selected.length) return notify('未找到项目进度文档，请点「选择文件」选择存档或其他资料');
    if (!project && (items.length > 10 || items.some(item => !/\.(txt|md|csv|json|log)$/i.test(item.name)))) return notify('一次最多选择 10 个文本文件');
    try {
      const blocks: string[] = [];
      let bytes = 0;
      for (const item of selected) {
        if (!item.size || bytes + item.size > 64000 || blocks.length >= 10) {
          if (project) continue;
          return notify('请选择非空、合计 64 KB 以内的文本文件');
        }
        const body = new TextDecoder('utf-8', { fatal: true }).decode(await item.arrayBuffer());
        if (disposed || isolated) return;
        if (body.includes('\0')) return notify('请使用纯文本文件');
        const name = (project ? item.webkitRelativePath : item.name).replace(/[\r\n]/g,' ');
        blocks.push(`【资料：${name}】\n${body}`);
        bytes += item.size;
      }
      if (!blocks.length) return notify('没有可插入的非空小文件，请单独选择进度文件');
      const existing = marker.draft || '';
      const question = existing.trim() ? existing : originalQuestion || (project ? '请根据以下项目资料判断当前阶段、依据和下一步。' : '');
      const next = [question, ...blocks].filter(Boolean).join('\n\n');
      if (tooLong(next)) return notify('合并后的消息超过 64 KB，请减少资料或缩短草稿');
      marker.draft = next;
      refresh();
      const skipped = selected.length - blocks.length;
      notify(`已插入 ${blocks.length} 份资料${skipped ? `，跳过 ${skipped} 份` : ''}。请检查敏感信息后再发送`);
    } catch { if (!disposed) notify('无法读取资料，请选择 UTF-8 文本文件'); }
  }
  file.onchange = () => void insert(file);
  folder.onchange = () => void insert(folder);
  return {
    update(state: View) {
      if (disposed) return;
      busy = state.busy;
      editor.disabled = !state.connected || !!state.saving;
      // 旁听时不展示私人草稿，也不把临时输入带回私人会话。
      isolated = state.isolated;
      if (!isolated) publicDraft = '';
      const draft = isolated ? publicDraft : marker.draft || '';
      if (editor.value !== draft) editor.value = draft;
      if (slot && ui) ui.update('botEditor', {
        draft, disabled: editor.disabled, placeholder: editor.placeholder, label: '输入消息',
      });
      if (previousDraft !== draft || previousTalking !== state.talking) fit();
      previousDraft = draft;
      previousTalking = state.talking;
      canSend = !editor.disabled && !busy && !!draft.trim();
      const data = isolated ? undefined : state.usage;
      const tps = speed(data);
      const locked = editor.disabled || busy || state.talking || !state.models?.length;
      const voiceTitle = state.liveAvailable && !isolated ? "实时语音 · LLaDA3.0-Live" : marker.model ? '语音通话' : '本地语音转写';
      const width = (node.parentElement || bar).clientWidth;
      const compact = width > 0 && width < 500;
      const save = (model: string, effort: string) => {
        if (!disposed && !locked && !isolated && state.models?.some(entry => entry.key === model)) {
          void options.saveSettings?.(model, effort);
        }
      };
      flushSync(() => {
        toolbar.render(isolated || !options.saveSettings ? null : <Toolbar
          sessionModelRef={marker.model || null} modelOptions={state.models || []}
          reasoningEffort={marker.effort || 'medium'} modelSelectorDisabled={locked}
          modelSelectorTitle="切换对话模型（新模型将收到中枢历史）"
          handleSessionModelChange={value => save(value, marker.effort || 'medium')}
          setReasoningEffort={value => save(marker.model || '', value)}
          refreshModelOptions={() => options.refreshModels?.()}
          currentRunStatus={busy || state.status ? 'busy' : 'idle'} runSummary={state.status || ''} />);
        stats.render(isolated ? null : <Stats displayTps={tps || 0} totalTokens={data?.total || 0} compact={compact} />);
        actions.render(<>
          {!state.talking && <Button className="voice h-8 w-8 rounded-md text-muted-foreground hover:text-foreground" variant="ghost" size="icon" disabled={editor.disabled} title={voiceTitle} aria-label={voiceTitle} onClick={options.voice}><AudioLines className="w-4 h-4" /></Button>}
          <Button className="h-8 w-8 rounded-md text-muted-foreground hover:text-foreground" variant="ghost" size="icon" title="插入文本文件内容" aria-label="插入文本文件内容" disabled={editor.disabled || isolated} onClick={() => pick(file)}><Paperclip className="w-4 h-4" /></Button>
          {busy ? <Button onClick={options.stop} variant="ghost" size="icon" title="停止回答" aria-label="停止回答" className="h-8 w-8 rounded-md text-destructive hover:bg-destructive/10"><Square className="w-4 h-4" /></Button>
            : <Button onClick={send} disabled={!canSend} size="icon" title="发送消息" aria-label="发送消息" className={`h-8 w-8 rounded-md ${canSend ? 'bg-green-600 hover:bg-green-700 text-white' : 'bg-muted text-muted-foreground'}`}><Send className="w-4 h-4" /></Button>}
        </>);
      });
    },
    focus() { currentEditor().focus({preventScroll:true}); },
    pickProject(question?: string) { pick(folder, question); },
    pickFiles(question?: string) { pick(file, question); },
    close() {
      disposed = true;
      toolbar.unmount(); stats.unmount(); actions.unmount();
      copies.disconnect();
      resize?.disconnect();
      file.remove(); folder.remove(); bar.remove();
    },
  };
}
