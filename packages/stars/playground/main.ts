import { bootstrapStars } from '@stars';
import { openUILab } from './views/ui-lab';
import uiLabRaw from './views/ui-lab.ts?raw';
import { createDocsNestedBundles, createDocsPlugin } from './plugins/docs-plugin';
import { createHomeLayoutPlugin } from './plugins/home/layout-plugin';
import { createHomeNestedBundle } from './plugins/home/nested-plugins';
import { createNavPlugin, type PlaygroundScenarioId, type PortalTab } from './plugins/nav-plugin';
import {
  createSourceDrawerPlugin,
  type PageSourceConfig,
} from './plugins/source-drawer-plugin';
import { initPlayground } from './views/playground';

// 通过 Vite `?raw` 直接读取各页面与框架适配器的真实源码
import indexHtmlRaw from './index.html?raw';
import mainTsRaw from './main.ts?raw';
import homeLayoutRaw from './plugins/home/layout-plugin.ts?raw';
import homeNestedRaw from './plugins/home/nested-plugins.ts?raw';
import navPluginRaw from './plugins/nav-plugin.ts?raw';
import docsPluginRaw from './plugins/docs-plugin.ts?raw';
import docsPagesRaw from './plugins/docs/pages.ts?raw';
import sourceDrawerRaw from './plugins/source-drawer-plugin.ts?raw';
import playgroundTsRaw from './views/playground.ts?raw';
import reactAdapterRaw from '../src/adapters/react.ts?raw';
import vueAdapterRaw from '../src/adapters/vue.ts?raw';
import universalAdapterRaw from '../src/adapters/universal.ts?raw';
import remoteLoaderRaw from '../src/remote/loader.ts?raw';

const viewHome = document.getElementById('view-home')!;
const viewDocs = document.getElementById('view-docs')!;
const viewPlayground = document.getElementById('view-playground')!;
const themeBtn = document.getElementById('theme-btn')!;
const safeBtn = document.getElementById('safe-btn')!;
const safeBanner = document.getElementById('safe-banner')!;
const exitSafeBtn = document.getElementById('exit-safe-btn')!;
const portalSafeBanner = document.getElementById('portal-safe-banner')!;
const exitPortalSafeBtn = document.getElementById('exit-portal-safe-btn')!;

let currentTab: PortalTab = 'home';
let playgroundMountCount = 0;

// ── 1. 启动「门户自举引擎」（具名 engineId: 'portal'）──

const portalRuntime = bootstrapStars({
  engineId: 'portal',
  rootAnchor: 'portal.root',
  protectedAnchors: ['portal.security.guard'],
});
const { engine: portalEngine } = portalRuntime;

// ── 2. 启动独立的「Playground 实验引擎」（默认引擎，与门户自举引擎完全隔离）──

function syncThemeUi(theme: 'light' | 'dark'): void {
  themeBtn.textContent = theme === 'dark' ? '切换亮色' : '切换暗色';
  portalEngine.setTheme(theme);
}

function syncSafeModeUi(active: boolean): void {
  safeBanner.setAttribute('data-active', String(active));
  safeBtn.setAttribute('data-active', String(active));
  safeBtn.textContent = active ? '退出安全模式' : '安全模式';
}

function syncPortalSafeModeUi(active: boolean): void {
  portalSafeBanner.setAttribute('data-active', String(active));
}

const playground = initPlayground(viewPlayground, {
  onThemeChange: syncThemeUi,
  onSafeModeChange: syncSafeModeUi,
  onStatsChange(mountCount) {
    playgroundMountCount = mountCount;
    portalEngine.eventBus.emitHost('playground.statsChanged', { mountCount });
  },
});

// ── 3. 注册门户宿主级 CommandBus 命令 ──

const lab = document.getElementById('ui-lab')!;
const frame = viewPlayground.querySelector<HTMLElement>('.pg-frame')!;
let closeLab: (() => void) | undefined;
let labQueue = Promise.resolve();
function switchTab(tab: PortalTab, docSection?: string, updateHash = true): void {
  const experiment = tab === 'playground' && docSection === 'ui';
  lab.hidden = !experiment;
  frame.hidden = experiment;
  labQueue = labQueue.then(async () => {
    if (experiment) closeLab ??= await openUILab(lab, playground.engine);
    else { closeLab?.(); closeLab = undefined; }
  }).catch(error => { lab.textContent = `实验启动失败：${String(error)}`; });
  if (currentTab === 'playground' && tab !== 'playground') {
    playground.runtime.popovers.dismissAll();
  }
  currentTab = tab;

  viewHome.hidden = tab !== 'home';
  viewDocs.hidden = tab !== 'docs';
  viewPlayground.hidden = tab !== 'playground';

  portalEngine.eventBus.emitHost('portal.routeChanged', { tab, docSection });

  if (tab === 'docs' && docSection) {
    requestAnimationFrame(() => {
      void portalEngine.commands
        .execute(
          { ownerId: '__host__', mountId: 'portal:router', anchor: 'portal.root', trust: 'trusted' },
          'stars-docs.scrollTo',
          { section: docSection },
        )
        .catch(() => {});
    });
  }
  if (tab === 'playground') {
    requestAnimationFrame(() => playground.engine.refreshAllAnchors());
  }

  if (updateHash) {
    const nextHash = tab === 'docs' && docSection ? `#docs/${docSection}` : `#${tab}`;
    if (window.location.hash !== nextHash) {
      history.replaceState(null, '', nextHash);
    }
  }
}

