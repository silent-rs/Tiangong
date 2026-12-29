// 插件自己持有输入区和草稿。只依赖标准 DOM，不接入普通会话的输入或状态。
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
  send(text: string): Promise<boolean>;
  stop(): void;
  voice(): void;
  notify(text: string): void;
  refresh(): void;
};
type View = {
  connected: boolean; busy: boolean; talking: boolean; isolated: boolean;
  status?: string; usage?: { tps?: number; total?: number };
};
function compactCount(value: number) {
  for (const [unit, suffix] of [[1e9, 'b'], [1e6, 'm'], [1e3, 'k']] as const) {
    if (value >= unit) return `${Math.floor(value / (unit / 10)) / 10}${suffix}`;
  }
  return String(value);
}

export function mount(node: HTMLElement, options: Options) {
  const { marker, refresh, notify, ui } = options;
  let disposed = false;
  let sending = false;
  let busy = false;
  let isolated = false;
  let publicDraft = '';
  let previousDraft: string | undefined;
  const bar = document.createElement('div');
  bar.className = 'bot-input';
  const icon = (path: string) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>`;
  const sendIcon = icon('M21 3 3 10l7.5 3.5L14 21zM10.5 13.5 21 3');
  const stopIcon = icon('M5 5h14v14H5z');
  bar.innerHTML = `<div class="bot-selects">
    <output aria-live="polite"></output>
  </div>
  <div class="bot-field">
    <textarea aria-label="输入消息" rows="2" placeholder="输入消息..."></textarea>
    <div class="bot-actions">
      <button class="voice" type="button">${icon('M3 10v4m4-8v12m5-15v18m5-14v10m4-7v4')}</button>
      <button type="button" title="插入文本文件内容" aria-label="插入文本文件内容">${icon('M19 11 11 19a5 5 0 0 1-7-7l9-9a4 4 0 0 1 6 6l-9 9a2 2 0 0 1-3-3l9-9')}</button>
      <button type="button" class="submit">${sendIcon}</button>
    </div>
  </div>
  <div class="bot-footer">
    <div class="bot-usage" hidden><span class="bot-rate"></span><span class="bot-total"></span></div>
    <span class="bot-hint">Enter 发送 · Shift+Enter 换行</span>
  </div>`;
  node.append(bar);
  const editor = bar.querySelector('textarea')!;
  const slot = node.querySelector<HTMLSlotElement>('slot[name="botEditor"]');
  if (slot && ui) editor.before(slot);
  function currentEditor() {
    const copy = slot && ui?.query('botEditor:textarea');
    return copy instanceof HTMLTextAreaElement ? copy : editor;
  }
  const [voice, attach, submit] = bar.querySelectorAll('button');
  const status = bar.querySelector('output')!;
  const usage = bar.querySelector<HTMLElement>('.bot-usage')!;
  const rate = bar.querySelector<HTMLElement>('.bot-rate')!;
  const tokens = bar.querySelector<HTMLElement>('.bot-total')!;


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
  const resize = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(([entry]) => {
    if (disposed || lastWidth === entry.contentRect.width) return;
    lastWidth = entry.contentRect.width;
    fit();
  });
  resize?.observe(bar);
  function send() {
    if (disposed || sending || editor.disabled || submit.disabled) return;
    const text = currentEditor().value;
    if (!text.trim()) return;
    if (!marker.model) return notify('请打开右上角「天工·中枢设置」选择对话模型');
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
  voice.onclick = options.voice;
  submit.onclick = () => busy ? options.stop() : send();
  attach.onclick = () => pick(file);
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
      editor.disabled = !state.connected;
      // 旁听时不展示私人草稿，也不把临时输入带回私人会话。
      isolated = state.isolated;
      if (!isolated) publicDraft = '';
      const draft = isolated ? publicDraft : marker.draft || '';
      if (editor.value !== draft) editor.value = draft;
      if (slot && ui) ui.update('botEditor', {
        draft, disabled: editor.disabled, placeholder: editor.placeholder, label: '输入消息',
      });
      attach.disabled = !state.connected || state.isolated;
      const resizeNeeded = previousDraft !== draft || voice.hidden !== state.talking;
      previousDraft = draft;
      voice.hidden = state.talking;
      if (resizeNeeded) fit();
      voice.disabled = !state.connected;
      voice.title = marker.model ? '语音通话' : '本地语音转写';
      voice.setAttribute('aria-label', voice.title);
      submit.title = busy ? '停止回答' : '发送消息';
      submit.setAttribute('aria-label', submit.title);
      if (submit.hasAttribute('data-stop') !== busy) {
        submit.toggleAttribute('data-stop', busy);
        submit.innerHTML = busy ? stopIcon : sendIcon;
      }
      submit.disabled = !state.connected || (!busy && !editor.value.trim());
      status.textContent = state.status || (busy ? '执行中' : '就绪');
      status.dataset.state = state.status ? 'notice' : busy ? 'busy' : 'ready';
      const { tps, total } = state.isolated ? {} : state.usage || {};
      rate.textContent = typeof tps === 'number' && Number.isFinite(tps) && tps > 0
        ? `${tps.toFixed(tps >= 100 ? 0 : 1)} tok/s` : '';
      rate.hidden = !rate.textContent;
      rate.title = '最近一次回复的生成速度';
      tokens.textContent = total ? `总计 ${compactCount(total)}` : '';
      tokens.title = total ? `${total.toLocaleString()} tokens` : '';
      tokens.hidden = !tokens.textContent;
      usage.hidden = rate.hidden && tokens.hidden;
    },
    focus() { currentEditor().focus({preventScroll:true}); },
    pickProject(question?: string) { pick(folder, question); },
    pickFiles(question?: string) { pick(file, question); },
    close() {
      disposed = true;
      copies.disconnect();
      resize?.disconnect();
      file.remove(); folder.remove(); bar.remove();
    },
  };
}
