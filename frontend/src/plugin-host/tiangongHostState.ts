import type { BridgeAdapter, BridgeCallContext, StarsEngine, StateSubscriptionHandle } from 'stars-ui';
import { isDesktopHost, isWebHost } from '@/api/host';
import { api } from '@/api/tauri';
import { selectCurrentInputCacheKey as currentId, useStore, type AppState } from '@/store/useStore';
import { liveTpsTracker } from '@/utils/tps';

// 仅显式列出的安全投影可绕过 IPC。新增状态域默认仍须经 Rust 白名单校验。
const PUBLIC_DOMAINS = new Set([
  'state.workbench',
  'state.session.runtime',
  'state.session.metrics',
  'state.workspace.status',
]);

const phase = (s: AppState) => s.runStatus === 'idle' ? 'idle' : s.streamingMessageId ? 'streaming' : 'executing';
const runtimeSummary = (s: AppState) => ({
  isNewConversation: s.isNewConversation,
  runPhase: phase(s),
  isGenerating: s.runStatus !== 'idle',
});
const workspace = (s: AppState) => s.sessionCwd || s.workspaceDir || null;

/** 只取明确允许的标量，不把 Zustand 对象、草稿、消息或工具参数交给插件。 */
function registerDomains(engine: StarsEngine) {
  const hub = engine.stateHub;
  const watch = (changed: (s: AppState, prev: AppState) => boolean) => (notify: () => void) =>
    useStore.subscribe((s, prev) => { if (changed(s, prev)) notify(); });
  const changedSession = (s: AppState, prev: AppState) => currentId(s) !== currentId(prev);
  const changedPhase = (s: AppState, prev: AppState) => changedSession(s, prev) || phase(s) !== phase(prev);

  hub.registerDomain('state.workbench', {
    getSnapshot: () => ({ centralMode: useStore.getState().centralMode, theme: engine.getTheme() }),
    subscribe(notify) {
      const stopStore = watch((s, prev) => s.centralMode !== prev.centralMode)(notify);
      let theme = engine.getTheme();
      const stopTheme = engine.subscribe(() => {
        if (theme === engine.getTheme()) return;
        theme = engine.getTheme();
        notify();
      });
      return () => { stopStore(); stopTheme(); };
    },
  });
  hub.registerDomain('state.session.runtime', {
    getSnapshot: () => runtimeSummary(useStore.getState()),
    subscribe: watch((s, prev) => phase(s) !== phase(prev) || s.isNewConversation !== prev.isNewConversation),
  });
  hub.registerDomain('state.workspace.status', {
    getSnapshot: () => ({ hasWorkspace: Boolean(workspace(useStore.getState())) }),
    subscribe: watch((s, prev) => Boolean(workspace(s)) !== Boolean(workspace(prev))),
  });
  hub.registerDomain('state.session.meta', {
    getSnapshot() {
      const s = useStore.getState();
      return { sessionId: currentId(s), isNewConversation: s.isNewConversation, runPhase: phase(s) };
    },
    subscribe: watch((s, prev) => changedPhase(s, prev) || s.isNewConversation !== prev.isNewConversation),
  });
  hub.registerDomain('state.workspace', {
    getSnapshot: () => ({ path: workspace(useStore.getState()) }),
    subscribe: watch((s, prev) => workspace(s) !== workspace(prev)),
  });
  hub.registerDomain('state.session.metrics', {
    getSnapshot() {
      const s = useStore.getState();
      const id = currentId(s);
      const sample = id && s.runStatus !== 'idle' ? liveTpsTracker.snapshot(id) : null;
      return { runPhase: phase(s), active: sample?.active ?? false, tps: sample?.tps ?? 0, elapsedMs: sample?.elapsedMs ?? null };
    },
    subscribe: watch(changedPhase),
    pollIntervalMs: 400,
  });
}

