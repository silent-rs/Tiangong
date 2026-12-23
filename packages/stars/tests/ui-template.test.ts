import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Stars, type StarsHost } from '../src';

const source = `<form id="compose" action="/unused" data-business="private">
  <label for="draft" id="caption">宿主标题</label>
  <textarea name="message" id="draft" aria-labelledby="caption outside" placeholder="原提示">私有草稿</textarea>
  <input type="checkbox" id="check" checked>
  <button id="send" style="color: rgb(20, 30, 40)" class="primary" onclick="return false">宿主发送</button>
  <span id="extra">私有信息</span><input hidden value="private">
</form>`;
const html = `<slot name="copy" ref="#compose">等待表单</slot>
  <star-bind target="copy:#draft" field="draft"></star-bind>
  <star-bind target="copy:#check" field="flag" property="checked"></star-bind>
  <star-bind target="copy:#send" field="send" property="text"></star-bind>
  <star-bind target="copy:#caption" field="label" property="text"></star-bind>
  <template target="copy:#extra" op="replace"><button class="clear">清空</button></template>
  <star-event target="copy:#send" type="click" op="replace" handler="send"></star-event>
  <star-event target="copy:#draft" type="keydown" key="Enter" op="replace" handler="send"></star-event>
  <star-event target="copy:.clear" type="click" op="replace" handler="clear"></star-event>
  <script>
    starsUI.update('copy', { label: '新标题', send: '插件发送' });
    starsUI.handlers({
      send: () => pluginRoot.host.dataset.result = JSON.stringify(starsUI.read('copy')),
      clear: () => starsUI.update('copy', {draft: '', flag: false}),
    });
  </script>`;
let host: StarsHost;
let root: HTMLElement;
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
function install(id = 'one', markup = html) {
  return host.install({ id, trust: 'trusted', mounts: [{
    id: `${id}.view`, anchor: 'app.views', selector: '#panel', op: 'insert', position: 'append',
    render: { kind: 'shadow', html: markup },
  }] });
}
function view(id = 'one') {
  const box = root.querySelector<HTMLElement>(`[data-star-owner="${id}"] [data-star-shadow-host]`)!;
  const slot = box.shadowRoot!.querySelector('slot')!;
  return { box, slot, tree: slot.firstElementChild?.shadowRoot };
}
beforeEach(async () => {
  document.body.innerHTML = `<main><section>${source}</section><aside id="panel"></aside></main>`;
  root = document.querySelector('main')!;
  host = await Stars.attach(root);
});
afterEach(() => { host.dispose(); document.body.replaceChildren(); });

it('普通页面只附着根节点；副本不继承数据、默认提交和监听器，ID、样式和标签引用局部生效', () => {
  const send = vi.fn((e: Event) => e.preventDefault());
  root.querySelector('form')!.addEventListener('submit', send);
  const live = root.querySelector('textarea')!;
  live.value = '另一个草稿';
  const stop = install();
  expect(host.engine).not.toHaveProperty('components');
  const { tree, box } = view();
  expect(tree?.querySelector('form,[name],[action],[onclick],[data-business],[placeholder],[hidden]')).toBeNull();
  expect(tree!.textContent).not.toMatch(/私有|宿主/);
  const draft = tree!.querySelector('textarea')!;
  expect(draft.value).toBe('');
  expect(tree!.querySelector('label')!.control).toBe(draft);
  expect(draft.getAttribute('aria-labelledby')).toBe('caption');
  expect(document.getElementById('draft')).toBe(live);
  const button = tree!.querySelector<HTMLButtonElement>('#send')!;
  expect(button.type).toBe('button');
  expect(button.style.color).toBe('rgb(20, 30, 40)');
  expect(button.textContent).toBe('插件发送');
  const flag = tree!.querySelector('input')!;
  expect(flag.checked).toBe(false);
  flag.click();
  draft.value = '独立草稿';
  button.click();
  expect(JSON.parse(box.dataset.result!)).toMatchObject({ draft: '独立草稿', flag: true });
  tree!.querySelector<HTMLButtonElement>('.clear')!.click();
  expect(draft.value).toBe('');
  expect(flag.checked).toBe(false);
  expect(send).not.toHaveBeenCalled();
  stop();
  expect(box.isConnected).toBe(false);
  expect(live.value).toBe('另一个草稿');
  root.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
  expect(send).toHaveBeenCalledOnce();
});