portalEngine.commands.registerHost(
  'portal.navigate',
  (args) => {
    const obj = (args && typeof args === 'object' ? args : {}) as {
      tab?: PortalTab;
      section?: string;
    };
    const tab: PortalTab =
      obj.tab === 'docs' || obj.tab === 'playground' || obj.tab === 'home' ? obj.tab : 'home';
    switchTab(tab, obj.section);
    return { ok: true, tab, section: obj.section };
  },
  { title: '切换门户页签（Home / Docs / Playground）' },
);

portalEngine.commands.registerHost(
  'portal.runScenario',
  (args) => {
    const scenario =
      args && typeof args === 'object' && 'scenario' in args
        ? ((args as { scenario?: PlaygroundScenarioId }).scenario ?? 'insert-popover')
        : 'insert-popover';
    switchTab('playground');
    requestAnimationFrame(() => playground.runScenario(scenario));
    return { ok: true, scenario };
  },
  { title: '跳转至 Playground 并执行指定演练场景' },
);

portalEngine.commands.registerHost(
  'portal.toggleTheme',
  () => {
    const next = playground.engine.getTheme() === 'dark' ? 'light' : 'dark';
    playground.applyTheme(next);
    return { theme: next };
  },
  { title: '同步切换整站亮暗主题' },
);

portalEngine.commands.registerHost(
  'portal.toggleSource',
  (args, caller) => portalEngine.commands.execute(caller, 'stars-source.toggle', args),
  { title: '展开或隐藏当前页面的繁星自举源码' },
);

portalEngine.commands.registerHost(
  'portal.togglePortalSafeMode',
  () => {
    const next = !portalEngine.isSafeMode();
    portalEngine.setSafeMode(next);
    syncPortalSafeModeUi(next);
    return { safeMode: next };
  },
  { title: '切换门户自举安全模式（演示整站回退至 Light DOM）' },
);

// ── 4. 装配各页面自举插件，并按页签隔离源码面板上下文 ──

const homeNested = createHomeNestedBundle(portalEngine);
const docsNested = createDocsNestedBundles(portalEngine);

portalEngine.use(
  createNavPlugin({
    getActiveTab: () => currentTab,
    getPlaygroundMountCount: () => playgroundMountCount,
  }),
);
portalEngine.use(createHomeLayoutPlugin());
for (const plugin of homeNested.plugins) {
  portalEngine.use(plugin);
}
portalEngine.use(createDocsPlugin());
for (const plugin of docsNested.plugins) {
  portalEngine.use(plugin);
}

