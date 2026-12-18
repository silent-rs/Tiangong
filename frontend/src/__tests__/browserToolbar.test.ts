import { afterEach, expect, it } from 'vitest';

const nodeRequire = eval('require') as NodeRequire;
const { readFileSync } = nodeRequire('fs') as typeof import('fs');
const { resolve } = nodeRequire('path') as typeof import('path');
const toolbarPath = resolve(__dirname, '../../../plugins/tiangong-plugin-browser/sidecar/src/toolbar.html');
const defaults = {
  url: 'about:blank', title: '', message: '', zoom: 1, loading: false,
  back: false, forward: false, follow: true, previewDock: false, theme: '',
};

function mountToolbar() {
  const html = new DOMParser().parseFromString(readFileSync(toolbarPath, 'utf-8'), 'text/html');
  const script = html.querySelector('script')!;
  document.body.replaceChildren(...Array.from(html.body.children).filter((el) => el !== script));
  const messages: unknown[] = [];
  const page = {
    ipc: { postMessage: (wire: string) => messages.push(JSON.parse(wire)) },
    updateToolbar: (_state: typeof defaults) => {},
  };
  let onResize = () => {};
  class TestResizeObserver {
    constructor(callback: () => void) { onResize = callback; }
    observe() {}
  }
  new Function('window', 'document', 'ResizeObserver', script.textContent!)(page, document, TestResizeObserver);
  return {
    messages,
    showHistory: (data: { query: string; offset: number; visits: Array<{ title: string; url: string; timestamp: number }> }) =>
      (page as typeof page & { showHistory(data: unknown): void }).showHistory(data),
    showElements: (items: unknown[]) => (page as typeof page & { showElements(items: unknown[]): void }).showElements(items),
    update: (state: Partial<typeof defaults> & { annotating?: boolean } = {}) => page.updateToolbar({ ...defaults, ...state }),
    button: (action: string) => document.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!,
    address: document.querySelector<HTMLInputElement>('#address')!,
    submit: () => document.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true })),
    resize: (height: number) => {
      document.querySelector('#chrome')!.getBoundingClientRect = () => ({ height }) as DOMRect;
      onResize();
    },
  };
}

afterEach(() => {
  document.body.replaceChildren();
  delete document.documentElement.dataset.theme;
});

it('正式工具栏不显示停靠；源码模拟停靠可使用预览专用入口', () => {
  const bar = mountToolbar();
  expect(bar.messages).toEqual([{ action: 'ready' }]);
  expect(bar.button('toggleDock').hidden).toBe(true);
  bar.update({ previewDock: true, follow: false });
  expect(bar.button('toggleDock').hidden).toBe(false);
  expect(bar.button('toggleDock').textContent).toBe('收回 Tab');
  bar.button('toggleDock').click();
  expect(bar.messages.at(-1)).toEqual({ action: 'toggleDock' });
});

it('同步主题、导航和缩放而不覆盖正在编辑的地址', () => {
  const bar = mountToolbar();
  bar.update({ url: 'https://example.org/', title: '页面', zoom: 0.8, back: true, theme: 'dark' });
  expect(bar.address.value).toBe('https://example.org/');
  expect(bar.address.title).toBe('页面');
  expect(document.documentElement.dataset.theme).toBe('dark');
  expect(bar.button('back').disabled).toBe(false);
  expect(bar.button('forward').disabled).toBe(true);
  expect(bar.button('zoomReset').textContent).toBe('80%');
  bar.address.focus();
  bar.address.value = 'https://example.com/';
  bar.update({ url: 'https://example.org/next', loading: true });
  expect(bar.address.value).toBe('https://example.com/');
  bar.submit();
  expect(bar.messages.at(-1)).toEqual({ action: 'navigate', url: 'https://example.com/' });
});

it('导航开始、重定向和完成都只更新刷新图标，不增减状态行', () => {
  const bar = mountToolbar();
  const status = document.querySelector<HTMLElement>('#status')!;
  bar.resize(43);
  for (const loading of [true, true, false]) {
    bar.update({ loading, message: loading ? '正在加载…' : '' });
    expect(bar.button('reload').getAttribute('aria-busy')).toBe(String(loading));
    expect(status.hidden).toBe(true);
    bar.resize(status.hidden ? 43 : 69);
  }
  expect(bar.messages).toEqual([{ action: 'ready' }, { action: 'resize', height: 43 }]);
});

it('保留错误消息和真正的工具栏高度变化', () => {
  const bar = mountToolbar();
  const status = document.querySelector<HTMLElement>('#status')!;
  bar.resize(43);
  bar.resize(43);
  bar.update({ message: '网址无效' });
  expect(status.hidden).toBe(false);
  bar.resize(68.2);
  bar.update();
  expect(status.hidden).toBe(true);
  bar.resize(43);
  expect(bar.messages).toEqual([
    { action: 'ready' }, { action: 'resize', height: 43 },
    { action: 'resize', height: 69 }, { action: 'resize', height: 43 },
  ]);
});

