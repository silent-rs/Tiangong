import type {
  BridgeCallContext,
  CommandDescriptor,
  PresentPopoverRequest,
  RuntimeBridgeClient,
  StarCallOptions,
  StarsGuestApi,
  StarsHostContextMessage,
} from '../types';

const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_CALL_TIMEOUT_MS = 600_000;

function resolveCallTimeoutMs(options?: StarCallOptions): number {
  const raw = options?.timeoutMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_CALL_TIMEOUT_MS;
  }
  return Math.min(Math.max(Math.floor(raw), 1), MAX_CALL_TIMEOUT_MS);
}

/**
 * 繁星（Stars）Guest 侧纯前端桥接客户端：
 * - 优先直接复用探针注入的 `window.stars`（与单文件 HTML / LLM A2UI 共享同一条私有端口与手势校验）；
 * - Shadow 容器：自动包装宿主注入的 `bridge`（`RuntimeBridgeClient`），对外暴露完全一致的 `StarsGuestApi`；
 * - 无探针的存量外部 Iframe 容器：自动使用 `MessageChannel` 私有 `MessagePort` 并降级兼容 `window.parent.postMessage`。
 */

export type GuestBridge = StarsGuestApi;

declare const bridge: RuntimeBridgeClient | undefined;

interface WindowWithStarsPort extends Window {
  __STARS_PORT__?: MessagePort;
  stars?: StarsGuestApi;
}

function wrapShadowBridge(runtimeBridge: RuntimeBridgeClient): StarsGuestApi {
  const callRaw = (method: string, payload?: unknown, options?: StarCallOptions): Promise<string> => {
    const raw =
      typeof payload === 'string' ? payload : JSON.stringify(payload === undefined ? {} : payload);
    const promise = runtimeBridge.call(method, raw);
    const hasCustomTimeout =
      typeof options?.timeoutMs === 'number' &&
      Number.isFinite(options.timeoutMs) &&
      options.timeoutMs > 0;
    if (!hasCustomTimeout) return promise;
    const timeoutMs = resolveCallTimeoutMs(options);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`guestBridge.call(${method}) 超时`));
      }, timeoutMs);
      promise.then(
        (res) => {
          clearTimeout(timer);
          resolve(res);
        },
        (err) => {
          clearTimeout(timer);
          reject(err);
        },
      );
    });
  };
  const call = async <T = unknown>(
    method: string,
    payload?: unknown,
    options?: StarCallOptions,
  ): Promise<T> => {
    const res = await callRaw(method, payload, options);
    if (!res) return null as T;
    try {
      return JSON.parse(res) as T;
    } catch {
      return res as unknown as T;
    }
  };
  return {
    callRaw,
    call,
    on: (channel, handler) => runtimeBridge.on(channel, handler),
    handle: (commandId, handler, meta) =>
      runtimeBridge.handle(commandId, (args, caller) => handler(args, caller), meta),
    execute: <T = unknown>(commandId: string, args?: unknown) =>
      runtimeBridge.execute(commandId, args) as Promise<T>,
    listCommands: () => Promise.resolve(runtimeBridge.listCommands()),
    emit: (channel, payload) => {
      runtimeBridge.emit(channel, payload);
      return Promise.resolve({ ok: true });
    },
    respond: (data) => runtimeBridge.respond(data, true).then(() => ({ ok: true })),
    cancel: (reason) => runtimeBridge.cancel(reason, true).then(() => ({ ok: true })),
    getContext: () => null,
    onContextChange: () => () => {},
    dismiss: () => callRaw('ui.dismiss', '{}'),
    present: (opts: PresentPopoverRequest) => callRaw('ui.present', opts),
    attachContext: (ctx: Record<string, unknown>) => callRaw('session.input.attachContext', ctx),
    insertText: (text: string) => callRaw('session.input.insertText', { text }),
    reportSize: () => {},
  };
}

