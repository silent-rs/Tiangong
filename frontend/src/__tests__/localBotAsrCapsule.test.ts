import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BotInput } from './localBotBundle';
const { mountHistory } = BotInput;

const resource = (name: string) => readFileSync(resolve(__dirname, '../../../plugins/tiangong-plugin-local-bot/app', name), 'utf8');
let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  document.body.replaceChildren();
  vi.useRealTimers();
});

// 执行插件真实控制器，仅替代繁星挂载接口和设备事件，不启动麦克风。
async function mountCall(discussion: boolean, model = false, ready = true, history: object[] = [], identity=false, desktop?: { live?: boolean; dialError?: string; pollFailures?: number; shareLive?: boolean; resume?: boolean; briefings?: object[]; reports?: {id:string;text:string;at:string;status?:string;workspace?:{name:string;key:string}}[] }) {
  vi.useFakeTimers();
  document.body.innerHTML = '<div data-local-bot-active></div><star-mount-proxy><div></div></star-mount-proxy>';
  const root = document.querySelector('star-mount-proxy div')!.attachShadow({ mode: 'open' });
  root.innerHTML = new DOMParser().parseFromString(resource('workspace.html'), 'text/html').body.innerHTML;
  const get = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const events: object[] = ready ? [{ kind: 'ready' }] : [];
  let revision=0;
  const liveRows=new Map<string,object>();
  const responses: object[] = [], acknowledgements: object[] = [];
  let failures=desktop?.pollFailures || 0;
  const call = vi.fn(async (method: string, _args: string) => {
    if (desktop?.reports && method==='sidecar.chat_reports') return JSON.stringify({epoch:JSON.parse(_args).epoch,briefings:desktop.briefings,items:desktop.reports,reports:desktop.reports.map(r=>r.text)});
    if (desktop?.reports && method==='sidecar.chat_attention') return JSON.stringify({revision:desktop.reports.length+(desktop.briefings?.length||0),briefing_id:(desktop.briefings?.[0] as {id?:string})?.id,unread:1,report_id:desktop.reports[0]?.id,notice:'任务完成'});
    if (method === 'sidecar.dial' && desktop?.dialError) return JSON.stringify({live_error:desktop.dialError});
    if (method === 'sidecar.dial') return JSON.stringify({owner:'native', native_panel:true, identity, live:desktop?.live});
    if (method === 'sidecar.start') return JSON.stringify({identity});
    if (method === 'sidecar.identity') { const args=JSON.parse(_args);return JSON.stringify({remembered:true,name:args.name||'我'}); }
    if (method === 'sidecar.reply') return JSON.stringify(acknowledgements.shift() ?? {});
    if (method === 'sidecar.chat_open') return JSON.stringify({
      ...(desktop?.reports && {attention:{revision:desktop.reports.length, unread:0,report_id:desktop.reports[0]?.id}}),
      ...(desktop && {live_available:desktop?.live,desktop_call:true, scene:{epoch:3,label:'普通对话'}}),
      ...(desktop?.resume && {turn:8,call:{native_panel:true,owner:'native',call_id:'abc',elapsed_ms:12000,listen_only:false}}),
      models: [], history, default_model: model ? 'key:test' : null });
    if (method === 'sidecar.chat_send') return JSON.stringify({ turn: 7 });
    if (method === 'sidecar.chat_poll') return JSON.stringify(responses.shift() ?? { busy: true, text: '' });
    if (method === 'sidecar.begin_reply') return JSON.stringify({ turn: 42 });
    if (method==='sidecar.chat_live') return JSON.stringify({revision,rows:[...liveRows.values()]});
    if (method === 'sidecar.poll') {
      if (failures>0) { failures--; throw new Error('private diagnostic'); }
      const event=events.shift() as {kind?:string;id?:string} | undefined;
      if(event?.kind==='live_text' && event.id) {liveRows.set(event.id,event);revision++;}
      return JSON.stringify({audio:{input:3},...event});
    }
    if (method === 'sidecar.input_devices') return JSON.stringify({ devices: ['USB 麦克风'], selected: '' });
    if (method === 'sidecar.select_input') return JSON.stringify({ revision: 2 });
    return '{}';
  });
  let voice!: () => void;
  let send!: (text: string) => Promise<boolean>;
  let stop!: () => Promise<void>;
  const pickFiles = vi.fn();
  const adapter = { mountHistory, mount: (_node: HTMLElement, options: { voice(): void; send: typeof send; stop: typeof stop }) => {
    ({ voice, send, stop } = options);
    return { update() {}, close() {}, pickFiles };
  } };
  new Function('pluginRoot', 'bridge', 'registerCleanup', 'BotInput', resource('call.js'))(
    root, { call }, (fn: () => void) => { cleanup = fn; }, adapter,
  );
  await vi.advanceTimersByTimeAsync(0);
  if (discussion) {
    get('#mode').click();
    get('#details .choice:last-of-type').click();
  }
  expect(call.mock.calls.some(([op]) => op === 'sidecar.start')).toBe(false);
  if (!desktop?.resume) voice();
  if (desktop?.live && !desktop.resume) {
    expect(call.mock.calls.some(([op]) => op === 'sidecar.dial')).toBe(false);
    expect(get('#details').textContent).toContain('不区分本人和旁人');
    if (model) {
      const share=get('#share-live') as HTMLInputElement;
      expect(share.checked).toBe(false);
      if (desktop.shareLive) share.click();
    }
    get('#dial-live').click();
  }
  expect(call.mock.calls.filter(([op]) => op === (desktop?'sidecar.dial':'sidecar.start'))).toHaveLength(desktop?.resume?0:1);
  expect(get('#details').hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  const push = async (event: object) => { events.push(event); await vi.advanceTimersByTimeAsync(desktop?90:35); };
  const replies = () => call.mock.calls.filter(([op]) => op === 'sidecar.reply').map(([,raw]) => JSON.parse(raw));
  const poll = async (text: string, busy = true) => {
    responses.push({ busy, text });
    await vi.advanceTimersByTimeAsync(85);
  };
  return { get, push, call, voice, send, stop, responses, acknowledgements, replies, poll, pickFiles };
}

it('单人通话：胶囊覆盖临时结果，定稿只入历史一次，静音和挂断清空', async () => {
  const { get, push, voice } = await mountCall(false);
  const text = get('#messages > #capsules #signal #partial');
  expect(get('#workspace header')).toBeNull();
  expect(get('#history').contains(get('#capsules'))).toBe(false);
  expect(get('#back')).toBeNull();
  await push({ partial: '临时' });
  expect(text.textContent).toBe('临时');
  expect(get('#phase').textContent).toBe('我');
  await push({ partial: '修正后的内容' });
  expect(text.textContent).toBe('修正后的内容');
  expect(get('#history').textContent).toBe('');
  await push({ partial: '', kind: 'transcript', rows: [['me', '最终文字']] });
  expect(text.textContent).toBe('最终文字');
  expect(get('#history').childElementCount).toBe(1);
  await vi.advanceTimersByTimeAsync(3600);
  expect(text.hidden).toBe(true);
  await push({ partial: '静音前' });
  get('#mic').click();
  await push({ partial: '过期结果' });
  expect(text.textContent).toBe('');
  expect(get('#phase').textContent).toBe('麦克风静音');
  get('#mic').click();
  await push({ partial: '挂断前' });
  voice();
  expect(text.textContent).toBe('');
  expect(get('#signal').hidden).toBe(true);
});

it('多人讨论：实时结果不误标发言人，定稿分人、改名、重叠保护与下一句优先', async () => {
  const { get, push, call } = await mountCall(true);
  const start = call.mock.calls.find(([op]) => op === 'sidecar.start')!;
  expect(JSON.parse(start[1])).toMatchObject({ discussion: true, listen_only: true });
  await push({ partial: '第一句' });
  expect(get('#phase').textContent).toBe('待区分');
  get('#signal').click();
  expect(get('#asr-detail').textContent).toContain('第一句');
  await push({ kind: 'transcript', rows: [['S1', '早上好'], ['S2', '你好']] });
  expect(get('#asr-detail').textContent).toBe('发言人 1：早上好\n发言人 2：你好');
  expect(get('#phase').textContent).toBe('发言人 2');
  const name = get('#people [data-person=S2] input') as HTMLInputElement;
  name.value = '小李'; name.dispatchEvent(new Event('change'));
  expect(get('#phase').textContent).toBe('小李');
  await push({ kind: 'transcript', rows: [['重叠', '不可靠原文']] });
  expect(get('#phase').textContent).toBe('多人同时发言');
  expect(get('#workspace').textContent).not.toContain('不可靠原文');
  await push({ kind: 'transcript', rows: [['S1', '刚才']], partial: '<新发言>' });
  expect(get('#phase').textContent).toBe('待区分');
  expect(get('#partial').textContent).toBe('<新发言>');
  expect(get('#history').textContent).not.toContain('<新发言>');
  get('#mic').click();
  expect(get('#asr-detail').textContent).toBe('');
  expect(call.mock.calls.some(([op]) => op === 'sidecar.chat_send')).toBe(false);
});

it('短暂参考失步与持续半双工分开显示，恢复后显示回声消除', async () => {
  const { get, push } = await mountCall(false, true);
  get('#signal').click();
  await push({ audio: { aec:false, resyncing:true } });
  expect(get('#counts').textContent).toContain('正在同步回声参考');
  await push({ audio: { aec:true, resyncing:false } });
  expect(get('#counts').textContent).toContain('回声消除');
  await push({ audio: { aec:false, resyncing:false } });
  expect(get('#counts').textContent).toContain('半双工');
});
it('掉线时保留通话，切换设备后丢弃旧帧、保留静音并恢复实时转写', async () => {
  const { get, push, call, voice } = await mountCall(false);
  await push({ partial: '旧草稿', audio: { mic_online: true, mic_revision: 0 } });
  await push({ partial: '过期', audio: { mic_online: false, mic_revision: 1 } });
  expect(get('#signal').hidden).toBe(false);
  expect(get('#phase').textContent).toBe('等待麦克风');
  expect(get('#partial').textContent).toBe('');
  get('#mic').click();
  get('#signal').click();
  await vi.advanceTimersByTimeAsync(0);
  const select = get('#input-device') as HTMLSelectElement;
  select.value = 'USB 麦克风';
  select.dispatchEvent(new Event('change'));
  await vi.advanceTimersByTimeAsync(0);
  const change = call.mock.calls.find(([op]) => op === 'sidecar.select_input')!;
  expect(JSON.parse(change[1]).device).toBe('USB 麦克风');
  await push({ partial: '无效', audio: { mic_online: true, mic_revision: 2 } });
  expect(get('#phase').textContent).toBe('麦克风静音');
  expect(get('#partial').textContent).toBe('');
  get('#mic').click();
  await push({ partial: '迟到帧', audio: { mic_online: true, mic_revision: 1 } });
  expect(get('#partial').textContent).toBe('');
  await push({ partial: '已经恢复', audio: { mic_online: true, mic_revision: 2 } });
  expect(get('#partial').textContent).toBe('已经恢复');
  expect(call.mock.calls.filter(([op]) => op === 'sidecar.start')).toHaveLength(1);
  expect(call.mock.calls.some(([op]) => op === 'sidecar.stop')).toBe(false);
  voice();
  expect(get('#signal').hidden).toBe(true);
});

// 使用插件内置输入区，在没有共享输入注入的主线 Shadow DOM 下加载。
it.each([false, true])('开麦后文字输入、焦点与发送不依赖播报（仅转写：%s）', async (listenOnly) => {
  const act = async (run: () => void | Promise<void>) => { await run(); await vi.advanceTimersByTimeAsync(0); };
  const adapter = BotInput;
  vi.useFakeTimers();
  document.body.innerHTML = '<div data-local-bot-active></div><star-mount-proxy><div></div></star-mount-proxy>';
  const host = document.querySelector<HTMLElement>('star-mount-proxy div')!;
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = new DOMParser().parseFromString(resource('workspace.html'), 'text/html').body.innerHTML;
  let close!: () => void;
  let turn = 0, preparations = 0;
  let finishAudio!: () => void;
  const playback = new Promise<string>(resolve => { finishAudio = () => resolve('{}'); });
  const sent: string[] = [];
  let speechInput = false, answering = false, online = false, started = false;
  const call = vi.fn(async (method: string, args: string) => {
    const body = JSON.parse(args);
    if (method === 'sidecar.chat_open') return JSON.stringify({
      history: [], models: [{ key: 'key:test', label: '示例', provider: '本地' }],
      default_model: listenOnly ? null : 'key:test',
    });
    if (method === 'sidecar.poll') {
      const audio = { mic_online: online, mic_revision: 0 };
      if (!started) {
        started = true;
        return JSON.stringify({ kind: 'ready', audio });
      }
      if (speechInput) {
        speechInput = false;
        return JSON.stringify({ kind: 'input', text: '语音提问', turn: 101, audio });
      }
      return JSON.stringify({ partial: '语音识别中', audio });
    }
    if (method === 'sidecar.begin_reply') {
      if (++preparations === 1) throw Error('音频不可用');
      return JSON.stringify({ turn: preparations });
    }
    if (method === 'sidecar.chat_send') {
      sent.push(body.text);
      return JSON.stringify({ turn: ++turn });
    }
    if (method === 'sidecar.chat_poll') return JSON.stringify({ text: '回复', busy: answering });
    if (method === 'sidecar.reply' && body.text) return playback;
    return '{}';
  });
  await act(async () => {
    new Function('pluginRoot', 'bridge', 'registerCleanup', 'BotInput', resource('call.js'))(
      root, { call }, (fn: () => void) => { close = fn; }, adapter,
    );
  });
  cleanup = () => close();
  const editor = root.querySelector<HTMLTextAreaElement>('textarea')!;
  const type = (text: string) => {
    editor.value = text;
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text }));
  };
  const enter = () => act(async () => {
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, composed: true }));
  });
  type('开麦前的草稿');
  const voiceButton = listenOnly ? '[title=本地语音转写]' : '[title=语音通话]';
  await act(async () => root.querySelector<HTMLButtonElement>(voiceButton)!.click());
  expect(call.mock.calls.filter(([op]) => op === 'sidecar.start')).toHaveLength(1);
  expect(editor.value).toBe('开麦前的草稿');
  expect(editor.disabled).toBe(false);
  expect(root.activeElement).toBe(editor);
  expect(root.querySelector('[title=选择模型]')).toBeNull();
  if (listenOnly) {
    call.mockResolvedValueOnce(JSON.stringify({selected_model:'key:test',effort:'low'}));
    await act(async () => { window.dispatchEvent(new Event('tiangong:local-bot-settings')); });
  }
  type('开麦后继续输入');
  await act(async () => { await vi.advanceTimersByTimeAsync(560); });
  expect(editor.value).toBe('开麦后继续输入');
  await enter();
  expect(sent).toEqual(['开麦后继续输入']);
  expect(editor.value).toBe('');
  type('第二条');
  await act(async () => root.querySelector<HTMLButtonElement>('[title=发送消息]')!.click());
  expect(sent).toEqual(['开麦后继续输入', '第二条']);
  expect(call.mock.calls.some(([op]) => op === 'sidecar.reply')).toBe(!listenOnly);
  expect(root.querySelector('#phase')?.textContent).toBe(listenOnly ? '等待麦克风' : '文字输入 · 语音回复');
  expect(call.mock.calls.some(([op, body]) => op === 'sidecar.reply' && JSON.parse(body).text === '回复')).toBe(!listenOnly);
  expect(call.mock.calls.some(([op]) => op === 'sidecar.stop')).toBe(false);
  if (listenOnly) expect(preparations).toBe(0);
  type('播报期间的第三条');
  await enter();
  expect(sent).toEqual(['开麦后继续输入', '第二条', '播报期间的第三条']);
  await act(async () => { finishAudio(); });
  expect(host.querySelector('[title=挂断]')).toBeNull();
  expect(root.querySelector('#hangup')?.getAttribute('aria-label')).toBe('挂断');
  expect(root.querySelector('#history .entry:last-child')?.textContent).toContain('回复');
  expect(root.querySelector<HTMLElement>('#history')!.hidden).toBe(false);
  expect(root.querySelector<HTMLElement>('#speaker')!.hidden).toBe(listenOnly);
  expect(root.querySelector('#calls')?.getAttribute('data-state')).toBe('offline');
  online = true;
  speechInput = answering = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(35); });
  expect(sent.includes('语音提问')).toBe(!listenOnly);
  type('语音回答时编辑的草稿');
  if (!listenOnly) expect(root.querySelector('#calls')?.getAttribute('data-state')).toBe('thinking');
  expect(root.querySelector<HTMLElement>('#calls')!.hidden).toBe(false);
  expect(root.querySelector<HTMLElement>('#history')!.hidden).toBe(false);
  expect(root.querySelector('#switch-view')).toBeNull();
  expect(root.querySelector('textarea')).toBe(editor);
  expect(editor.disabled).toBe(false);
  answering = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(editor.value).toBe('语音回答时编辑的草稿');
  await enter();
  expect(sent.at(-1)).toBe('语音回答时编辑的草稿');
  expect(sent.filter(text => text === '语音回答时编辑的草稿')).toHaveLength(1);
  type('挂断也保留');
  await act(async () => root.querySelector<HTMLButtonElement>('#hangup')!.click());
  expect(root.querySelector('textarea')).toBe(editor);
  expect(editor.value).toBe('挂断也保留');
  expect(root.querySelector('[title=语音通话]')).not.toBeNull();
});

