import { defineStarPlugin, type StarPlugin, type StarsEngine } from '@stars';
import type { CodeLanguage } from '../../utils/highlight';
import {
  HOME_ARCH_HTML,
  HOME_BANNER_HTML,
  HOME_FEATURES_HTML,
  HOME_HERO_BADGE_HTML,
  HOME_HERO_HTML,
  HOME_SCENARIOS_HTML,
  HOME_STYLE_CSS,
} from './templates';

export interface LiveEditablePluginSpec {
  id: string;
  label: string;
  level: string;
  pluginId: string;
  anchor: string;
  description: string;
  lang: CodeLanguage;
  defaultCode: string;
  /** 实时热更新该插件代码（直接调用 engine.use / engine.mount，抛错交由编辑器实时提示）。 */
  applyCode: (code: string) => void;
  /** 单独启用或卸载该嵌套插件（用于演示局部回退至骨架兜底槽）。 */
  setEnabled: (enabled: boolean) => void;
  isEnabled: () => boolean;
}

export interface HomeNestedBundle {
  plugins: StarPlugin[];
  editables: LiveEditablePluginSpec[];
}

/**
 * 构建 7 个独立的嵌套 Home 插件包（L2 区块插件 + L3 子锚点微件 + 受控样式插件），
 * 每个插件都可独立启停，并支持在右侧面板实时修改源码热更新左侧页面。
 */
