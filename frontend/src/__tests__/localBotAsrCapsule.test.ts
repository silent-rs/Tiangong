import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const resource = (name: string) => readFileSync(resolve(__dirname, '../../../plugins/tiangong-plugin-local-bot/app', name), 'utf8');
let cleanup: (() => void) | undefined;

afterEach(() => {
  cleanup?.();
  document.body.replaceChildren();
  vi.useRealTimers();
});

// 执行插件真实控制器，仅替代繁星挂载接口和设备事件，不启动麦克风。
async function mountCall(discussion: boolean, model = false, ready = true, history: object[] = []) {
  vi.useFakeTimers();
  document.body.innerHTML = '<div data-local-bot-active></div><star-mount-proxy><div></div></star-mount-proxy>';
  const root = document.querySelector('star-mount-proxy div')!.attachShadow({ mode: 'open' });
  root.innerHTML = new DOMParser().parseFromString(resource('workspace.html'), 'text/html').body.innerHTML;
  const get = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const events: object[] = ready ? [{ kind: 'ready' }] : [];
  const responses: object[] = [], acknowledgements: object[] = [];
  const call = vi.fn(async (method: string, _args: string) => {
    if (method === 'sidecar.reply') return JSON.stringify(acknowledgements.shift() ?? {});
    if (method === 'sidecar.chat_open') return JSON.stringify({ models: [], history, default_model: model ? 'key:test' : null });
    if (method === 'sidecar.chat_send') return JSON.stringify({ turn: 7 });
    if (method === 'sidecar.chat_poll') return JSON.stringify(responses.shift() ?? { busy: true, text: '' });
    if (method === 'sidecar.begin_reply') return JSON.stringify({ turn: 42 });
    if (method === 'sidecar.poll') return JSON.stringify({ audio: { input: 3 }, ...events.shift() });
    if (method === 'sidecar.input_devices') return JSON.stringify({ devices: ['USB 麦克风'], selected: '' });
    if (method === 'sidecar.select_input') return JSON.stringify({ revision: 2 });
    return '{}';
  });
  let voice!: () => void;
  let send!: (text: string) => Promise<boolean>;
  let stop!: () => Promise<void>;
  const pickFiles = vi.fn();
  const adapter = { mount: (_: unknown, _node: HTMLElement, options: { voice(): void; send: typeof send; stop: typeof stop }) => {
    ({ voice, send, stop } = options);
    return { update() {}, close() {}, pickFiles };
  } };
  new Function('pluginRoot', 'bridge', 'registerCleanup', 'mountComponent', 'BotInput', resource('call.js'))(
    root, { call }, (fn: () => void) => { cleanup = fn; }, () => {}, adapter,
  );
  await vi.advanceTimersByTimeAsync(0);
  if (discussion) {
    get('#mode').click();
    get('#details .choice:last-of-type').click();
  }
  voice();
  expect(call.mock.calls.some(([op]) => op === 'sidecar.start')).toBe(false);
  get('#details button:last-child').click();
  await vi.advanceTimersByTimeAsync(0);
  const push = async (event: object) => { events.push(event); await vi.advanceTimersByTimeAsync(35); };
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

it('掉线时保留通话，切换设备后丢弃旧帧、保留静音并恢复实时转写', async () => {
  const { get, push, call, voice } = await mountCall(false);
  await push({ partial: '旧草稿', audio: { mic_online: true, mic_revision: 0 } });
  await push({ partial: '过期', audio: { mic_online: false, mic_revision: 1 } });
  expect(get('#signal').hidden).toBe(false);
  expect(get('#phase').textContent).toBe('等待麦克风');
  expect(get('#partial').textContent).toBe('');
  get('#mic').click();
  get('#settings').click();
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

// 使用真实的插件适配层和共享编辑器，并按繁星的方式把输入区投射到 Shadow DOM。
it.each([false, true])('开麦后文字输入、焦点与发送不依赖播报（仅转写：%s）', async (listenOnly) => {
  const { act } = await import('react');
  const { mountSharedComponent } = await import('@/plugin-host/sharedComponents');
  const adapter = await import('../../../plugins/tiangong-plugin-local-bot/input');
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  document.body.innerHTML = '<div data-local-bot-active></div><star-mount-proxy><div></div></star-mount-proxy>';
  const host = document.querySelector<HTMLElement>('star-mount-proxy div')!;
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = new DOMParser().parseFromString(resource('workspace.html'), 'text/html').body.innerHTML;
  const bind = (name: string, target: HTMLElement, provider: unknown) => {
    const node = document.createElement('div');
    node.dataset.starsComponent = name;
    node.slot = 'editor';
    const slot = document.createElement('slot');
    slot.name = node.slot;
    target.append(slot);
    host.append(node);
    return mountSharedComponent(name, node, provider);
  };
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
    new Function('pluginRoot', 'bridge', 'registerCleanup', 'mountComponent', 'BotInput', resource('call.js'))(
      root, { call }, (fn: () => void) => { close = fn; }, bind, adapter,
    );
  });
  cleanup = () => { act(() => close()); vi.unstubAllGlobals(); };
  const editor = host.querySelector<HTMLElement>('[role=textbox]')!;
  const type = (text: string) => act(() => {
    editor.textContent = text;
    editor.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: text }));
  });
  const enter = () => act(async () => {
    editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, composed: true }));
  });
  type('开麦前的草稿');
  const voiceButton = listenOnly ? '[title=本地语音转写]' : '[title=语音通话]';
  await act(async () => host.querySelector<HTMLButtonElement>(voiceButton)!.click());
  const confirm = root.querySelector<HTMLButtonElement>('#details button:last-child')!;
  confirm.focus();
  await act(async () => confirm.click());
  expect(editor.textContent).toBe('开麦前的草稿');
  expect(editor.getAttribute('contenteditable')).toBe('true');
  expect(document.activeElement).toBe(editor);
  const selector = host.querySelector<HTMLButtonElement>('[title=选择模型]')!;
  expect(selector.disabled).toBe(!listenOnly);
  if (listenOnly) {
    Element.prototype.scrollIntoView ??= () => {};
    await act(async () => { selector.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
    await act(async () => document.querySelector<HTMLElement>('[role=listbox] [role=group] [role=option]')!.click());
  }
  type('开麦后继续输入');
  await act(async () => { await vi.advanceTimersByTimeAsync(560); });
  expect(editor.textContent).toBe('开麦后继续输入');
  await enter();
  expect(sent).toEqual(['开麦后继续输入']);
  expect(editor.textContent).toBe('');
  type('第二条');
  await act(async () => host.querySelector<HTMLButtonElement>('[title=发送消息]')!.click());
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
  expect(host.querySelector('[role=textbox]')).toBe(editor);
  expect(editor.getAttribute('contenteditable')).toBe('true');
  answering = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(editor.textContent).toBe('语音回答时编辑的草稿');
  await enter();
  expect(sent.at(-1)).toBe('语音回答时编辑的草稿');
  expect(sent.filter(text => text === '语音回答时编辑的草稿')).toHaveLength(1);
  type('挂断也保留');
  await act(async () => root.querySelector<HTMLButtonElement>('#hangup')!.click());
  expect(host.querySelector('[role=textbox]')).toBe(editor);
  expect(editor.textContent).toBe('挂断也保留');
  expect(host.querySelector('[title=语音通话]')).not.toBeNull();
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
  get('#details button:last-child').click();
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
  get('#details button:last-child').click();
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
  expect(get('#history time').textContent).toBe('2026-12-22 13:19:44');
  expect(get('#history .entry:last-child time').textContent).toBe('2026-12-22 13:19:50');
  await send('新提问');
  expect(get('#history .entry:last-child time').textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/);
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

it('项目目录只提取根目录与 docs 进度文档，排除配置、隐藏目录及源码，不自动发送', async () => {
  const { mount } = await import('../../../plugins/tiangong-plugin-local-bot/input');
  const node = document.createElement('div');
  const marker = { draft: '继续项目' };
  const send = vi.fn(async () => true), notify = vi.fn(), refresh = vi.fn();
  const adapter = mount(() => ({ update() {}, dispose() {} }),node,{
    marker, send, notify, refresh, voice() {}, stop() {}, selectModel() {},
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

it('宿主授权资料不自动外放，普通下一轮仍正常播报', async () => {
  const { send, responses, poll, replies, get } = await mountCall(false, true);
  responses.push({ busy: true, using_tools: true, private_context: true, text: '' });
  await send('查询项目');
  await vi.advanceTimersByTimeAsync(0);
  expect(get('#history').textContent).toContain('宿主授权窗口');
  responses.push({ busy: false, private_context: true, text: '项目进度。' });
  await vi.advanceTimersByTimeAsync(85);
  expect(get('#history').textContent).toContain('项目进度。');
  expect(replies()).toEqual([]);
  await send('你好');
  await poll('你好。', false);
  expect(replies().map(r => r.text)).toEqual(['你好。', '']);
});

it('项目不在授权范围时直接提供选择入口，保留问题且不自动发送或播报', async () => {
  const { send, responses, get, pickFiles, call, replies } = await mountCall(false, true);
  const question = '我想继续 gaming life 这个项目，帮我看看接下来应该进行什么阶段了？';
  responses.push({ busy: false, text: '没有找到项目', project_pick: true, private_context: true });
  await send(question);
  await vi.advanceTimersByTimeAsync(0);
  get('#history .entry:last-child button:last-child').click();
  expect(pickFiles).toHaveBeenCalledWith(question);
  expect(call.mock.calls.filter(([op]) => op === 'sidecar.chat_send')).toHaveLength(1);
  expect(replies()).toEqual([]);
});

it('项目来源随正文显示且不会被后续文本增量覆盖', async () => {
  const { send, responses, get, replies } = await mountCall(false, true);
  responses.push(...[true, false].map(busy => ({busy, private_context:true, project_source:'demo/TODO.md', text:busy ? '已完成' : '已完成第一步。'})));
  await send('查看 demo 项目');
  await vi.advanceTimersByTimeAsync(100);
  expect(get('#history .entry:last-child em').textContent).toBe('已读取 demo/TODO.md');
  expect(get('#history .entry:last-child').textContent).toContain('已完成第一步。');
  expect(replies()).toEqual([]);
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