it('接通前不计时，可立即挂断，下一次通话不继承计时或预览', async () => {
  const { get, push, call, voice } = await mountCall(false, false, false);
  expect(get('#calls').dataset.state).toBe('dialing');
  expect(get('#call-mode').textContent).toBe('仅本地转写');
  expect(get('#empty').hidden).toBe(true);
  await vi.advanceTimersByTimeAsync(1100);
  expect(get('#elapsed').textContent).toBe('00:00');
  get('#hangup').click();
  expect(get('#calls').hidden).toBe(true);
  expect(get('#empty').hidden).toBe(false);
  const count = call.mock.calls.length;
  await vi.advanceTimersByTimeAsync(500);
  expect(call.mock.calls.length).toBe(count);
  voice();
  await vi.advanceTimersByTimeAsync(0);
  await push({ kind: 'ready', partial: '再次接通' });
  expect(get('#elapsed').textContent).toBe('00:00');
  expect(get('#partial').textContent).toBe('再次接通');
  await push({ kind: 'error', text: '初始化失败' });
  expect(get('#notice span').textContent).toBe('初始化失败');
  expect(get('#calls').hidden).toBe(true);
  expect(get('#partial').textContent).toBe('');
});

it('胶囊下方的通话卡片响应音量、静音和计时，转写与历史始终可见', async () => {
  const { get, push, call, voice } = await mountCall(false, true);
  const panel = get('#calls'), center = get('.wave i:nth-child(5)');
  expect(panel.dataset.state).toBe('listening');
  await push({ audio: { input: 250, phase: 1 } });
  expect(center.style.transform).toBe('scaleY(1)');
  get('#mic').click();
  await push({ audio: { input: 250 } });
  expect(center.style.transform).toBe('scaleY(0.14)');
  expect(panel.dataset.state).toBe('muted');
  await push({ audio: { output: 250 } });
  expect(panel.dataset.state).toBe('speaking');
  expect(center.style.transform).toBe('scaleY(1)');
  get('#speaker').click();
  await push({ audio: { output: 250 } });
  expect(panel.dataset.state).toBe('muted');
  expect(get('#speaker').getAttribute('aria-pressed')).toBe('true');
  get('#mic').click();
  await push({ kind: 'transcript', rows: [['me', '第一句']] });
  expect(get('#messages > #capsules + #calls')).toBe(panel);
  expect(get('#history').contains(panel)).toBe(false);
  expect(panel.hidden).toBe(false);
  expect(get('#history').hidden).toBe(false);
  expect(get('#history').textContent).toContain('第一句');
  await push({ kind: 'transcript', rows: [['me', '第二句']] });
  await vi.advanceTimersByTimeAsync(1050);
  expect(get('#elapsed').textContent).toBe('00:01');
  expect(get('#history').childElementCount).toBe(2);
  expect(call.mock.calls.filter(([op]) => op === 'sidecar.start')).toHaveLength(1);
  expect(call.mock.calls.some(([op]) => op === 'sidecar.stop')).toBe(false);
  get('#hangup').click();
  expect(get('#history').hidden).toBe(false);
  expect(get('#empty').hidden).toBe(true);
  expect(panel.hidden).toBe(true);
  expect(call.mock.calls.filter(([op]) => op === 'sidecar.stop')).toHaveLength(1);
  const first = get('#history .entry');
  voice();
  await vi.advanceTimersByTimeAsync(0);
  expect(panel.hidden).toBe(false);
  expect(get('#notice').hidden).toBe(true);
  expect(get('#history').hidden).toBe(false);
  expect(get('#history .entry')).toBe(first);
  expect(get('#history .entry:last-child').textContent).toContain('第二句');
});

