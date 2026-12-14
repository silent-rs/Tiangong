import { api, type AppEntry } from '@/api/tauri';

// 只缓存展示标志，不保留 HTML。矩阵关闭时也要接收热更新失效通知。
const hidden = new Map<string, Promise<boolean>>();
const invalidate = () => hidden.clear();
window.addEventListener('tiangong:plugin-changed', invalidate);
if (import.meta.hot) import.meta.hot.dispose(() => window.removeEventListener('tiangong:plugin-changed', invalidate));

function isHidden(app: AppEntry): Promise<boolean> {
  if (app.sandbox === 'webview' || app.sandbox === 'native') return Promise.resolve(false);
  const key = `${app.plugin_id}:${app.contribution_id}`;
  const cached = hidden.get(key);
  if (cached) return cached;
  const check = api.pluginOpenEntry(app.plugin_id, app.contribution_id).then(html => {
    if (!html.includes('data-stars-hide-from-matrix')) return false;
    const template = document.createElement('template');
    template.innerHTML = html;
    return template.content.querySelector('meta[name="stars-ui"]')
      ?.getAttribute('data-stars-hide-from-matrix') === 'true';
  }).catch(() => {
    // 单个入口读取失败时保持旧版行为，允许下一次打开时重试。
    if (hidden.get(key) === check) hidden.delete(key);
    return false;
  });
  hidden.set(key, check);
  return check;
}

export async function listMatrixApps(refresh = false): Promise<AppEntry[]> {
  if (refresh) invalidate();
  const entries = await api.listExtensionApps();
  const flags = await Promise.all(entries.map(isHidden));
  return entries.filter((_, i) => !flags[i]);
}