const PAGE_SOURCE_CONFIGS: Record<PortalTab, PageSourceConfig> = {
  home: {
    pageLabel: 'Home 自举源码 · 实时编辑',
    inspectEngine: portalEngine,
    inspectLabel: 'portal.inspect()',
    defaultTargetId: 'home-hero',
    editables: homeNested.editables,
    files: [
      {
        id: 'home-layout.ts',
        label: 'layout.ts',
        description: 'Home L1 骨架插件（plugins/home/layout-plugin.ts）：只声明 5 个 <star-anchor> 子锚点与兜底槽',
        lang: 'ts',
        code: homeLayoutRaw,
      },
      {
        id: 'nested-plugins.ts',
        label: 'nested-plugins.ts',
        description: 'Home L2 / L3 独立嵌套插件装配与热更新工厂',
        lang: 'ts',
        code: homeNestedRaw,
      },
      {
        id: 'source-drawer-plugin.ts',
        label: 'source-drawer.ts',
        description: '右侧实时编辑器自身也是通过 defineStarPlugin 挂载的插件',
        lang: 'ts',
        code: sourceDrawerRaw,
      },
      {
        id: 'main.ts',
        label: 'main.ts',
        description: '门户双引擎启动与 Home 嵌套插件装配入口',
        lang: 'ts',
        code: mainTsRaw,
      },
    ],
  },
  docs: {
    pageLabel: 'Docs 自举源码 · 独立分章',
    inspectEngine: portalEngine,
    inspectLabel: 'portal.inspect()',
    defaultTargetId: 'docs-plugin.ts',
    editables: docsNested.editables,
    files: [
      {
        id: 'docs-plugin.ts',
        label: 'docs-plugin.ts',
        description: 'Docs 多页自举插件：分组目录、独立分章切换、上下章翻页与 Hash 同步',
        lang: 'ts',
        code: docsPluginRaw,
      },
      {
        id: 'docs/pages.ts',
        label: 'pages.ts',
        description: 'Docs 10 个独立章节页面定义（含 React / Vue / 通用框架插件开发指南）',
        lang: 'ts',
        code: docsPagesRaw,
      },
      {
        id: 'adapters/react.ts',
        label: 'adapters/react.ts',
        description: '零依赖 React 插件适配器（createReactAdapter + createReactGuestHooks）',
        lang: 'ts',
        code: reactAdapterRaw,
      },
      {
        id: 'adapters/vue.ts',
        label: 'adapters/vue.ts',
        description: '零依赖 Vue 3 插件适配器（createVueAdapter + createVueGuestComposables）',
        lang: 'ts',
        code: vueAdapterRaw,
      },
      {
        id: 'adapters/universal.ts',
        label: 'adapters/universal.ts',
        description: '通用框架适配器工厂与单文件打包产物 iframe 组装器',
        lang: 'ts',
        code: universalAdapterRaw,
      },
      {
        id: 'remote/loader.ts',
        label: 'remote/loader.ts',
        description: '在线插件加载器（方案 1 拉取+SHA-256 SRI+缓存 / 方案 2 托管 URL 校验）',
        lang: 'ts',
        code: remoteLoaderRaw,
      },
      {
        id: 'nav-plugin.ts',
        label: 'nav-plugin.ts',
        description: '三页签导航插件（CommandBus 路由切换 + EventBus 激活态同步）',
        lang: 'ts',
        code: navPluginRaw,
      },
      {
        id: 'index.html',
        label: 'index.html',
        description: '原生 <star-anchor name="portal.page.docs" engine="portal"> 壳与兜底视图',
        lang: 'html',
        code: indexHtmlRaw,
      },
    ],
  },
  playground: {
    pageLabel: 'Playground 实验台源码',
    inspectEngine: playground.engine,
    inspectLabel: 'playground.inspect()',
    defaultTargetId: 'playground.ts',
    editables: [],
    files: [
      {
        id: 'playground.ts',
        label: 'playground.ts',
        description: 'Playground 独立实验引擎：五算子、日报插件包、LLM 咨询回流与跨插件协作源码',
        lang: 'ts',
        code: playgroundTsRaw,
      },
      {
        id: 'ui-lab.ts', label: 'ui-lab.ts', description: '根节点 UI 引用、独立实例与事件映射对照实验',
        lang: 'ts', code: uiLabRaw,
      },
      {
        id: 'main.ts',
        label: 'main.ts',
        description: '双引擎隔离配置（门户 engineId="portal" 与 Playground 默认引擎互不干扰）',
        lang: 'ts',
        code: mainTsRaw,
      },
      {
        id: 'index.html',
        label: 'index.html',
        description: 'Playground 模拟宿主工作台 HTML 锚点结构',
        lang: 'html',
        code: indexHtmlRaw,
      },
    ],
  },
};

portalEngine.use(
  createSourceDrawerPlugin({
    portalEngine,
    pages: PAGE_SOURCE_CONFIGS,
    initialOpen: true,
    getActiveTab: () => currentTab,
  }),
);

// ── 5. 宿主级逃生按钮、主题与 Hash 路由同步 ──

function parseHashRoute(): { tab: PortalTab; docSection?: string } {
  const raw = window.location.hash.replace(/^#\/?/, '').trim();
  if (!raw || raw === 'home') return { tab: 'home' };
  if (raw === 'playground/ui') return { tab: 'playground', docSection: 'ui' };
  if (raw === 'playground') return { tab: 'playground' };
  if (raw === 'docs') return { tab: 'docs' };
  if (raw.startsWith('docs/')) {
    return { tab: 'docs', docSection: raw.slice('docs/'.length) };
  }
  return { tab: 'home' };
}

document.getElementById('brand-home')!.addEventListener('click', () => {
  switchTab('home');
});

window.addEventListener('hashchange', () => {
  const { tab, docSection } = parseHashRoute();
  switchTab(tab, docSection, false);
});

themeBtn.addEventListener('click', () => {
  const next = playground.engine.getTheme() === 'dark' ? 'light' : 'dark';
  playground.applyTheme(next);
});

safeBtn.addEventListener('click', () => {
  playground.setSafeMode(!playground.engine.isSafeMode());
});

exitSafeBtn.addEventListener('click', () => {
  playground.setSafeMode(false);
});

exitPortalSafeBtn.addEventListener('click', () => {
  portalEngine.setSafeMode(false);
  syncPortalSafeModeUi(false);
});

window.addEventListener('keydown', (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.altKey && ev.key.toLowerCase() === 'r') {
    ev.preventDefault();
    playground.setSafeMode(!playground.engine.isSafeMode());
  }
});

const initial = parseHashRoute();
switchTab(initial.tab, initial.docSection, false);
