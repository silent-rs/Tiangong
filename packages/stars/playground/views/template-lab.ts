import { Stars } from '@stars';

const host = await Stars.attach('#page');
// This plugin is mounted before either copy. Its button stays with the original.
const existing = `<button type="button" id="extra">已有插件 · 0 次</button>
<star-event target="self:#extra" type="click" op="replace" handler="count"></star-event>
<script>
  let count = 0;
  starsUI.handlers({ count: () => starsUI.query('self:#extra').textContent = '已有插件 · ' + (++count) + ' 次' });
</script>`;
host.install({ id: 'existing', trust: 'trusted', mounts: [{
  id: 'existing.action', anchor: 'demo.action', selector: '#compose .lab-actions', op: 'insert', position: 'prepend',
  render: { kind: 'shadow', html: existing },
}] });

function declaration(label: string) {
  return `<slot name="reply" ref="#compose">等待原表单</slot>
<star-bind target="reply:label" field="label" property="text"></star-bind>
<star-bind target="reply:#draft" field="draft"></star-bind>
<star-bind target="reply:#draft" field="hint" property="placeholder"></star-bind>
<star-bind target="reply:#send" field="button" property="text"></star-bind>
<template target="reply:#hint" op="replace"><button type="button" class="phrase">快捷短语</button></template>
<star-event target="reply:.phrase" type="click" op="replace" handler="phrase"></star-event>
<star-event target="reply:#send" type="click" op="replace" handler="send"></star-event>
<star-event target="reply:#draft" type="keydown" key="Enter" op="replace" handler="send"></star-event>
<output style="display:block;margin-top:12px;font-size:14px;overflow-wrap:anywhere" aria-live="polite">发送 0 次</output>
<script>
  let count = 0;
  starsUI.update('reply', { label: '插件 ${label}', hint: '独立草稿', button: '发送 ${label} ↗' });
  starsUI.handlers({
    phrase: () => starsUI.update('reply', { draft: '插件 ${label} 的消息。' }),
    send() {
      const text = starsUI.read('reply').draft.trim();
      if (text) starsUI.query('self:output').textContent = '发送 ' + (++count) + ' 次 · ' + text;
    }
  });
</script>`;
}
function install(id: string, label: string) {
  return host.install({ id, trust: 'trusted', mounts: [{
    id: `${id}.view`, anchor: `demo.${id}`, selector: `#${id}`, op: 'insert', position: 'append',
    render: { kind: 'shadow', html: declaration(label) },
  }] });
}
const toggle = document.querySelector<HTMLButtonElement>('#toggle')!;
const safe = document.querySelector<HTMLButtonElement>('#safe')!;
const status = document.querySelector<HTMLElement>('#status')!;
document.querySelector('#markup')!.textContent = `<!-- 已有插件 -->\n${existing}\n\n<!-- 副本 A（B 仅文案不同） -->\n${declaration('A')}`;
let stop: (() => void) | undefined = install('preview', 'A');
install('second', 'B');
function sync() {
  const paused = host.engine.isSafeMode();
  safe.textContent = paused ? '退出安全模式' : '进入安全模式';
  toggle.disabled = paused;
  toggle.textContent = stop ? '卸载 A' : '重新安装 A';
  status.textContent = paused ? '安全模式 · 仅宿主' : stop ? '已有插件 + A + B' : '已有插件 + B';
}
toggle.onclick = () => {
  if (stop) { stop(); stop = undefined; }
  else stop = install('preview', 'A');
  sync();
};
safe.onclick = () => { host.engine.setSafeMode(!host.engine.isSafeMode()); sync(); };
sync();
