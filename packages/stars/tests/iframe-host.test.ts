import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildSandboxedSrcDoc,
  createStarsEngine,
  DEFAULT_STRICT_CSP,
  mountIframeHost,
} from '../src';

describe('CSP 注入与加固 IframeHost', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.body.innerHTML = '';
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('buildSandboxedSrcDoc 在完整 HTML 与片段 HTML 中均将断网 CSP 与探针注入首位', () => {
    const full = buildSandboxedSrcDoc({
      html: '<!doctype html><html><head><title>A</title></head><body><h1>Hi</h1></body></html>',
      autoSize: 'both',
    });
    expect(full).toContain('http-equiv="Content-Security-Policy"');
    expect(full).toContain("connect-src 'none'");
    expect(full).toContain('data-stars-probe');
    expect(full.indexOf('Content-Security-Policy')).toBeLessThan(full.indexOf('<title>A</title>'));

    const fragment = buildSandboxedSrcDoc({
      html: '<button>Click</button>',
      autoSize: 'height',
    });
    expect(fragment).toContain('<!doctype html>');
    expect(fragment).toContain(DEFAULT_STRICT_CSP.replace(/'/g, "'"));
    expect(fragment).toContain('<button>Click</button>');
  });

  it('ephemeral / sandboxed 忽略自定义 csp 并锁定默认断网 CSP，超时未就绪自动触发回退故障', () => {
    const engine = createStarsEngine();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const onFault = vi.fn();

    const handle = mountIframeHost({
      engine,
      container,
      mountId: 'llm.ui.1',
      ownerId: 'llm',
      anchor: 'workbench.dock.right',
      trust: 'ephemeral',
      spec: {
        kind: 'iframe',
        html: '<div>slow</div>',
        csp: "default-src * 'unsafe-inline'", // 试图放宽 CSP，必须被忽略
        renderTimeoutMs: 1200,
      },
      initialContext: {
        anchor: 'workbench.dock.right',
        theme: 'light',
        tokens: {},
      },
      onFault,
    });

    const iframe = container.querySelector('iframe')!;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts');
    expect(iframe.srcdoc).toContain("connect-src 'none'");
    expect(iframe.srcdoc).not.toContain('default-src *');

    // 超时触发 render-timeout 回退
    vi.advanceTimersByTime(1200);
    expect(onFault).toHaveBeenCalledWith('render-timeout', expect.stringContaining('1200ms'));

    handle.dispose();
    expect(container.querySelector('iframe')).toBeNull();
  });

  it('通过 MessagePort 接收探针错误、空渲染与自适应尺寸，并在卸载时自动退订事件', async () => {
    vi.useRealTimers();
    const stopEvent = vi.fn();
    const adapterCall = vi.fn(async (_ctx, method: string) => JSON.stringify({ ok: true, method }));
    const adapterSub = vi.fn(() => stopEvent);

    const engine = createStarsEngine({
      bridge: {
        call: adapterCall,
        subscribe: adapterSub,
      },
    });

    // 拦截 MessageChannel 以便测试直接模拟 iframe 侧 port2 发消息
    let capturedPort2: MessagePort | null = null;
    const OrigMessageChannel = globalThis.MessageChannel;
    class TestMessageChannel {
      port1: MessagePort;
      port2: MessagePort;
      constructor() {
        const ch = new OrigMessageChannel();
        this.port1 = ch.port1;
        this.port2 = ch.port2;
        capturedPort2 = ch.port2;
      }
    }
    vi.stubGlobal('MessageChannel', TestMessageChannel);

    try {
      const container = document.createElement('div');
      document.body.appendChild(container);
      const onFault = vi.fn();

      const handle = mountIframeHost({
        engine,
        container,
        mountId: 'llm.widget',
        ownerId: 'llm',
        anchor: 'composer.toolbar',
        trust: 'ephemeral',
        spec: {
          kind: 'iframe',
          html: '<button>OK</button>',
          autoSize: 'both',
          minWidth: 50,
          maxWidth: 300,
          minHeight: 20,
          maxHeight: 100,
          renderTimeoutMs: 5000,
        },
        initialContext: { anchor: 'composer.toolbar', theme: 'light', tokens: {} },
        onFault,
      });

      expect(capturedPort2).not.toBeNull();
      const port2 = capturedPort2!;
      const replies: Array<Record<string, unknown>> = [];
      port2.onmessage = (ev) => replies.push(ev.data as Record<string, unknown>);
      port2.start();

      // 1. 自适应尺寸上报并被 clamp
      port2.postMessage({ type: 'star_resize', width: 999, height: 44 });
      await new Promise((r) => setTimeout(r, 20));
      const iframe = container.querySelector('iframe')!;
      expect(iframe.style.width).toBe('300px');
      expect(iframe.style.height).toBe('44px');

      // 2. ephemeral 合法调用放行、高危调用拦截
      port2.postMessage({
        type: 'plugin_call',
        id: 'c1',
        method: 'session.input.attachContext',
        payload: '{"id":"a"}',
      });
      port2.postMessage({
        type: 'plugin_call',
        id: 'c2',
        method: 'sidecar.exec',
        payload: '{}',
      });
      await new Promise((r) => setTimeout(r, 30));
      const r1 = replies.find((r) => r.id === 'c1');
      const r2 = replies.find((r) => r.id === 'c2');
      expect(r1?.result).toContain('session.input.attachContext');
      expect(String(r2?.error)).toContain('权限拒绝');

      // 3. 探针上报运行时错误触发回退回调
      port2.postMessage({ type: 'star_probe_error', message: 'ReferenceError: x is not defined' });
      await new Promise((r) => setTimeout(r, 20));
      expect(onFault).toHaveBeenCalledWith('runtime-error', 'ReferenceError: x is not defined');

      // 4. 卸载时自动退订（验证 sandboxed 订阅回收）
      handle.dispose();
      port2.close();

      // 另建一个 sandboxed 实例验证卸载自动退订
      let subPort2: MessagePort | null = null;
      const handle2 = mountIframeHost({
        engine,
        container,
        mountId: 'p.sub',
        ownerId: 'p',
        anchor: 'app.titlebar',
        trust: 'sandboxed',
        spec: { kind: 'iframe', html: '<div>sub</div>' },
        initialContext: { anchor: 'app.titlebar', theme: 'light', tokens: {} },
        onFault: () => {},
      });
      subPort2 = capturedPort2!;
      subPort2.start();
      subPort2.postMessage({ type: 'plugin_subscribe', event: 'custom.ping' });
      await new Promise((r) => setTimeout(r, 30));
      expect(adapterSub).toHaveBeenCalledTimes(1);

      handle2.dispose();
      expect(stopEvent).toHaveBeenCalledTimes(1);
      subPort2.close();
    } finally {
      vi.stubGlobal('MessageChannel', OrigMessageChannel);
    }
  });

  it('在 iframe load / plugin_host_ready 就绪前调用 updateContext 不会提前耗尽 port2', () => {
    const engine = createStarsEngine();
    const container = document.createElement('div');
    document.body.appendChild(container);
    const posted: Array<{ msg: unknown; ports?: readonly unknown[] }> = [];

    const handle = mountIframeHost({
      engine,
      container,
      mountId: 'ephemeral.race',
      ownerId: 'llm',
      anchor: 'workbench.main',
      trust: 'ephemeral',
      spec: { kind: 'iframe', html: '<p>ok</p>', renderTimeoutMs: 0 },
      initialContext: { anchor: 'workbench.main', theme: 'light', tokens: {} },
      onFault: () => {},
    });

    const iframe = container.querySelector('iframe')!;
    const targetWin = iframe.contentWindow!;
    targetWin.postMessage = ((msg: unknown, _origin?: unknown, transfer?: unknown[]) => {
      posted.push({ msg, ports: transfer });
    }) as typeof targetWin.postMessage;

    // 1. 挂载当帧立即 updateContext（模拟 DomTargetManager / 主题同步竞态）：绝不能在未就绪前转移 port2
    handle.updateContext({ anchor: 'workbench.main', theme: 'dark', tokens: {} });
    expect(posted).toHaveLength(0);

    // 2. 文档解析完成发 plugin_host_ready（或触发 load）后才携带 port2 一次性下发
    window.dispatchEvent(
      new MessageEvent('message', { source: targetWin, data: { type: 'plugin_host_ready' } }),
    );
    expect(posted).toHaveLength(1);
    expect(posted[0].ports).toHaveLength(1);
    expect((posted[0].msg as { theme?: string }).theme).toBe('dark');

    handle.dispose();
    engine.dispose();
  });
});
