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
  node.append(file);
  const tooLong = (value: string) => new TextEncoder().encode(value).length > 65536;
  file.onchange = async () => {
    const item = file.files?.[0];
    file.value = '';
    if (!item) return;
    if (item.size > 64000 || !/\.(txt|md|csv|json|log)$/i.test(item.name)) return notify('请选择 64 KB 以内的文本文件');
    try {
      const body = new TextDecoder('utf-8', { fatal: true }).decode(await item.arrayBuffer());
      if (disposed) return;
      const next = `${marker.draft || ''}\n${item.name}\n${body}`.trimStart();
      if (tooLong(next)) return notify('合并后的消息超过 64 KB');
      marker.draft = next; refresh();
    } catch { if (!disposed) notify('无法读取，请使用 UTF-8 文本文件'); }
  };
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
    attach: () => file.click(), attachTitle: '插入文本文件内容',
    action: options.voice,
  });
  return {
    update(state: { connected: boolean; busy: boolean; talking: boolean; lockModel: boolean; models: ModelOption[]; status?: string; usage?: { tps?: number; total?: number } }) {
      binding.update({
        text: marker.draft || '', busy: state.busy, disabled: !state.connected,
        models: state.models, model: marker.model || '', modelLocked: state.lockModel,
        effort: marker.effort || 'medium', status: state.status, usage: state.usage,
        action: { icon: state.talking ? 'hangup' : 'audio', title: state.talking ? '挂断' : marker.model ? '语音通话' : '本地语音转写' },
      });
    },
    close() { disposed = true; file.remove(); binding.dispose(); },
  };
}
