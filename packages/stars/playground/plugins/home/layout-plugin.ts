import { defineStarPlugin, type StarPlugin } from '@stars';
import { attachPortalStyles } from '../../utils/portal-styles';

/**
 * Level 1 首页骨架插件（`home-layout`）：
 * - 接管 `<star-anchor name="portal.page.home" engine="portal">`；
 * - 本身不包含任何业务区块内容，只负责铺开 5 个独立的 2 级 `<star-anchor>` 子锚点及各自的 Light DOM 兜底；
 * - 任一 2 级或 3 级子插件卸载/崩溃时，仅该子锚点回退兜底，其余区块毫发无损！
 */
export function createHomeLayoutPlugin(): StarPlugin {
  return defineStarPlugin({
    id: 'home-layout',
    name: 'L1 首页嵌套锚点骨架插件',
    version: '1.0.0',
    trust: 'trusted',
    mounts: [
      {
        id: 'home-layout.shell',
        anchor: 'portal.page.home',
        op: 'replace',
        priority: 20,
        title: '首页嵌套骨架',
        render: {
          kind: 'element',
          render({ anchorElement }) {
            attachPortalStyles(anchorElement);
            const root = document.createElement('div');
            root.className = 'home-container home-nested-stack';
            root.innerHTML = `
              <star-anchor name="home.banner" engine="portal">
                <div class="slot-fallback">🧩 <code>home.banner</code> 插件已卸载或故障，当前显示骨架兜底</div>
              </star-anchor>

              <star-anchor name="home.hero" engine="portal">
                <div class="slot-fallback">
                  <strong>✦ 繁星（Stars）— <code>home.hero</code> 兜底视图</strong>
                  <span>2 级插件 <code>home-hero</code> 已停用或代码报错触发自动回退。修复右侧代码或重新启用即可瞬间恢复。</span>
                </div>
              </star-anchor>

              <star-anchor name="home.features" engine="portal">
                <div class="slot-fallback">🧩 <code>home.features</code> 插件已停用或回退</div>
              </star-anchor>

              <star-anchor name="home.arch" engine="portal">
                <div class="slot-fallback">🧩 <code>home.arch</code> 插件已停用或回退</div>
              </star-anchor>

              <star-anchor name="home.scenarios" engine="portal">
                <div class="slot-fallback">🧩 <code>home.scenarios</code> 插件已停用或回退</div>
              </star-anchor>
            `;
            return root;
          },
        },
      },
    ],
  });
}
