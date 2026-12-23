import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Stars, type StarsHost } from '../src';

let host: StarsHost;
const q = (css: string) => document.querySelector<HTMLElement>(css)!;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const original = '<section id="editor"><textarea></textarea><button class="send"><i></i></button></section>';
const events = '<star-event target="host:#editor .send" type="click" op="redirect" command="test.send"></star-event>';
function install(html: string, id = 'demo') {
  return host.install({ id, trust: 'trusted', mounts: [{
    id: `${id}.view`, anchor: 'demo.panel', selector: '#panel', op: 'insert', position: 'append',
    render: { kind: 'shadow', html },
  }] });
}
beforeEach(async () => {
  document.body.innerHTML = `<main>${original}<div id="panel"></div></main>`;
  host = await Stars.attach('main', { targetAliases: { editor: '#editor' }, protectedSelectors: ['.locked'] });
});
afterEach(() => { host.dispose(); document.body.replaceChildren(); });

describe('根接入 UI 引用与事件路由', () => {
  it('命令替换只触发一次；重绘重绑、安全模式和卸载归还原处理器', async () => {
    const send = vi.fn(), native = vi.fn();
    host.engine.commands.registerHost('test.send', send);
    q('main').onclick = native;
    const stop = install(events + '<template target="host:#editor .send" op="before"><b>附加</b></template>');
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
    install('<star-event target="host:#editor textarea" type="keydown" key="Enter" op="replace" command="test.send"></star-event>');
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
    const click = (op: string, action: string, priority: number) =>
      `<star-event target="host:.send" type="click" op="${op}" command="test.${action}" priority="${priority}"></star-event>`;
    install(click('replace', 'low', 1) + click('after', 'after', 0));
    const high = install(click('replace', 'high', 5), 'second');
    const block = install(`<star-event target="host:.send" type="click" op="before" handler="stop"></star-event>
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
    install(events.replace('#editor .send', '@editor'));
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
    const stop = install('<div id="dock"></div><template target="host:#editor" op="project" to="self:#dock"></template><template target="host:#editor .send" op="hide"></template>');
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
});
it('同名替换不递归命中自己，once 在宿主重绘后也不复活', async () => {
  const send = vi.fn();
  host.engine.commands.registerHost('test.send', send);
  const stop = install(`<template target="host:#editor .send" op="replace"><button class="send">替代</button></template>
    <star-event target="host:#editor .send" type="click" op="replace" once command="test.send"></star-event>`);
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
  install(events);
  q('.send').click();
  await tick();
  expect(native).not.toHaveBeenCalled();
  expect(host.engine.getFault('demo.view')).toBeTruthy();
  q('.send').click();
  expect(native).toHaveBeenCalledOnce();
});

it.each([
  '<slot name="host" ref="#editor"></slot>',
  '<slot name="self" ref="#editor"></slot>',
  '<slot name="a" ref="#editor"></slot><slot name="a" ref="#editor"></slot>',
  '<slot name="a" mode="target" ref="#editor"></slot>',
  '<star-event target="host:.send" type="click" mode="replace" command="test.send"></star-event>',
  '<star-event target="unknown:.send" type="click" op="replace" command="test.send"></star-event>',
  '<template target="self:#editor" op="project" to="self:#dock"></template>',
])('拒绝无效作用域或旧声明，不降级成旁听或修改原件：%s', async markup => {
  const send = vi.fn(), native = vi.fn();
  host.engine.commands.registerHost('test.send', send);
  q('.send').onclick = native;
  install(events + markup);
  await tick();
  expect(host.engine.getFault('demo.view')?.code).toBe('runtime-error');
  q('.send').click();
  expect(native).toHaveBeenCalledOnce();
  expect(send).not.toHaveBeenCalled();
});

it('投射等待唯一的目标；移除、重建目标及卸载时归还原件', async () => {
  const source = q('#editor');
  const stop = install('<template target="host:#editor" op="project" to="self:div"></template>');
  const shadow = q('[data-star-shadow-host]').shadowRoot!;
  expect(source.style.position).toBe('');
  const dock = document.createElement('div');
  shadow.append(dock);
  await tick();
  expect(source.style.position).toBe('fixed');
  expect(dock.childElementCount).toBe(1);
  dock.remove();
  await tick();
  expect(source.style.position).toBe('');
  expect(dock.childElementCount).toBe(0);
  shadow.append(document.createElement('div'));
  await tick();
  expect(source.style.position).toBe('fixed');
  stop();
  expect(source.style.position).toBe('');
  expect(q('[data-stars-internal="placeholder"]')).toBeNull();
});

it('原位插入的同名按钮仅由所属插件处理，不触发另一个插件的祖先路由', async () => {
  const inserted = vi.fn(), observed = vi.fn();
  host.engine.commands.registerHost('test.inserted', inserted);
  host.engine.commands.registerHost('test.observed', observed);
  install('<star-event target="host:#editor" type="click" command="test.observed"></star-event>');
  const stop = install(`<template target="host:.send" op="before"><button class="send">新增</button></template>
    <star-event target="host:.send" type="click" op="replace" command="test.inserted"></star-event>`, 'extra');
  await tick();
  q('[data-stars-internal="patch"] button').click();
  expect(inserted).toHaveBeenCalledOnce();
  expect(observed).not.toHaveBeenCalled();
  q('i').click();
  expect(observed).toHaveBeenCalledOnce();
  expect(inserted).toHaveBeenCalledOnce();
  stop();
  expect(document.querySelectorAll('.send')).toHaveLength(1);
});
