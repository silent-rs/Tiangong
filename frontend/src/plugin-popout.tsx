import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { api, type PluginPopoutContext } from '@/api/tauri';
import { PluginAppTabContent } from '@/components/PluginAppTabContent';
import { TabPresentationButton } from '@/components/tabPresentation';
import { useTheme } from '@/hooks/useTheme';
import './index.css';

function PluginPopout() {
  useTheme();
  const [context, setContext] = useState<PluginPopoutContext>();
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    void api.pluginPopoutContext().then(
      (context) => { if (active) setContext(context); },
      (cause) => { if (active) setError(String(cause)); },
    );
    return () => { active = false; };
  }, []);
  const label = getCurrentWindow().label;
  return <main className="flex h-dvh min-w-0 flex-col overflow-hidden bg-background text-foreground">
    <header className="flex shrink-0 items-center justify-between border-b px-3 py-1">
      <span className="truncate text-sm">{context?.title || '插件 App'}</span>
      <TabPresentationButton popped onToggle={() => api.pluginPopoutReturn(label)} />
    </header>
    {context ? <PluginAppTabContent
      tab={{ id: context.key.instance_id, kind: 'plugin', title: context.title, url: '', created_at: '',
        plugin_id: context.key.plugin_id, contribution_id: context.key.contribution_id, sandbox: context.sandbox }}
      isActive sessionId={context.key.session_id} workspace={context.workspace}
      onRequestNew={() => void api.pluginPopoutNewTab().catch((cause) => setError(String(cause)))}
    /> : !error && <p className="p-4 text-sm text-muted-foreground">加载中…</p>}
    {error && <p role="alert" className="p-4 text-sm text-destructive">{error}</p>}
  </main>;
}

createRoot(document.getElementById('root')!).render(<PluginPopout />);
