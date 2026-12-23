import { useMemo } from 'react';
import { useSlotContributions, type LoadedSlotContribution } from '@/hooks/useSlotContributions';
import { useStore } from '@/store/useStore';
import { PluginSandbox } from './PluginSandbox';

/** 主窗口组装普通会话的清单贡献，独立 Composer 不加载会话数据。 */
export function useSessionContributions() {
  const status = useSlotContributions('session.input-status');
  const actions = useSlotContributions('session.input-action');
  const before = useSlotContributions('session.before-input');
  const after = useSlotContributions('session.after-input');
  const [overlay] = useSlotContributions('session.input-overlay');
  const sessionId = useStore(s => s.activeSessionId);
  const workspace = useStore(s => s.sessionCwd || s.workspaceDir || null);
  return useMemo(() => {
    const render = (items: LoadedSlotContribution[], className?: string) => items.map(item => (
      <PluginSandbox key={`${item.plugin_id}:${item.contribution_id}`} pluginId={item.plugin_id}
        contributionId={item.contribution_id} sandbox={item.sandbox} html={item.html}
        sessionId={sessionId} workspace={workspace} className={className} />
    ));
    return {
      status: render(status, 'relative inline-flex h-5 shrink-0 items-center overflow-visible'),
      actions: render(actions, 'h-8 w-8 shrink-0 overflow-hidden'),
      before: render(before), after: render(after), overlay,
    };
  }, [status, actions, before, after, overlay, sessionId, workspace]);
}
