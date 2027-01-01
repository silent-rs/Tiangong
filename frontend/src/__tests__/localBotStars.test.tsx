import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { Stars, type StarsHost } from 'stars-ui';
import { MentionEditor } from '@/components/MentionEditor';
import { Dialog, DialogContent } from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { Select, SelectTrigger, SelectValue } from '@/components/ui/select';
import { BotInput } from './localBotBundle';

// 主线 Stars 执行插件入口，只模拟桌面 IPC；布局与 MainApp 的消息列/扩展列一致。
const asset = (name: string) => readFileSync(resolve(__dirname, '../../../plugins/tiangong-plugin-local-bot/app', name), 'utf8');
const tick = () => new Promise(resolve => setTimeout(resolve, 25));
let host: StarsHost;
let react: Root;
let composer: HTMLElement;
const nativeInput = vi.fn(), nativeKey = vi.fn(), nativeClick = vi.fn(), nativeModel = vi.fn();
const sends: string[] = [];
const models: string[] = [];
const preferences = vi.fn();
let hold = false;
let savedVoice = false;
let richHistory = false;
const earlier = vi.fn();
const storedScene = { epoch: 21, isolated: false, label: '普通对话', notes: {active: false, count: 0} };
const storedRecord = {id:'v1',role:'voice',at:'2026-01-02 12:34:56.100',text:'周五我验收',voice:{speaker:'S2',name:'林工',batch:'saved'}};
let cancellations = 0;
let desktopCall=false;
const audio = vi.fn();
const view = (owner: string) => document.querySelector(`[data-star-owner="${owner}"] [data-star-shadow-host]`)?.shadowRoot;
const bot = () => document.querySelector('main [data-star-owner="local-bot"] [data-star-shadow-host]')!.shadowRoot!;
const copy = () => bot().querySelector('slot[name=botEditor]')?.firstElementChild?.shadowRoot?.querySelector('textarea');
const key = (node: HTMLElement, init: KeyboardEventInit = {}) => node.dispatchEvent(new KeyboardEvent('keydown', {
  key: 'Enter', composed: true, cancelable: true, bubbles: true, ...init,
}));
function type(node: HTMLTextAreaElement, value: string) {
  node.value = value;
  node.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
}
async function renderEditor(id: string, visible = true) {
  await act(async () => react.render(<>
    <Select><SelectTrigger title="模型" onClick={nativeModel}><SelectValue placeholder="普通对话模型" /></SelectTrigger></Select>
    {visible && <MentionEditor key={id} value="普通会话草稿" onChange={nativeInput} onKeyDown={nativeKey} />}
    <button onClick={nativeClick} title="发送消息">原生发送</button>
  </>));
}
beforeEach(async () => {
  desktopCall=false;
  vi.clearAllMocks(); sends.length = models.length = cancellations = 0; hold = false;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('BotInput', BotInput);
  document.body.innerHTML = `<div data-workbench-body><aside><div><button aria-label="刷新会话列表"></button></div></aside>
    <main><div><div><div id="messages" class="flex-1 overflow-hidden"></div><div data-chat-composer></div><div role="dialog" aria-hidden="true"></div></div>
    <section id="extension"><button>侧面板</button></section></div></main></div>`;
  composer = document.querySelector('[data-chat-composer]')!;
  react = createRoot(composer);
  await renderEditor('first');
  host = await Stars.attach(document.body, { bridge: { async call(_ctx, op, args) {
    if (["sidecar.start","sidecar.dial","sidecar.poll","sidecar.stop","sidecar.controls"].includes(op)) audio(op,JSON.parse(args));
    if (op === 'sidecar.chat_open' && savedVoice) return JSON.stringify({default_model:'bot',models:[],scene:storedScene,history:[storedRecord]});
    if (op === 'sidecar.chat_open' && richHistory) return JSON.stringify({
      default_model:'bot', models:[], scene:storedScene, before:'b',
      history:[{id:'b',role:'bot',at:'12:01:01',text:'**历史** `model`\n\n<img src=x onerror=alert(1)>\n\n![封面](https://example.invalid/image)'}],
    });
    if (op === 'sidecar.chat_history' && richHistory) {
      earlier(JSON.parse(args));
      return JSON.stringify({before:null,history:[{id:'a',role:'user',at:'12:01:00',text:'先前问题'}]});
    }
    if (op === 'sidecar.chat_poll' && richHistory) {
      return JSON.stringify({
        busy:hold, scene:storedScene,
        text:hold ? '**生成中**' : '## 完成\n\n```ts\nconst x = 1;\n```',
      });
    }
    if (op === 'sidecar.scene' && JSON.parse(args).action==='stored_preview') {
      const request=JSON.parse(args);
      if(request.batch!=='saved' || request.epoch!==21) throw Error('unexpected selection');
      return JSON.stringify({...storedScene,page:{offset:0,total:1,page:20,rows:[{seq:1,call:1,ms:0,...storedRecord.voice,text:storedRecord.text}]}});
    }
    if (op === 'sidecar.chat_open') return JSON.stringify({ desktop_call:desktopCall, default_model:'bot', models:['bot','second'].map(key => ({ key, label:key === 'bot' ? '助手模型' : '第二模型', provider:key })), history:[] });
    if (op === "sidecar.chat_save_settings") {
      const prefs=JSON.parse(args); preferences(prefs);
      if(prefs.effort==="max") throw Error("unavailable");
      return JSON.stringify({selected_model:prefs.model,effort:prefs.effort});
    }
    if (op === 'sidecar.chat_settings') return JSON.stringify({selected_model:'second',effort:'high'});
    if (op === 'sidecar.chat_send') { sends.push(JSON.parse(args).text); models.push(JSON.parse(args).model); return JSON.stringify({ turn:sends.length }); }
    if (op === 'sidecar.chat_cancel') { hold = false; cancellations++; }
    if (op === 'sidecar.chat_poll') return JSON.stringify({ busy:hold, usage:{tps:hold ? 32.5 : 44.5, total:1234}, text:hold ? '' : '已回答' });
    return '{}';
  } } });
  host.engine.stateHub.registerDomain('state.session.meta', {
    getSnapshot: () => ({sessionId:'ordinary', isNewConversation:false, runPhase:'idle'}),
  });
});
afterEach(async () => {
  await act(async () => { host?.dispose(); });
  await act(async () => react?.unmount());
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function open(blocked = false) {
  const entry = (name: string) => {
    const html = asset(`${name}.html`);
    const meta = new DOMParser().parseFromString(html,'text/html').querySelector<HTMLMetaElement>('meta[name=stars-ui]')!;
    return {
      id:`local-bot.${name}`, anchor:'global.command', selector:meta.dataset.starsSelector!,
      op:meta.dataset.starsOp as 'insert' | 'replace', position:'before' as const,
      render: {kind:'shadow' as const, html, resolveResource:async (path: string) => asset(path)},
    };
  };
  const stop = host.install({ id:'local-bot', trust:'trusted', mounts:[entry('sidebar'),entry('workspace')] });
  await tick();
  const sidebar = view('local-bot')!;
  sidebar.querySelector('button')!.click();
  if (blocked) return stop;
  await vi.waitFor(() => expect(document.querySelector('main [data-star-shadow-host]')?.shadowRoot?.querySelector('.bot-input')).toBeTruthy());
  return stop;
}

it('只替换消息列，编辑器副本不带原草稿，Enter 仅交给 Bot，Esc 还原原件', async () => {
  const original = composer.querySelector<HTMLElement>('[role=textbox]')!;
  const extension = document.querySelector('#extension');
  await open();
  expect(document.querySelector('main')!.hasAttribute('data-star-replaced')).toBe(false);
  expect(document.querySelector<HTMLElement>("#messages")!.style.display).toBe("none");
  expect(document.querySelector('#extension')).toBe(extension);
  expect(document.querySelector('[role=dialog]')!.getAttribute('aria-hidden')).toBe('true');
  expect(composer.style.display).toBe('none');
  const editor = copy()!;
  expect(editor).toBeInstanceOf(HTMLTextAreaElement);
  expect(editor.value).toBe('');
  expect(editor.getAttribute('aria-label')).toBe('输入消息');
  expect(editor.classList.contains('mention-editor')).toBe(true);
  type(editor, '只发给中枢');
  for (const extra of [{isComposing:true},{shiftKey:true},{ctrlKey:true},{repeat:true}]) key(editor,extra);
  expect(sends).toEqual([]);
  expect(key(editor)).toBe(false);
  await tick();
  expect(sends).toEqual(['只发给中枢']);
  expect(bot().querySelector('#history')!.textContent).toContain('已回答');
  expect(editor.value).toBe('');
  expect(nativeInput).not.toHaveBeenCalled();
  expect(nativeKey).not.toHaveBeenCalled();
  expect(nativeClick).not.toHaveBeenCalled();
  expect(bot().querySelectorAll(".bot-input [role=combobox]")).toHaveLength(2);
  expect(bot().querySelector('[aria-label^="最近生成速度"]')?.textContent).toBe("44.5 tok/s");
  const settings = document.querySelector('aside')!.appendChild(document.createElement('button'));
  settings.textContent = '设置';
  const portal = createRoot(document.body.appendChild(document.createElement('div')));
  settings.onclick = () => portal.render(<Dialog open><DialogContent>
    <Tabs defaultValue="agent"><TabsList>
      <TabsTrigger value="agent">智能体</TabsTrigger>
      <TabsTrigger value="plugin:local-bot">天工·中枢</TabsTrigger>
    </TabsList><TabsContent value="plugin:local-bot">中枢设置已打开</TabsContent></Tabs>
  </DialogContent></Dialog>);
  try {
    await act(async () => { bot().querySelector<HTMLButtonElement>('#settings')!.click(); });
    await vi.waitFor(() => expect(document.querySelector('[role=tabpanel][data-state=active]')?.textContent).toBe('中枢设置已打开'));
  } finally { await act(async () => portal.unmount()); }
  window.dispatchEvent(new Event('tiangong:local-bot-settings'));
  await tick();
  expect(bot().querySelector('[role=combobox]')?.textContent).toBe('第二模型');
  expect(bot().querySelector('[title=思考强度]')?.textContent).toBe('高强度');
  type(editor, '第二轮');
  key(editor); await tick();
  expect(models).toEqual(['bot', 'second']);
  expect(nativeModel).not.toHaveBeenCalled();
  key(editor,{key:'Escape'});
  await vi.waitFor(() => expect(composer.style.display).toBe(''));
  expect(document.querySelector('main star-mount-proxy')).toBeNull();
  expect(composer.querySelector('[role=textbox]')).toBe(original);
  expect(original.textContent).toContain('普通会话草稿');
  composer.querySelector<HTMLButtonElement>('[title=发送消息]')!.click();
  expect(nativeClick).toHaveBeenCalledOnce();
});

it('React 重建、编辑器暂缺与恢复期间保留 Bot 草稿，卸载归还普通会话', async () => {
  const stop = await open();
  const first = copy()!;
  type(first, '独立草稿');
  await renderEditor('second'); await tick();
  expect(copy()).not.toBe(first);
  expect(copy()?.value).toBe('独立草稿');
  await renderEditor('missing',false); await tick();
  expect(copy()).toBeFalsy();
  const fallback = bot().querySelector('textarea')!;
  expect(fallback.value).toBe('独立草稿');
  type(fallback,'继续编辑');
  await renderEditor('third'); await tick();
  expect(copy()?.value).toBe('继续编辑');
  bot().querySelector<HTMLButtonElement>('[title=发送消息]')!.click(); await tick();
  expect(sends).toEqual(['继续编辑']);
  stop();
  expect(composer.style.display).toBe('');
  expect(document.querySelector('[data-local-bot-active]')).toBeNull();
  expect(document.querySelector('[data-star-replaced]')).toBeNull();
  expect(nativeInput).not.toHaveBeenCalled();
});

it('原版组件不依赖普通会话是否已有速度、模型和消息，重绘不串写', async () => {
  await open();
  const model = bot().querySelector('[role=combobox]')!;
  expect(model.querySelector('.lucide-cpu')).not.toBeNull();
  expect(model.textContent).toBe('助手模型');
  expect(bot().querySelector('[title=思考强度] .lucide-brain')).not.toBeNull();
  expect(bot().querySelector('.bot-picker, .bot-rate, .bot-input select:not([aria-hidden])')).toBeNull();
  expect(bot().querySelector('.bot-usage')?.textContent).toBe('');
  type(copy()!, '只给 Bot'); key(copy()!); await tick();
  const speed = bot().querySelector('[aria-label^="最近生成速度"]')!;
  expect(speed.querySelector('.lucide-zap')).not.toBeNull();
  expect(speed.textContent).toBe('44.5 tok/s');
  expect(speed.parentElement?.textContent).toContain('总计 1.2k');
  await renderEditor('again'); await tick();
  expect(bot().querySelector('[role=combobox]')).toBe(model);
  expect(composer.textContent).toContain('普通对话模型');
  expect(nativeModel).not.toHaveBeenCalled();
});
it('Bot 速度使用宿主两秒窗口，重复轮询不摊低速度，结算覆盖估算，换流不混用', () => {
  const node = document.createElement('div');
  const input = BotInput.mount(node, {marker:{}, send:async () => true, stop(){}, voice(){}, notify(){}, refresh(){}});
  const speed = (ms: number, tokens: number, tps?: number, id = 'a') => {
    input.update({busy:true, connected:true, isolated:false, talking:false,
      usage:{sample:{id, first:10, tokens, ms}, tps}});
    return node.querySelector('[aria-label^="最近生成速度"]')?.textContent;
  };
  expect(speed(0,10)).toBeUndefined();
  expect(speed(500,25)).toBe('30.0 tok/s');
  expect(speed(500,25)).toBe('30.0 tok/s');
  expect(speed(2000,70)).toBe('30.0 tok/s');
  expect(speed(3000,82)).toBe('12.0 tok/s');
  expect(speed(3000,82,19.7)).toBe('19.7 tok/s');
  expect(speed(0,10,undefined,'b')).toBeUndefined();
  expect(speed(500,20,undefined,'b')).toBe('20.0 tok/s');
  input.close();
});
it('输入区按供应商切换模型和强度，失败回滚，生成中显示实时 TPS 并锁定选择', async () => {
  await open();
  const [model, effort] = bot().querySelectorAll<HTMLButtonElement>('.bot-selects [role=combobox]');
  expect(model.textContent).toBe('助手模型');
  expect(effort.textContent).toBe('中强度');
  const prev = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView');
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {configurable:true, value:vi.fn()});
  onTestFinished(() => {
    if (prev) Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', prev);
    else Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView');
  });
  const change = async (field:HTMLButtonElement,label:string) => {
    key(field,{key:'ArrowDown'}); await tick();
    const menu = document.querySelector('[role=listbox]')!;
    if (field === model) expect(menu.querySelectorAll('[role=group]')).toHaveLength(2);
    const option = [...menu.querySelectorAll<HTMLElement>('[role=option]')].find(el => el.textContent === label);
    option!.click(); await tick();
  };
  type(copy()!, '保存草稿');
  await change(model,'第二模型');
  await change(effort,'高强度');
  expect(preferences).toHaveBeenLastCalledWith({model:'second',effort:'high'});
  await change(effort,'最大强度');
  expect(effort.textContent).toBe('高强度');
  expect(copy()!.value).toBe('保存草稿');
  hold=true;
  key(copy()!); await tick();
  expect(models).toEqual(['second']);
  expect(model.disabled && effort.disabled).toBe(true);
  expect(bot().querySelector('[aria-label^="最近生成速度"]')?.textContent).toBe('32.5 tok/s');
  hold=false;
  await vi.waitFor(()=>expect(model.disabled).toBe(false));
  expect(bot().querySelector('[aria-label^="最近生成速度"]')?.textContent).toBe('44.5 tok/s');
  expect(nativeModel).not.toHaveBeenCalled();
});
it('来源有歧义时回退，不将草稿或停止指令交给普通会话', async () => {
  await open();
  type(copy()!, '保留这轮');
  const other = document.createElement('div');
  other.setAttribute('contenteditable', 'true');
  other.setAttribute('role', 'textbox');
  composer.append(other);
  await tick();
  expect(copy()).toBeFalsy();
  const fallback = bot().querySelector('textarea')!;
  expect(fallback.value).toBe('保留这轮');
  hold = true;
  key(fallback); await tick();
  expect(sends).toEqual(['保留这轮']);
  other.remove(); await tick();
  type(copy()!, '下一轮');
  key(copy()!);
  bot().querySelector<HTMLButtonElement>('[title=停止回答]')!.click();
  await vi.waitFor(() => expect(cancellations).toBe(1));
  expect(sends).toHaveLength(1);
  expect(copy()?.value).toBe('下一轮');
  expect(nativeClick).not.toHaveBeenCalled();
  expect(nativeKey).not.toHaveBeenCalled();
});

it('副本和回退使用同一编辑区，重建后仍响应主题，按钮不另占输入行', async () => {
  await open();
  const root = bot();
  const field = root.querySelector('.bot-field')!;
  const fallback = field.querySelector('textarea')!;
  expect(field.querySelector('slot')?.nextElementSibling).toBe(fallback);
  expect(fallback.style.display).toBe(''); // 不能用内联 display 覆盖副本的隐藏规则
  expect(field.querySelectorAll('.bot-actions button svg')).toHaveLength(3);
  expect(root.querySelector('.bot-selects .text-green-500')?.textContent).toBe('就绪');
  expect(root.querySelector('.bot-footer')?.textContent).toContain('Shift+Enter');
  for (const id of ['first', 'replaced']) {
    await renderEditor(id);
    await tick();
    const editor = copy()!;
    expect(editor.style.outline).toBe('none');
    expect(editor.style.color).toContain('var(--foreground)');
    expect(editor.style.height).toBe('60px');
    Object.defineProperty(editor, 'scrollHeight', { configurable: true, value: 500 });
    type(editor, '多行输入' + id);
    expect(editor.style.height).toBe('200px');
  }
  expect(composer.querySelector<HTMLElement>('[role=textbox]')!.style.outline).toBe('');
});

it('当前会话正在交互时不替换消息，不动受保护的弹窗', async () => {
  const dialog = document.querySelector<HTMLElement>('[role=dialog]')!;
  dialog.setAttribute('aria-hidden', 'false');
  await open(true);
  expect(document.querySelector('[data-local-bot-active]')).toBeNull();
  expect(document.querySelector('[data-star-replaced]')).toBeNull();
  expect(composer.style.display).toBe('');
  expect(dialog.isConnected).toBe(true);
});

it('进入安全模式立即恢复普通会话，不遗留可用发送事件', async () => {
  await open();
  const editor = copy()!;
  type(editor, '不能发送');
  host.engine.setSafeMode(true);
  key(editor);
  expect(sends).toEqual([]);
  expect(composer.style.display).toBe('');
  expect(document.querySelector('[data-star-replaced]')).toBeNull();
  expect(document.querySelector('[data-local-bot-active]')).toBeNull();
});

it('主线能力边界：复合选择器拒绝复制；投射保留原 React 事件和节点，撤销恢复样式', async () => {
  const original = composer.querySelector<HTMLElement>('[role=combobox]')!;
  const parent = original.parentElement;
  original.style.setProperty('position','relative','important');
  const stop = host.install({id:'probe', trust:'trusted',mounts:[{
    id:'probe.view',anchor:'global.command',selector:'#extension',op:'insert',position:'append',
    render:{kind:'shadow',html:`<slot name="select" ref="[data-chat-composer] [role=combobox]"></slot>
      <div id="dock"></div><template target="host:[data-chat-composer] [role=combobox]" op="project" to="self:#dock"></template>`},
  }]});
  await tick();
  expect(view('probe')!.querySelector('slot')!.dataset.templateError).toMatch(/不支持/);
  expect(original.style.position).toBe('fixed');
  expect(original.parentElement).toBe(parent);
  await act(async () => original.click());
  expect(nativeModel).toHaveBeenCalledOnce();
  stop();
  expect(composer.querySelector('[role=combobox]')).toBe(original);
  expect(original.style.position).toBe('relative');
  expect(original.style.getPropertyPriority('position')).toBe('important');
});

it('中枢用真实宿主独立消息源，流式回复不进入普通会话', async () => {
  await act(async()=>{await open();});
  const list=bot().querySelector('#history')!;
  expect(list.localName).toBe('div');
  expect(bot().querySelector('tiangong-message-list')).toBeNull();
  const editor=copy()!;
  await act(async()=>{type(editor,'独立消息源');key(editor);await tick();});
  await vi.waitFor(()=>expect(list.querySelectorAll('[data-message-id]')).toHaveLength(2));
  expect(list.querySelector('[data-user]')?.textContent).toContain('独立消息源');
  expect(list.textContent).toContain('已回答');
  expect(list.textContent).not.toContain('普通会话草稿');
  expect(sends).toEqual(['独立消息源']);
});

it('繁星消息列表共用宿主翻页与增量行，Markdown 不执行 HTML、不加载图片，卸载清理私有消息', async () => {
  richHistory = true;
  try {
    const close = await open();
    const list = bot().querySelector('#history')!;
    const saved = list.querySelector('[data-message-id="b"]')!;
    await vi.waitFor(() => expect(saved.querySelector('strong')?.textContent).toBe('历史'));
    expect(saved.querySelector('.md-editor-preview.github-theme')).not.toBeNull();
    expect(saved.querySelector('button[title=复制]')).not.toBeNull();
    expect(saved.querySelector('code')?.textContent).toBe('model');
    expect(saved.querySelector('img,script,iframe,[onerror]')).toBeNull();
    expect(saved.textContent).toContain('<img');
    list.querySelector<HTMLButtonElement>(':scope > button')!.click();
    await vi.waitFor(() => expect(list.querySelector('[data-message-id]')?.getAttribute('data-message-id')).toBe('a'));
    expect(earlier).toHaveBeenCalledWith({epoch:21,before:'b'});
    expect(list.querySelector('[data-message-id="b"]')).toBe(saved);
    expect(list.querySelector(':scope > button')).toBeNull();
    hold = true;
    type(copy()!, '继续'); key(copy()!);
    await vi.waitFor(() => expect(list.querySelector('.entry:last-child strong')?.textContent).toBe('生成中'));
    const live = list.querySelector('.entry:last-child');
    hold = false;
    await vi.waitFor(() => expect(list.querySelector('pre code')?.textContent).toContain('const x = 1;'));
    expect(list.querySelector('h2')?.textContent).toBe('完成');
    expect(list.querySelector('.entry:last-child')).toBe(live);
    expect(list.querySelectorAll('[data-message-id]')).toHaveLength(4);
    expect(document.querySelector('#messages')?.textContent).not.toContain('先前问题');
    close(); await tick();
    expect(list.textContent).toBe('');
  } finally { richHistory = false; hold = false; }
});
it('长历史走宿主虚拟行，切换旁听只收起翻页入口，复用原来的行', () => {
  const viewport = document.body.appendChild(document.createElement('div'));
  Object.defineProperties(viewport, {
    clientHeight: {value:336}, offsetHeight: {value:336}, offsetWidth: {value:700},
  });
  const height = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(84);
  const history = BotInput.mountHistory(viewport, vi.fn(), vi.fn());
  try {
    const rows = Array.from({length:150}, (_, i) => ({
      id:`msg-${i}`, role:'assistant' as const, text:`私人回答 ${i}`, label:'Bot', at:'10:01:02',
    }));
    history.update(rows, true);
    const visible = viewport.querySelectorAll('[data-index] [data-message-id]');
    expect(visible.length).toBeGreaterThan(0);
    expect(visible.length).toBeLessThan(rows.length);
    history.update([...rows,{id:'public', role:'notice', text:'共同讨论', label:'发言人', at:'10:03:04'}], false);
    expect(viewport.querySelector('[data-index] [data-message-id]')).toBe(visible[0]);
    expect(viewport.textContent).toContain('私人回答');
    expect(viewport.textContent).not.toContain('加载更早的对话');
  } finally { history.close(); height.mockRestore(); viewport.remove(); }
});
it('从宿主列表回查指定的通话消息，打开核对不发起推理', async () => {
  savedVoice = true;
  try {
    await act(async () => { await open(); });
    const list = bot().querySelector('#history')!;
    expect(list.querySelector('[data-message-id="v1"]')?.textContent).toContain('林工');
    expect(list.textContent).toContain('周五我验收');
    expect(list.textContent).toContain('12:34:56');
    await act(async () => { list.querySelector<HTMLButtonElement>('.entry button')!.click(); await tick(); });
    expect(bot().querySelector('#scene-notes')?.textContent).toContain('已保存的通话消息');
    expect(bot().querySelector('#scene-notes')?.textContent).toContain('林工');
    expect(bot().querySelector('#scene-notes input')).toBeNull();
    expect(sends).toEqual([]);
  } finally { savedVoice = false; }
});

it('切到普通任务保持同一次通话，复用轮询，后台可以静音和挂断', async () => {
  await act(async () => { await open(); });
  const root = bot();
  const click = async (button: HTMLButtonElement) => act(async () => { button.click(); await tick(); });
  await click(root.querySelector<HTMLButtonElement>(".voice")!);
  await vi.waitFor(() => expect(audio.mock.calls.some(([op]) => op === 'sidecar.poll')).toBe(true));
  expect(root.querySelectorAll('.bot-selects [role=combobox]:disabled')).toHaveLength(2);
  const owner = audio.mock.calls.find(([op]) => op === 'sidecar.start')![1].owner;
  const task = document.createElement('button');
  task.innerHTML = '<span class="truncate">普通任务</span>';
  document.querySelector('aside')!.append(task);
  await click(task);
  expect(bot()).toBe(root);
  expect(composer.style.display).toBe('');
  expect(document.querySelector<HTMLElement>('#messages')!.style.display).toBe('');
  expect(root.querySelector<HTMLElement>('#mini')!.hidden).toBe(false);
  const count = audio.mock.calls.length;
  await click(root.querySelector<HTMLButtonElement>("#mute")!);
  expect(audio).toHaveBeenCalledWith('sidecar.controls', {owner, mic_muted:true});
  await vi.waitFor(() => expect(audio.mock.calls.slice(count).some(([op, args]) => op === 'sidecar.poll' && args.owner === owner)).toBe(true));
  await click(root.querySelector<HTMLButtonElement>("#return")!);
  expect(bot()).toBe(root);
  expect(composer.style.display).toBe('none');
  expect(audio.mock.calls.filter(([op]) => op === 'sidecar.start')).toHaveLength(1);
  expect(audio.mock.calls.filter(([op]) => op === 'sidecar.stop')).toHaveLength(0);
  await click(task);
  await click(root.querySelector<HTMLButtonElement>("#end")!);
  expect(audio).toHaveBeenCalledWith('sidecar.stop', {owner});
  expect(document.querySelector('[data-local-bot-active]')).toBeNull();
});

it('独立窗口通话不在普通会话里挂返回中枢条或占用消息列',async()=>{
  desktopCall=true;
  await act(async()=>{await open();});
  const root=bot();
  await act(async()=>{root.querySelector<HTMLButtonElement>('.voice')!.click();await tick();});
  await vi.waitFor(()=>expect(audio.mock.calls.some(([op])=>op==='sidecar.dial')).toBe(true));
  const task=document.createElement('button');
  task.innerHTML='<span class="truncate">普通会话</span>';
  document.querySelector('aside')!.append(task);
  await act(async()=>{task.click();await tick();});
  expect(root.querySelector<HTMLElement>('#mini')!.hidden).toBe(true);
  expect(root.querySelector('#desktop-call')).toBeNull();
  expect(root.querySelector<HTMLElement>('#workspace')!.hidden).toBe(true);
  expect(composer.style.display).toBe('');
  expect(document.querySelector<HTMLElement>('#messages')!.style.display).toBe('');
  expect(audio.mock.calls.some(([op])=>op==='sidecar.stop')).toBe(false);
});
