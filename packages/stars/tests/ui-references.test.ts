import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stars, type StarsHost, type HostComponent } from '../src';

let host: StarsHost;
const release = vi.fn();
const editor: HostComponent = (node, provider) => {
  node.innerHTML = '<button class="send"></button>';
  const button = node.querySelector('button')!;
  button.onclick = () => (provider as { send(text: string): void }).send(button.textContent!);
  return { update(value) { button.textContent = String(value); }, dispose: release };
};
const q = (css: string) => document.querySelector<HTMLElement>(css)!;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const original = '<section id="editor"><textarea></textarea><button class="send"><i></i></button></section>';
const slot = '<slot name="input" ref="@editor"></slot>';
const events = '<star-event target="input:.send" type="click" mode="redirect" command="test.send"></star-event>';
function install(html: string, id = 'demo') {
  return host.install({ id, trust: 'trusted', mounts: [{
    id: `${id}.view`, anchor: 'demo.panel', selector: '#panel', op: 'insert', position: 'append',
    render: { kind: 'shadow', html },
  }] });
}
beforeEach(async () => {
  document.body.innerHTML = `<main>${original}<div id="panel"></div></main>`;
  release.mockClear();
  host = await Stars.attach('main', { components: { editor }, targetAliases: { editor: '#editor' }, protectedSelectors: ['.locked'] });
});
afterEach(() => { host.dispose(); document.body.replaceChildren(); });

describe('根接入 UI 引用与事件路由', () => {
  it('命令替换只触发一次；重绘重绑、安全模式和卸载归还原处理器', async () => {
    const send = vi.fn(), native = vi.fn();
    host.engine.commands.registerHost('test.send', send);
    q('main').onclick = native;
    const stop = install(slot + events + '<template target="input:.send" op="before"><b>附加</b></template>');
    q('i').click();
    expect([send.mock.calls.length, native.mock.calls.length]).toEqual([1, 0]);
    q('#editor').outerHTML = original;
    await tick();
    q('i').click();
    expect(send).toHaveBeenCalledTimes(2);
    expect(document.querySelectorAll('b')).toHaveLength(1);
    host.engine.setSafeMode(true);
    expect(q('b')).toBeNull();
    q('i').click();
    expect(native).toHaveBeenCalledOnce();
    host.engine.setSafeMode(false);
    q('i').click();
    expect(send).toHaveBeenCalledTimes(3);
    stop();
    q('i').click();
    expect(native).toHaveBeenCalledTimes(2);
    expect(q('b')).toBeNull();
  });
  it('只接管普通 Enter，保留输入法、换行、快捷键和禁用态', () => {
    const send = vi.fn();
    host.engine.commands.registerHost('test.send', send);
    install(slot + '<star-event target="input:textarea" type="keydown" key="Enter" mode="replace" command="test.send"></star-event>');
    const enter = (opts: KeyboardEventInit) => q('textarea').dispatchEvent(new KeyboardEvent('keydown', {
      bubbles: true, cancelable: true, key: 'Enter', ...opts,
    }));
    for (const opts of [{ isComposing: true }, { shiftKey: true }, { ctrlKey: true }, { key: 'Escape' }]) expect(enter(opts)).toBe(true);
    expect(enter({})).toBe(false);
    q('textarea').setAttribute('disabled', '');
    expect(enter({})).toBe(true);
    expect(send).toHaveBeenCalledOnce();
  });
  it('高优先级独占，卸载后回到下一条；before 可同步取消，after 不在卸载后执行', async () => {
    const order: string[] = [];
    for (const action of ['low', 'high', 'after']) host.engine.commands.registerHost(`test.${action}`, () => order.push(action));
    const click = (mode: string, action: string, priority: number) =>
      `<star-event target="host:.send" type="click" mode="${mode}" command="test.${action}" priority="${priority}"></star-event>`;
    install(click('replace', 'low', 1) + click('after', 'after', 0));
    const high = install(click('replace', 'high', 5), 'second');
    const block = install(`<star-event target="host:.send" type="click" mode="before" handler="stop"></star-event>
      <script>starsUI.handlers({stop: event => event.cancel()})</script>`, 'third');
    q('i').click();
    expect(order).toEqual([]);
    block();
    q('i').click();
    await tick();
    high();
    q('i').click();
    host.dispose();
    await tick();
    expect(order).toEqual(['high', 'after', 'low']);
  });
  it('多匹配暂停，拒绝越过子 Host、密码及受保护区域', async () => {
    const send = vi.fn();
    host.engine.commands.registerHost('test.send', send);
    install(slot + events);
    q('#editor').className = 'locked';
    q('i').click();
    q('#editor').className = '';
    q('#editor').insertAdjacentHTML('afterend', original);
    await tick();
    q('i').click();
    document.querySelectorAll('#editor')[1].remove();
    q('#editor').insertAdjacentHTML('beforeend', '<input type="password">');
    await tick();
    q('i').click();
    q('input').remove();
    const nested = await Stars.attach('#editor');
    try { await tick(); q('i').click(); expect(send).not.toHaveBeenCalled(); }
    finally { nested.dispose(); }
    await tick();
    q('i').click();
    expect(send).toHaveBeenCalledOnce();
  });
  it('投射不移动实例，恢复样式优先级、草稿与隐藏的同一个节点', () => {
    const node = q('#editor');
    node.style.setProperty('position', 'relative', 'important');
    const originalParent = node.parentElement;
    const input = q('textarea') as HTMLTextAreaElement;
    input.value = '草稿';
    const stop = install('<slot name="input" mode="project" ref="#editor"></slot><template target="input:.send" op="hide"></template>');
    expect(node.style.position).toBe('fixed');
    expect(q('.send').style.display).toBe('none');
    expect(node.parentElement).toBe(originalParent);
    stop();
    expect(q('#editor')).toBe(node);
    expect(node.style.position).toBe('relative');
    expect(node.style.getPropertyPriority('position')).toBe('important');
    expect(q('.send').style.display).toBe('');
    expect(input.value).toBe('草稿');
  });
  it('独立实例的动作、状态、内部扩展和释放不影响宿主', () => {
    const send = vi.fn();
    host.engine.commands.registerHost('test.send', send);
    const stop = install(`<slot name="v" ref="@editor" mode="instance" on:send="test.send"></slot>
      <template target="v:.send" op="after"><b>新增</b></template>
      <script>starsUI.bind('v', {}, '独立草稿');</script>`);

    q('#panel button').click();
    q('#editor button').click();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe('独立草稿');
    expect(q('#editor b')).toBeNull();
    expect(q('#panel b')).not.toBeNull();
    stop();
    expect(release).toHaveBeenCalledOnce();
  });
});

