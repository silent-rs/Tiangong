import html from '../examples/clock/index.html?raw';
import manifest from '../examples/clock/star.json?raw';
import profile from '../examples/site.json?raw';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Stars, parseProfile, type SiteProfile, type StarPlugin, type StarsHost } from '../src';

const files = new Map<string, string>([
  ['/examples/site.json', profile], ['/examples/clock/star.json', manifest], ['/examples/clock/index.html', html],
]);
const fetcher = vi.fn(async (url: string) => {
  const text = files.get(new URL(url).pathname);
  return { ok: text !== undefined, status: text ? 200 : 404, text: async () => text ?? '' };
});
const builtIn: StarPlugin = {
  id: 'note', trust: 'trusted',
  mounts: [{ id: 'note.main', anchor: 'other.anchor', op: 'insert', position: 'append',
    render: { kind: 'element', render: () => document.createElement('mark') } }],
};
const site: SiteProfile = {
  schemaVersion: 1, id: 'demo', version: '1',
  targets: { 'app.tools': { selector: 'header', match: 'one' } },
  plugins: [{ id: 'note', overrides: { 'note.main': { anchor: 'app.tools' } } }],
};
let host: StarsHost | undefined;
beforeEach(() => {
  document.body.innerHTML = '<main id="app"><header></header></main>';
  fetcher.mockClear();
});
afterEach(() => {
  host?.dispose(); host = undefined;
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it('Profile、真实清单与入口分级解析相对 URL，重复接入共享启动结果', async () => {
  const options = { profile: '/examples/site.json', remote: { fetcher, requireIntegrity: true } };
  const [a, b] = await Promise.all([Stars.attach('#app', options), Stars.attach('#app', options)]);
  host = a;
  expect(a).toBe(b);
  expect(a.inspect().profile).toBe('orders-site');
  expect(fetcher.mock.calls.filter(([url]) => url.endsWith('site.json'))).toHaveLength(1);
  expect(document.querySelectorAll('header iframe')).toHaveLength(1);
  const old = document.querySelector('iframe');
  const broken = JSON.parse(profile);
  broken.plugins[0].source = '/examples/clock/star.json';
  broken.plugins[0].integrity = 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';
  await expect(a.updateProfile(broken)).rejects.toThrow(/完整性/);
  expect(document.querySelector('iframe')).toBe(old);
  await expect(a.updateProfile({ ...site, host: { root: 'body' } })).rejects.toThrow();
  expect(a.inspect().profile).toBe('orders-site');
  a.disable('clock'); expect(document.querySelector('iframe')).toBeNull();
  a.enable('clock'); expect(document.querySelectorAll('iframe')).toHaveLength(1);
  a.uninstall('clock'); expect(a.inspect().installed).toEqual([]);
});

it('无效输入不创建 Host；不向不受信任的来源请求清单', async () => {
  for (const invalid of [
    { ...site, schemaVersion: 2 }, { ...site, unknown: true },
    { ...site, targets: { 'app.slot': { selector: '[' } } },
    { ...site, plugins: [{ id: 'x', route: 'missing' }] },
    { ...site, plugins: [{ id: 'x' }, { id: 'x' }] },
    { ...site, plugins: [{ id: 'x', trust: 'trusted' }] },
  ]) expect(() => parseProfile(invalid)).toThrow();
  await expect(Stars.attach('#app', { profile: 'https://invalid.example/profile', remote: { fetcher } })).rejects.toThrow('blocked-origin');
  expect(fetcher).not.toHaveBeenCalled();
  expect(document.querySelector('[data-stars-root]')).toBeNull();
});

it('内置插件覆盖与 one 模式，候选 setup 抛错时恢复已安装计划', async () => {
  const fail: StarPlugin = { id: 'bad', setup: () => { throw new Error('test setup'); } };
  host = await Stars.attach('#app', { profile: site, builtins: [builtIn, fail] });
  expect(document.querySelectorAll('mark')).toHaveLength(1);
  await expect(host.updateProfile({ ...site, plugins: [{ id: 'bad' }] })).rejects.toThrow('test setup');
  expect(host.inspect().installed).toEqual(['note']);
  expect(document.querySelectorAll('mark')).toHaveLength(1);
  host.root!.append(document.createElement('header'));
  host.refresh();
  expect(document.querySelectorAll('mark')).toHaveLength(0);
  await host.updateProfile({ ...site, targets: { 'app.tools': { selector: 'header', match: 'all' } } });
  expect(document.querySelectorAll('mark')).toHaveLength(2);
  expect(builtIn.mounts![0].anchor).toBe('other.anchor');
});

it('独立自举创建默认槽和恢复入口；故障与停用后原页面可用', async () => {
  const page: StarPlugin = { id: 'page', trust: 'trusted', mounts: [{ id: 'page.root', anchor: 'app.root', op: 'replace',
    render: { kind: 'element', render: () => document.createElement('article') } }] };
  host = await Stars.attach('#app', { builtins: [page], profile: { ...site, host: { mode: 'standalone' }, plugins: [{ id: 'page' }] } });
  const anchor = document.querySelector('star-anchor')!;
  expect(anchor.shadowRoot!.querySelector('article')).not.toBeNull();
  host.disable('page');
  expect(anchor.shadowRoot!.querySelector('.star-slot-default')!.hasAttribute('hidden')).toBe(false);
  host.dispose();
  expect(document.querySelector('star-anchor')).toBeNull();
  expect(document.querySelector('header')).not.toBeNull();
});

it('新的配置覆盖迟到的异步加载；断开根后不复活', async () => {
  let resolve!: (value: string) => void;
  const late = new Promise<string>(done => { resolve = done; });
  const remote = { fetcher: async () => ({ ok: true, status: 200, text: () => late }) };
  host = await Stars.attach('#app', { remote, builtins: [builtIn] });
  const pending = host.updateProfile('/late.json');
  await host.updateProfile(site);
  resolve(JSON.stringify({ ...site, id: 'stale' }));
  await expect(pending).rejects.toThrow('profile-aborted');
  expect(host.inspect().profile).toBe('demo');
  host.root!.remove();
  await Promise.resolve();
  expect(host.disposed).toBe(true);
});

it('收窄的根仍保留原入口的唯一所有权，销毁后入口可复用', async () => {
  const scoped = { ...site, host: { root: 'header' } };
  const options = { profile: scoped, builtins: [builtIn] };
  host = await Stars.attach('#app', options);
  expect(host.root).toBe(document.querySelector('header'));
  expect(await Stars.attach('#app', options)).toBe(host);
  await expect(Stars.attach('#app')).rejects.toThrow('host-conflict');
  host.dispose();
  host = await Stars.attach('#app');
  expect(host.root).toBe(document.querySelector('main'));
});

it('配置激活失败保留用户对旧插件的禁用状态', async () => {
  const fail: StarPlugin = { id: 'bad', setup: () => { throw new Error('test setup'); } };
  host = await Stars.attach('#app', { builtins: [builtIn, fail], profile: site });
  host.disable('note');
  await expect(host.updateProfile({ ...site, plugins: [{ id: 'bad' }] })).rejects.toThrow('test setup');
  expect(host.inspect().installed).toEqual(['note']);
  expect(document.querySelector('mark')).toBeNull();
  host.enable('note');
  expect(document.querySelector('mark')).not.toBeNull();
});
