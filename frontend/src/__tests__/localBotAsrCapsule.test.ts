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
async function mountCall(discussion: boolean) {
  vi.useFakeTimers();
  document.body.innerHTML = '<div data-local-bot-active></div><star-mount-proxy><div></div></star-mount-proxy>';
  const root = document.querySelector('star-mount-proxy div')!.attachShadow({ mode: 'open' });
  root.innerHTML = new DOMParser().parseFromString(resource('workspace.html'), 'text/html').body.innerHTML;
  const get = (selector: string) => root.querySelector<HTMLElement>(selector)!;
  const events: object[] = [{ kind: 'ready' }];
  const call = vi.fn(async (method: string, _args: string) => {
    if (method === 'sidecar.chat_open') return JSON.stringify({ models: [], history: [] });
    if (method === 'sidecar.poll') return JSON.stringify({ audio: { input: 3 }, ...events.shift() });
    if (method === 'sidecar.input_devices') return JSON.stringify({ devices: ['USB 麦克风'], selected: '' });
    if (method === 'sidecar.select_input') return JSON.stringify({ revision: 2 });
    return '{}';
  });
  let voice!: () => void;
  const adapter = { mount: (_: unknown, _node: HTMLElement, options: { voice(): void }) => {
    voice = options.voice;
    return { update() {}, close() {} };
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
  return { get, push, call, voice };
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
  expect(host.querySelector('[title=挂断]')).not.toBeNull();
  online = true;
  speechInput = answering = true;
  await act(async () => { await vi.advanceTimersByTimeAsync(35); });
  expect(sent.includes('语音提问')).toBe(!listenOnly);
  type('语音回答时编辑的草稿');
  expect(editor.getAttribute('contenteditable')).toBe('true');
  answering = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(100); });
  expect(editor.textContent).toBe('语音回答时编辑的草稿');
  await enter();
  expect(sent.at(-1)).toBe('语音回答时编辑的草稿');
  expect(sent.filter(text => text === '语音回答时编辑的草稿')).toHaveLength(1);
});