/** 窗口级适配。全局贡献跟随当前会话；Slot 即使投射到外部 DOM 也保留原会话归属。 */
export function createTiangongHostState(pluginIdOf: (owner: string) => string) {
  const slots = new Map<string, { sessionId?: string | null; visible: boolean; instanceId?: string }>();
  const subscriptions = new Set<{
    ctx: BridgeCallContext;
    refreshVisibility(): void;
    reauthorize?: () => Promise<void>;
    unsubscribe(): void;
  }>();
  let disposed = false;

  const subscribeState: NonNullable<BridgeAdapter['subscribeState']> = async (ctx, channel, handler, initial, hub) => {
    const requiresDesktop = channel === 'state.workspace' || channel === 'state.workspace.status';
    if (disposed || isWebHost() || (requiresDesktop && !isDesktopHost()) || !hub.hasDomain(channel)) {
      throw new Error(`当前宿主不支持状态域 ${channel}`);
    }
    let visible = initial;
    let source: StateSubscriptionHandle | undefined;
    let revision = 0;
    const scoped = channel !== 'state.workbench';
    const sessionId = scoped ? slots.get(ctx.mountId)?.sessionId ?? ctx.scopeId : undefined;
    const isVisible = () => visible && (slots.get(ctx.mountId)?.visible ?? true)
      && (!sessionId || sessionId === currentId(useStore.getState()));
    let stopScope: (() => void) | undefined;
    function connect(request: number) {
      const handle = hub.subscribe(channel, (payload) => {
        if (request === revision && isVisible()) handler(payload);
      }, isVisible());
      // 首包同步投递，回调中可能已经销毁视图。
      if (request !== revision) handle.unsubscribe();
      else source = handle;
    }
    async function authorize() {
      // 插件集变更后先停发，再复核。晚到的旧授权不得复活已销毁的视图。
      const request = ++revision;
      source?.unsubscribe();
      source = undefined;
      try {
        const instanceId = slots.get(ctx.mountId)?.instanceId;
        const pluginId = pluginIdOf(ctx.ownerId);
        if (instanceId) {
          await api.bridgeSubscribe(pluginId, channel, instanceId);
          // state.* 不由 Rust 推流，但独立弹窗会对所有成功订阅计数。鉴权后即归还，
          // 即使视图已卸载或另一轮授权已开始，也必须配对原标签。
          void api.bridgeUnsubscribe(pluginId, channel, instanceId).catch(error => {
            console.warn('[tiangong:stars] 释放状态订阅登记失败', error);
          });
        } else {
          await api.bridgeSubscribe(pluginId, channel);
        }
        if (request === revision) connect(request);
      } catch (error) {
        if (request !== revision) return;
        subscription.unsubscribe();
        throw error;
      }
    }
    const subscription = {
      ctx,
      reauthorize: PUBLIC_DOMAINS.has(channel) ? undefined : authorize,
      refreshVisibility() { source?.setVisible(isVisible()); },
      setVisible(next: boolean) { visible = next; subscription.refreshVisibility(); },
      unsubscribe() {
        if (!subscriptions.delete(subscription)) return;
        revision++;
        stopScope?.();
        source?.unsubscribe();
        source = undefined;
      },
    };
    subscriptions.add(subscription);
    if (sessionId) {
      // 即使两个会话的路径/指标相同，回到绑定会话也要补发首次快照。
      stopScope = useStore.subscribe((s, prev) => {
        if (currentId(s) !== currentId(prev)) subscription.refreshVisibility();
      });
    }
    if (subscription.reauthorize) await subscription.reauthorize();
    else connect(revision);
    return subscription;
  };

  function revalidate(event: Event) {
    const owner = (event as CustomEvent<{ pluginId?: string }>).detail?.pluginId;
    for (const sub of subscriptions) {
      if (!sub.reauthorize || (owner && owner !== pluginIdOf(sub.ctx.ownerId))) continue;
      void sub.reauthorize().catch(() => { /* 不再获准的订阅已关闭 */ });
    }
  }

  return {
    subscribeState,
    attach(engine: StarsEngine) {
      registerDomains(engine);
      window.addEventListener('tiangong:plugin-changed', revalidate);
    },
    getSlot: (id: string) => slots.get(id),
    setSlot(mountId: string, sessionId: string | null | undefined, visible: boolean, instanceId?: string) {
      slots.set(mountId, { sessionId, visible, instanceId });
      for (const sub of subscriptions) {
        if (sub.ctx.mountId === mountId) sub.refreshVisibility();
      }
    },
    removeSlot(mountId: string) {
      slots.delete(mountId);
      for (const sub of subscriptions) {
        if (sub.ctx.mountId === mountId) sub.unsubscribe();
      }
    },
    dispose() {
      disposed = true;
      window.removeEventListener('tiangong:plugin-changed', revalidate);
      for (const sub of subscriptions) sub.unsubscribe();
      slots.clear();
    },
  };
}
