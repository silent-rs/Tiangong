import { Stars, type StarsEngine } from '@stars';
import './ui-lab.css';

const scenarios = {
  original: ['原始宿主', '点击发送或按 Enter。只有宿主计数增加。'],
  listen: ['旁听', '同一次发送应增加宿主和旁听计数，插件不发送。'],
  replace: ['原位改造', '附件被隐藏，增加「快捷短语」。点击或 Enter 仅发给插件；Shift+Enter 仍换行。'],
  project: ['投射原件', '原节点仍留在左栏 DOM，显示在插件栏。改写草稿再卸载，原位置应保留输入和焦点对应的同一节点。'],
  instance: ['独立实例', '两个输入框来自同一渲染函数。分别输入、发送，草稿和计数应互不影响。'],
} as const;
type Mode = keyof typeof scenarios;

// Existing host UI: no Stars slots, no Stars event handlers. Both send paths share one action.
function composer(send: (text: string) => void, change: (text: string) => void) {
  const box = document.createElement('div');
  box.className = 'lab-composer';
  box.innerHTML = `<textarea aria-label="消息草稿" rows="3" placeholder="输入消息，Enter 发送"></textarea>
    <div class="lab-actions"><span class="lab-meta">附件</span><button type="button" class="lab-send">发送 ↗</button></div>`;
  const input = box.querySelector('textarea')!;
  const submit = () => { if (input.value.trim()) send(input.value); };
  input.oninput = () => change(input.value);
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229 && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      if (!e.repeat) submit();
    }
  };
  box.querySelector('button')!.onclick = submit;
  return { box, input };
}

function declaration(mode: Mode) {
  if (mode === 'original') return '<!-- 未安装插件。宿主只有原始 DOM 和业务事件。 -->';
  const instance = mode === 'instance';
  const listen = mode === 'listen';
  const event = listen ? 'mode="listen" command="lab.observed"' : 'mode="redirect" command="lab.send"';
  const slot = instance ? '<slot name="input" ref="@composer" mode="instance" bind="bot" on:send="lab.send"></slot>'
    : `<slot name="input" ref="#lab-original" mode="${mode === 'project' ? 'project' : 'target'}"></slot>`;
  return [slot, !instance && `<star-event target="input:.lab-send" type="click" ${event}></star-event>`,
    !instance && `<star-event target="input:textarea" type="keydown" key="Enter" ${event}></star-event>`,
    !listen && `<template target="input:.lab-meta" op="hide"></template>`,
    !listen && `<template target="input:.lab-actions" op="prepend"><button class="lab-phrase">快捷短语</button></template>`,
    !listen && `<star-event target="input:.lab-phrase" type="click" mode="redirect" command="lab.phrase"></star-event>`,
    instance && `<script>
  starsUI.bind('bot', { change: text => starsUI.update('bot', { text }) }, { text: '来自插件的独立草稿' });
</script>`].filter(Boolean).join('\n');
}