export function createHomeNestedBundle(portalEngine: StarsEngine): HomeNestedBundle {
  const buildBanner = (html: string): StarPlugin =>
    defineStarPlugin({
      id: 'home-banner',
      name: 'L2 自举标识横幅插件',
      trust: 'sandboxed',
      mounts: [
        {
          id: 'home-banner.main',
          anchor: 'home.banner',
          op: 'replace',
          title: '自举横幅',
          render: { kind: 'iframe', autoSize: 'height', minHeight: 46, html },
        },
      ],
    });

  const buildHero = (html: string): StarPlugin =>
    defineStarPlugin({
      id: 'home-hero',
      name: 'L2 首页 Hero 插件（含 L3 嵌套子锚点）',
      trust: 'trusted',
      mounts: [
        {
          id: 'home-hero.main',
          anchor: 'home.hero',
          op: 'replace',
          title: '首页 Hero',
          render: { kind: 'shadow', html },
        },
      ],
    });

  const buildHeroBadge = (html: string): StarPlugin =>
    defineStarPlugin({
      id: 'home-hero-badge',
      name: 'L3 Hero 内嵌沙箱徽章插件',
      trust: 'sandboxed',
      mounts: [
        {
          id: 'home-hero-badge.main',
          anchor: 'home.hero.badge',
          op: 'insert',
          position: 'append',
          title: 'L3 沙箱徽章',
          render: { kind: 'iframe', autoSize: 'both', minWidth: 256, minHeight: 28, html },
        },
      ],
    });

  const buildFeatures = (html: string): StarPlugin =>
    defineStarPlugin({
      id: 'home-features',
      name: 'L2 核心架构特性卡片插件',
      trust: 'sandboxed',
      mounts: [
        {
          id: 'home-features.main',
          anchor: 'home.features',
          op: 'replace',
          title: '核心架构特性',
          render: { kind: 'iframe', autoSize: 'height', minHeight: 260, html },
        },
      ],
    });

  const buildArch = (html: string): StarPlugin =>
    defineStarPlugin({
      id: 'home-arch',
      name: 'L2 嵌套拓扑架构图插件',
      trust: 'sandboxed',
      mounts: [
        {
          id: 'home-arch.main',
          anchor: 'home.arch',
          op: 'replace',
          title: '嵌套拓扑图',
          render: { kind: 'iframe', autoSize: 'height', minHeight: 190, html },
        },
      ],
    });

  const buildScenarios = (html: string): StarPlugin =>
    defineStarPlugin({
      id: 'home-scenarios',
      name: 'L2 互动场景入口卡片插件',
      trust: 'sandboxed',
      mounts: [
        {
          id: 'home-scenarios.main',
          anchor: 'home.scenarios',
          op: 'replace',
          title: '场景入口',
          render: { kind: 'iframe', autoSize: 'height', minHeight: 165, html },
        },
      ],
    });

  const buildHomeStyle = (css: string): StarPlugin =>
    defineStarPlugin({
      id: 'home-style',
      name: 'L2 首页受控样式插件（css-guard）',
      trust: 'sandboxed',
      mounts: [
        {
          id: 'home-style.main',
          anchor: 'portal.page.home',
          op: 'style',
          title: '首页受控主题变量',
          css,
        },
      ],
    });

  const defs: Array<{
    id: string;
    label: string;
    level: string;
    anchor: string;
    description: string;
    lang: CodeLanguage;
    defaultCode: string;
    factory: (code: string) => StarPlugin;
  }> = [
    {
      id: 'home-hero',
      label: 'hero',
      level: 'L2 · Shadow (含 L3 锚点)',
      anchor: 'home.hero',
      description: '修改标题、文案或移动内部的 <star-anchor name="home.hero.badge">，左侧实时热更新',
      lang: 'html',
      defaultCode: HOME_HERO_HTML,
      factory: buildHero,
    },
    {
      id: 'home-hero-badge',
      label: 'hero.badge',
      level: 'L3 · 断网 Iframe',
      anchor: 'home.hero.badge',
      description: '嵌套在 home-hero 内部的 3 级断网 iframe 微件，可跨沙箱调用门户 CommandBus',
      lang: 'html',
      defaultCode: HOME_HERO_BADGE_HTML,
      factory: buildHeroBadge,
    },
    {
      id: 'home-style',
      label: 'style.css',
      level: 'L2 · op: style',
      anchor: 'portal.page.home',
      description: '受控局部 CSS（可改 --brand 颜色实时换肤，或写 ", body" 测试 css-guard 拦截）',
      lang: 'css',
      defaultCode: HOME_STYLE_CSS,
      factory: buildHomeStyle,
    },
    {
      id: 'home-features',
      label: 'features',
      level: 'L2 · 断网 Iframe',
      anchor: 'home.features',
      description: '6 大核心特性卡片区块（独立断网 iframe，支持增删卡片与实时改配色）',
      lang: 'html',
      defaultCode: HOME_FEATURES_HTML,
      factory: buildFeatures,
    },
    {
      id: 'home-arch',
      label: 'arch',
      level: 'L2 · 断网 Iframe',
      anchor: 'home.arch',
      description: '首页嵌套插件拓扑图区块（独立断网 iframe）',
      lang: 'html',
      defaultCode: HOME_ARCH_HTML,
      factory: buildArch,
    },
    {
      id: 'home-scenarios',
      label: 'scenarios',
      level: 'L2 · 断网 Iframe',
      anchor: 'home.scenarios',
      description: '底部一键直达 Playground 互动场景卡片区块',
      lang: 'html',
      defaultCode: HOME_SCENARIOS_HTML,
      factory: buildScenarios,
    },
    {
      id: 'home-banner',
      label: 'banner',
      level: 'L2 · 断网 Iframe',
      anchor: 'home.banner',
      description: '顶部 3 层嵌套自举声明横幅区块',
      lang: 'html',
      defaultCode: HOME_BANNER_HTML,
      factory: buildBanner,
    },
  ];

  const currentCodeMap = new Map<string, string>();
  for (const d of defs) currentCodeMap.set(d.id, d.defaultCode);

  const isPluginInstalled = (pluginId: string): boolean =>
    portalEngine.listPlugins().some((p) => p.id === pluginId);

  const editables: LiveEditablePluginSpec[] = defs.map((d) => ({
    id: d.id,
    label: d.label,
    level: d.level,
    pluginId: d.id,
    anchor: d.anchor,
    description: d.description,
    lang: d.lang,
    defaultCode: d.defaultCode,
    applyCode(code: string) {
      currentCodeMap.set(d.id, code);
      portalEngine.use(d.factory(code));
    },
    setEnabled(enabled: boolean) {
      if (enabled) {
        portalEngine.use(d.factory(currentCodeMap.get(d.id) ?? d.defaultCode));
      } else {
        portalEngine.unuse(d.id);
      }
    },
    isEnabled: () => isPluginInstalled(d.id),
  }));

  return {
    plugins: defs.map((d) => d.factory(d.defaultCode)),
    editables,
  };
}
