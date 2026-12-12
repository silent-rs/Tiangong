import type { BridgeAdapter, BridgeCallContext } from 'stars-ui';
import { api } from '@/api/tauri';
import { useStore } from '@/store/useStore';
import type { createTiangongHostState } from './tiangongHostState';

/** IPC 绑定的是天工标签，不是随渲染重建的 Stars 视图实例。 */
export function createTiangongBridgeAdapter(
  state: ReturnType<typeof createTiangongHostState>,
  pluginIdOf: (owner: string) => string,
): BridgeAdapter {
  const queues = new Map<string, Promise<void>>();
  return {
    subscribeState: state.subscribeState,
    call(ctx: BridgeCallContext, method: string, payload: string) {
      const pluginId = pluginIdOf(ctx.ownerId);
      const slot = state.getSlot(ctx.mountId);
      const { activeSessionId, newConversationId } = useStore.getState();
      const sessionId = slot?.sessionId ?? ctx.scopeId ?? activeSessionId ?? newConversationId ?? undefined;
      const previous = queues.get(pluginId) ?? Promise.resolve();
      const result = previous.then(() => {
        if (slot?.instanceId) return api.bridgeCall(pluginId, method, payload, sessionId, slot.instanceId);
        return sessionId ? api.bridgeCall(pluginId, method, payload, sessionId) : api.bridgeCall(pluginId, method, payload);
      });
      const end = result.then(() => {}, () => {});
      queues.set(pluginId, end);
      void end.then(() => { if (queues.get(pluginId) === end) queues.delete(pluginId); });
      return result;
    },
    async subscribe(ctx, channel, handler) {
      const pluginId = pluginIdOf(ctx.ownerId);
      const instance = state.getSlot(ctx.mountId)?.instanceId;
      const args: [string?] = instance ? [instance] : [];
      let disposed = false;
      // 先监听后订阅，避免错过工具调用重放的首包。
      const stop = await api.onBridgeEvent(event => {
        if (!disposed && event.plugin_id === pluginId && event.channel === channel) handler(event.payload);
      });
      try {
        await api.bridgeSubscribe(pluginId, channel, ...args);
      } catch (error) {
        stop();
        throw error;
      }
      return () => {
        if (disposed) return;
        disposed = true;
        stop();
        void api.bridgeUnsubscribe(pluginId, channel, ...args).catch(() => {});
      };
    },
  };
}

/** 每个贡献固定自己的资源基目录，不能拿 mountId 代替 contributionId。 */
export function entryResourceResolver(pluginId: string, contributionId: string, instanceId?: string) {
  return async (path: string) => {
    const resource = instanceId
      ? await api.pluginReadEntryResource(pluginId, contributionId, path, instanceId)
      : await api.pluginReadEntryResource(pluginId, contributionId, path);
    return new TextDecoder().decode(new Uint8Array(resource.data));
  };
}