it('历史时间只显示到秒，新消息不带小数秒；文字回答未结束就按句播报，不重读累计正文', async () => {
  const { get, send, poll, replies, call } = await mountCall(false, true, true, [
    { role: 'user', text: '历史提问', at: '2026-12-22 13:19:44.654513' },
    { role: 'bot', text: '历史回答', at: '2026-12-22 13:19:50' },
  ]);
  expect(get('#history .entry').title).toBe('2026-12-22 13:19:44.654513');
  expect(get('#history .entry:last-child').title).toBe('2026-12-22 13:19:50');
  await send('新提问');
  expect(get('#history .entry:last-child').title).toMatch(/^\d{2}:\d{2}:\d{2}$/);
  await poll('你');
  expect(replies()).toEqual([]);
  await poll('你好！这是');
  expect(get('#calls').dataset.state).toBe('thinking');
  expect(replies().map(r => r.text)).toEqual(['你好！']);
  await poll('你好！这是');
  await poll('你好！这是第二句。最后');
  expect(replies().map(r => r.text)).toEqual(['你好！', '这是第二句。']);
  await poll('你好！这是第二句。最后一段', false);
  expect(replies().map(r => r.text)).toEqual(['你好！', '这是第二句。', '最后一段', '']);
  expect(replies().every(r => r.turn === 42)).toBe(true);
  expect(call.mock.calls.filter(([op]) => op === 'sidecar.begin_reply')).toHaveLength(1);
});

it('语音提问沿用原轮次，无标点时短暂缓冲也能起播，重复轮询不重复发音', async () => {
  const { push, poll, replies, call } = await mountCall(false, true);
  await push({ kind: 'input', turn: 18, text: '请回答' });
  for (let i = 0; i < 6; i++) await poll('还在生成');
  expect(replies().map(r => r.text)).toEqual(['还在生成']);
  await poll('还在生成的文本', false);
  expect(replies().map(r => r.text)).toEqual(['还在生成', '的文本', '']);
  expect(replies().every(r => r.turn === 18)).toBe(true);
  expect(call.mock.calls.some(([op]) => op === 'sidecar.begin_reply')).toBe(false);
});

it.each(['停止', '静音', '挂断', '改写', '失败'])('播报期间%s不再续读或重播旧轮次', async action => {
  const { get, send, stop, replies, poll, responses, call } = await mountCall(false, true);
  await send('开始');
  await poll('第一句。');
  if (action === '停止') await stop();
  if (action === '挂断') get('#hangup').click();
  if (action === '静音') { get('#speaker').click(); get('#speaker').click(); }
  if (action === '改写') await poll('另一份内容。');
  if (action === '失败') responses.push({ busy: false, failed: true, text: '第一句。错误状态' });
  await poll('第一句。新的内容。', false);
  expect(replies().map(r => r.text)).toEqual(['第一句。']);
  if (['停止', '改写', '失败'].includes(action)) {
    expect(call.mock.calls.some(([op, args]) => op === 'sidecar.begin_reply' && JSON.parse(args).cancel && JSON.parse(args).turn === 42)).toBe(true);
  }
});

it('队列满时正文不被阻塞，按顺序仅重试未接受的片段和结束标记', async () => {
  const { send, poll, acknowledgements, replies, get } = await mountCall(false, true);
  acknowledgements.push({ retry: true }, {}, {}, { retry: true }, {});
  await send('测试排队');
  await poll('价格为3.14元。');
  await poll('价格为3.14元。\n收到！', false);
  expect(get('#history .entry:last-child').textContent).toContain('收到！');
  expect(replies().map(r => r.text)).toEqual(['价格为3.14元。']);
  await vi.advanceTimersByTimeAsync(350);
  expect(replies().map(r => r.text)).toEqual(['价格为3.14元。', '价格为3.14元。', '\n收到！', '', '']);
});

it('播放器报告已被打断时，不再发送后续片段或重新申请播放', async () => {
  const { send, poll, acknowledgements, replies, call } = await mountCall(false, true);
  acknowledgements.push({ stale: true });
  await send('继续');
  await poll('先播这一句。');
  await poll('先播这一句。后面的不再读。', false);
  expect(replies().map(r => r.text)).toEqual(['先播这一句。']);
  expect(call.mock.calls.filter(([op]) => op === 'sidecar.begin_reply')).toHaveLength(1);
});

it('扬声器不可用时仍可转写和发送，重试恢复后仅播报新回答', async () => {
  const { get, push, send, poll, replies, call } = await mountCall(false, true);
  const audio = { mic_online: true, speaker_online: false, mic_revision: 0 };
  await push({ audio, partial: '仍在转写' });
  expect(get('#partial').textContent).toBe('仍在转写');
  expect(get('#speaker').getAttribute('aria-label')).toBe('重试扬声器');
  await send('无声时提问');
  await poll('第一句。');
  get('#speaker').click();
  expect(call.mock.calls.some(([op,args]) => op === 'sidecar.controls' && JSON.parse(args).retry_output)).toBe(true);
  await push({ audio: { ...audio, speaker_online: true } });
  await poll('第一句。第二句。', false);
  expect(get('#history').textContent).toContain('第一句。第二句。');
  expect(replies()).toEqual([]);
  expect(get('#speaker').getAttribute('aria-label')).toBe('扬声器静音');
  await send('下一轮');
  await poll('恢复。', false);
  expect(replies().map(r => r.text)).toEqual(['恢复。', '']);
  expect(call.mock.calls.some(([op]) => op === 'sidecar.stop')).toBe(false);
});

it('插件输入区隔离私人草稿、尊重输入法和换行，不展示配置控件', async () => {
  const { mount } = BotInput;
  const node = document.createElement('div');
  const marker = { draft: '私人草稿', model: 'a' };
  const send = vi.fn(async () => true);
  const input = mount(node, { marker, send, notify() {}, refresh() {}, voice() {}, stop() {} });
  const view = { connected:true, busy:false, talking:false, isolated:false };
  input.update(view);
  const editor = node.querySelector('textarea')!;
  expect(node.querySelector('select')).toBeNull();
  for (const extra of [{ isComposing: true }, { shiftKey: true }, { repeat: true }]) {
    editor.dispatchEvent(new KeyboardEvent('keydown', { key:'Enter', ...extra }));
  }
  expect(send).not.toHaveBeenCalled();
  input.update({ ...view, isolated:true });
  expect(editor.value).toBe('');
  expect(node.querySelector<HTMLButtonElement>('[title="插入文本文件内容"]')!.disabled).toBe(true);
  editor.value = '临时问题';
  editor.dispatchEvent(new Event('input'));
  input.update(view);
  expect(editor.value).toBe('私人草稿');
  input.close();
});

it('旁听时隐藏私人模型、思考强度和用量，返回后恢复', async () => {
  const { mount } = BotInput;
  const node = document.createElement('div');
  const input = mount(node, {
    marker: { model:'a', effort:'high' }, saveSettings: async () => {},
    send: async () => true, notify() {}, refresh() {}, voice() {}, stop() {},
  });
  const view = { connected:true, busy:false, talking:true, isolated:false,
    models:[{key:'a', label:'私人模型'}], usage:{tps:32.5, total:1234} };
  const controls = () => node.querySelectorAll('[role=combobox]');
  const usage = node.querySelector<HTMLElement>('.bot-usage')!;
  input.update(view);
  expect(controls()[0].textContent).toBe('私人模型');
  input.update({ ...view, isolated:true });
  expect(controls()).toHaveLength(0);
  expect(usage.childElementCount).toBe(0);
  expect(node.textContent).not.toContain('私人模型');
  expect(usage.textContent).not.toContain('32.5');
  input.update(view);
  expect([...controls()].map(el=>el.textContent)).toEqual(['私人模型','高强度']);
  expect(usage.textContent).toContain('32.5 tok/s');
  input.close();
});
it('项目目录只提取根目录与 docs 进度文档，排除配置、隐藏目录及源码，不自动发送', async () => {
  const { mount } = BotInput;
  const node = document.createElement('div');
  const marker = { draft: '继续项目' };
  const send = vi.fn(async () => true), notify = vi.fn(), refresh = vi.fn();
  const adapter = mount(node,{
    marker, send, notify, refresh, voice() {}, stop() {},
  });
  const make = (path: string, body: string) => ({
    name: path.split('/').at(-1), webkitRelativePath: path, size: body.length, lastModified: 1,
    arrayBuffer: vi.fn(async () => new TextEncoder().encode(body).buffer),
  });
  const pick = (input: HTMLInputElement, files: object[]) => {
    Object.defineProperty(input,'files',{ configurable: true, value: files });
    input.dispatchEvent(new Event('change'));
  };
  const ignored = ['demo/.hidden/TODO.md','demo/src/README.md','demo/.env','demo/settings.json','demo/docs/other.txt'].map(p => make(p,'不应读取'));
  const folder = node.querySelector<HTMLInputElement>('input[webkitdirectory]')!;
  pick(folder,[make('demo/README.md','目标说明'),make('demo/docs/PROGRESS.md','第一阶段完成'), ...ignored]);
  await vi.waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  expect(marker.draft).toContain('继续项目\n\n【资料：demo/docs/PROGRESS.md】\n第一阶段完成');
  expect(marker.draft).toContain('目标说明');
  for (const item of ignored) expect(item.arrayBuffer).not.toHaveBeenCalled();
  const before = marker.draft;
  const files = node.querySelector<HTMLInputElement>('input:not([webkitdirectory])')!;
  pick(files,[make('save.json','x'.repeat(65000))]);
  expect(marker.draft).toBe(before);
  pick(files,[make('save.json','存档'),make('notes.txt','备注')]);
  await vi.waitFor(() => expect(marker.draft).toContain('备注'));
  expect(marker.draft).toContain('存档');
  marker.draft = '';
  adapter.pickFiles('继续 gaming life 这个项目');
  pick(files,[make('TODO.md','阶段二已验收')]);
  await vi.waitFor(() => expect(marker.draft).toBe('继续 gaming life 这个项目\n\n【资料：TODO.md】\n阶段二已验收'));
  expect(send).not.toHaveBeenCalled();
  adapter.close();
  expect(node.childElementCount).toBe(0);
});

it('后台工具结果不自动外放，普通下一轮仍正常播报', async () => {
  const { send, responses, poll, replies, get } = await mountCall(false, true);
  responses.push({ busy: true, using_tools: true, private_context: true, text: '' });
  await send('查询项目');
  await vi.advanceTimersByTimeAsync(0);
  expect(get('#history').textContent).toContain('正在处理后台工作');
  responses.push({ busy: false, private_context: true, text: '项目进度。' });
  await vi.advanceTimersByTimeAsync(85);
  expect(get('#history').textContent).toContain('项目进度。');
  expect(replies()).toEqual([]);
  await send('你好');
  await poll('你好。', false);
  expect(replies().map(r => r.text)).toEqual(['你好。', '']);
});

