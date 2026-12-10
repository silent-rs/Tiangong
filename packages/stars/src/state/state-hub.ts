/**
 * 通用只读状态按需转发器（StateHub）：
 * - 无订阅者时零监听、零定时器、零开销；
 * - 订阅建立立即下发当前快照；
 * - 支持离散状态即时推送与高频指标节流推送（例如 250ms～500ms）；
 * - 视图不可见（`setVisible(false)` 或页面 hidden）时暂停推送，恢复可见立即补发最新快照。
 */

export interface StateDomainProvider<T = unknown> {
  /** 读取当前快照。 */
  getSnapshot: () => T;
  /** 注册变更监听，返回取消函数（仅存在活跃订阅者时才调用）。 */
  subscribe?: (notify: () => void) => () => void;
  /** 节流毫秒数；0 或省略表示变化即推（离散状态），>0 表示高频节流。 */
  throttleMs?: number;
  /** 可选定时轮询间隔（适配如 liveTpsTracker 等无 push 事件的采样源）。 */
  pollIntervalMs?: number;
}

export interface StateSubscriptionHandle {
  /** 通知该订阅视图当前是否可见（不可见自动休眠，恢复可见立刻补发最新快照）。 */
  setVisible(visible: boolean): void;
  /** 取消订阅；该域最后一个订阅者退出时自动关闭底层监听与定时器。 */
  unsubscribe(): void;
}

interface SubscriberRecord {
  id: number;
  handler: (serializedPayload: string) => void;
  visible: boolean;
  lastDelivered: string | null;
}

interface ActiveDomainRuntime {
  provider: StateDomainProvider;
  subscribers: Map<number, SubscriberRecord>;
  stopSource: (() => void) | null;
  pollTimer: ReturnType<typeof setInterval> | null;
  throttleTimer: ReturnType<typeof setTimeout> | null;
  lastEmitAt: number;
  dirtyWhileThrottled: boolean;
}

export class StarsStateHub {
  private readonly providers = new Map<string, StateDomainProvider>();
  private readonly runtimes = new Map<string, ActiveDomainRuntime>();
  private nextSubId = 1;
  private pageHidden = false;
  private visibilityListener: (() => void) | null = null;

  constructor() {
    if (typeof document !== 'undefined') {
      this.pageHidden = document.visibilityState === 'hidden';
      this.visibilityListener = () => {
        const nextHidden = document.visibilityState === 'hidden';
        if (nextHidden === this.pageHidden) return;
        this.pageHidden = nextHidden;
        if (!nextHidden) {
          this.flushAllVisibleSnapshots();
        }
      };
      document.addEventListener('visibilitychange', this.visibilityListener);
    }
  }

  /** 注册一个状态域（如 `state.workbench`、`state.session.meta`、`state.session.metrics`）。 */
  registerDomain<T>(channel: string, provider: StateDomainProvider<T>): () => void {
    this.providers.set(channel, provider as StateDomainProvider);
    return () => {
      this.providers.delete(channel);
      this.teardownRuntime(channel);
    };
  }

  hasDomain(channel: string): boolean {
    return this.providers.has(channel);
  }

  listDomains(): string[] {
    return [...this.providers.keys()];
  }

  /** 订阅某状态域；立即发一次当前快照。 */
  subscribe(
    channel: string,
    handler: (serializedPayload: string) => void,
    initialVisible = true,
  ): StateSubscriptionHandle {
    const provider = this.providers.get(channel);
    if (!provider) {
      throw new Error(`未知只读状态域：${channel}`);
    }

    let runtime = this.runtimes.get(channel);
    if (!runtime) {
      runtime = this.startRuntime(channel, provider);
      this.runtimes.set(channel, runtime);
    }

    const id = this.nextSubId++;
    const record: SubscriberRecord = {
      id,
      handler,
      visible: initialVisible,
      lastDelivered: null,
    };
    runtime.subscribers.set(id, record);

    // 订阅建立即推当前快照（若当前可见）
    if (initialVisible && !this.pageHidden) {
      this.deliverToRecord(runtime, record, true);
    }

    return {
      setVisible: (visible: boolean) => {
        if (record.visible === visible) return;
        record.visible = visible;
        const current = this.runtimes.get(channel);
        if (visible && !this.pageHidden && current && current.subscribers.has(id)) {
          this.deliverToRecord(current, record, false);
        }
      },
      unsubscribe: () => {
        const current = this.runtimes.get(channel);
        if (!current) return;
        current.subscribers.delete(id);
        if (current.subscribers.size === 0) {
          this.teardownRuntime(channel);
        }
      },
    };
  }

