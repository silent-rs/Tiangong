import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectNativeTab } from '@/plugin-host/nativeTabController';
import { runPluginBeforeClose } from '@/plugin-host/pluginBeforeClose';

const tracked = JSON.stringify({ mode: 'tracked', follow: true });
const open = () => document.body.hasAttribute('data-native-aperture');
const tabs: ReturnType<typeof connectNativeTab>[] = [];
let slot: HTMLElement;
let previousHit: PropertyDescriptor | undefined;
let reply: () => Promise<string>;
function connect(id = 'first') {
  const tab = connectNativeTab({
    slot, instanceId: id, sessionId: 'session', visible: true, theme: 'dark',
    message: vi.fn(), requestNew: vi.fn(),
    call: async method => method === 'window-anchor.sample'
      ? JSON.stringify({ state: 'tracked', window_number: 17, host_pid: 1 }) : reply(),
  });
  tabs.push(tab);
  return tab;
}
beforeEach(() => {
  vi.useFakeTimers();
  document.body.innerHTML = '<div id="root"><div data-native-tab></div></div>';
  slot = document.querySelector('[data-native-tab]')!;
  slot.getBoundingClientRect = () => ({ left: 210, top: 36, bottom: 261, right: 570 }) as DOMRect;
  previousHit = Object.getOwnPropertyDescriptor(document, 'elementFromPoint');
  Object.defineProperty(document, 'elementFromPoint', { configurable: true, value: () => slot });
  reply = async () => tracked;
});
afterEach(() => {
  for (const tab of tabs.splice(0)) tab.dispose();
  if (previousHit) Object.defineProperty(document, 'elementFromPoint', previousHit);
  else Reflect.deleteProperty(document, 'elementFromPoint');
  document.body.replaceChildren();
  vi.useRealTimers();
});

it('仅停靠成功后透出对应矩形，菜单和切换标签立即关闭', async () => {
  const tab = connect();
  expect(open()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  window.dispatchEvent(new Event('pointerdown'));
  expect(open()).toBe(true);
  expect(document.body.style.getPropertyValue('--native-slot')).toBe('210px 36px / 360px 225px');
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  menu.dataset.state = 'open';
  document.body.append(menu);
  await vi.advanceTimersByTimeAsync(25);
  expect(open()).toBe(false);
  menu.remove();
  await vi.advanceTimersByTimeAsync(25);
  window.dispatchEvent(new Event('pointerdown'));
  expect(open()).toBe(true);
  tab.update(false, 'dark');
  expect(open()).toBe(false);
});

it.each(['hidden', 'window', 'error', 'timeout'])('续租返回 %s 时恢复背景', async mode => {
  connect();
  await vi.advanceTimersByTimeAsync(1);
  window.dispatchEvent(new Event('pointerdown'));
  expect(open()).toBe(true);
  reply = async () => {
    if (mode === 'timeout') return new Promise<string>(() => {});
    if (mode === 'error') throw Error('disconnected');
    return JSON.stringify({ mode, follow: mode === 'hidden' });
  };
  await vi.advanceTimersByTimeAsync(mode === 'timeout' ? 1550 : 500);
  window.dispatchEvent(new Event('pointerdown'));
  expect(open()).toBe(false);
});

it('旧标签的迟到回执和卸载不能影响当前标签', async () => {
  let release!: (raw: string) => void;
  reply = () => new Promise(resolve => { release = resolve; });
  const old = connect();
  await vi.advanceTimersByTimeAsync(1);
  old.update(false, 'dark');
  reply = async () => tracked;
  release(tracked);
  await vi.advanceTimersByTimeAsync(1);
  expect(open()).toBe(false);
  connect('second');
  await vi.advanceTimersByTimeAsync(1);
  old.dispose();
  window.dispatchEvent(new Event('pointerdown'));
  expect(open()).toBe(true);
  await runPluginBeforeClose('second');
  expect(open()).toBe(false);
});

it('闲置和续租不透明，点击完成、原生拖动、分栏拖动和丢失抬键均恢复背景', async () => {
  connect();
  await vi.advanceTimersByTimeAsync(500);
  expect(open()).toBe(false);
  window.dispatchEvent(new Event('focus'));
  expect(open()).toBe(true);
  window.dispatchEvent(new Event('pointerup'));
  expect(open()).toBe(false);
  for (const event of [new Event('click'), new Event('tiangong:window-drag'),
    new MouseEvent('pointermove', { buttons: 1 }), new Event('pointercancel')]) {
    window.dispatchEvent(new Event('pointerdown'));
    expect(open()).toBe(true);
    window.dispatchEvent(event);
    expect(open()).toBe(false);
  }
  window.dispatchEvent(new Event('pointerdown'));
  await vi.advanceTimersByTimeAsync(110);
  expect(open()).toBe(false);
});