export async function openUILab(root: HTMLElement, parent: StarsEngine) {
  root.innerHTML = `<div class="lab-body">
    <div class="lab-head"><div><small>STARS / UI LAB</small><h2>同一个发送按钮，谁收到了消息？</h2></div>
    <a class="btn" href="#playground">返回 Playground</a></div>
    <div class="lab-tabs">${Object.entries(scenarios).map(([key, [title]]) => `<button class="btn" data-mode="${key}">${title}</button>`).join('')}</div>
    <p id="lab-hint"></p>
    <div class="lab-pair">
      <article><header><b>宿主</b><span>原始 DOM</span></header><div id="lab-left"></div></article>
      <article><header><b>插件</b><span id="lab-mode"></span></header><div id="lab-right"></div><p id="lab-empty"></p></article>
    </div>
    <div class="lab-summary" aria-live="polite">
      <span>宿主发送 <strong id="lab-host">0</strong></span><span>插件发送 <strong id="lab-plugin">0</strong></span>
      <span>旁听 <strong id="lab-observe">0</strong></span>
      <button class="btn" id="lab-restore">卸载并恢复</button><button class="btn" id="lab-clear">清空记录</button>
    </div>
    <div class="lab-pair"><article><header><b>执行记录</b><span>仅在本页模拟 · 最新在前</span></header><ol id="lab-trace"></ol></article>
      <article><header><b>当前插件声明</b><span>实时生效的 HTML</span></header><pre id="lab-code"></pre></article></div>
  </div>`;
  const get = (id: string) => root.querySelector<HTMLElement>(`#lab-${id}`)!;
  const trace = get('trace');
  function record(line: string, counter?: string) {
    if (counter) get(counter).textContent = String(Number(get(counter).textContent) + 1);
    const item = document.createElement('li');
    item.textContent = line;
    trace.prepend(item);
    if (trace.childElementCount > 24) trace.lastElementChild?.remove();
  }
  const original = composer(text => record(`宿主收到 · ${text}`, 'host'), () => {});
  original.box.id = 'lab-original';
  original.input.value = '来自宿主的草稿';
  get('left').append(original.box);
  const host = await Stars.attach(root);
  let mode: Mode = 'original';
  let uninstall: (() => void) | undefined;
  let independent: HTMLTextAreaElement | undefined;
  host.engine.commands.registerHost('lab.observed', () => record('旁听 · 未阻止宿主发送', 'observe'));
  host.engine.commands.registerHost('lab.send', payload => {
    const text = typeof payload === 'string' ? payload : original.input.value;
    if (text.trim()) record(`插件收到 · ${text}`, 'plugin');
  });
  host.engine.commands.registerHost('lab.phrase', () => {
    const editor = independent ?? original.input;
    editor.value = '请整理本次会话的重点。';
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    editor.focus();
    record('插件 · 插入快捷短语');
  });
  function show() {
    const safe = parent.isSafeMode();
    const effective = safe ? 'original' : mode;
    get('hint').textContent = safe ? '安全模式已开启，所有插件已暂停。退出安全模式后重新挂载。' : scenarios[mode][1];
    get('mode').textContent = scenarios[effective][0];
    get('empty').textContent = effective === 'original' ? '未挂载，宿主独立工作。' : effective === 'listen' ? '只观察左侧操作，不接管宿主。'
      : effective === 'replace' ? '左侧发送已改道至插件。试试快捷短语，再点发送。' : '';
    get('code').textContent = declaration(effective);
    for (const btn of root.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
      btn.setAttribute('aria-pressed', String(btn.dataset.mode === effective));
      btn.disabled = safe;
    }
  }
  function select(next: Mode) {
    uninstall?.();
    uninstall = undefined;
    mode = next;
    show();
    if (next !== 'original') {
      uninstall = host.install({ id: 'ui-lab', trust: 'trusted', mounts: [{
        id: 'ui-lab.view', anchor: 'lab.panel', selector: '#lab-right', op: 'insert', position: 'append',
        render: { kind: 'shadow', html: declaration(next), mountComponent(name, node, provider) {
          if (name !== 'composer') throw Error('Unsupported component');
          const actions = provider as { send(text: string): void; change(text: string): void };
          const control = composer(actions.send, actions.change);
          independent = control.input;
          node.append(control.box);
          return {
            update(state) {
              const { text } = state as { text: string };
              if (control.input.value !== text) control.input.value = text;
            },
            dispose() { independent = undefined; control.box.remove(); },
          };
        } },
      }] });
    }
    record(`切换 · ${scenarios[next][0]}`);
  }
  for (const btn of root.querySelectorAll<HTMLButtonElement>('[data-mode]')) {
    btn.onclick = () => select(btn.dataset.mode as Mode);
  }
  get('restore').onclick = () => select('original');
  get('clear').onclick = () => {
    trace.replaceChildren();
    for (const id of ['host', 'plugin', 'observe']) get(id).textContent = '0';
  };
  const sync = () => {
    if (host.engine.isSafeMode() === parent.isSafeMode()) return;
    host.engine.setSafeMode(parent.isSafeMode());
    show();
    record(parent.isSafeMode() ? '安全模式 · 暂停映射' : '退出安全模式 · 恢复映射');
  };
  const unsubscribe = parent.subscribe(sync);
  sync();
  select('replace');
  return () => { unsubscribe(); host.dispose(); root.replaceChildren(); };
}
