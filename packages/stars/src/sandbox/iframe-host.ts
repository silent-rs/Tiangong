import type {
  AnchorContext,
  AutoSizeMode,
  BridgeCallContext,
  StarFaultCode,
  StarRenderSpec,
  TrustLevel,
} from '../types';
import type { ManagedRuntimeBridgeClient, StarsEngine } from '../core/engine';
import { buildSandboxedSrcDoc, DEFAULT_STRICT_CSP } from './csp';

export type IframeRenderSpec = Extract<StarRenderSpec, { kind: 'iframe' }>;

export interface IframeHostOptions {
  engine: StarsEngine;
  container: HTMLElement;
  mountId: string;
  ownerId: string;
  anchor: string;
  scopeId?: string;
  trust: TrustLevel;
  title?: string;
  spec: IframeRenderSpec;
  anchorElement?: HTMLElement;
  initialContext: AnchorContext;
  visible?: boolean;
  onFault: (code: StarFaultCode, message: string) => void;
  onMaskChange?: (color: string | null) => void;
}

export interface MountedSandboxHandle {
  updateContext(ctx: AnchorContext): void;
  setVisible(visible: boolean): void;
  dispose(): void;
}

/** 生成稳定频道令牌（兼容非 HTTPS/jsdom 环境）。 */
function randomChannelId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `star-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * 加固版 `IframeHost`：
 * 1. 默认注入断网 CSP（`ephemeral` / `sandboxed` 强制不可放宽）与错误/白屏/尺寸探针；
 * 2. 优先使用 `MessageChannel` 私有 `MessagePort` 点对点通信，并保留存量裸 `postMessage` 双轨兼容；
 * 3. `ResizeObserver` 宽高自适应（`fill` / `both` / `height` 三模式 + 上下限 clamp 防震荡）；
 * 4. 卸载时自动退订该实例全部事件订阅并清空定时器，零泄漏。
 */
export function mountIframeHost(options: IframeHostOptions): MountedSandboxHandle {
  const {
    engine,
    container,
    mountId,
    ownerId,
    anchor,
    scopeId,
    trust,
    spec,
    anchorElement,
    onFault,
    onMaskChange,
  } = options;

  const autoSize: AutoSizeMode = spec.autoSize ?? 'none';
  const legacyCompat = trust === 'ephemeral' ? false : (spec.legacyCompat ?? true);
  // 仅 trusted 允许自定义 CSP；sandboxed / ephemeral 强制锁定默认断网 CSP
  const effectiveCsp = trust === 'trusted' && spec.csp ? spec.csp : DEFAULT_STRICT_CSP;
  const renderTimeoutMs =
    spec.renderTimeoutMs ?? (trust === 'ephemeral' ? engine.getEphemeralRenderTimeoutMs() : 0);

  const channel = randomChannelId();
  let currentContext = options.initialContext;
  let visible = options.visible ?? true;
  let disposed = false;
  let faulted = false;
  let readyReceived = false;
  let portTransferred = false;
  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

  const callCtx: BridgeCallContext = {
    ownerId,
    mountId,
    anchor,
    scopeId,
    trust,
    anchorElement,
  };
  const bridge: ManagedRuntimeBridgeClient = engine.createRuntimeBridge(callCtx, visible);
  const subscriptions = new Map<string, () => void>();
  const registeredCommands = new Map<string, () => void>();
  let nextInvokeId = 0;
  const pendingInvokes = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  // 创建私有 MessageChannel（若运行环境不支持则退回 legacyCompat postMessage）
  const messageChannel = typeof MessageChannel === 'function' ? new MessageChannel() : null;
  const hostPort = messageChannel?.port1 ?? null;

  const iframe = document.createElement('iframe');
  iframe.title = options.title ? `star-view:${options.title}` : `star-view:${mountId}`;
  iframe.setAttribute('sandbox', 'allow-scripts');
  iframe.setAttribute('data-star-iframe', mountId);
  iframe.style.border = '0';
  iframe.style.background = 'transparent';
  iframe.style.display = 'block';

  if (autoSize === 'none') {
    iframe.style.width = '100%';
    iframe.style.height = '100%';
  } else if (autoSize === 'height') {
    iframe.style.width = '100%';
    iframe.style.height = `${Math.max(spec.minHeight ?? 32, 1)}px`;
  } else {
    iframe.style.width = `${Math.max(spec.minWidth ?? 24, 1)}px`;
    iframe.style.height = `${Math.max(spec.minHeight ?? 20, 1)}px`;
  }

  const buildHostContextMessage = (ctx: AnchorContext) => ({
    type: 'tiangong_host_context',
    channel,
    theme: ctx.theme,
    tokens: ctx.tokens,
    fontFamily: ctx.fontFamily ?? '',
    anchor: ctx.anchor,
    ...(ctx.scopeId ? { scope_id: ctx.scopeId } : {}),
    ...(ctx.data ? { data: ctx.data } : {}),
  });

  const clearPendingInvokes = (reason: string) => {
    for (const waiter of pendingInvokes.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(reason));
    }
    pendingInvokes.clear();
  };

  const clearRegisteredCommands = () => {
    for (const unreg of registeredCommands.values()) unreg();
    registeredCommands.clear();
  };

  const triggerFault = (code: StarFaultCode, message: string) => {
    if (disposed || faulted) return;
    faulted = true;
    clearRenderTimeout();
    clearRegisteredCommands();
    clearPendingInvokes(`模块 "${ownerId}" 已故障降级：${message}`);
    onFault(code, message);
  };

  const clearRenderTimeout = () => {
    if (timeoutHandle !== null) {
      clearTimeout(timeoutHandle);
      timeoutHandle = null;
    }
  };

  const reply = (payload: Record<string, unknown>, viaPort: boolean) => {
    if (disposed) return;
    if (viaPort && hostPort) {
      try {
        hostPort.postMessage(payload);
      } catch {
        // ignore closed port
      }
      return;
    }
    try {
      iframe.contentWindow?.postMessage(payload, '*');
    } catch {
      // ignore detached iframe
    }
  };

  const invokeIframeCommand = (
    commandId: string,
    args: unknown,
    caller: BridgeCallContext,
    viaPort: boolean,
  ): Promise<unknown> => {
    if (disposed || faulted) {
      return Promise.reject(new Error(`目标模块 "${ownerId}" 已不可用，无法执行命令 "${commandId}"`));
    }
    const callId = `cmd-${++nextInvokeId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pendingInvokes.delete(callId)) {
          reject(new Error(`命令 "${commandId}" 执行超时（15s）`));
        }
      }, 15_000);
      pendingInvokes.set(callId, { resolve, reject, timer });
      reply(
        {
          type: 'star_command_invoke',
          callId,
          commandId,
          args,
          caller: {
            ownerId: caller.ownerId,
            mountId: caller.mountId,
            anchor: caller.anchor,
            scopeId: caller.scopeId,
            trust: caller.trust,
          },
        },
        viaPort,
      );
    });
  };

  const handleMessage = (data: unknown, viaPort: boolean) => {
    if (disposed || !data || typeof data !== 'object') return;
    const msg = data as Record<string, unknown>;
    const type = msg.type;

    if (type === 'plugin_host_ready') {
      pushHostContext();
      return;
    }

    if (type === 'star_probe_ready') {
      readyReceived = true;
      clearRenderTimeout();
      if (msg.empty === true && !spec.allowEmpty) {
        triggerFault('empty-render', '动态界面渲染为空白内容，已触发自动回退');
      }
      return;
    }

    if (type === 'star_probe_error') {
      const errMsg = typeof msg.message === 'string' && msg.message ? msg.message : '沙箱脚本执行异常';
      triggerFault('runtime-error', errMsg);
      return;
    }

    if (type === 'star_resize' && autoSize !== 'none') {
      const rawW = typeof msg.width === 'number' && Number.isFinite(msg.width) ? msg.width : 0;
      const rawH = typeof msg.height === 'number' && Number.isFinite(msg.height) ? msg.height : 0;
      const minW = spec.minWidth ?? 16;
      const maxW = spec.maxWidth ?? 2400;
      const minH = spec.minHeight ?? 16;
      const maxH = spec.maxHeight ?? 2000;
      if (autoSize === 'both' && rawW > 0) {
        const clampedW = Math.min(maxW, Math.max(minW, Math.ceil(rawW)));
        iframe.style.width = `${clampedW}px`;
      }
      if (rawH > 0) {
        const clampedH = Math.min(maxH, Math.max(minH, Math.ceil(rawH)));
        iframe.style.height = `${clampedH}px`;
      }
      return;
    }

    if (type === 'plugin_host_mask' && typeof msg.visible === 'boolean') {
      if (!viaPort && msg.channel !== channel) return;
      const color = typeof msg.color === 'string' && msg.color.trim() ? msg.color.trim() : 'rgba(0,0,0,0.5)';
      onMaskChange?.(msg.visible ? color : null);
      return;
    }

    // 兼容存量 postMessage 必须校验 channel；私有 MessagePort 本身已点对点隔离
    if (!viaPort && msg.channel !== channel) return;

    if (type === 'star_command_register' && typeof msg.commandId === 'string') {
      const commandId = msg.commandId;
      if (!commandId || commandId.length > 128) return;
      const prev = registeredCommands.get(commandId);
      if (prev) {
        prev();
        registeredCommands.delete(commandId);
      }
      try {
        const unreg = bridge.handle(
          commandId,
          (args, caller) => invokeIframeCommand(commandId, args, caller, viaPort),
          {
            title: typeof msg.title === 'string' ? msg.title : undefined,
            description: typeof msg.description === 'string' ? msg.description : undefined,
          },
        );
        registeredCommands.set(commandId, unreg);
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : String(error);
        console.warn(`[stars:iframe-host] 注册命令 ${commandId} 被拒绝:`, errMsg);
        reply({ type: 'star_command_rejected', commandId, error: errMsg }, viaPort);
      }
      return;
    }

    if (type === 'star_command_unregister' && typeof msg.commandId === 'string') {
      const unreg = registeredCommands.get(msg.commandId);
      if (unreg) {
        registeredCommands.delete(msg.commandId);
        unreg();
      }
      return;
    }

    if (type === 'star_command_result' && typeof msg.callId === 'string') {
      const waiter = pendingInvokes.get(msg.callId);
      if (!waiter) return;
      pendingInvokes.delete(msg.callId);
      clearTimeout(waiter.timer);
      if (typeof msg.error === 'string') {
        waiter.reject(new Error(msg.error));
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    if (type === 'plugin_subscribe' && typeof msg.event === 'string') {
      const eventChannel = msg.event;
      if (!eventChannel || eventChannel.length > 128 || subscriptions.has(eventChannel)) return;
      const stop = bridge.on(eventChannel, (payload) => {
        reply({ type: 'bridge_event', channel: eventChannel, payload }, viaPort);
      });
      subscriptions.set(eventChannel, stop);
      return;
    }

    if (type === 'plugin_unsubscribe' && typeof msg.event === 'string') {
      const stop = subscriptions.get(msg.event);
      if (stop) {
        subscriptions.delete(msg.event);
        stop();
      }
      return;
    }

    if (type === 'plugin_call') {
      const id = msg.id;
      const method = msg.method;
      const payload = msg.payload;
      if (
        typeof id !== 'string' ||
        typeof method !== 'string' ||
        typeof payload !== 'string' ||
        id.length > 200 ||
        method.length > 128 ||
        payload.length > 2_000_000
      ) {
        return;
      }
      void bridge
        .call(method, payload)
        .then((result) => {
          reply({ id, channel, result }, viaPort);
        })
        .catch((error) => {
          reply({ id, channel, error: error instanceof Error ? error.message : String(error) }, viaPort);
        });
    }
  };

  if (hostPort) {
    hostPort.onmessage = (ev: MessageEvent) => handleMessage(ev.data, true);
    hostPort.start();
  }

  const windowMessageHandler = (ev: MessageEvent) => {
    if (disposed) return;
    const win = iframe.contentWindow;
    if (!win || ev.source !== win) return;
    if (!legacyCompat) {
      // 非兼容模式仅放行握手重发请求，其余全部走私有 MessagePort
      if (ev.data && typeof ev.data === 'object' && (ev.data as { type?: unknown }).type === 'plugin_host_ready') {
        pushHostContext();
      }
      return;
    }
    handleMessage(ev.data, false);
  };
  window.addEventListener('message', windowMessageHandler);

  const pushHostContext = () => {
    if (disposed) return;
    const win = iframe.contentWindow;
    if (!win) return;
    const contextMsg = buildHostContextMessage(currentContext);
    if (messageChannel && !portTransferred) {
      portTransferred = true;
      try {
        win.postMessage(contextMsg, '*', [messageChannel.port2]);
      } catch {
        // jsdom 或极少数环境可能不支持 transfer port2；退化为直接 postMessage
        portTransferred = false;
        win.postMessage(contextMsg, '*');
      }
      return;
    }
    if (hostPort && portTransferred) {
      try {
        hostPort.postMessage(contextMsg);
      } catch {
        // ignore
      }
    }
    if (legacyCompat) {
      try {
        win.postMessage(contextMsg, '*');
      } catch {
        // ignore
      }
    }
  };

  iframe.addEventListener('load', () => {
    pushHostContext();
  });

  iframe.srcdoc = buildSandboxedSrcDoc({
    html: spec.html,
    csp: effectiveCsp,
    autoSize,
    allowEmpty: spec.allowEmpty,
    exposePort: trust !== 'ephemeral',
  });

  container.appendChild(iframe);

  if (renderTimeoutMs > 0) {
    timeoutHandle = setTimeout(() => {
      if (!readyReceived && !disposed) {
        triggerFault('render-timeout', `界面加载超过 ${renderTimeoutMs}ms 未就绪，已自动回退`);
      }
    }, renderTimeoutMs);
  }

  return {
    updateContext(nextCtx: AnchorContext) {
      currentContext = nextCtx;
      pushHostContext();
    },
    setVisible(nextVisible: boolean) {
      visible = nextVisible;
      bridge.setVisible(nextVisible);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      clearRenderTimeout();
      window.removeEventListener('message', windowMessageHandler);
      for (const stop of subscriptions.values()) stop();
      subscriptions.clear();
      clearRegisteredCommands();
      clearPendingInvokes(`模块 "${ownerId}" 已卸载`);
      bridge.dispose();
      if (hostPort) {
        hostPort.onmessage = null;
        try {
          hostPort.close();
        } catch {
          // ignore
        }
      }
      onMaskChange?.(null);
      iframe.remove();
    },
  };
}