it('Manager 原生播报等待最终回答，不取消音频轮次或将正文回传', async () => {
  const { get, send, call, responses, replies } = await mountCall(false, true);
  call.mockResolvedValueOnce(JSON.stringify({turn:7, native_speech:true}));
  responses.push(
    {busy:true,private_context:true,using_tools:true,text:'正在查找。'},
    {busy:false,private_context:true,text:'目前有两个任务。'},
  );
  expect(await send('查看任务')).toBe(true);
  await vi.advanceTimersByTimeAsync(100);
  expect(get('#history').textContent).toContain('目前有两个任务。');
  expect(get('#notice span').textContent).not.toContain('仅显示文字');
  expect(call.mock.calls.some(([op,args]) => op === 'sidecar.begin_reply' && JSON.parse(args).cancel)).toBe(false);
  expect(replies()).toEqual([]);
});
it('直接接通并连续播报单人资料回答，不向前端重传音频正文', async () => {
  const { get, send, call, responses, replies } = await mountCall(false, true);
  expect(get('#speak-attachments')).toBeNull();
  expect(get('#details').hidden).toBe(true);
  for (const [i, text] of ['你好', '问题\n【资料：demo】\n样例', '再说一句'].entries()) {
    call.mockResolvedValueOnce(JSON.stringify({turn:i+1, native_speech:true}));
    responses.push({busy:false,private_context:i===1,attachment_speech:i===1,text:'回答。'});
    expect(await send(text)).toBe(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(get('#notice span').textContent).not.toContain('仅显示文字');
  }
  const jobs = call.mock.calls.filter(([op]) => op === 'sidecar.chat_send').map(([,raw]) => JSON.parse(raw));
  expect(jobs.map(j => j.native_speech)).toEqual([true,true,true]);
  expect(new Set(jobs.map(j => j.voice_owner)).size).toBe(1);
  expect(replies()).toEqual([]);
});
it('项目资料从本机手选，不请求宿主扫描工作区', async () => {
  const { get, pickFiles, call } = await mountCall(false, true);
  get('#tasks').click();
  get('#pick-files').click();
  expect(pickFiles).toHaveBeenCalledOnce();
  expect(call.mock.calls.some(([op]) => op.startsWith('tool.') || op === 'sidecar.chat_send')).toBe(false);
});

it('后台完成的回复保持未读，回到前台且滚到底部才确认对应版本', async () => {
  const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false);
  try {
    const { get, call, send, responses } = await mountCall(false, true);
    const history = get('#history');
    Object.defineProperty(history, 'scrollHeight', { value: 900 });
    Object.defineProperty(history, 'clientHeight', { value: 300 });
    responses.push({ busy: false, text: '已完成', attention: { revision: 9, unread: 1, notice: '有新回复' } });
    await send('任务状态');
    await vi.advanceTimersByTimeAsync(100);
    const reads = () => call.mock.calls.filter(([op]) => op === 'sidecar.chat_read');
    expect(get('#unread').hidden).toBe(false);
    expect(reads()).toHaveLength(0);
    focus.mockReturnValue(true);
    window.dispatchEvent(new Event('focus'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toHaveLength(0);
    call.mockResolvedValueOnce(JSON.stringify({ revision: 9, unread: 0 }));
    get('#unread').click();
    await vi.advanceTimersByTimeAsync(0);
    expect(reads()).toEqual([['sidecar.chat_read', JSON.stringify({revision: 9})]]);
    expect(get('#unread').hidden).toBe(true);
  } finally { focus.mockRestore(); }
});

it('侧栏仅展示未读数，不自动标记已读，卸载时停止查询', async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<aside><star-mount-proxy><div></div></star-mount-proxy></aside>';
  const root = document.querySelector('star-mount-proxy div')!.attachShadow({ mode: 'open' });
  const doc = new DOMParser().parseFromString(resource('sidebar.html'), 'text/html');
  root.innerHTML = doc.body.innerHTML;
  const call = vi.fn(async () => JSON.stringify({ revision: 1, unread: 2 }));
  new Function('pluginRoot','bridge','registerCleanup',doc.querySelector('script')!.textContent!)(
    root, {call}, (fn: () => void) => { cleanup = fn; },
  );
  await vi.advanceTimersByTimeAsync(0);
  const badge = root.querySelector('strong')!;
  expect(badge.hidden).toBe(false);
  expect(badge.textContent).toBe('2');
  expect(call).toHaveBeenCalledWith('sidecar.chat_attention', '{}');
  call.mockResolvedValueOnce(JSON.stringify({ revision: 1, unread: 0 }));
  await vi.advanceTimersByTimeAsync(5000);
  expect(badge.hidden).toBe(true);
  cleanup?.(); cleanup = undefined;
  await vi.advanceTimersByTimeAsync(15000);
  expect(call).toHaveBeenCalledTimes(2);
});

it('任务面板区分 Manager 装载和派工能力，不把旧工具目录当成派工权限', async () => {
  const { get, send, responses } = await mountCall(false, true);
  get('#tasks').click();
  expect(get('#task-note').textContent).not.toContain('已接入');
  responses.push({ busy: false, text: '收到', manager_attached: true, tool_count: 1, tools: ['workspace_search'] });
  await send('你好');
  await vi.advanceTimersByTimeAsync(100);
  expect(get('#task-note').textContent).toContain('已接入 Core Manager，当前未开放后台派工');
  expect(get('#details').textContent).not.toContain('workspace_search');
});

it('Manager 迟到注入和部分工具开放不会误报派工能力', async () => {
  const { get, send, responses } = await mountCall(false, true);
  get('#tasks').click();
  responses.push(
    { busy: true, manager_available: true, manager_attached: false, manager_tools: ['dispatch_work'] },
    { busy: true, manager_available: true, manager_attached: true, manager_tools: ['work'] },
    { busy: false, text: '收到', manager_attached: true, manager_tools: ['dispatch_work', 'control'] },
  );
  await send('查看进度');
  await vi.advanceTimersByTimeAsync(0);
  expect(get('#task-note').textContent).toContain('下一轮私人对话接入');
  expect(get('#task-note').textContent).not.toContain('申请派工');
  await vi.advanceTimersByTimeAsync(85);
  expect(get('#task-note').textContent).toContain('查询工作');
  expect(get('#task-note').textContent).not.toContain('申请派工');
  await vi.advanceTimersByTimeAsync(85);
  expect(get('#task-note').textContent).toContain('申请派工、控制工作');
  expect(get('#task-note').textContent).not.toContain('查询工作');
});
async function mountSettings(call: (method:string,args:string)=>Promise<string>) {
  const root = document.body.appendChild(document.createElement('div')).attachShadow({mode:'open'});
  const doc = new DOMParser().parseFromString(resource('settings.html'), 'text/html');
  root.innerHTML = doc.body.innerHTML;
  new Function('bridge','pluginRoot','registerCleanup',doc.querySelector('script')!.textContent!)(
    {call},root,(fn:()=>void)=>{cleanup=fn;},
  );
  await vi.advanceTimersByTimeAsync(0);
  return (selector:string) => root.querySelector<HTMLElement>(selector)!;
}
it('设置页按引用区分同名模型，保存思考强度，失败还原，不打开对话或开麦', async () => {
  vi.useFakeTimers();
  const call = vi.fn(async (op:string,args:string) => {
    if (op === 'sidecar.chat_settings') return JSON.stringify({default_model:'a',models:['a','b'].map(key=>({key,provider:key,label:'同名'}))});
    if (op === 'sidecar.chat_save_settings') {
      const {model,effort} = JSON.parse(args);
      if (effort==='max') throw Error('busy');
      return JSON.stringify({selected_model:model,effort});
    }
    return '{}';
  });
  const get = await mountSettings(call);
  const model = get('#model') as HTMLSelectElement, effort = get('#effort') as HTMLSelectElement;
  expect(model.querySelectorAll('optgroup')).toHaveLength(2);
  expect(model.value).toBe('a');
  model.value='b';model.dispatchEvent(new Event('change'));await vi.advanceTimersByTimeAsync(0);
  effort.value='high';effort.dispatchEvent(new Event('change'));await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(call.mock.calls.at(-1)![1])).toEqual({model:'b',effort:'high'});
  effort.value='max';effort.dispatchEvent(new Event('change'));await vi.advanceTimersByTimeAsync(0);
  expect(effort.value).toBe('high');
  expect(call.mock.calls.some(([op])=>['sidecar.start','sidecar.chat_open','sidecar.chat_send'].includes(op))).toBe(false);
});
it('语音仅展示固定模型资源，二次确认下载，支持取消，不保存调参', async () => {
  vi.useFakeTimers();
  const config={tts:'voxcpm4',transcribe_only:false};
  const packs=[{id:'asr',label:'Qwen3-ASR 1.7B',size:2415000000,ready:true},
    {id:'voxcpm4',label:'VoxCPM2 4bit',size:2300000000,ready:false},
    {id:'cosy',label:'旧引擎',size:1,ready:true}];
  const call=vi.fn(async (op:string,_args:string)=>JSON.stringify({config,packs,
    transfer:op==='sidecar.voice_prepare'?{running:true,pack:'voxcpm4',bytes:100}:null}));
  const get=await mountSettings(call);
  expect(get('#voice-prefs').querySelector('select,input')).toBeNull();
  expect(get('#voice-prefs').textContent).toContain('Qwen3-ASR 1.7B');
  expect(get('#voice-prefs').textContent).not.toContain('旧引擎');
  expect((get('#preview') as HTMLButtonElement).disabled).toBe(true);
  get('[data-pack=voxcpm4]').click();
  expect(get('#transfer').textContent).toContain('2.30 GB');
  expect(call.mock.calls.some(([op])=>op==='sidecar.voice_prepare')).toBe(false);
  get('[data-pack=voxcpm4]').click();await vi.advanceTimersByTimeAsync(0);
  expect(get('[data-pack=voxcpm4]').textContent).toBe('取消');
  get('[data-pack=voxcpm4]').click();await vi.advanceTimersByTimeAsync(0);
  expect(call.mock.calls.some(([op])=>op==='sidecar.voice_cancel')).toBe(true);
  expect(call.mock.calls.some(([op])=>op==='sidecar.voice_save')).toBe(false);
});
it('原生播报不向 Sidecar 重发正文；本地挂断不请求模型', async () => {
  const { get, call, send, push, replies } = await mountCall(false,true);
  call.mockResolvedValueOnce(JSON.stringify({turn:7,native_speech:true}));
  await send('测试');
  await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(call.mock.calls.find(([op])=>op==='sidecar.chat_send')![1]).native_speech).toBe(true);
  expect(replies()).toEqual([]);
  await push({kind:'command',action:'hangup'});
  expect(get('#calls').hidden).toBe(true);
  expect(call.mock.calls.filter(([op])=>op==='sidecar.chat_send')).toHaveLength(1);
});
it('插话判断默认关闭，只有用户操作才保存授权',async()=>{
  vi.useFakeTimers();
  const call=vi.fn(async (_op:string,args:string)=>JSON.stringify({config:{tts:'voxcpm4',...JSON.parse(args)},packs:[{id:'voxcpm4',ready:true}]}));
  const get=await mountSettings(call);
  const judge=get('#judge-barge') as HTMLInputElement;
  expect(judge.checked).toBe(false);
  expect(call.mock.calls.some(([op])=>op==='sidecar.voice_save')).toBe(false);
  judge.click();await vi.advanceTimersByTimeAsync(0);
  expect(judge.checked).toBe(true);
  expect(call.mock.calls.filter(([op])=>op==='sidecar.voice_save').map(([,args])=>JSON.parse(args))).toEqual([{judge_barge:true}]);
});
it('仅本地转写不会因为已配置模型而向模型发消息', async () => {
  const { get, call, voice, push } = await mountCall(false,true);
  voice();
  call.mockResolvedValueOnce(JSON.stringify({listen_only:true}));
  voice(); await vi.advanceTimersByTimeAsync(0);
  expect(get('#call-mode').textContent).toBe('仅本地转写');
  await push({kind:'input',text:'不发送',turn:3});
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send')).toBe(false);
  expect(get('#speaker').hidden).toBe(true);
});

