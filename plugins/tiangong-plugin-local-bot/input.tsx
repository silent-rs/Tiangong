// Bot owns the draft, file handling, voice action and all backend callbacks.
// This adapter contains no React runtime, host store or host session API.
type Marker = { draft?: string; model?: string; effort?: string };
type ModelOption = { key: string; label: string; provider: string };
type Binding = { update(state: object): void; dispose(): void };
type Mount = (name: string, node: HTMLElement, provider: object) => Binding;
type Options = {
  marker: Marker;
  send(text: string): Promise<boolean>;
  stop(): void;
  voice(): void;
  selectModel(id: string): void;
  notify(text: string): void;
  refresh(): void;
};

export function mount(bind: Mount, node: HTMLElement, options: Options) {
  const { marker, refresh, notify } = options;
  let disposed = false;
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
    questionForPicker = question;
    source.click();
  }
  async function insert(source: HTMLInputElement) {
    const originalQuestion = questionForPicker;
    questionForPicker = '';
    const items = Array.from(source.files || []);
    source.value = '';
    if (!items.length) return;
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
        if (disposed) return;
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
  const binding = bind('chat.composer', node, {
    change(text: string) { marker.draft = text; refresh(); },
    async send(text: string) {
      if (!marker.model) return notify("请先选择天工对话模型，或在设置中添加模型");
      if (tooLong(text)) return notify('消息过长，请缩短至 64 KB 以内');
      if (await options.send(text) && marker.draft === text) {
        marker.draft = '';
        if (!disposed) refresh();
      }
    },
    cancel: options.stop,
    model: options.selectModel,
    effort(value: string) { marker.effort = value; refresh(); },
    attach: () => pick(file), attachTitle: '插入文本文件内容',
    action: options.voice,
  });
  return {
    update(state: { connected: boolean; busy: boolean; talking: boolean; lockModel: boolean; models: ModelOption[]; status?: string; usage?: { tps?: number; total?: number } }) {
      binding.update({
        text: marker.draft || '', busy: state.busy, disabled: !state.connected,
        models: state.models, model: marker.model || '', modelLocked: state.lockModel,
        effort: marker.effort || 'medium', status: state.status, usage: state.usage,
        action: state.talking ? undefined : { icon: 'audio', title: marker.model ? '语音通话' : '本地语音转写' },
      });
    },
    pickProject(question?: string) { pick(folder, question); },
    pickFiles(question?: string) { pick(file, question); },
    close() { disposed = true; file.remove(); folder.remove(); binding.dispose(); },
  };
}
