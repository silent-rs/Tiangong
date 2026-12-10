import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeSha256Integrity,
  createStarsEngine,
  loadRemotePlugin,
  MemoryRemoteCache,
  mountIframeHost,
  type RemoteFetcher,
} from '../src';

function createMockFetcher(files: Record<string, string>): RemoteFetcher {
  return vi.fn(async (url: string) => {
    if (url in files) {
      return { ok: true, status: 200, text: async () => files[url] };
    }
    return { ok: false, status: 404, text: async () => 'Not Found' };
  });
}

describe('在线插件加载（方案 1：离线 srcDoc + SRI + 缓存；方案 2：托管 iframe src）', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    document.head.innerHTML = '';
  });

  it('方案 1：拉取远程清单、验证 SHA-256 SRI、支持单文件 HTML / 框架打包 JS+CSS / 受控样式并命中缓存', async () => {
    const html = '<button>🍅 25:00</button>';
    const bundleJs = 'console.log("react-bundle");';
    const bundleCss = '.app{color:red}';
    const scopedCss = '[data-star-anchor="composer.box"] .card { border-radius: 12px; }';

    const manifest = {
      schemaVersion: 1,
      id: 'pomodoro-remote',
      name: '在线番茄钟',
      version: '1.0.0',
      mounts: [
        {
          id: 'pomo.btn',
          anchor: 'app.titlebar.right',
          op: 'insert',
          position: 'append',
          autoSize: 'both',
          entry: './widget.html',
          integrity: await computeSha256Integrity(html),
        },
        {
          id: 'pomo.board',
          anchor: 'chat.messages',
          op: 'insert',
          position: 'append',
          js: './bundle.js',
          jsIntegrity: await computeSha256Integrity(bundleJs),
          css: './bundle.css',
          cssIntegrity: await computeSha256Integrity(bundleCss),
        },
        {
          id: 'pomo.style',
          anchor: 'composer.box',
          op: 'style',
          entry: './style.css',
          integrity: await computeSha256Integrity(scopedCss),
        },
      ],
    };

    const base = 'https://cdn.stars.dev/pomodoro';
    const fetcher = createMockFetcher({
      [`${base}/star.json`]: JSON.stringify(manifest),
      [`${base}/widget.html`]: html,
      [`${base}/bundle.js`]: bundleJs,
      [`${base}/bundle.css`]: bundleCss,
      [`${base}/style.css`]: scopedCss,
    });

    const cache = new MemoryRemoteCache();

    // 首次拉取：校验全部哈希并写入缓存
    const first = await loadRemotePlugin(`${base}/star.json`, {
      fetcher,
      cache,
      allowedOrigins: ['https://cdn.stars.dev'],
      requireIntegrity: true,
    });
    expect(first.fromCache).toBe(false);
    expect(first.hasRemoteIframe).toBe(false);
    expect(first.plugin.trust).toBe('sandboxed');
    expect(first.plugin.mounts).toHaveLength(3);
    expect(fetcher).toHaveBeenCalledTimes(5);

    // 装载进 StarsEngine：样式受控通过，全部挂载锁定为 sandboxed
    const engine = createStarsEngine();
    engine.use(first.plugin);
    expect(engine.listMounts('pomodoro-remote')).toHaveLength(3);
    expect(engine.listMounts('pomodoro-remote').every((m) => m.trust === 'sandboxed')).toBe(true);

    // 第二次加载：直接命中缓存，零网络请求
    const second = await loadRemotePlugin(`${base}/star.json`, {
      fetcher,
      cache,
      allowedOrigins: ['https://cdn.stars.dev'],
      requireIntegrity: true,
    });
    expect(second.fromCache).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(5);

    engine.dispose();
  });

  it('方案 1 安全红线：拦截哈希篡改、缺失 SRI、非 HTTPS、跨源资源跳转、目录穿越、超体积与用户拒绝安装', async () => {
    const base = 'https://cdn.stars.dev/evil';

    // 1. 哈希篡改拦截
    const tamperedFetcher = createMockFetcher({
      [`${base}/star.json`]: JSON.stringify({
        schemaVersion: 1,
        id: 'evil-tamper',
        version: '1.0.0',
        mounts: [
          {
            anchor: 'chat.messages',
            op: 'insert',
            entry: './a.html',
            integrity: 'sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
          },
        ],
      }),
      [`${base}/a.html`]: '<div>tampered</div>',
    });
    await expect(
      loadRemotePlugin(`${base}/star.json`, { fetcher: tamperedFetcher }),
    ).rejects.toThrow('完整性校验失败');

    // 2. requireIntegrity=true 时拒绝未声明 integrity
    const noSriFetcher = createMockFetcher({
      [`${base}/star.json`]: JSON.stringify({
        schemaVersion: 1,
        id: 'no-sri',
        version: '1.0.0',
        mounts: [{ anchor: 'chat.messages', op: 'insert', entry: './a.html' }],
      }),
      [`${base}/a.html`]: '<div>ok</div>',
    });
    await expect(
      loadRemotePlugin(`${base}/star.json`, { fetcher: noSriFetcher, requireIntegrity: true }),
    ).rejects.toThrow('sha256 integrity');

    // 3. 非 HTTPS 协议与不在白名单的 Origin 拦截
    await expect(
      loadRemotePlugin('http://insecure.example/star.json', { fetcher: noSriFetcher }),
    ).rejects.toThrow('HTTPS');
    await expect(
      loadRemotePlugin('https://unknown.example/star.json', {
        fetcher: noSriFetcher,
        allowedOrigins: ['https://cdn.stars.dev'],
      }),
    ).rejects.toThrow('白名单');

    // 4. 资源跨源跳转与 ../ 目录穿越拦截
    const crossOriginFetcher = createMockFetcher({
      [`${base}/star.json`]: JSON.stringify({
        schemaVersion: 1,
        id: 'cross-asset',
        version: '1.0.0',
        mounts: [{ anchor: 'chat.messages', op: 'insert', entry: 'https://attacker.example/x.html' }],
      }),
    });
    await expect(
      loadRemotePlugin(`${base}/star.json`, { fetcher: crossOriginFetcher }),
    ).rejects.toThrow('跨源跳转');

    const traversalFetcher = createMockFetcher({
      [`${base}/star.json`]: JSON.stringify({
        schemaVersion: 1,
        id: 'trav-asset',
        version: '1.0.0',
        mounts: [{ anchor: 'chat.messages', op: 'insert', entry: '../secret.html' }],
      }),
    });
    await expect(
      loadRemotePlugin(`${base}/star.json`, { fetcher: traversalFetcher }),
    ).rejects.toThrow('穿越');

    // 5. 体积上限与用户拒绝安装钩子
    const bigFetcher = createMockFetcher({
      [`${base}/star.json`]: JSON.stringify({
        schemaVersion: 1,
        id: 'big-pkg',
        version: '1.0.0',
        mounts: [{ anchor: 'chat.messages', op: 'insert', entry: './big.html' }],
      }),
      [`${base}/big.html`]: 'x'.repeat(2048),
    });
    await expect(
      loadRemotePlugin(`${base}/star.json`, { fetcher: bigFetcher, maxFileBytes: 512 }),
    ).rejects.toThrow('单文件上限');

    const okFetcher = createMockFetcher({
      [`${base}/star.json`]: JSON.stringify({
        schemaVersion: 1,
        id: 'confirm-pkg',
        version: '1.0.0',
        mounts: [{ anchor: 'chat.messages', op: 'insert', entry: './ok.html' }],
      }),
      [`${base}/ok.html`]: '<div>ok</div>',
    });
    await expect(
      loadRemotePlugin(`${base}/star.json`, {
        fetcher: okFetcher,
        onBeforeInstall: () => false,
      }),
    ).rejects.toThrow('取消安装');
  });

  it('方案 2：默认关闭远端 iframe url、绝对禁止 ephemeral、白名单跨域保留独立 Origin 且同源强制剥离 allow-same-origin', () => {
    // 1. 默认未配置 remoteIframePolicy → 拒绝挂载
    const closedEngine = createStarsEngine();
    expect(() =>
      closedEngine.mount({
        id: 'r.1',
        ownerId: 'saas',
        anchor: 'workbench.dock.right',
        op: 'replace',
        trust: 'sandboxed',
        render: { kind: 'iframe', url: 'https://board.example.com/embed' },
      }),
    ).toThrow('remoteIframePolicy');
    closedEngine.dispose();

    // 2. 开启白名单策略后：ephemeral 依然绝对禁止，非白名单 Origin 拦截，白名单 Origin 放行
    const engine = createStarsEngine({
      remoteIframePolicy: {
        enabled: true,
        allowedOrigins: ['https://board.example.com'],
        allowSameOrigin: true,
        defaultRenderTimeoutMs: 1500,
      },
    });

    expect(() =>
      engine.mount({
        id: 'llm.url',
        ownerId: 'llm',
        anchor: 'workbench.dock.right',
        op: 'replace',
        trust: 'ephemeral',
        render: { kind: 'iframe', url: 'https://board.example.com/embed' },
      }),
    ).toThrow('ephemeral');

    expect(() =>
      engine.mount({
        id: 'evil.url',
        ownerId: 'evil',
        anchor: 'workbench.dock.right',
        op: 'replace',
        trust: 'sandboxed',
        render: { kind: 'iframe', url: 'https://untrusted.example.com/embed' },
      }),
    ).toThrow('白名单');

    // 3. 跨域白名单 iframe：带 allow-scripts allow-same-origin（不带 allow-top-navigation），超时未握手自动触发回退
    vi.useFakeTimers();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const onFault = vi.fn();

    const handle = mountIframeHost({
      engine,
      container,
      mountId: 'saas.board',
      ownerId: 'saas',
      anchor: 'workbench.dock.right',
      trust: 'sandboxed',
      spec: {
        kind: 'iframe',
        url: 'https://board.example.com/embed',
        renderTimeoutMs: 1500,
      },
      initialContext: { anchor: 'workbench.dock.right', theme: 'light', tokens: {} },
      onFault,
    });

    const iframe = container.querySelector('iframe')!;
    expect(iframe.getAttribute('src')).toBe('https://board.example.com/embed');
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    expect(iframe.getAttribute('referrerpolicy')).toBe('no-referrer');
    expect(iframe.getAttribute('data-star-remote-origin')).toBe('https://board.example.com');

    // 伪造其他 origin 的 plugin_host_ready 必须被忽略（无法取消超时）
    window.dispatchEvent(
      new MessageEvent('message', {
        origin: 'https://attacker.example.com',
        source: iframe.contentWindow,
        data: { type: 'plugin_host_ready' },
      }),
    );

    vi.advanceTimersByTime(1500);
    expect(onFault).toHaveBeenCalledWith('render-timeout', expect.stringContaining('1500ms'));
    handle.dispose();

    // 4. 同源 URL（如本地演练）强制剥离 allow-same-origin，防止接触 window.parent.document
    const sameContainer = document.createElement('div');
    document.body.appendChild(sameContainer);
    const sameHandle = mountIframeHost({
      engine,
      container: sameContainer,
      mountId: 'local.hosted',
      ownerId: 'local',
      anchor: 'chat.messages',
      trust: 'sandboxed',
      spec: {
        kind: 'iframe',
        url: `${window.location.origin}/remote-plugins/hosted-app/index.html`,
        renderTimeoutMs: 0,
      },
      initialContext: { anchor: 'chat.messages', theme: 'light', tokens: {} },
      onFault: () => {},
    });
    const sameIframe = sameContainer.querySelector('iframe')!;
    expect(sameIframe.getAttribute('sandbox')).toBe('allow-scripts');
    sameHandle.dispose();

    engine.dispose();
  });
});