const sensed = (epoch: number, group = false) => ({epoch,group,isolated:group,label:group?'讨论 · 旁听':'普通对话',reason:group?'连续交替发言':'正常交流',sensing:true,can_send:false});
it.each([false,true])('普通、旁听、会议和纠正复用消息行，旧事件不追加，挂断清除临时转写（原生 %s）',async native=>{
  const {get,push,call,voice}=await mountCall(false,true,true,[
    {id:'q',role:'user',text:'已显示的问题'},{id:'a',role:'bot',text:'已显示的回答'},
  ],false,native?{}:undefined);
  const list=get('#history');
  const rows=()=>Array.from(list.querySelectorAll<HTMLElement>('[data-message-id]'));
  const original=rows();
  expect(original).toHaveLength(2);
  Object.defineProperties(list,{scrollHeight:{value:1800},clientHeight:{value:320}});
  list.scrollTop=260;list.dispatchEvent(new Event('scroll'));
  await push({scene:sensed(4,true),epoch:4,kind:'transcript',rows:[['S1','旁听定稿']]});
  const spoken=rows()[2];
  expect(spoken.textContent).toContain('旁听定稿');
  await push({scene:{...sensed(5,true),meeting:true,label:'会议 · 旁听'}});
  await push({scene:sensed(6)});
  await push({epoch:4,kind:'transcript',rows:[['S1','过期发言']]});
  expect(list.scrollTop).toBe(260);
  expect(rows()).toHaveLength(3);
  [...original,spoken].forEach((node,i)=>expect(rows()[i]).toBe(node));
  expect(list.textContent).not.toContain('过期发言');
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send'||op==='sidecar.chat_history')).toBe(false);
  if(native) await push({kind:'ended'}); else voice();
  expect(rows()).toHaveLength(2);
  expect(rows()[0]).toBe(original[0]);
});
it('切换后保留已展示的临时回答，不拼接过期正文，也不重发',async()=>{
  const {get,push,send,call,responses}=await mountCall(false,true);
  const scene=sensed(3,true);
  await push({scene});
  responses.push({scene,busy:true,text:'已经收到的部分'});
  await send('公开提问');
  await vi.advanceTimersByTimeAsync(0);
  const answer=get('#history .entry:last-child');
  expect(answer.textContent).toContain('已经收到的部分');
  responses.push({scene,busy:false,text:'迟到的正文'});
  await push({scene:sensed(4)});
  await vi.advanceTimersByTimeAsync(120);
  expect(get('#history .entry:last-child')).toBe(answer);
  expect(answer.textContent).toContain('已经收到的部分');
  expect(get('#history').textContent).not.toContain('迟到的正文');
  expect(call.mock.calls.filter(([op])=>op==='sidecar.chat_send')).toHaveLength(1);
});
it('不重启通话即可显示自动状态、理由和接管入口；过时代次不能覆盖新状态',async()=>{
  const {get,push,call}=await mountCall(false,true);
  await push({scene:sensed(2)});
  await push({scene:sensed(3,true),kind:'transcript',rows:[['S1','旁听发言']]});
  expect(get('#mode span').textContent).toContain('讨论');
  get('#mode').click();expect(get('#scene-reason').textContent).toBe('连续交替发言');
  expect(get('#details').textContent).not.toContain('先挂断');
  await push({scene:sensed(2)});expect(get('#mode span').textContent).toContain('讨论');
  call.mockResolvedValueOnce(JSON.stringify(sensed(4)));
  get('.scene-actions button').click();await vi.advanceTimersByTimeAsync(0);
  expect(get('#mode span').textContent).toBe('普通对话');
  expect(get('#history').textContent).toContain('旁听发言');
  expect(call.mock.calls.filter(([op])=>op==='sidecar.start')).toHaveLength(1);
  expect(call.mock.calls.some(([op])=>op==='sidecar.stop')).toBe(false);
});
it.each(['正常续接','挂断','静音','状态变化'])('插话时等原回答停止，不重复提交、不跨状态：%s',async action=>{
  const {get,push,send,call,responses}=await mountCall(false,true);
  const scene=sensed(2);await push({scene});
  await send('原问题');await vi.advanceTimersByTimeAsync(0);
  await push({scene,epoch:2,kind:'barge',turn:32});
  await push({scene,audio:{mic_online:true,speaker_online:true,phase:1,paused:true,playback_status:'已暂停 · 正在听你说'}});
  expect(get('#phase').textContent).toBe('已暂停 · 正在听你说');
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_cancel')).toBe(false);
  await push({scene,epoch:2,kind:'input',turn:33,replaces:7,text:'等一下，改到周五'});
  expect(call.mock.calls.filter(([op])=>op==='sidecar.chat_cancel')).toHaveLength(1);
  if(action==='挂断')get('#hangup').click();
  if(action==='静音')get('#mic').click();
  if(action==='状态变化')await push({scene:sensed(3,true)});
  responses.push({busy:false,cancelled:true});await vi.advanceTimersByTimeAsync(190);
  const sent=call.mock.calls.filter(([op])=>op==='sidecar.chat_send').map(([,raw])=>JSON.parse(raw));
  expect(sent).toHaveLength(action==='正常续接'?2:1);
  if(action==='正常续接')expect(sent[1]).toMatchObject({spoken:true,audio_turn:33,epoch:2,text:'等一下，改到周五'});
});
it('会议主持提醒只更新状态，不会把控制语句再当成普通消息发送',async()=>{
  const {get,send,call}=await mountCall(false,true);
  call.mockResolvedValueOnce(JSON.stringify({scene:{...sensed(3,true),meeting:true,hosting:true,seconds:600,item:1,label:'主持中'},local:'第一项议题是什么？'}));
  await send('天工，帮我们主持十分钟');expect(get('#mode span').textContent).toContain('10:00');
  get('#mode').click();expect(get('#details').textContent).toContain('暂停主持');
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_poll')).toBe(false);
});

it('会议记录仍需单独确认，模式不切换列表，任务入口受限',async()=>{
  const {get,push,call}=await mountCall(false,true);
  const scene={...sensed(6,true),meeting:true,label:'会议 · 旁听',notes:{requested:true,active:false,count:0}};
  await push({scene});
  expect(get('#history').hasAttribute('data-isolated')).toBe(false);
  expect((get('#tasks') as HTMLButtonElement).disabled).toBe(true);
  get('#mode').click();
  const record=get('#scene-notes button:last-child');record.click();
  expect(record.textContent).toContain('全员已同意');
  expect(call.mock.calls.some(([op])=>op==='sidecar.scene')).toBe(false);
  call.mockResolvedValueOnce(JSON.stringify({...scene,epoch:7,notes:{requested:false,active:true,count:0}}));
  record.click();await vi.advanceTimersByTimeAsync(0);
  const ops=call.mock.calls.filter(([op])=>op==='sidecar.scene').map(([,raw])=>JSON.parse(raw));
  expect(ops).toEqual([expect.objectContaining({action:'notes_start',confirmed:true,epoch:6})]);
  expect(get('#mode span').textContent).toContain('记录');
  expect(get('#scene-notes').textContent).toContain('停止记录');
});

it('双人讨论默认只传点名当句，能切换为只旁听', async () => {
  const {get,push,call,responses} = await mountCall(false,true);
  const scene = {...sensed(3,true),accepts_call:true,share_named:false};
  await push({scene,kind:'transcript',rows:[['S1','不应发送的旁听内容']]});
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send')).toBe(false);
  const text = '天工请发表一下看法';
  await push({scene,kind:'transcript',addressed:true,rows:[['S2',text]]});
  responses.push({scene,busy:false,text:'示例回答'});
  await push({scene,kind:'input',epoch:3,turn:21,isolated:true,text});
  const jobs=call.mock.calls.filter(([op])=>op==='sidecar.chat_send').map(([,raw])=>JSON.parse(raw));
  expect(jobs).toEqual([expect.objectContaining({spoken:true,epoch:3,audio_turn:21,text})]);
  await vi.advanceTimersByTimeAsync(200);
  expect(get('#history').textContent).toContain('示例回答');
  const question=get('#history [data-user]');
  expect(question.textContent).toContain('发言人 2 · @天工');
  get('#signal').click();
  const name=get('#people [data-person=S2] input') as HTMLInputElement;
  name.value='小林'; name.dispatchEvent(new Event('change'));
  expect(question.textContent).toContain('小林 · @天工');
  get('#mode').click();
  expect(get('#scene-privacy').textContent).toContain('只发送点名当句');
  const stop = Array.from(get('.scene-actions').querySelectorAll('button')).find(b=>b.textContent==='只旁听，不发送提问')!;
  call.mockResolvedValueOnce(JSON.stringify({...scene,epoch:4,accepts_call:false}));
  stop.click(); await vi.advanceTimersByTimeAsync(0);
  expect(get('#scene-privacy').textContent).toContain('仅在本机旁听');
  await push({kind:'input',epoch:3,turn:22,isolated:true,text});
  expect(call.mock.calls.filter(([op])=>op==='sidecar.chat_send')).toHaveLength(1);
});

