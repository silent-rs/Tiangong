/**
 * 繁星（Stars）Guest 侧纯前端桥接客户端：
 * - Shadow 容器：直接复用宿主注入的 `bridge`；
 * - 新版 Iframe 容器：优先走 `MessageChannel` 私有 `MessagePort`（通过探针 `window.__STARS_PORT__` 或握手 `event.ports[0]` 获取）；
 * - 存量 Iframe 容器：自动降级为 `window.parent.postMessage` 协议，实现零破坏双轨兼容。
 */

export interface GuestBridge {
  call(method: string, payload: string): Promise<string>;
  on(channel: string, handler: (payload: string) => void): () => void;
}

declare const bridge: GuestBridge | undefined;

interface WindowWithStarsPort extends Window {
  __STARS_PORT__?: MessagePort;
}

class MessagePortOrPostMessageBridge implements GuestBridge {
  private port: MessagePort | null = null;
  private channel: string | null = null;
  private readyWaiters: Array<() => void> = [];
  private nextCallId = 0;
  private readonly pending = new Map<
    string,
    { resolve: (value: string) => void; reject: (error: Error) => void }
  >();
  private readonly listeners = new Map<string, Set<(payload: string) => void>>();

  constructor() {
    const existingPort = (window as WindowWithStarsPort).__STARS_PORT__;
    if (existingPort) {
      this.attachPort(existingPort);
    }

    window.addEventListener('stars:port-ready', (ev) => {
      const detail = (ev as CustomEvent<{ port?: MessagePort; channel?: string }>).detail;
      if (detail?.channel) this.channel = detail.channel;
      if (detail?.port) this.attachPort(detail.port);
    });

    window.addEventListener('message', (event) => {
      const data = event.data as Record<string, unknown> | null;
      if (!data) return;
      if (data.type === 'tiangong_host_context') {
        if (typeof data.channel === 'string') this.channel = data.channel;
        if (event.ports?.[0]) this.attachPort(event.ports[0]);
        this.flushReadyWaiters();
        return;
      }
      if (data.type === 'stars_port_init' && event.ports?.[0]) {
        if (typeof data.channel === 'string') this.channel = data.channel;
        this.attachPort(event.ports[0]);
        return;
      }
      if (!this.port) {
        this.handleIncoming(data);
      }
    });

    // 主动发送 ready 信号，消除 iframe 挂载与父窗首次 postMessage 之间的竞态
    if (window.parent !== window) {
      window.parent.postMessage({ type: 'plugin_host_ready' }, '*');
    }
  }

  private attachPort(port: MessagePort): void {
    if (this.port) return;
    this.port = port;
    port.addEventListener('message', (ev: MessageEvent) => {
      this.handleIncoming(ev.data as Record<string, unknown> | null);
    });
    port.start();
    this.flushReadyWaiters();
  }

  private flushReadyWaiters(): void {
    if (!this.port && !this.channel) return;
    const list = this.readyWaiters;
    this.readyWaiters = [];
    for (const notify of list) notify();
  }

  private ensureReady(): Promise<void> {
    if (this.port || this.channel) return Promise.resolve();
    return new Promise((resolve) => {
      this.readyWaiters.push(resolve);
    });
  }

  private post(message: Record<string, unknown>): void {
    if (this.port) {
      this.port.postMessage(message);
    } else {
      window.parent.postMessage(message, '*');
    }
  }

  private handleIncoming(data: Record<string, unknown> | null): void {
    if (!data) return;
    if (
      data.type === 'bridge_event' &&
      typeof data.channel === 'string' &&
      typeof data.payload === 'string'
    ) {
      this.listeners.get(data.channel)?.forEach((cb) => cb(data.payload as string));
      return;
    }
    if (typeof data.id === 'string' && this.pending.has(data.id)) {
      if (!this.port && data.channel !== this.channel) return;
      const waiter = this.pending.get(data.id)!;
      this.pending.delete(data.id);
      if (typeof data.error === 'string') waiter.reject(new Error(data.error));
      else waiter.resolve(typeof data.result === 'string' ? data.result : '');
    }
  }

  async call(method: string, payload: string): Promise<string> {
    await this.ensureReady();
    const id = `star-guest-${++this.nextCallId}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.post({ type: 'plugin_call', channel: this.channel, id, method, payload });
      setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`guestBridge.call(${method}) 超时`));
        }
      }, 30_000);
    });
  }

  on(eventChannel: string, handler: (payload: string) => void): () => void {
    let set = this.listeners.get(eventChannel);
    const isFirst = !set;
    if (!set) {
      set = new Set();
      this.listeners.set(eventChannel, set);
    }
    set.add(handler);
    if (isFirst) {
      void this.ensureReady().then(() => {
        if (this.listeners.has(eventChannel)) {
          this.post({ type: 'plugin_subscribe', channel: this.channel, event: eventChannel });
        }
      });
    }
    return () => {
      const current = this.listeners.get(eventChannel);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.listeners.delete(eventChannel);
        void this.ensureReady().then(() => {
          this.post({ type: 'plugin_unsubscribe', channel: this.channel, event: eventChannel });
        });
      }
    };
  }
}

/** 创建自动适配容器（Shadow / MessagePort / 旧 postMessage）的 Guest 桥接客户端。 */
export async function createGuestBridge(): Promise<GuestBridge> {
  if (typeof bridge !== 'undefined' && bridge) {
    return bridge;
  }
  if (typeof window !== 'undefined' && window.parent !== window) {
    return new MessagePortOrPostMessageBridge();
  }
  throw new Error('未检测到繁星（Stars）沙箱宿主环境');
}