it('同名替换不递归命中自己，once 在宿主重绘后也不复活', async () => {
  const send = vi.fn();
  host.engine.commands.registerHost('test.send', send);
  const stop = install(slot + `<template target="input:.send" op="replace"><button class="send">替代</button></template>
    <star-event target="input:.send" type="click" mode="replace" once command="test.send"></star-event>`);
  await tick();
  expect(document.querySelectorAll('#editor .send')).toHaveLength(2);
  q('#editor [data-stars-internal] button').click();
  q('#editor').outerHTML = original;
  await tick();
  q('#editor [data-stars-internal] button').click();
  expect(send).toHaveBeenCalledOnce();
  stop();
  expect(document.querySelectorAll('#editor .send')).toHaveLength(1);
});

it('接管失败不重放宿主发送，撤销视图后下一次操作才交还宿主', async () => {
  const native = vi.fn();
  q('.send').onclick = native;
  host.engine.commands.registerHost('test.send', () => { throw Error('发送失败'); });
  install(slot + events);
  q('.send').click();
  await tick();
  expect(native).not.toHaveBeenCalled();
  expect(host.engine.getFault('demo.view')).toBeTruthy();
  q('.send').click();
  expect(native).toHaveBeenCalledOnce();
});

it.each(['missing', 'constructor', '__proto__'])('根部未注册的组件 %s 不会实例化', async name => {
  install(`<slot name="v" ref="@${name}" mode="instance"></slot><script>starsUI.bind('v', {}, 'draft');</script>`);
  await tick();
  expect(host.engine.getFault('demo.view')?.code).toBe('runtime-error');
  expect(q('#panel [data-stars-component]')).toBeNull();
  expect(release).not.toHaveBeenCalled();
});

it('同一绑定不能被两个实例接管，失败后只释放已创建的实例', async () => {
  install(`<slot name="first" ref="@editor" mode="instance" bind="draft"></slot>
    <slot name="second" ref="@editor" mode="instance" bind="draft"></slot>
    <script>starsUI.bind('draft', {}, '一份草稿');</script>`);
  await tick();
  expect(host.engine.getFault('demo.view')?.code).toBe('runtime-error');
  expect(q('#panel [data-stars-component]')).toBeNull();
  expect(release).toHaveBeenCalledOnce();
});