  /** 主动触发某状态域的外部刷新（可选，供无 subscribe 回调的宿主直接通知）。 */
  notify(channel: string): void {
    const runtime = this.runtimes.get(channel);
    if (!runtime) return;
    this.scheduleEmit(runtime);
  }

  /** 当前活跃订阅域统计（测试与诊断用）。 */
  activeSubscriberCount(channel?: string): number {
    if (channel) return this.runtimes.get(channel)?.subscribers.size ?? 0;
    let total = 0;
    for (const rt of this.runtimes.values()) total += rt.subscribers.size;
    return total;
  }

  dispose(): void {
    for (const channel of [...this.runtimes.keys()]) {
      this.teardownRuntime(channel);
    }
    if (this.visibilityListener && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityListener);
      this.visibilityListener = null;
    }
  }

  private startRuntime(channel: string, provider: StateDomainProvider): ActiveDomainRuntime {
    const runtime: ActiveDomainRuntime = {
      provider,
      subscribers: new Map(),
      stopSource: null,
      pollTimer: null,
      throttleTimer: null,
      lastEmitAt: 0,
      dirtyWhileThrottled: false,
    };

    if (provider.subscribe) {
      runtime.stopSource = provider.subscribe(() => {
        this.scheduleEmit(runtime);
      });
    }
    if (provider.pollIntervalMs && provider.pollIntervalMs > 0) {
      runtime.pollTimer = setInterval(() => {
        if (!this.hasAnyVisibleSubscriber(runtime)) return;
        this.scheduleEmit(runtime);
      }, provider.pollIntervalMs);
    }

    void channel;
    return runtime;
  }

  private teardownRuntime(channel: string): void {
    const runtime = this.runtimes.get(channel);
    if (!runtime) return;
    this.runtimes.delete(channel);
    runtime.stopSource?.();
    if (runtime.pollTimer !== null) clearInterval(runtime.pollTimer);
    if (runtime.throttleTimer !== null) clearTimeout(runtime.throttleTimer);
    runtime.subscribers.clear();
  }

  private hasAnyVisibleSubscriber(runtime: ActiveDomainRuntime): boolean {
    if (this.pageHidden) return false;
    for (const sub of runtime.subscribers.values()) {
      if (sub.visible) return true;
    }
    return false;
  }

  private scheduleEmit(runtime: ActiveDomainRuntime): void {
    if (!this.hasAnyVisibleSubscriber(runtime)) return;
    const throttleMs = runtime.provider.throttleMs ?? 0;
    if (throttleMs <= 0) {
      this.emitToVisible(runtime);
      return;
    }
    const now = Date.now();
    const elapsed = now - runtime.lastEmitAt;
    if (elapsed >= throttleMs && runtime.throttleTimer === null) {
      runtime.lastEmitAt = now;
      this.emitToVisible(runtime);
      return;
    }
    runtime.dirtyWhileThrottled = true;
    if (runtime.throttleTimer === null) {
      const wait = Math.max(0, throttleMs - elapsed);
      runtime.throttleTimer = setTimeout(() => {
        runtime.throttleTimer = null;
        if (!runtime.dirtyWhileThrottled) return;
        runtime.dirtyWhileThrottled = false;
        runtime.lastEmitAt = Date.now();
        if (this.hasAnyVisibleSubscriber(runtime)) {
          this.emitToVisible(runtime);
        }
      }, wait);
    }
  }

  private emitToVisible(runtime: ActiveDomainRuntime): void {
    const serialized = this.serializeSnapshot(runtime);
    if (serialized === null) return;
    for (const sub of runtime.subscribers.values()) {
      if (!sub.visible) continue;
      if (sub.lastDelivered === serialized) continue;
      sub.lastDelivered = serialized;
      try {
        sub.handler(serialized);
      } catch (error) {
        console.warn('[stars:state-hub] 订阅者回调异常:', error);
      }
    }
  }

  private deliverToRecord(
    runtime: ActiveDomainRuntime,
    record: SubscriberRecord,
    force: boolean,
  ): void {
    const serialized = this.serializeSnapshot(runtime);
    if (serialized === null) return;
    if (!force && record.lastDelivered === serialized) return;
    record.lastDelivered = serialized;
    try {
      record.handler(serialized);
    } catch (error) {
      console.warn('[stars:state-hub] 订阅者快照回调异常:', error);
    }
  }

  private flushAllVisibleSnapshots(): void {
    for (const runtime of this.runtimes.values()) {
      this.emitToVisible(runtime);
    }
  }

  private serializeSnapshot(runtime: ActiveDomainRuntime): string | null {
    try {
      return JSON.stringify(runtime.provider.getSnapshot());
    } catch (error) {
      console.warn('[stars:state-hub] 序列化状态快照失败:', error);
      return null;
    }
  }
}
