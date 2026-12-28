// 插件自己持有输入区和草稿。只依赖标准 DOM，不接入普通会话的输入或状态。
type Marker = { draft?: string; model?: string; effort?: string };
type ModelOption = { key: string; label: string; provider: string };
type Options = {
  marker: Marker;
  send(text: string): Promise<boolean>;
  stop(): void;
  voice(): void;
  selectModel(id: string): void;
  notify(text: string): void;
  refresh(): void;
};
type View = {
  connected: boolean; busy: boolean; talking: boolean; lockModel: boolean; isolated: boolean;
  models: ModelOption[]; status?: string; usage?: { tps?: number; total?: number };
};
export function mount(node: HTMLElement, options: Options) {
  const { marker, refresh, notify } = options;
  let disposed = false;
  let sending = false;
  let busy = false;
  let isolated = false;
  let publicDraft = '';
  let catalog: ModelOption[] | undefined;
  const bar = document.createElement('div');
  bar.className = 'bot-input';
  bar.innerHTML = `<div class="bot-selects">
    <output aria-live="polite"></output>
    <select title="选择模型" aria-label="选择模型"></select>
    <select title="思考强度" aria-label="思考强度">
      <option value="none">关闭思考</option><option value="low">低强度</option>
      <option value="medium">中等强度</option><option value="high">高强度</option><option value="max">最大强度</option>
    </select></div>
    <textarea aria-label="输入消息" rows="2" placeholder="输入消息，Enter 发送，Shift + Enter 换行"></textarea>
    <div class="bot-actions"><span></span><button type="button" title="插入文本文件内容">＋ 资料</button>
    <button type="button">语音</button><button type="button" class="submit">发送</button></div>`;
  node.append(bar);
  const editor = bar.querySelector('textarea')!;
  const [model, effort] = bar.querySelectorAll('select');
  const [attach, voice, submit] = bar.querySelectorAll('button');
  const status = bar.querySelector('output')!;
  const usage = bar.querySelector('span')!;
  function send() {
    if (disposed || sending || editor.disabled || submit.disabled) return;
    const text = editor.value;
    if (!text.trim()) return;
    if (!marker.model) return notify('请先选择天工对话模型，或在设置中添加模型');
    if (tooLong(text)) return notify('消息过长，请缩短至 64 KB 以内');
    const publicTurn = isolated;
    sending = true;
    editor.focus({preventScroll:true});
    void options.send(text).then(accepted => {
      if (disposed || !accepted) return;
      if (publicTurn && publicDraft === text) publicDraft = '';
      if (!publicTurn && marker.draft === text) marker.draft = '';
    }).finally(() => { sending = false; if (!disposed) refresh(); });
  }
  editor.oninput = () => {
    if (isolated) publicDraft = editor.value;
    else marker.draft = editor.value;
    refresh();
  };
  editor.onkeydown = event => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (!event.repeat && !busy) send();
  };
  model.onchange = () => options.selectModel(model.value);
  effort.onchange = () => { marker.effort = effort.value; refresh(); };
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
      if (catalog !== state.models) {
        catalog = state.models;
        model.replaceChildren(new Option('选择模型', ''));
        const groups = new Map<string, HTMLOptGroupElement>();
        for (const item of catalog) {
          const provider = item.provider || '模型';
          let group = groups.get(provider);
          if (!group) {
            group = document.createElement('optgroup');
            group.label = provider;
            groups.set(provider, group);
            model.append(group);
          }
          group.append(new Option(item.label, item.key));
        }
      }
      model.value = marker.model || '';
      model.disabled = !state.connected || busy || state.lockModel;
      effort.value = marker.effort || 'medium';
      effort.disabled = !state.connected || busy;
      editor.disabled = !state.connected;
      // 旁听时不展示私人草稿，也不把临时输入带回私人会话。
      isolated = state.isolated;
      if (!isolated) publicDraft = '';
      const draft = isolated ? publicDraft : marker.draft || '';
      if (editor.value !== draft) editor.value = draft;
      attach.disabled = !state.connected || state.isolated;
      voice.hidden = state.talking;
      voice.disabled = !state.connected;
      voice.title = marker.model ? '语音通话' : '本地语音转写';
      voice.setAttribute('aria-label', voice.title);
      submit.title = busy ? '停止回答' : '发送消息';
      submit.textContent = busy ? '停止' : '发送';
      submit.disabled = !state.connected || (!busy && !editor.value.trim());
      status.textContent = state.status || (busy ? '执行中' : '');
      const { tps, total } = state.usage || {};
      usage.textContent = state.isolated ? '' : [
        typeof tps === 'number' ? `${tps.toFixed(1)} tok/s` : '',
        total ? `总计 ${total.toLocaleString()}` : '',
      ].filter(Boolean).join(' · ');
    },
    focus() { editor.focus({preventScroll:true}); },
    pickProject(question?: string) { pick(folder, question); },
    pickFiles(question?: string) { pick(file, question); },
    close() { disposed = true; file.remove(); folder.remove(); bar.remove(); },
  };
}