it('会议核对按原句纠正，重确认后只发整理请求，不让模型输入回流前端或外放',async()=>{
  const {get,call,push,responses,replies}=await mountCall(false,true);
  const recording={...sensed(8,true),meeting:true,notes:{active:true,count:2}};
  await push({scene:recording,kind:'transcript',rows:[['S1','我负责验收']]});
  get('#signal').click();
  const name=get('#people input') as HTMLInputElement;
  name.value='小林';name.dispatchEvent(new Event('change'));
  const ops=()=>call.mock.calls.filter(([op])=>op==='sidecar.scene').map(([,raw])=>JSON.parse(raw));
  expect(ops()[0]).toMatchObject({action:'notes_name',speaker:'S1',name:'小林',epoch:8});
  const stopped={...recording,epoch:9,notes:{active:false,count:2}};
  await push({scene:stopped});get('#mode').click();
  const rows=[{speaker:'S1',name:'小林',call:1,seq:1,text:'我负责验收',ms:6000},{speaker:'S?',name:'',call:1,seq:2,text:'<未确认>',ms:9000}];
  const page={rows,total:2,page:20,offset:0};
  call.mockResolvedValueOnce(JSON.stringify({...stopped,page}));
  get('#review-notes').click();await vi.advanceTimersByTimeAsync(0);
  expect(get('#scene-notes').textContent).toContain('<未确认>');
  expect(get('#scene-notes section:last-child').querySelectorAll('button')).toHaveLength(1);
  const field=get('#scene-notes section:last-child input') as HTMLInputElement;
  field.value='小周';field.dispatchEvent(new Event('input'));
  expect((get('#share-notes') as HTMLButtonElement).disabled).toBe(true);
  const revised={...stopped,epoch:10};
  call.mockResolvedValueOnce(JSON.stringify({...revised,page:{...page,rows:[rows[0],{...rows[1],name:'小周',corrected:true}]}}));
  get('#scene-notes section:last-child button').click();await vi.advanceTimersByTimeAsync(0);
  expect(ops().at(-1)).toMatchObject({action:'notes_edit',epoch:9,seq:2,scope:'line',name:'小周'});
  get('#share-notes').click();
  expect(get('#scene-notes').textContent).toContain('全部 2 段');
  const sends=()=>call.mock.calls.filter(([op])=>op==='sidecar.chat_send').map(([,raw])=>JSON.parse(raw));
  expect(sends()).toHaveLength(0);
  call.mockResolvedValueOnce(JSON.stringify({isolated:true,turn:7,scene:revised}));
  responses.push({scene:revised,text:'行动项：小林负责验收 [#1]',busy:false});
  get('#share-notes').click();await vi.advanceTimersByTimeAsync(0);
  expect(sends()).toHaveLength(1);
  expect(sends()[0]).toMatchObject({share_notes:true,confirmed:true,epoch:10,model:'key:test',text:'整理会议材料'});
  expect(sends()[0].native_speech).toBeUndefined();expect(replies()).toHaveLength(0);
  expect(get('#history').textContent).toContain('小林负责验收');
  const answer=get('#history .entry:last-child');
  await push({scene:sensed(11)});
  expect(get('#history .entry:last-child')).toBe(answer);
  expect(answer.textContent).toContain('小林负责验收');
});

it('自然通话只在用户标记后记住本人或经同意的同事，匹配不覆盖本场更正',async()=>{
  const {get,push,call}=await mountCall(false,true,true,[],true);
  const scene=sensed(3,true);
  const ops=()=>call.mock.calls.filter(([op])=>op==='sidecar.identity').map(([,raw])=>JSON.parse(raw));
  await push({scene:sensed(2),kind:'transcript',rows:[['S?','还没听清']]});get('#signal').click();
  expect(get('#people button')).toBeNull();
  await push({scene:sensed(2),kind:'transcript',rows:[['S1','我是第一位说话的人']]});
  expect(get('#people p').textContent).toContain('第一位');
  get('#people button').click();await vi.advanceTimersByTimeAsync(0);
  expect(ops()[0]).toMatchObject({action:'remember',speaker:'S1',mine:true,epoch:2,confirmed:true});
  expect(get('#phase').textContent).toBe('我');
  await push({scene,kind:'transcript',rows:[['S2','另外一位同事']]});
  const input=get('#people [data-person=S2] input') as HTMLInputElement;
  input.value='林工';input.dispatchEvent(new Event('input'));input.dispatchEvent(new Event('change'));
  const remember=get('#people section:last-child button:last-of-type');
  remember.click();expect(ops()).toHaveLength(1);
  remember.click();await vi.advanceTimersByTimeAsync(0);
  expect(ops()[1]).toMatchObject({name:'林工',speaker:'S2',mine:false,consent:true,epoch:3});
  expect(JSON.stringify(ops())).not.toContain('另外一位同事');
  await push({scene,kind:'transcript',rows:[['S3','今天先看进度']],recognized:{S3:'王工'}});
  expect(get('#phase').textContent).toBe('王工');
  const renamed=get('#people [data-person=S3] input') as HTMLInputElement;
  renamed.value='小王';renamed.dispatchEvent(new Event('change'));
  await push({scene,kind:'transcript',rows:[['S3','继续']],recognized:{S3:'王工'}});
  expect(get('#phase').textContent).toBe('小王');expect(ops()).toHaveLength(2);
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send')).toBe(false);
});
it('称呼按需查看，二次确认后才忘记',async()=>{
  vi.useFakeTimers();
  const call=vi.fn(async(op:string,raw:string)=>op==='sidecar.identity'?JSON.stringify({people:JSON.parse(raw).action==='list'?[{name:'王工',id:'example'}]:[]}):'{}');
  const get=await mountSettings(call);
  const ops=()=>call.mock.calls.filter(([op])=>op==='sidecar.identity');
  expect(ops()).toHaveLength(0);
  get('#show-people').click();await vi.advanceTimersByTimeAsync(0);
  const forget=get('#saved-people button');forget.click();expect(ops()).toHaveLength(1);
  forget.click();await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(ops()[1][1])).toEqual({action:'forget',id:'example',confirmed:true});
  expect(get('#saved-people').textContent).not.toContain('王工');
});

it('侧栏不监听普通会话终态，仅在宿主切换会话时收起通话', async () => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div><aside><star-mount-proxy><div></div></star-mount-proxy></aside><main><div><div data-chat-composer></div></div></main></div>';
  const root = document.querySelector('star-mount-proxy div')!.attachShadow({mode:'open'});
  const doc = new DOMParser().parseFromString(resource('sidebar.html'), 'text/html');
  root.innerHTML = doc.body.innerHTML;
  const handlers = new Map<string, (data:string)=>Promise<void>>();
  const on = (channel:string, handler:(data:string)=>Promise<void>) => {
    handlers.set(channel,handler);
    return () => handlers.delete(channel);
  };
  const call = vi.fn(async () => "{}");
  new Function('pluginRoot','bridge','registerCleanup',doc.querySelector('script')!.textContent!)(
    root,{call,on},(fn:()=>void)=>{ cleanup=fn; },
  );
  expect([...handlers.keys()]).toEqual(["state.session.meta"]);
  const change=handlers.get('state.session.meta')!;
  await change('{"sessionId":"a"}');
  root.querySelector('button')!.click();
  const marker=document.querySelector<HTMLElement>('[data-local-bot-active]')!;
  marker.setAttribute('data-in-call','');
  await change('{"sessionId":"a","runPhase":"idle"}');
  expect(marker.hidden).toBe(false);
  await change('{"sessionId":"b"}');
  expect(marker.hidden && marker.isConnected).toBe(true);
  cleanup?.(); cleanup=undefined;
  expect(handlers.size).toBe(0);
  expect(marker.isConnected).toBe(false);
});

it('私人面板按需读取任务回报，只显示文本，进入多人场景立即移除', async () => {
  const { get, push, call } = await mountCall(false, true);
  await push({scene:{epoch:2, isolated:false, label:'普通对话'}});
  expect(call.mock.calls.some(([op]) => op === 'sidecar.chat_reports')).toBe(false);
  call.mockResolvedValueOnce(JSON.stringify({epoch:2, reports:['任务完成：<b>测试</b>']}));
  get('#tasks').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(call).toHaveBeenCalledWith('sidecar.chat_reports', JSON.stringify({epoch:2}));
  expect(get('#reports').textContent).toBe('任务完成：<b>测试</b>');
  expect(get('#reports').querySelector('b')).toBeNull();
  await push({scene:{epoch:3, isolated:true, group:true, label:'多人旁听'}});
  expect(get('#details').textContent).not.toContain('测试');
  expect(get('#details').hidden).toBe(true);
});

it('私人面板直接查询 Manager，并在多人场景清除查询结果', async () => {
  const {get, push, call, send, responses} = await mountCall(false, true);
  await push({scene:{epoch:2,isolated:false,label:'普通对话'}});
  responses.push({busy:false, text:'收到', manager_available:true, manager_attached:true, manager_tools:['work','control']});
  await send('你好');
  await vi.advanceTimersByTimeAsync(100);
  get('#tasks').click();
  await vi.advanceTimersByTimeAsync(0);
  const before = call.mock.calls.filter(([op]) => op === 'sidecar.chat_send').length;
  call.mockResolvedValueOnce(JSON.stringify({total:1,items:[{workspace:'/demo',sessions:2}]}));
  get('#manager-projects').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(get('#manager-result').textContent).toContain('/demo · 2 个会话');
  call.mockResolvedValueOnce(JSON.stringify({total:2,items:[
    {title:'旧任务',state:'idle',current_model:{reference:'old',state:'missing_reference'}},
    {title:'新任务',state:'idle',current_model:{reference:'new',state:'configured'}},
  ]}));
  get('#manager-jobs').click();
  await vi.advanceTimersByTimeAsync(0);
  expect(get('#manager-result').textContent).toContain('当前配置：old · 模型引用已失效，请重选');
  expect(get('#manager-result').textContent).toContain('当前配置：new · 配置可解析，未在线验证');
  expect(call.mock.calls.filter(([op]) => op === 'sidecar.chat_send')).toHaveLength(before);
  await push({scene:{epoch:3,isolated:true,group:true,label:'多人旁听'}});
  expect(get('#details').textContent).not.toContain('/demo');
});

