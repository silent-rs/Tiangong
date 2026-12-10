import { defineStarPlugin, type StarPlugin } from '@stars';
import { attachPortalStyles } from '../utils/portal-styles';

export type PortalTab = 'home' | 'docs' | 'playground';

export type PlaygroundScenarioId =
  | 'insert-popover'
  | 'define-plugin'
  | 'llm-consult'
  | 'llm-consult-crash'
  | 'cross-plugin'
  | 'remote-plugin'
  | 'a2ui-dashboard';

export interface NavPluginOptions {
  getActiveTab: () => PortalTab;
  getPlaygroundMountCount: () => number;
}

/**
 * 门户导航栏自举插件：
 * - 以 `op: 'replace'` 无损接管 `<star-anchor name="portal.nav.tabs" engine="portal">`；
 * - 点击页签走 1 对 1 `CommandBus`（`portal.navigate`），状态同步走 1 对多 `EventBus`；
 * - 若门户开启安全模式，自动回退为 Light DOM 原生超链接导航，永不失联。
 */
export function createNavPlugin(options: NavPluginOptions): StarPlugin {
  return defineStarPlugin({
    id: 'stars-nav',
    name: '门户三页签导航插件',
    version: '1.0.0',
    trust: 'trusted',
    mounts: [
      {
        id: 'stars-nav.tabs',
        anchor: 'portal.nav.tabs',
        op: 'replace',
        priority: 20,
        title: '三页签导航栏',
        render: {
          kind: 'element',
          render({ anchorElement, bridge }) {
            attachPortalStyles(anchorElement);
            const nav = document.createElement('nav');
            nav.className = 'nav-tabs';
            nav.setAttribute('role', 'tablist');
            nav.setAttribute('aria-label', '繁星门户导航');

            const items: Array<{ tab: PortalTab; label: string }> = [
              { tab: 'home', label: 'Home' },
              { tab: 'docs', label: 'Docs' },
              { tab: 'playground', label: 'Playground' },
            ];

            const buttons = new Map<PortalTab, HTMLButtonElement>();
            const countBadge = document.createElement('span');
            countBadge.className = 'tab-count';

            const syncTabs = (active: PortalTab) => {
              for (const [tab, btn] of buttons.entries()) {
                btn.setAttribute('aria-selected', String(tab === active));
              }
            };

            const syncCount = (count: number) => {
              countBadge.textContent = String(count);
              countBadge.hidden = count === 0;
            };

            for (const item of items) {
              const btn = document.createElement('button');
              btn.type = 'button';
              btn.className = 'nav-tab';
              btn.setAttribute('role', 'tab');
              btn.dataset.tab = item.tab;
              btn.textContent = item.label;
              if (item.tab === 'playground') {
                btn.appendChild(countBadge);
              }
              btn.addEventListener('click', () => {
                void bridge.execute('portal.navigate', { tab: item.tab });
              });
              buttons.set(item.tab, btn);
              nav.appendChild(btn);
            }

            syncTabs(options.getActiveTab());
            syncCount(options.getPlaygroundMountCount());

            const stopRoute = bridge.on('portal.routeChanged', (raw) => {
              try {
                const data = JSON.parse(raw) as { tab?: PortalTab };
                if (data.tab) syncTabs(data.tab);
              } catch {
                // ignore malformed payload
              }
            });

            const stopStats = bridge.on('playground.statsChanged', (raw) => {
              try {
                const data = JSON.parse(raw) as { mountCount?: number };
                if (typeof data.mountCount === 'number') syncCount(data.mountCount);
              } catch {
                // ignore malformed payload
              }
            });

            return {
              element: nav,
              cleanup() {
                stopRoute();
                stopStats();
              },
            };
          },
        },
      },
    ],
  });
}