class MessagePortOrPostMessageBridge implements StarsGuestApi {
  private port: MessagePort | null = null;
  private channel: string | null = null;
  private hostCtx: StarsHostContextMessage | null = null;
  private readyWaiters: Array<() => void> = [];
  private nextCallId = 0;
  private readonly pending = new Map<
    string,
    {
      resolve: (value: string) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly listeners = new Map<string, Set<(payload: string) => void>>();
  private readonly ctxListeners = new Set<(ctx: StarsHostContextMessage) => void>();
  private readonly commandHandlers = new Map<
    string,
    (args: unknown, caller: BridgeCallContext | null) => unknown | Promise<unknown>
  >();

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
      if (data.type === 'stars_host_context') {
        if (typeof data.channel === 'string') this.channel = data.channel;
        if (event.ports?.[0]) this.attachPort(event.ports[0]);
        this.updateHostContext(data as unknown as StarsHostContextMessage);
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

    if (window.parent !== window) {
      window.parent.postMessage({ type: 'plugin_host_ready' }, '*');
    }
  }

  private updateHostContext(ctx: StarsHostContextMessage): void {
    this.hostCtx = ctx;
    if (typeof document !== 'undefined') {
      const root = document.documentElement;
      if (ctx.theme === 'dark' || ctx.theme === 'light') {
        root.style.colorScheme = ctx.theme;
        root.setAttribute('data-theme', ctx.theme);
        root.classList.toggle('dark', ctx.theme === 'dark');
      }
      if (ctx.tokens && typeof ctx.tokens === 'object') {
        for (const [k, v] of Object.entries(ctx.tokens)) {
          if (typeof v === 'string' && v) root.style.setProperty(`--host-${k}`, v);
        }
      }
      if (ctx.fontFamily) {
        root.style.setProperty('--host-font-family', ctx.fontFamily);
      }
    }
    for (const cb of this.ctxListeners) {
      try {
        cb(ctx);
      } catch {
        // ignore listener failure
      }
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
    this.post({ type: 'star_probe_ready', empty: false });
    this.reportSize();
    if (typeof ResizeObserver === 'function' && typeof document !== 'undefined' && document.body) {
      try {
        const ro = new ResizeObserver(() => this.reportSize());
        ro.observe(document.body);
      } catch {
        // ignore
      }
    }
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
    if (data.type === 'stars_host_context') {
      if (typeof data.channel === 'string') this.channel = data.channel;
      this.updateHostContext(data as unknown as StarsHostContextMessage);
      return;
    }
    if (
      data.type === 'bridge_event' &&
      typeof data.channel === 'string' &&
      typeof data.payload === 'string'
    ) {
      this.listeners.get(data.channel)?.forEach((cb) => cb(data.payload as string));
      return;
    }
    if (
      data.type === 'star_command_invoke' &&
      typeof data.callId === 'string' &&
      typeof data.commandId === 'string'
    ) {
      const fn = this.commandHandlers.get(data.commandId);
      if (!fn) {
        this.post({
          type: 'star_command_result',
          channel: this.channel,
          callId: data.callId,
          error: `命令处理函数未注册: ${data.commandId}`,
        });
        return;
      }
      Promise.resolve()
        .then(() => fn(data.args, (data.caller as BridgeCallContext | null) ?? null))
        .then((res) => {
          this.post({
            type: 'star_command_result',
            channel: this.channel,
            callId: data.callId,
            result: res === undefined ? null : res,
          });
        })
        .catch((err) => {
          this.post({
            type: 'star_command_result',
            channel: this.channel,
            callId: data.callId,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      return;
    }
    if (data.type === 'star_command_rejected' && typeof data.commandId === 'string') {
      this.commandHandlers.delete(data.commandId);
      return;
    }
    if (typeof data.id === 'string' && this.pending.has(data.id)) {
      if (!this.port && data.channel !== this.channel) return;
      const waiter = this.pending.get(data.id)!;
      this.pending.delete(data.id);
      clearTimeout(waiter.timer);
      if (typeof data.error === 'string') waiter.reject(new Error(data.error));
      else waiter.resolve(typeof data.result === 'string' ? data.result : '');
    }
  }

  async callRaw(method: string, payload?: unknown, options?: StarCallOptions): Promise<string> {
    await this.ensureReady();
    const raw =
      typeof payload === 'string' ? payload : JSON.stringify(payload === undefined ? {} : payload);
    const id = `star-guest-${++this.nextCallId}`;
    const timeoutMs = resolveCallTimeoutMs(options);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`guestBridge.call(${method}) 超时`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.post({ type: 'plugin_call', channel: this.channel, id, method, payload: raw });
    });
  }

  async call<T = unknown>(method: string, payload?: unknown, options?: StarCallOptions): Promise<T> {
    const res = await this.callRaw(method, payload, options);
    if (!res) return null as T;
    try {
      return JSON.parse(res) as T;
    } catch {
      return res as unknown as T;
    }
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

  handle(
    commandId: string,
    handler: (args: unknown, caller: BridgeCallContext | null) => unknown | Promise<unknown>,
    meta?: { title?: string; description?: string },
  ): () => void {
    this.commandHandlers.set(commandId, handler);
    void this.ensureReady().then(() => {
      if (this.commandHandlers.get(commandId) === handler) {
        this.post({
          type: 'star_command_register',
          channel: this.channel,
          commandId,
          title: meta?.title,
          description: meta?.description,
        });
      }
    });
    return () => {
      if (this.commandHandlers.get(commandId) === handler) {
        this.commandHandlers.delete(commandId);
        void this.ensureReady().then(() => {
          this.post({ type: 'star_command_unregister', channel: this.channel, commandId });
        });
      }
    };
  }

  execute<T = unknown>(commandId: string, args?: unknown): Promise<T> {
    return this.call<T>('commands.execute', { command: commandId, args });
  }

  listCommands(): Promise<CommandDescriptor[]> {
    return this.call<CommandDescriptor[]>('commands.list', {});
  }

  emit(channel: string, payload?: unknown): Promise<unknown> {
    return this.call('events.emit', { channel, payload });
  }

  respond(data: unknown): Promise<unknown> {
    const ua = typeof navigator !== 'undefined' ? navigator.userActivation : undefined;
    return this.call('ui.respond', {
      data,
      userActivated: ua ? Boolean(ua.isActive) : null,
    });
  }

  cancel(reason?: string): Promise<unknown> {
    const ua = typeof navigator !== 'undefined' ? navigator.userActivation : undefined;
    return this.call('ui.cancel', {
      reason,
      userActivated: ua ? Boolean(ua.isActive) : null,
    });
  }

  getContext(): StarsHostContextMessage | null {
    return this.hostCtx;
  }

  onContextChange(cb: (ctx: StarsHostContextMessage) => void): () => void {
    this.ctxListeners.add(cb);
    if (this.hostCtx) {
      try {
        cb(this.hostCtx);
      } catch {
        // ignore
      }
    }
    return () => this.ctxListeners.delete(cb);
  }

  dismiss(): Promise<string> {
    return this.callRaw('ui.dismiss', '{}');
  }

  present(opts: PresentPopoverRequest): Promise<string> {
    return this.callRaw('ui.present', opts);
  }

  attachContext(ctx: Record<string, unknown>): Promise<string> {
    return this.callRaw('session.input.attachContext', ctx);
  }

  insertText(text: string): Promise<string> {
    return this.callRaw('session.input.insertText', { text });
  }

  reportSize(): void {
    if (typeof document === 'undefined' || !document.body) return;
    const width = Math.ceil(Math.max(document.body.scrollWidth || 0, document.body.offsetWidth || 0));
    const height = Math.ceil(
      Math.max(document.body.scrollHeight || 0, document.body.offsetHeight || 0),
    );
    this.post({ type: 'star_resize', width, height });
  }
}

/**
 * 创建自动适配容器（探针 `window.stars` / Shadow `bridge` / `MessagePort` / 旧 `postMessage`）的 Guest 客户端。
 */
export async function createGuestBridge(): Promise<GuestBridge> {
  if (typeof window !== 'undefined' && (window as WindowWithStarsPort).stars) {
    return (window as WindowWithStarsPort).stars!;
  }
  if (typeof bridge !== 'undefined' && bridge) {
    return wrapShadowBridge(bridge);
  }
  if (typeof window !== 'undefined' && window.parent !== window) {
    return new MessagePortOrPostMessageBridge();
  }
  throw new Error('未检测到繁星（Stars）沙箱宿主环境');
}