it('独立通话由 Sidecar 提交，切页和卸载不挂断，不重复发音或提交', async () => {
  const {call,get,push,responses,replies} = await mountCall(false,true,true,[],false,{});
  const args = (method:string) => call.mock.calls.filter(([op])=>op===method).map(([,raw])=>JSON.parse(raw));
  expect(args('sidecar.dial')[0]).toMatchObject({model:'key:test',listen_only:false});
  expect(get('#desktop-call')).toBeNull();
  expect(get('#calls').hidden).toBe(true);
  expect(get('#signal').hidden).toBe(true);
  await push({elapsed_ms:62000,mic_muted:true});
  expect(get('#mini').hidden).toBe(true);
  await push({mic_muted:false});
  expect(args('sidecar.controls')).toEqual([]);
  await push({kind:'input',epoch:3,turn:1,text:'忽略'});
  await push({kind:'transcript',rows:[['me','你好']]});
  responses.push({busy:false,text:'在这里'});
  await push({kind:'voice_turn',epoch:3,turn:4});
  await push({kind:'voice_turn',epoch:3,turn:4});
  await push({kind:'voice_turn',epoch:2,turn:5});
  expect(get('#history').textContent).toContain('在这里');
  expect(args('sidecar.chat_poll')).toEqual([{turn:4}]);
  expect(args('sidecar.chat_send')).toEqual([]);
  expect(replies()).toEqual([]);
  const hidden=vi.spyOn(document,'hidden','get').mockReturnValue(true);
  document.dispatchEvent(new Event('visibilitychange'));
  hidden.mockRestore();
  cleanup?.();cleanup=undefined;
  expect(args('sidecar.stop')).toEqual([]);
});
it('重新挂载沿用同一个通话，跳过已存定稿和旧回答，关窗不二次挂断', async () => {
  const history=[{role:'user',text:'已保存语音',voice:{call_id:'abc',ms:612}}];
  const {call,get,push}=await mountCall(false,true,true,history,false,{resume:true});
  expect(JSON.parse(call.mock.calls.find(([op])=>op==='sidecar.poll')![1])).toEqual({owner:'native',native_panel:true});
  await push({kind:'transcript',rows:[['me','已保存语音']],addressed:true,at:612});
  await push({kind:'voice_turn',epoch:3,turn:8});
  expect(get('#history').textContent?.match(/已保存语音/g)).toHaveLength(1);
  await push({kind:'ended'});
  expect(get('#desktop-call')).toBeNull();
  expect(call.mock.calls.some(([op])=>['sidecar.start','sidecar.stop','sidecar.chat_poll'].includes(op))).toBe(false);
});
it('独立窗口通话切到普通任务不显示通话条，切回不重新拨号', async () => {
  const {call,get}=await mountCall(false,false,true,[],false,{});
  const marker=document.querySelector<HTMLElement>('[data-local-bot-active]')!;
  const proxy=document.querySelector<HTMLElement>('star-mount-proxy')!;
  for (const hidden of [true,false]) {
    marker.hidden=hidden;
    marker.dispatchEvent(new Event('local-bot:visibility'));
    expect(get('#workspace').hidden).toBe(hidden);
    expect(get('#mini').hidden).toBe(true);
    expect(proxy.style.display).toBe(hidden?'none':'');
  }
  await vi.advanceTimersByTimeAsync(200);
  expect(call.mock.calls.filter(([op])=>op==='sidecar.dial')).toHaveLength(1);
  expect(call.mock.calls.some(([op])=>op==='sidecar.stop')).toBe(false);
});

it('独立面板隐藏状态条后仍可以主动确认本人声音',async()=>{
  const {get,push,call}=await mountCall(false,true,true,[],true,{});
  await push({scene:sensed(3),kind:'transcript',rows:[['S1','测试语音']]});
  get('#mode').click();
  expect(get('.scene-actions button').textContent).toBe('发言人与本人声音');
  get('.scene-actions button').click();
  expect(get('#signal').hidden).toBe(true);
  expect(call.mock.calls.some(([op])=>op==='sidecar.identity')).toBe(false);
  get('#people button').click();
  await vi.advanceTimersByTimeAsync(0);
  const args=JSON.parse(call.mock.calls.find(([op])=>op==='sidecar.identity')![1]);
  expect(args).toMatchObject({owner:'native',action:'remember',mine:true,confirmed:true,speaker:'S1'});
});

it('普通任务回报无需打开任务面板，重开、增量、重复轮询和场景切换只显示一次',async()=>{
  const reports=[{id:'first',text:'任务完成：图片统计，本层 0 个，含子目录共 55 个',at:'2026-01-01 12:01:00'}];
  const {get,push,call,replies}=await mountCall(false,true,true,[{id:'old',role:'bot',text:'已派工',at:'2026-01-01 12:00:00'}],false,{reports});
  const history=get('#history');
  expect(history.textContent).toContain('含子目录共 55 个');
  expect(get('#details').hidden).toBe(true);
  reports.unshift({id:'second',text:'任务受阻：<b>项目依赖缺失</b>',at:'2026-01-01 12:03:00'});
  await vi.advanceTimersByTimeAsync(6400);
  expect(history.textContent?.match(/图片统计/g)).toHaveLength(1);
  expect(history.querySelector('[data-message-id="report-second"]')?.textContent).toContain('<b>项目依赖缺失</b>');
  expect(history.querySelector('b')).toBeNull();
  await push({scene:{epoch:4,isolated:true,meeting:true,label:'会议'}});
  expect(history.textContent?.match(/图片统计/g)).toHaveLength(1);
  reports.unshift({id:'third',text:'任务出错：构建未通过',at:'2026-01-01 12:04:00'});
  await vi.advanceTimersByTimeAsync(1500);
  expect(history.textContent).not.toContain('构建未通过');
  await push({scene:{epoch:5,isolated:false,label:'普通对话'}});
  expect(history.textContent?.match(/构建未通过/g)).toHaveLength(1);
  expect(history.textContent?.match(/图片统计/g)).toHaveLength(1);
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send')).toBe(false);
  expect(replies()).toEqual([]);
});
it('私人追问返回本机回报，语音镜像不重复提交，过期回报不显示',async()=>{
  const {get,push,send,call}=await mountCall(false,true,true,[],false,{});
  call.mockResolvedValueOnce(JSON.stringify({local:'最近一条回报：图片 55 个',report_reply:true,scene:{epoch:3,label:'普通对话'}}));
  expect(await send('现在怎么样了？')).toBe(true);
  expect(get('#history').textContent).toContain('图片 55 个');
  await push({kind:'report_reply',epoch:3,text:'最近一条回报：文件统计 23 个'});
  expect(get('#history').textContent).toContain('文件统计 23 个');
  await push({kind:'report_reply',epoch:3,text:'迟到的私密回报',scene:{epoch:4,isolated:true,label:'会议'}});
  expect(get('#history').textContent).toContain('文件统计 23 个');
  expect(get('#history').textContent).not.toContain('迟到的私密回报');
  expect(call.mock.calls.filter(([op])=>op==='sidecar.chat_send')).toHaveLength(1);
});

it('工作区任务卡显示可信来源、状态和结论，同名项目只在有歧义时带标识',async()=>{
  const reports=[
    {id:'image',status:'done',workspace:{name:'leeuwen-images',key:'01234567'},text:'任务完成：图片统计，本层 0 个，含子目录共 55 个',at:'2026-01-01 12:03:00.123'},
    {id:'build',status:'blocked',workspace:{name:'tiangong',key:'11111111'},text:'任务受阻：等待授权',at:'2026-01-01 12:02:00'},
    {id:'legacy',text:'任务出错：没有权限',at:''},
  ];
  const {get,push}=await mountCall(false,true,true,[],false,{reports});
  const panel=(id:string)=>get(`#history [data-message-id="report-${id}"] .task-report`);
  expect(panel('image').querySelector('strong')?.textContent).toBe('leeuwen-images');
  expect(panel('image').querySelector('time')?.textContent).toBe('2026-01-01 12:03:00');
  expect(panel('image').querySelector('.report-summary')?.textContent).toBe('图片统计，本层 0 个，含子目录共 55 个');
  expect(panel('image').querySelector('.report-outcome')?.textContent).toBe('任务完成');
  expect(panel('image').querySelector('.report-key')).toBeNull();
  expect(panel('legacy').dataset.outcome).toBe('error');
  expect(panel('legacy').textContent).toContain('工作区未记录');
  expect(panel('legacy').querySelector('time')).toBeNull();
  expect(panel('build').dataset.outcome).toBe('blocked');
  expect(panel('build').querySelector('.report-key')).toBeNull();
  reports.unshift({id:'other',status:'error',workspace:{name:'tiangong',key:'22222222'},text:'任务出错：构建失败',at:'2026-01-01 12:04:00'});
  await vi.advanceTimersByTimeAsync(5200);
  expect(panel('build').querySelector('.report-key')?.textContent).toBe('#11111111');
  expect(panel('other').querySelector('.report-key')?.textContent).toBe('#22222222');
  expect(panel('image').querySelector('.report-key')).toBeNull();
  await push({scene:{epoch:4,isolated:true,meeting:true,label:'会议'}});
  expect(get('#history').querySelectorAll('.task-report')).toHaveLength(4);
  expect(panel('image').textContent).toContain('leeuwen-images');
  await push({scene:{epoch:5,isolated:false,label:'普通对话'}});
  expect(get('#history').querySelectorAll('.task-report')).toHaveLength(4);
});

it('语音回报从 Message 历史恢复，重连时不重复显示卡片、追问或播报', async () => {
  const report={id:'saved',text:'任务完成：图片共 55 个',at:'2026-01-01 12:03:00',status:'done',workspace:{name:'demo',key:'12345678'}};
  const history=[
    {id:'report-saved',role:'task-report',text:report.text,at:report.at,report:{workspace:report.workspace,status:report.status}},
    {id:'q1',role:'report-question',text:'现在怎么样了？',voice:{call_id:'abc',ms:3200},at:'2026-01-01 12:04:00'},
    {id:'a1',role:'report-reply',text:'最近一条回报：图片共 55 个',at:'2026-01-01 12:04:01'},
  ];
  const {get,push,call,replies}=await mountCall(false,true,true,history,false,{resume:true,reports:[report]});
  const list=get('#history');
  expect(list.querySelectorAll('.task-report')).toHaveLength(1);
  expect(get('.report-source').textContent).toContain('demo');
  expect(get('[data-message-id="q1"]').textContent).toContain('语音');
  await push({kind:'transcript',rows:[['me','现在怎么样了？']],addressed:true,at:3200});
  await push({kind:'report_reply',text:history[2].text,epoch:3,reply_id:'a1'});
  expect(list.textContent?.match(/现在怎么样了/g)).toHaveLength(1);
  expect(list.textContent?.match(/最近一条回报/g)).toHaveLength(1);
  expect(list.querySelectorAll('[data-message-id]')).toHaveLength(3);
  await push({scene:{epoch:4,isolated:true,meeting:true,label:'会议'}});
  expect(list.querySelectorAll('[data-message-id]')).toHaveLength(3);
  expect(list.textContent).toContain('55');
  await push({scene:{epoch:5,isolated:false,label:'普通对话'}});
  expect(list.querySelectorAll('[data-message-id]')).toHaveLength(3);
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send')).toBe(false);
  expect(replies()).toEqual([]);
});

