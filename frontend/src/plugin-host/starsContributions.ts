import type { StarMount, StarPluginContext, StarsHost } from 'stars-ui';

// 天工允许反向域名等 ID，Stars 的命令/事件命名空间只允许单段。
// 保留合法 ID，其余（含保留前缀）无损编码，IPC 始终使用原始 ID。
function ownerKey(id: string) {
  if (/^[a-z][a-z0-9_-]*$/.test(id) && !id.startsWith('tg-id-')) return id;
  return 'tg-id-' + Array.from(new TextEncoder().encode(id), b => b.toString(16).padStart(2, '0')).join('');
}

interface Owner {
  pluginId: string;
  views: Map<string, { spec: StarMount; stop?: () => void }>;
  context?: StarPluginContext;
}

/** 一个插件只安装一次。Slot、消息和全局入口分别持有自己的挂载租约。 */
export function createStarsContributions() {
  const owners = new Map<string, Owner>();
  function mount(host: StarsHost, spec: StarMount) {
    const id = ownerKey(spec.ownerId);
    let owner = owners.get(id);
    if (!owner) {
      const entry: Owner = { pluginId: spec.ownerId, views: new Map() };
      owners.set(id, entry);
      try {
        host.install({
          id,
          name: spec.ownerId,
          setup(ctx) {
            entry.context = ctx;
            ctx.onDispose(() => {
              entry.context = undefined;
              for (const view of entry.views.values()) view.stop = undefined;
            });
            for (const view of entry.views.values()) view.stop = ctx.mount(view.spec);
          },
        });
      } catch (error) {
        owners.delete(id);
        throw error;
      }
      owner = entry;
    }
    if (owner.views.has(spec.id)) throw new Error(`重复挂载 ${spec.id}`);
    const view = { spec, stop: undefined as (() => void) | undefined };
    owner.views.set(spec.id, view);
    const release = () => {
      if (owner.views.get(spec.id) !== view) return;
      owner.views.delete(spec.id);
      view.stop?.();
      if (!owner.views.size && owners.get(id) === owner) {
        host.uninstall(id);
        owners.delete(id);
      }
    };
    try { view.stop = owner.context?.mount(spec); }
    catch (error) { release(); throw error; }
    return release;
  }
  return {
    mount,
    pluginId: (ownerId: string) => owners.get(ownerId)?.pluginId ?? ownerId,
    clear: () => owners.clear(),
  };
}
