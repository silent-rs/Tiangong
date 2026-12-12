import { afterEach, describe, expect, it, vi } from 'vitest';
import { Stars, bootstrapStars, type StarsHost, type StarPlugin, type ViewIdentity } from '../src';

const hosts = new Set<StarsHost>();
async function attach(...args: Parameters<typeof Stars.attach>) {
  const host = await Stars.attach(...args);
  hosts.add(host);
  return host;
}
function badge(label: string, seen: ViewIdentity[] = []): StarPlugin {
  return { id: 'badge', trust: 'trusted', mounts: [{
    id: 'item', anchor: 'app.tools', op: 'insert', position: 'append',
    render: { kind: 'element', render(ctx) {
      seen.push(ctx.identity!);
      const el = document.createElement('b');
      el.textContent = label;
      return el;
    } },
  }] };
}
const toolbar = '<div class="toolbar"></div>';
const options = { targetAliases: { 'app.tools': '.toolbar' } };
const text = (selector: string) => document.querySelector(selector)?.textContent;

afterEach(() => {
  for (const host of hosts) host.dispose();
  hosts.clear();
  document.body.replaceChildren();
  history.replaceState(null, '', '/');
  vi.useRealTimers();
});

describe('独立 Host', () => {
  it('指定根未就绪时旧 API 也不能扩大到 document', () => {
    document.body.innerHTML = toolbar;
    const legacy = bootstrapStars({ ...options, targetRoot: () => null });
    try {
      legacy.engine.use(badge('no'));
      expect(text('.toolbar')).toBe('');
    } finally { legacy.dispose(); }
  });

  it('A/B 及迟到的子 Host C 使用同名插件；多目标单独回收、重挂有新身份', async () => {
    document.body.innerHTML = `<main>${toolbar}<section>${toolbar}</section></main><aside>${toolbar}</aside>`;
    const a = await attach('main', options), b = await attach('aside', options);
    const seen: ViewIdentity[] = [];
    a.install(badge('A', seen));
    b.install(badge('B'));
    expect(text('main')).toBe('AA');
    expect(seen[0].targetId).not.toBe(seen[1].targetId);
    const c = await attach('section', options);
    c.install(badge('C'));
    expect(text('main')).toBe('AC');
    expect(text('aside')).toBe('B');
    a.engine.setSafeMode(true);
    expect(text('main')).toBe('C');
    a.engine.setSafeMode(false);
    expect(seen.at(-1)!.instanceId).not.toBe(seen[0].instanceId);
    expect(seen.at(-1)!.targetId).toBe(seen[0].targetId);
    c.dispose();
    expect(text('main')).toBe('AA');
    a.dispose();
    expect(text('main')).toBe('');
    expect(text('aside')).toBe('B');
  });

  it('显式锚点按最近宿主归属，嵌套目标不受祖先替换影响', async () => {
    const anchor = '<star-anchor name="app.tools"></star-anchor>';
    document.body.innerHTML = `<main>${anchor}<article><section>${anchor}</section></article></main>`;
    const a = await attach('main'), c = await attach('section');
    a.install(badge('A'));
    c.install(badge('C'));
    const buttons = () => [...document.querySelectorAll('star-anchor')].map(el => el.shadowRoot!.querySelector('b')?.textContent);
    expect(buttons()).toEqual(['A', 'C']);
    a.engine.mount({ id: 'r', ownerId: 'replace', op: 'replace', anchor: 'app.body', selector: 'article', render: { kind: 'iframe', html: 'test' } });
    expect(document.querySelector('[data-star-replaced]')).toBeNull();
    a.dispose();
    expect(buttons()).toEqual([undefined, 'C']);
  });

  it('等根、重复附着复用，配置冲突拒绝；销毁保留输入与焦点', async () => {
    document.body.innerHTML = toolbar;
    const pending = attach('#late', options);
    document.body.insertAdjacentHTML('beforeend', `<main id="late"><input>${toolbar}</main>`);
    const a = await pending;
    expect(await attach('#late', options)).toBe(a);
    await expect(attach('#late', { name: 'other' })).rejects.toThrow(/host-conflict/);
    const input = document.querySelector('input')!;
    input.value = 'unchanged'; input.focus();
    a.install(badge('A'));
    expect(text('body > .toolbar')).toBe('');
    a.dispose(); a.dispose();
    expect(document.activeElement).toBe(input);
    expect(input.value).toBe('unchanged');
    await expect(attach('#missing', { timeoutMs: 5 })).rejects.toThrow(/root-timeout/);
    await expect(attach('.toolbar')).rejects.toThrow(/ambiguous/);
  });
});