it('两个插件独立绑定，跳过输入法和 Shift+Enter；重绘保留各自草稿，卸载后旧按钮失效', async () => {
  const stop = install();
  install('two');
  const { tree, box } = view();
  const draft = tree!.querySelector('textarea')!;
  const other = view('two').tree!.querySelector('textarea')!;
  draft.value = '甲'; other.value = '乙';
  const enter = (options: KeyboardEventInit) => draft.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', composed: true, bubbles: true, cancelable: true, ...options,
  }));
  expect(enter({ isComposing: true })).toBe(true);
  expect(enter({ shiftKey: true })).toBe(true);
  expect(box.dataset.result).toBeUndefined();
  expect(enter({})).toBe(false);
  expect(JSON.parse(box.dataset.result!).draft).toBe('甲');
  expect(view('two').box.dataset.result).toBeUndefined();
  root.querySelector('form')!.outerHTML = source;
  await tick();
  expect(view().tree!.querySelector('textarea')!.value).toBe('甲');
  expect(view('two').tree!.querySelector('textarea')!.value).toBe('乙');
  const stale = tree!.querySelector<HTMLButtonElement>('#send')!;
  stop();
  delete box.dataset.result;
  stale.click();
  expect(box.dataset.result).toBeUndefined();
  host.engine.setSafeMode(true);
  expect(root.querySelector('[data-star-shadow-host]')).toBeNull();
  host.engine.setSafeMode(false);
  expect(view('two').tree!.querySelector('textarea')!.value).toBe('');
});

it('延迟出现、歧义、动态保护、解除保护和删除都能协调', async () => {
  const section = root.querySelector('section')!;
  section.replaceChildren();
  install();
  expect(view().slot.textContent).toBe('等待表单');
  section.innerHTML = source + source;
  await tick();
  expect(view().tree).toBeFalsy();
  section.innerHTML = source;
  await tick();
  expect(view().tree).toBeTruthy();
  section.setAttribute('data-star-protected', '');
  await tick();
  expect(view().tree).toBeFalsy();
  section.removeAttribute('data-star-protected');
  await tick();
  expect(view().tree).toBeTruthy();
  section.remove();
  await tick();
  expect(view().tree).toBeFalsy();
});

it.each(['<input type="password">', '<input autocomplete="one-time-code">', '<div role="dialog"></div>', '<div data-stars-root="nested"></div>'])('不采集受保护区域 %s', markup => {
  root.querySelector('form')!.insertAdjacentHTML('beforeend', markup);
  install();
  expect(view().tree).toBeFalsy();
});

it.each(['<canvas></canvas>', '<div contenteditable="true">草稿</div>', '<input type="file">', '<my-editor></my-editor>', '<iframe></iframe>'])('明确拒绝不能还原的控件 %s，不产生半成品', markup => {
  root.querySelector('form')!.insertAdjacentHTML('beforeend', markup);
  install();
  expect(view().tree).toBeFalsy();
  expect(view().slot.dataset.templateError).toMatch(/不支持|仅支持/);
});

it('局部重绘不继承宿主值：忽略纯文字变化，重建替换的按钮并重新绑定', async () => {
  install();
  const { tree, box } = view();
  const draft = tree!.querySelector('textarea')!;
  draft.value = '只属于副本';
  root.querySelector('#extra')!.textContent = '更新宿主文字';
  await tick();
  expect(tree!.querySelector('textarea')).toBe(draft);
  root.querySelector('#send')!.outerHTML = '<button id="send" class="rebuilt">原件文案</button>';
  await tick();
  const changed = tree!.querySelector<HTMLButtonElement>('.rebuilt')!;
  expect(changed.textContent).toBe('插件发送');
  changed.click();
  expect(JSON.parse(box.dataset.result!).draft).toBe('只属于副本');
  expect(tree!.querySelectorAll('.clear')).toHaveLength(1);
});

it('模板不能让另一个插件监听到其编辑数据，也不跟随原件输入状态', async () => {
  install();
  const { tree, box } = view();
  const before = root.querySelector('textarea')!;
  before.value = '宿主刚输入';
  before.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  const field = tree!.querySelector('textarea')!;
  expect(field.value).toBe('');
  const bounce = vi.fn();
  host.engine.commands.registerHost('observe.input', bounce);
  install('observer', '<star-event target="host:#panel" type="input" op="listen" command="observe.input"></star-event>');
  const bubble = vi.fn();
  root.addEventListener('input', bubble);
  field.value = '只在副本';
  field.dispatchEvent(new InputEvent('input', { composed: true, bubbles: true }));
  expect(bounce).not.toHaveBeenCalled();
  expect(bubble).not.toHaveBeenCalled();
  root.querySelector('#panel')!.dispatchEvent(new Event('input', { bubbles: true }));
  expect(bounce).toHaveBeenCalledOnce();
  expect(before.value).toBe('宿主刚输入');
  expect(box.dataset.result).toBeUndefined();
});