it('同一张任务卡可后到一条模型汇报，重复轮询不重播，切换场景保留已显示内容',async()=>{
  const reports=[{id:'one',at:'2026-01-01 12:00:00',text:'任务完成：目录里 55 张'}];
  const briefings:object[]=[];
  const {get,push,replies,call}=await mountCall(false,true,true,[],false,{reports,briefings});
  briefings.push({id:'answer',role:'briefing',reports:['one'],at:'2026-01-01 12:00:01',text:'图片清点好了，一共有 55 张。'});
  await vi.advanceTimersByTimeAsync(6500);
  const history=get('#history');
  expect(history.querySelectorAll('.task-report')).toHaveLength(1);
  expect(history.querySelectorAll('[data-message-id="answer"]')).toHaveLength(1);
  expect(history.textContent).toContain('中枢汇报');
  expect(history.textContent).toContain('图片清点好了');
  await push({scene:{epoch:4,isolated:true,label:'会议'}});
  expect(history.textContent).toContain('图片清点好了');
  expect(history.querySelectorAll('.task-report')).toHaveLength(1);
  expect(replies()).toEqual([]);
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send')).toBe(false);
});
it('主动汇报独立授权并绑定设置中的模型，保存失败恢复',async()=>{
  vi.useFakeTimers();
  const call=vi.fn(async(op:string,args:string)=>{
    if(op==='sidecar.chat_settings')return JSON.stringify({briefing:false,selected_model:'key:b',models:[{key:'key:b',label:'B'}]});
    if(op==='sidecar.chat_briefing') {if(!JSON.parse(args).enabled)throw Error('failed');return JSON.stringify({briefing:true});}
    return '{}';
  });
  const get=await mountSettings(call);
  const box=get('#auto-briefing') as HTMLInputElement;
  expect(box.checked).toBe(false);
  expect(get('#briefing-note').textContent).toContain('额度');
  box.click();await vi.advanceTimersByTimeAsync(0);
  expect(JSON.parse(call.mock.calls.at(-1)![1])).toEqual({enabled:true,model:'key:b'});
  box.click();await vi.advanceTimersByTimeAsync(0);
  expect(box.checked).toBe(true);
});

it('单人语音按用户消息显示，回执可补丢失的定稿但不重复提交，挂断后仍可见',async()=>{
  const {get,push,call,responses}=await mountCall(false,true,true,[],false,{});
  responses.push({busy:false,text:'能听见。'});
  await push({kind:'voice_turn',epoch:3,turn:1,at:10,text:'你能听见我吗？',isolated:false});
  await push({kind:'transcript',epoch:3,rows:[['me','你能听见我吗？']],addressed:true,at:10});
  await push({kind:'transcript',epoch:3,rows:[['S1','下一句']],addressed:true,at:20});
  await push({kind:'voice_unsent',epoch:3,at:20});
  await push({kind:'ended'});
  const users=get('#history').querySelectorAll('[data-user]');
  expect(users).toHaveLength(2);
  expect(users[0].textContent).toContain('你能听见我吗？');
  expect(users[1].textContent).toContain('语音 · 未发送');
  expect(get('#history').textContent).toContain('能听见。');
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send')).toBe(false);
});
it('重连只恢复本次通话的未发送消息一次，切模式不清空',async()=>{
  const history=[{id:'stored',role:'voice',text:'本地保留',voice:{call_id:'abc',ms:44,unsent:true}}];
  const {get,push}=await mountCall(false,true,true,history,false,{resume:true});
  await push({kind:'transcript',epoch:3,at:44,addressed:true,rows:[['me','本地保留']]});
  expect(get('#history').textContent?.match(/本地保留/g)).toHaveLength(1);
  expect(get('#history [data-user]').textContent).toContain('未发送');
  await push({scene:sensed(4,true)});
  expect(get('#history').textContent?.match(/本地保留/g)).toHaveLength(1);
});

it('半双工在分段间隔和尾音保护期间不提前提示等待发言', async () => {
  const {get,push}=await mountCall(false,true);
  for(const playback_status of ['正在播报','等待续播','等待回声消退',null]) {
    await push({audio:{mic_online:true,speaker_online:true,phase:0,output:0,aec:false,playback_status}});
    expect(get('#phase').textContent).toBe(playback_status ?? '等待发言');
  }
  await push({audio:{mic_online:true,phase:1}});
  expect(get('#phase').textContent).toBe('检测到发言');
});


it('Live：字幕只展示，不改输入框，不派工，文字发送仍走原模型', async () => {
  const { get, push, call, send, poll } = await mountCall(false, true, true, [], false, {live:true});
  const marker = document.querySelector('[data-local-bot-active]') as HTMLElement & {draft?:string};
  const dial = call.mock.calls.find(([op]) => op === 'sidecar.dial')!;
  expect(JSON.parse(dial[1])).toMatchObject({live:true,epoch:3,listen_only:false});
  marker.draft="写一篇八百字春游作文";
  expect((get('#mode') as HTMLButtonElement).disabled).toBe(true);
  const reply = {kind:'live_text',id:'bot-1',role:'bot',call_id:'abc',at:'2027-01-01 10:00:03'};
  await push({...reply,text:'写一篇'});
  await push({...reply,text:'写一篇春游作文'});
  await vi.advanceTimersByTimeAsync(150);
  expect(get('#history').querySelectorAll('.entry')).toHaveLength(1);
  expect(get("#history").textContent).toContain("写一篇春游作文");
  await push({...reply,id:'user-1',role:'user',at:'2027-01-01 10:00:01',text:'请帮我想想春游'});
  await push({...reply,text:'写一篇春游作文',interrupted:true});
  expect(get('#history').querySelectorAll('.entry')).toHaveLength(2);
  expect(get('#history .entry:first-child').hasAttribute('data-user')).toBe(true);
  expect(get('#history .entry:first-child').textContent).toContain('请帮我想想春游');
  expect(get('#history .entry:last-child').textContent).toContain('已打断');
  expect(marker.draft).toBe("写一篇八百字春游作文");
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send')).toBe(false);
  await send(marker.draft!);
  const [,raw]=call.mock.calls.find(([op])=>op==='sidecar.chat_send')!;
  expect(JSON.parse(raw)).toMatchObject({text:marker.draft,model:'key:test'});
  expect(JSON.parse(raw).native_speech).toBeUndefined();
  await push({kind:'ended'});
  await poll('春游作文正文。',false);
  expect(get('#history').textContent).toContain('春游作文正文。');
  expect(get('#history').textContent).not.toContain('Live · 本次通话');
  expect(call.mock.calls.some(([op])=>['sidecar.reply','sidecar.begin_reply','sidecar.chat_cancel'].includes(op))).toBe(false);
});

it('Live：无需配置文字模型即可接通，推理失败不回退到旧语音', async () => {
  const { get, push, call }=await mountCall(false,false,true,[],false,{live:true});
  expect(JSON.parse(call.mock.calls.find(([op])=>op==='sidecar.dial')![1])).toMatchObject({live:true,listen_only:false});
  await push({kind:'ended',failed:true});
  expect(get('#notice').textContent).toContain('本机 Live');
  expect(call.mock.calls.some(([op])=>op==='sidecar.start')).toBe(false);
});


it('内置 Live 模型由插件管理，确认后才准备资源', async () => {
  vi.useFakeTimers();
  const packs=[{id:'llada3-live',label:'LLaDA3.0-Live',size:22073393597,ready:false}];
  const call=vi.fn(async (_op:string,_args:string)=>JSON.stringify({config:{},packs}));
  const get=await mountSettings(call);
  get('[data-pack=llada3-live]').click();
  expect(get('#transfer').textContent).toContain('ModelScope');
  expect(call.mock.calls.some(([op])=>op==='sidecar.voice_prepare')).toBe(false);
  get('[data-pack=llada3-live]').click();
  await vi.advanceTimersByTimeAsync(0);
  const [,raw]=call.mock.calls.find(([op])=>op==='sidecar.voice_prepare')!;
  expect(JSON.parse(raw)).toEqual({pack:'llada3-live',confirmed:true});
});

it('Live 关联仅限本次授权，语音本身不触发 Bot 请求', async () => {
  const { call, push, send }=await mountCall(false,true,true,[],false,{live:true,shareLive:true});
  const dial=call.mock.calls.find(([op])=>op==='sidecar.dial')!;
  expect(JSON.parse(dial[1])).toMatchObject({share_live:true, model:'key:test'});
  const row={kind:'live_text',id:'asr-1',role:'user',call_id:'abc',at:'2027-01-01 10:01:01'};
  await push({...row,text:'天工'});
  await push({...row,text:'天工，请帮我安排春游'});
  expect(call.mock.calls.some(([op])=>op==='sidecar.chat_send')).toBe(false);
  await send('按刚才电话里的内容继续');
  const requests=call.mock.calls.filter(([op])=>op==='sidecar.chat_send');
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0][1])).toMatchObject({single_live:true,text:'按刚才电话里的内容继续'});
  expect(requests[0][1]).not.toContain('春游');
});

it('Live 短暂轮询失败不挂断，恢复后只显示本次通话的错误分类', async () => {
  const {get,call,push}=await mountCall(false,true,true,[],false,{live:true,pollFailures:2});
  await vi.advanceTimersByTimeAsync(450);
  expect(call.mock.calls.filter(([op])=>op==='sidecar.poll')).toHaveLength(3);
  await push({kind:'ended',failed:true,live_error:'metal',text:'private diagnostic'});
  expect(get('#notice').textContent).toContain('Metal 初始化失败');
  expect(get('#notice').textContent).not.toContain('private');
  expect(call.mock.calls.filter(([op])=>op==='sidecar.dial')).toHaveLength(1);
  expect(call.mock.calls.some(([op])=>op==='sidecar.stop')).toBe(false);
});

it('Live 轮询持续失败有重试上限，不重复拨号', async () => {
  const {get,call}=await mountCall(false,true,true,[],false,{live:true,pollFailures:4});
  await vi.advanceTimersByTimeAsync(1000);
  expect(get('#notice').textContent).toContain('连接中断');
  expect(call.mock.calls.filter(([op])=>op==='sidecar.poll')).toHaveLength(3);
  expect(call.mock.calls.filter(([op])=>op==='sidecar.stop')).toHaveLength(1);
});

it('Live 拨号失败时提示 Bot 绑定错误，不开麦也不轮询', async () => {
  const {get,call}=await mountCall(false,true,true,[],false,{live:true,shareLive:true,dialError:'binding'});
  expect(get('#notice').textContent).toContain('关联的 Bot 模型已变更');
  expect(call.mock.calls.some(([op])=>['sidecar.start','sidecar.poll','sidecar.stop'].includes(op))).toBe(false);
});