describe('容器与生命周期', () => {
  it('容器自动附着，移动不销毁，移除后释放', async () => {
    const { defineStarsHost } = await import('../src');
    defineStarsHost();
    const el = document.createElement('stars-host');
    el.innerHTML = '<star-anchor name="app.tools"></star-anchor>';
    document.body.append(el);
    await Promise.resolve();
    const host = el.host!;
    host.install(badge('ok'));
    expect(el.querySelector('star-anchor')!.engine).toBe(host.engine);
    document.body.append(el);
    await Promise.resolve();
    expect(el.host).toBe(host);
    el.remove();
    await Promise.resolve();
    expect(host.disposed).toBe(true);
  });

  it('路由离开/返回和根替换，旧节点及监听全部释放', async () => {
    document.body.innerHTML = `<main>${toolbar}</main>${toolbar}`;
    const stop = vi.fn();
    const host = await attach('main', { ...options, rediscover: true, subscribeRoute: () => stop });
    host.install(badge('hello'), { route: '/orders/:id' });
    expect(text('main')).toBe('');
    for (let i = 0; i < 50; i++) {
      history.pushState(null, '', `/orders/${i}`);
      host.refresh();
      expect(text('main')).toBe('hello');
      history.pushState(null, '', '/');
      window.dispatchEvent(new PopStateEvent('popstate'));
      expect(text('main')).toBe('');
    }
    history.pushState(null, '', '/orders/new'); host.refresh();
    const old = host.root!;
    old.remove();
    await Promise.resolve();
    expect(old.textContent).toBe('');
    expect(text('body > .toolbar')).toBe('');
    document.body.insertAdjacentHTML('beforeend', `<main>${toolbar}</main>`);
    await vi.waitFor(() => expect(text('main')).toBe('hello'));
    host.dispose(); host.dispose();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll('star-mount-proxy, [data-stars-root]')).toHaveLength(0);
  });

  it('不同根的令牌、样式、浮层独立回收，按实例关闭', async () => {
    document.body.innerHTML = `<main>${toolbar}${toolbar}</main><aside>${toolbar}</aside>`;
    const host = await attach('main', options);
    const other = await attach('aside', options);
    for (const h of [host, other]) {
      h.engine.mount({ ownerId: 'color', id: 'tokens', op: 'style', anchor: 'app.root', cssTokens: { common: { primary: 'red' } } });
      h.engine.mount({ ownerId: 'color', id: 'local', op: 'style', anchor: 'app.tools', css: '[data-star-anchor="app.tools"] { color: red; }' });
    }
    expect(document.querySelectorAll('[data-star-tokens]')).toHaveLength(2);
    expect(document.querySelector('[data-star-style]')?.textContent).toContain('@scope');
    host.install({ id: 'panel', trust: 'trusted', mounts: [{ anchor: 'app.tools', op: 'insert', position: 'append', render: {
      kind: 'element', render({bridge}) {
        void bridge.call('ui.present', { html: 'popover' });
        return document.createElement('button');
      },
    } }] });
    await vi.waitFor(() => expect(document.querySelectorAll('[data-star-popover]')).toHaveLength(2));
    document.querySelector('aside')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelectorAll('[data-star-popover]')).toHaveLength(2);
    document.querySelector('main .toolbar')!.remove();
    host.refresh();
    expect(document.querySelectorAll('[data-star-popover]')).toHaveLength(1);
    host.dispose();
    expect(document.querySelectorAll('[data-star-tokens]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-star-popover-layer]')).toHaveLength(0);
  });
});

it('动态插入按 order 排序，嵌套显式锚点不会触发父视图重复创建', async () => {
  document.body.innerHTML = `<main>${toolbar}</main>`;
  const host = await attach('main', options);
  const create = vi.fn(() => {
    const el = document.createElement('star-anchor');
    el.anchorName = 'child.tools';
    return el;
  });
  host.install({ id: 'layout', trust: 'trusted', mounts: [{ id: 'late', anchor: 'app.tools', order: 5,
    op: 'insert', position: 'append', render: { kind: 'element', render: create } }] });
  host.install(badge('first'));
  host.refresh();
  expect(create).toHaveBeenCalledTimes(1);
  expect([...document.querySelectorAll('star-mount-proxy')].map(el => el.getAttribute('data-star-mount-id'))).toEqual(['item', 'late']);
  host.dispose();
  expect(document.querySelector('star-anchor')).toBeNull();
});
