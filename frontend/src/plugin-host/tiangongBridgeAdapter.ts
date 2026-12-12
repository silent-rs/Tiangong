import type { BridgeAdapter, BridgeCallContext } from 'stars-ui';
import { api } from '@/api/tauri';
import { useStore } from '@/store/useStore';

/**
 * 天工 Tauri 桥接适配器（供繁星 `StarsEngine` 注入，保持 `packages/stars/` 零 Tauri 依赖）：
 * - 按 `pluginId` 维护串行调用队列，避免同一插件多界面并发写入存储引发竞争；
 * - 从 `useStore` 动态读取当前活跃 `sessionId`（或使用挂载作用域 `ctx.scopeId`）透传至 Tauri IPC；
 * - `subscribe` 严格先挂好 `api.onBridgeEvent` 监听再发起 `api.bridgeSubscribe`，防首包事件丢失。
 */
export function createTiangongBridgeAdapter(): BridgeAdapter {
  const pluginCallQueues = new Map<string, Promise<void>>();

  const resolveSessionId = (ctx: BridgeCallContext): string | undefined => {
    if (ctx.scopeId) return ctx.scopeId;
    const state = useStore.getState();
    return state.activeSessionId ?? state.newConversationId ?? undefined;
  };

  return {
    call(ctx: BridgeCallContext, method: string, payload: string): Promise<string> {
      const pluginId = ctx.ownerId;
      const sessionId = resolveSessionId(ctx);
      const prev = pluginCallQueues.get(pluginId) ?? Promise.resolve();

      let resolveResult!: (value: string) => void;
      let rejectResult!: (reason: unknown) => void;
      const out = new Promise<string>((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      });

      const next = prev.then(async () => {
        try {
          const res = sessionId
            ? await api.bridgeCall(pluginId, method, payload, sessionId)
            : await api.bridgeCall(pluginId, method, payload);
          resolveResult(res);
        } catch (error) {
          rejectResult(error);
        }
      });
      pluginCallQueues.set(pluginId, next);
      void next.finally(() => {
        if (pluginCallQueues.get(pluginId) === next) {
          pluginCallQueues.delete(pluginId);
        }
      });
      return out;
    },

    async subscribe(
      ctx: BridgeCallContext,
      channel: string,
      handler: (payload: string) => void,
    ): Promise<() => void> {
      const pluginId = ctx.ownerId;
      let disposed = false;
      let subscribed = false;

      const unlisten = await api.onBridgeEvent((event) => {
        if (disposed) return;
        if (event.plugin_id !== pluginId || event.channel !== channel) return;
        handler(event.payload);
      });

      if (disposed) {
        unlisten();
        return () => {};
      }

      try {
        await api.bridgeSubscribe(pluginId, channel);
        subscribed = true;
      } catch (error) {
        unlisten();
        throw error;
      }

      return () => {
        if (disposed) return;
        disposed = true;
        unlisten();
        if (subscribed) {
          api.bridgeUnsubscribe(pluginId, channel).catch(() => {});
        }
      };
    },

    async resolveResource(ownerId: string, mountId: string, path: string): Promise<string> {
      const resource = await api.pluginReadEntryResource(ownerId, mountId, path);
      return new TextDecoder().decode(new Uint8Array(resource.data));
    },
  };
}
