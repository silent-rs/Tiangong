export type ShadowBeforeClose = () => void | Promise<void>;

// 视图卸载只注销钩子，业务实例的关闭由原有标签管理器发起。
const handlers = new Map<string, Set<ShadowBeforeClose>>();

export function registerPluginBeforeClose(instanceId: string, handler: ShadowBeforeClose) {
  const group = handlers.get(instanceId) ?? new Set<ShadowBeforeClose>();
  handlers.set(instanceId, group);
  group.add(handler);
  return () => {
    group.delete(handler);
    if (!group.size && handlers.get(instanceId) === group) handlers.delete(instanceId);
  };
}

export async function runPluginBeforeClose(instanceId: string) {
  const snapshot = [...(handlers.get(instanceId) ?? [])];
  await Promise.all(snapshot.map(handler => handler()));
}