it('原表单上的已有插件与两个同名副本独立运行，卸载一个不重挂其余视图', async () => {
  const hostClick = vi.fn(), observed = vi.fn();
  root.querySelector('#send')!.addEventListener('click', hostClick);
  host.engine.commands.registerHost('test.observe', observed);
  const removeExisting = host.install({ id: 'existing', trust: 'trusted', mounts: [{
    id: 'existing.view', anchor: 'form.controls', selector: '#compose', op: 'insert', position: 'append',
    render: { kind: 'shadow', html: `<button id="send">0</button>
      <star-event target="self:#send" type="click" op="replace" handler="count"></star-event>
      <script>let n = 0; starsUI.handlers({count: () => starsUI.query('self:#send').textContent = String(++n)});</script>` },
  }] });
  const button = root.querySelector('#compose [data-star-shadow-host]')!.shadowRoot!.querySelector('button')!;
  button.click();
  expect(button.textContent).toBe('1');
  install('observer', '<star-event target="host:#compose" type="click" command="test.observe"></star-event>');
  const stop = install();
  install('two', html.replace('ref="#compose"', 'ref="host:#compose"'));
  await tick();
  const first = view(), second = view('two');
  for (const { tree } of [first, second]) {
    expect(tree!.querySelector('star-mount-proxy,[data-star-shadow-host]')).toBeNull();
    expect(tree!.querySelectorAll('button')).toHaveLength(2);
  }
  first.tree!.querySelector('textarea')!.value = '甲';
  second.tree!.querySelector('textarea')!.value = '乙';
  first.tree!.querySelector<HTMLButtonElement>('#send')!.click();
  expect(JSON.parse(first.box.dataset.result!).draft).toBe('甲');
  expect(second.box.dataset.result).toBeUndefined();
  expect(hostClick).not.toHaveBeenCalled();
  button.click();
  expect(button.textContent).toBe('2');
  expect(observed).not.toHaveBeenCalled();
  stop();
  await tick();
  expect(button.isConnected).toBe(true);
  button.click();
  expect(button.textContent).toBe('3');
  second.tree!.querySelector('textarea')!.dispatchEvent(new KeyboardEvent('keydown', {
    key: 'Enter', bubbles: true, composed: true, cancelable: true,
  }));
  expect(JSON.parse(second.box.dataset.result!).draft).toBe('乙');
  root.querySelector<HTMLButtonElement>('#send')!.click();
  expect(hostClick).toHaveBeenCalledOnce();
  expect(observed).toHaveBeenCalledOnce();
  removeExisting();
  await tick();
  expect(view('two').tree!.querySelector('textarea')!.value).toBe('乙');
});

it('同一插件两处挂载只查询各自副本，裸选择器和未知作用域不访问原件', async () => {
  const markup = `<slot name="copy" ref="#compose"></slot>
    <star-event target="copy:#send" type="click" op="replace" handler="send"></star-event>
    <script>starsUI.handlers({send() {
      if (starsUI.query('#draft') || starsUI.query('other:#draft') || starsUI.query('self:#draft')) throw Error('scope');
      pluginRoot.host.dataset.result = starsUI.query('copy:#draft').value;
    }});</script>`;
  host.install({ id: 'pair', trust: 'trusted', mounts: ['left', 'right'].map(id => ({
    id: `pair.${id}`, anchor: 'app.views', selector: '#panel', op: 'insert' as const, position: 'append' as const,
    render: { kind: 'shadow' as const, html: markup },
  })) });
  await tick();
  const boxes = [...root.querySelectorAll<HTMLElement>('[data-star-shadow-host]')];
  expect(boxes).toHaveLength(2);
  for (const [i, box] of boxes.entries()) {
    const tree = box.shadowRoot!.querySelector('slot')!.firstElementChild!.shadowRoot!;
    tree.querySelector('textarea')!.value = String(i);
    tree.querySelector<HTMLButtonElement>('#send')!.click();
  }
  expect(boxes.map(box => box.dataset.result)).toEqual(['0', '1']);
});

it('富文本仅转为空白文本框，不拷贝提及、不因原件编辑重建副本', async () => {
  const editor = root.querySelector('#extra')!;
  editor.setAttribute('role', 'textbox');
  editor.setAttribute('contenteditable', 'true');
  editor.innerHTML = '<span id="chip">原提及</span>';
  install('one', '<slot name="input" ref="#extra"></slot>');
  const tree = view().tree!;
  const draft = tree.querySelector('textarea')!;
  expect(draft.value).toBe('');
  expect(tree.querySelector('#chip')).toBeNull();
  draft.value = '独立';
  editor.innerHTML = '<b>原件输入</b>';
  await tick();
  expect(tree.querySelector('textarea')).toBe(draft);
  expect(draft.value).toBe('独立');
});