it('历史搜索、再次访问、单条删除、二次确认清空与返回网页', () => {
  const bar = mountToolbar();
  const click = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!.click();
  click('#history');
  expect(bar.messages.at(-1)).toEqual({ action: 'history', query: '', offset: 0 });
  const query = document.querySelector<HTMLInputElement>('#query')!;
  query.value = 'abc';
  query.dispatchEvent(new Event('input'));
  expect(bar.messages.at(-1)).toEqual({ action: 'history', query: 'abc', offset: 0 });
  const url = 'https://example.org/abc';
  bar.showHistory({query: 'abc', offset: 0, visits: [{ title: '<b>abc</b>', url, timestamp: 1 }]});
  expect(document.querySelector('#rows b')).toBeNull();
  expect(document.querySelector('#rows')!.textContent).toContain('<b>abc</b>');
  click('.visit .open');
  expect(bar.messages.at(-1)).toEqual({ action: 'navigate', url });
  click('.visit button:last-child');
  expect(bar.messages.at(-1)).toMatchObject({ action: 'historyRemove', url });
  click('#clear');
  expect(bar.messages.at(-1)).toMatchObject({ action: 'historyRemove' });
  click('#clear');
  expect(bar.messages.at(-1)).toEqual({ action: 'historyClear' });
  click('#close');
  expect(bar.messages.at(-1)).toEqual({ action: 'historyClose' });
});

it('原生工具栏：新建标签、双击重置、批注与框选结果不会执行页面提供的 HTML', () => {
  const bar = mountToolbar();
  bar.button('newTab').click();
  expect(bar.messages.at(-1)).toEqual({ action: 'newTab' });
  bar.button('zoomReset').click();
  expect(bar.messages.at(-1)).toEqual({ action: 'newTab' });
  bar.button('zoomReset').dispatchEvent(new MouseEvent('dblclick'));
  expect(bar.messages.at(-1)).toEqual({ action: 'zoomReset' });
  bar.update();
  expect(bar.button('annotate').disabled).toBe(true);
  bar.update({ url: 'https://example.org/' });
  bar.button('annotate').click();
  expect(bar.messages.at(-1)).toEqual({ action: 'annotate' });
  bar.update({ url: 'https://example.org/', annotating: true });
  expect(bar.button('extract').hidden).toBe(false);
  bar.button('extract').click();
  expect(bar.messages.at(-1)).toEqual({ action: 'extract' });
  bar.showElements([{ tag: 'a', text: '<img src=x>', selector: '#example' }]);
  expect(document.querySelector('#elements img')).toBeNull();
  expect(document.querySelector('#elements')?.textContent).toContain('#example');
  bar.update({ loading: true, url: 'https://example.org/next' });
  expect(document.querySelector('#elements')?.textContent).toBe('');
  expect(bar.button('extract').hidden).toBe(true);
});

it('历史按 20 条追加，探测的第 21 条不会遗漏或重复；滚动不会并发加载', () => {
  const bar = mountToolbar();
  const visits = Array.from({length: 21}, (_, i) => ({ title: `第${i}条`, url: `https://example.org/${i}`, timestamp: Date.now() }));
  bar.showHistory({ visits, offset: 0, query: '' });
  const rows = document.querySelector<HTMLElement>('#rows')!;
  expect(rows.children).toHaveLength(20);
  expect(rows.textContent).toContain('刚刚');
  rows.dispatchEvent(new Event('scroll'));
  rows.dispatchEvent(new Event('scroll'));
  expect(bar.messages).toEqual([{ action: 'ready' }, { action: 'history', query: '', offset: 20 }]);
  bar.showHistory({ visits: visits.slice(20), offset: 20, query: '' });
  expect(rows.children).toHaveLength(21);
  expect(rows.lastElementChild?.textContent).toContain('第20条');
  expect(document.querySelector<HTMLButtonElement>('#next')!.hidden).toBe(true);
});

it('批注加载期间保持页面外观标记但禁止操作，完成后恢复操作', () => {
  const bar = mountToolbar();
  const button = bar.button('annotate');
  bar.update();
  expect(button.dataset.page).toBe('false');
  expect(button.disabled).toBe(true);
  for (const loading of [false, true, true, false]) {
    bar.update({ url: 'https://example.org/', loading });
    expect(button.dataset.page).toBe('true');
    expect(button.disabled).toBe(loading);
    const before = bar.messages.length;
    button.click();
    expect(bar.messages.length).toBe(before + (loading ? 0 : 1));
  }
  bar.update();
  expect(button.dataset.page).toBe('false');
  expect(button.disabled).toBe(true);
});
