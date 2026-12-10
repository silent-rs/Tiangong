import { renderDocsView } from './views/docs';
import { renderHomeView, type PlaygroundScenarioId, type PortalTab } from './views/home';
import { initPlayground } from './views/playground';

const viewHome = document.getElementById('view-home')!;
const viewDocs = document.getElementById('view-docs')!;
const viewPlayground = document.getElementById('view-playground')!;
const tabButtons = [...document.querySelectorAll<HTMLButtonElement>('.nav-tab[data-tab]')];
const themeBtn = document.getElementById('theme-btn')!;
const safeBtn = document.getElementById('safe-btn')!;
const safeBanner = document.getElementById('safe-banner')!;
const exitSafeBtn = document.getElementById('exit-safe-btn')!;
const mountCountBadge = document.getElementById('pg-mount-count')!;

let currentTab: PortalTab = 'home';

function syncThemeUi(theme: 'light' | 'dark'): void {
  themeBtn.textContent = theme === 'dark' ? '切换亮色' : '切换暗色';
}

function syncSafeModeUi(active: boolean): void {
  safeBanner.setAttribute('data-active', String(active));
  safeBtn.setAttribute('data-active', String(active));
  safeBtn.textContent = active ? '退出安全模式' : '安全模式';
}

const playground = initPlayground(viewPlayground, {
  onThemeChange: syncThemeUi,
  onSafeModeChange: syncSafeModeUi,
  onStatsChange(mountCount) {
    mountCountBadge.textContent = String(mountCount);
    mountCountBadge.hidden = mountCount === 0;
  },
});

const docs = renderDocsView(viewDocs, {
  onRunScenario: runInPlayground,
});

renderHomeView(viewHome, {
  onNavigate: switchTab,
  onRunScenario: runInPlayground,
});

function switchTab(tab: PortalTab, docSection?: string, updateHash = true): void {
  if (currentTab === 'playground' && tab !== 'playground') {
    // 离开 Playground 时关闭浮层，避免遮挡 Home / Docs
    playground.runtime.popovers.dismissAll();
  }
  currentTab = tab;

  viewHome.hidden = tab !== 'home';
  viewDocs.hidden = tab !== 'docs';
  viewPlayground.hidden = tab !== 'playground';

  tabButtons.forEach((btn) => {
    btn.setAttribute('aria-selected', String(btn.dataset.tab === tab));
  });

  if (tab === 'docs' && docSection) {
    requestAnimationFrame(() => docs.scrollToSection(docSection));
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

function runInPlayground(scenario: PlaygroundScenarioId): void {
  switchTab('playground');
  requestAnimationFrame(() => {
    playground.runScenario(scenario);
  });
}

function parseHashRoute(): { tab: PortalTab; docSection?: string } {
  const raw = window.location.hash.replace(/^#\/?/, '').trim();
  if (!raw || raw === 'home') return { tab: 'home' };
  if (raw === 'playground') return { tab: 'playground' };
  if (raw === 'docs') return { tab: 'docs' };
  if (raw.startsWith('docs/')) {
    return { tab: 'docs', docSection: raw.slice('docs/'.length) };
  }
  return { tab: 'home' };
}

tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab as PortalTab;
    switchTab(tab);
  });
});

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

window.addEventListener('keydown', (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.altKey && ev.key.toLowerCase() === 'r') {
    ev.preventDefault();
    playground.setSafeMode(!playground.engine.isSafeMode());
  }
});

// 初始化路由（默认 Home，也可直接通过 #docs / #playground 深链直达）
const initial = parseHashRoute();
switchTab(initial.tab, initial.docSection, false);
