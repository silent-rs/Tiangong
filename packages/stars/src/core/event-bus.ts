import type { BridgeCallContext } from '../types';

const EVENT_CHANNEL_PATTERN = /^[a-z][a-z0-9_-]*(\.[a-zA-Z0-9_-]+)+$/;

/**
 * 1 对多命名空间事件总线（Pub/Sub EventBus）：
 * - 宿主可广播任意全局事实事件；
 * - 插件仅允许发布 `<ownerId>.*` 命名空间下的事件（防伪造宿主 `state.*` / `session.*` 或他人事件）；
 * - `ephemeral` 临时生成界面禁止向全局广播事件；
 * - 订阅支持精确匹配与 `<ns>.*` 前缀通配。
 */
export class StarsEventBus {
  private readonly subscribers = new Map<string, Set<(payload: string, channel: string) => void>>();
  private safeMode = false;

  setSafeMode(enabled: boolean): void {
    this.safeMode = enabled;
  }

  /** 宿主广播事件（不受插件命名空间与安全模式限制）。 */
  emitHost(channel: string, payload?: unknown): void {
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
    this.dispatch(channel, serialized);
  }

  /** 插件发布命名空间事件：强制校验 `<ownerId>.*` 与非 `ephemeral`。 */
  emitOwner(ctx: BridgeCallContext, channel: string, payload?: unknown): void {
    if (ctx.trust === 'ephemeral') {
      throw new Error(`权限拒绝：ephemeral 临时界面不允许广播事件 "${channel}"`);
    }
    if (this.safeMode) {
      throw new Error(`安全模式已开启，插件事件 "${channel}" 广播已暂停`);
    }
    if (!EVENT_CHANNEL_PATTERN.test(channel)) {
      throw new Error(`事件通道 "${channel}" 格式不合法（需点分层级，如 board.taskAdded）`);
    }
    const prefix = `${ctx.ownerId}.`;
    if (!channel.startsWith(prefix)) {
      throw new Error(`事件通道 "${channel}" 必须归属于自身命名空间 "${prefix}*"`);
    }
    const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
    this.dispatch(channel, serialized);
  }

  /** 订阅精确通道（如 `board.taskAdded`）或前缀通配（如 `board.*`）。 */
  subscribe(
    pattern: string,
    handler: (payload: string, channel: string) => void,
  ): () => void {
    let set = this.subscribers.get(pattern);
    if (!set) {
      set = new Set();
      this.subscribers.set(pattern, set);
    }
    set.add(handler);
    return () => {
      const current = this.subscribers.get(pattern);
      if (!current) return;
      current.delete(handler);
      if (current.size === 0) {
        this.subscribers.delete(pattern);
      }
    };
  }

  subscriberCount(pattern?: string): number {
    if (pattern) return this.subscribers.get(pattern)?.size ?? 0;
    let total = 0;
    for (const set of this.subscribers.values()) total += set.size;
    return total;
  }

  dispose(): void {
    this.subscribers.clear();
  }

  private dispatch(channel: string, serialized: string): void {
    for (const [pattern, handlers] of this.subscribers.entries()) {
      if (!matchesPattern(pattern, channel)) continue;
      for (const handler of [...handlers]) {
        try {
          handler(serialized, channel);
        } catch (error) {
          console.warn(`[stars:event-bus] 事件 ${channel} 订阅者回调异常:`, error);
        }
      }
    }
  }
}

function matchesPattern(pattern: string, channel: string): boolean {
  if (pattern === channel || pattern === '*') return true;
  if (pattern.endsWith('.*')) {
    const prefix = pattern.slice(0, -1); // 保留末尾 `.`
    return channel.startsWith(prefix);
  }
  return false;
}
