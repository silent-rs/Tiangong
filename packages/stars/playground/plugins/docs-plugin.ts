import { defineStarPlugin, type StarPlugin, type StarsEngine } from '@stars';
import { bindCopyButtons, escapeHtml as esc } from '../utils/highlight';
import { attachPortalStyles } from '../utils/portal-styles';
import { DOC_PAGES, type DocPageDef } from './docs/pages';
import type { LiveEditablePluginSpec } from './home/nested-plugins';
import type { PlaygroundScenarioId } from './nav-plugin';

export const DOCS_LIVE_SANDBOX_HTML = `<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: system-ui, -apple-system, sans-serif;
    color: hsl(var(--host-foreground, 222 47% 11%)); font-size: 12px;
  }
  .box {
    border: 1px solid rgba(99, 102, 241, 0.4); border-radius: 10px;
    padding: 10px 12px; background: rgba(99, 102, 241, 0.06);
  }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .btns { display: flex; gap: 6px; flex-wrap: wrap; }
  button {
    padding: 5px 10px; border-radius: 7px; cursor: pointer; font-size: 11.5px; font-weight: 500;
    border: 1px solid rgba(99, 102, 241, 0.45); background: rgba(99, 102, 241, 0.14); color: inherit;
  }
  button:hover { background: rgba(99, 102, 241, 0.24); }
  pre {
    margin: 8px 0 0; padding: 7px 9px; border-radius: 7px; font-size: 11px;
    background: rgba(15, 23, 42, 0.08); white-space: pre-wrap; word-break: break-all;
  }
</style>
<div class="box">
  <div class="row">
    <strong>🧪 文档内嵌实时沙箱（断网 iframe → MessagePort → portalEngine.commands）</strong>
    <div class="btns">
      <button id="b-list">枚举门户命令</button>
      <button id="b-theme">切换整站主题</button>
      <button id="b-edit">✏️ 编辑本沙箱</button>
    </div>
  </div>
  <pre id="out">点击上方按钮，从这个隔离 iframe 内直接调用门户 CommandBus…</pre>
</div>
<script>
  const out = document.getElementById('out');
  document.getElementById('b-list').onclick = async () => {
    const list = await window.stars.listCommands();
    out.textContent = '当前门户在线命令 (' + list.length + '):\\n' + list.map(c => '• ' + c.id + ' ← ' + c.ownerId).join('\\n');
    window.stars.reportSize();
  };
  document.getElementById('b-theme').onclick = async () => {
    const res = await window.stars.execute('portal.toggleTheme');
    out.textContent = '✅ 调用 portal.toggleTheme 返回: ' + JSON.stringify(res);
    window.stars.reportSize();
  };
  document.getElementById('b-edit').onclick = async () => {
    await window.stars.execute('portal.toggleSource', { file: 'docs-live-sandbox', forceOpen: true });
    out.textContent = '✅ 已在右侧打开本沙箱的实时编辑器，修改代码可立即热更新本卡片！';
    window.stars.reportSize();
  };
</script>`;

export const DOCS_FRAMEWORK_DEMO_HTML = `<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; font-family: system-ui, -apple-system, sans-serif;
    color: hsl(var(--host-foreground, 222 47% 11%)); font-size: 12px;
  }
  .card {
    border: 1px solid rgba(14, 165, 233, 0.4); border-radius: 10px;
    padding: 12px 14px; background: rgba(14, 165, 233, 0.06);
  }
  .top { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
  .tabs { display: inline-flex; gap: 5px; }
  button {
    padding: 4px 10px; border-radius: 7px; cursor: pointer; font-size: 11.5px; font-weight: 600;
    border: 1px solid hsl(var(--host-border, 214 32% 91%));
    background: hsl(var(--host-card, 0 0% 100%)); color: inherit;
  }
  button.active { border-color: #0ea5e9; background: rgba(14, 165, 233, 0.16); color: #0284c7; }
  .meta { font-size: 12px; line-height: 1.6; opacity: 0.9; }
  .foot { display: flex; gap: 6px; margin-top: 9px; flex-wrap: wrap; }
</style>
<div class="card">
  <div class="top">
    <strong>⚡ 多框架零依赖适配速览（本卡片本身是繁星 iframe 沙箱）</strong>
    <div class="tabs">
      <button class="active" data-fw="react">React 18/19</button>
      <button data-fw="vue">Vue 3</button>
      <button data-fw="universal">Svelte / Solid / 任意</button>
    </div>
  </div>
  <div class="meta" id="desc"></div>
  <div class="foot">
    <button id="open-src">&lt;/&gt; 在右侧查看适配器源码</button>
    <button id="edit-me">✏️ 实时编辑本演练卡</button>
  </div>
</div>
<script>
  const info = {
    react: {
      file: 'adapters/react.ts',
      text: 'React：宿主内嵌用 createReactAdapter({ createElement, createRoot }) 一行挂载组件；沙箱 iframe 内用 createReactGuestHooks(React) 获得 useStars / useStarState / useStarCommand。',
    },
    vue: {
      file: 'adapters/vue.ts',
      text: 'Vue 3：宿主内嵌用 createVueAdapter({ createApp, h, reactive }) 细粒度响应主题/上下文更新；沙箱 iframe 内用 createVueGuestComposables 获得响应式 Ref Composables。',
    },
    universal: {
      file: 'adapters/universal.ts',
      text: '任意框架：用 createFrameworkAdapter({ mount }) 5 行接入 Svelte / Solid / Preact；用 buildBundledIframeSpec({ js, css }) 把任意框架构建产物封装为断网 iframe 沙箱。',
    },
  };
  let cur = 'react';
  const desc = document.getElementById('desc');
  function sync() {
    desc.textContent = info[cur].text;
    document.querySelectorAll('[data-fw]').forEach((b) => b.classList.toggle('active', b.dataset.fw === cur));
    window.stars.reportSize();
  }
  document.querySelectorAll('[data-fw]').forEach((b) => {
    b.onclick = () => { cur = b.dataset.fw; sync(); };
  });
  document.getElementById('open-src').onclick = () =>
    window.stars.execute('portal.toggleSource', { file: info[cur].file, forceOpen: true });
  document.getElementById('edit-me').onclick = () =>
    window.stars.execute('portal.toggleSource', { file: 'docs-framework-demo', forceOpen: true });
  sync();
</script>`;

/** 构建嵌在 Docs 第 7 章（跨区协作）与第 5 章（多框架开发）的 2 个独立实时可编辑沙箱插件。 */
export function createDocsNestedBundles(portalEngine: StarsEngine): {
  plugins: StarPlugin[];
  editables: LiveEditablePluginSpec[];
} {
  let sandboxHtml = DOCS_LIVE_SANDBOX_HTML;
  let frameworkHtml = DOCS_FRAMEWORK_DEMO_HTML;

  const buildSandbox = (html: string): StarPlugin =>
    defineStarPlugin({
      id: 'docs-live-sandbox',
      name: 'Docs 跨区协作内嵌沙箱插件',
      trust: 'sandboxed',
      mounts: [
        {
          id: 'docs-live-sandbox.main',
          anchor: 'docs.live.sandbox',
          op: 'replace',
          title: '文档内嵌 CommandBus 实时沙箱',
          render: { kind: 'iframe', autoSize: 'height', minHeight: 88, html },
        },
      ],
    });

  const buildFrameworkDemo = (html: string): StarPlugin =>
    defineStarPlugin({
      id: 'docs-framework-demo',
      name: 'Docs 多框架速览演练插件',
      trust: 'sandboxed',
      mounts: [
        {
          id: 'docs-framework-demo.main',
          anchor: 'docs.framework.demo',
          op: 'replace',
          title: '多框架适配速览卡',
          render: { kind: 'iframe', autoSize: 'height', minHeight: 112, html },
        },
      ],
    });

  return {
    plugins: [buildSandbox(sandboxHtml), buildFrameworkDemo(frameworkHtml)],
    editables: [
      {
        id: 'docs-framework-demo',
        label: 'framework-demo',
        level: 'L2 · 多框架页内嵌',
        pluginId: 'docs-framework-demo',
        anchor: 'docs.framework.demo',
        description: '嵌在「05 使用 React / Vue / 任意框架开发插件」页中的实时互动卡片',
        lang: 'html',
        defaultCode: DOCS_FRAMEWORK_DEMO_HTML,
        applyCode(code: string) {
          frameworkHtml = code;
          portalEngine.use(buildFrameworkDemo(code));
        },
        setEnabled(enabled: boolean) {
          if (enabled) portalEngine.use(buildFrameworkDemo(frameworkHtml));
          else portalEngine.unuse('docs-framework-demo');
        },
        isEnabled: () => portalEngine.listPlugins().some((p) => p.id === 'docs-framework-demo'),
      },
      {
        id: 'docs-live-sandbox',
        label: 'live-sandbox',
        level: 'L2 · 跨区协作页内嵌',
        pluginId: 'docs-live-sandbox',
        anchor: 'docs.live.sandbox',
        description: '嵌在「07 跨区协作」页中的实时断网 iframe 沙箱，修改即刻热更新',
        lang: 'html',
        defaultCode: DOCS_LIVE_SANDBOX_HTML,
        applyCode(code: string) {
          sandboxHtml = code;
          portalEngine.use(buildSandbox(code));
        },
        setEnabled(enabled: boolean) {
          if (enabled) portalEngine.use(buildSandbox(sandboxHtml));
          else portalEngine.unuse('docs-live-sandbox');
        },
        isEnabled: () => portalEngine.listPlugins().some((p) => p.id === 'docs-live-sandbox'),
      },
    ],
  };
}

/**
 * 繁星开发文档（Docs）自举插件（独立分章页面模式）：
 * - 每个章节都是独立页面（左侧分组目录筛选切换 + 底部上一章/下一章卡片 + URL Hash `#docs/<pageId>` 同步）；
 * - 切到对应章节时，页面内嵌的 `<star-anchor>` 子插件自动按需挂载、离开自动卸载。
 */
export function createDocsPlugin(): StarPlugin {
  let activePageId = DOC_PAGES[0].id;
  let openPageFn: ((pageId: string, syncHash?: boolean) => void) | null = null;

  return defineStarPlugin({
    id: 'stars-docs',
    name: '繁星多页文档自举插件',
    version: '2.0.0',
    trust: 'trusted',
    commands: {
      scrollTo: {
        title: '切换到指定文档章节页面',
        handler(args) {
          const section =
            args && typeof args === 'object' && 'section' in args
              ? String((args as { section?: unknown }).section ?? '')
              : String(args ?? '');
          if (section && openPageFn) {
            openPageFn(section, false);
          }
          return { ok: true, page: activePageId };
        },
      },
    },
    mounts: [
      {
        id: 'stars-docs.page',
        anchor: 'portal.page.docs',
        op: 'replace',
        priority: 20,
        title: '繁星多页开发文档',
        render: {
          kind: 'element',
          render({ anchorElement, bridge }) {
            attachPortalStyles(anchorElement);
            const wrapper = document.createElement('div');
            wrapper.className = 'docs-layout';

            // 按分组构建左侧目录
            const groups = new Map<string, DocPageDef[]>();
            for (const page of DOC_PAGES) {
              const list = groups.get(page.group) ?? [];
              list.push(page);
              groups.set(page.group, list);
            }

            const tocGroupsHtml = [...groups.entries()]
              .map(
                ([groupName, pages]) => `
                  <div class="docs-toc-group" data-group-box>
                    <div class="docs-toc-group-title">${esc(groupName)}</div>
                    ${pages
                      .map(
                        (p) =>
                          `<button type="button" class="docs-toc-btn" data-page-id="${p.id}" data-keywords="${esc(p.keywords)}" data-active="${p.id === activePageId}">
                            <span class="docs-toc-num">${p.num}</span>
                            <span class="docs-toc-label">${esc(p.title)}</span>
                          </button>`,
                      )
                      .join('')}
                  </div>
                `,
              )
              .join('');

            wrapper.innerHTML = `
              <aside class="docs-sidebar">
                <input type="search" class="docs-search" id="docs-search-input" placeholder="搜索文档页面（如 React / Vue / CSS）…" />
                <nav class="docs-toc" id="docs-toc">${tocGroupsHtml}</nav>
              </aside>
              <article class="docs-content" id="docs-scroll-root">
                <div class="docs-inner" id="docs-page-stage"></div>
              </article>
            `;

            const scrollRoot = wrapper.querySelector('#docs-scroll-root') as HTMLElement;
            const stage = wrapper.querySelector('#docs-page-stage') as HTMLElement;
            const searchInput = wrapper.querySelector('#docs-search-input') as HTMLInputElement;
            const tocButtons = [...wrapper.querySelectorAll<HTMLButtonElement>('.docs-toc-btn')];
            const groupBoxes = [...wrapper.querySelectorAll<HTMLElement>('[data-group-box]')];

            const renderPage = (pageId: string, syncHash = true) => {
              const idx = DOC_PAGES.findIndex((p) => p.id === pageId);
              const page = idx >= 0 ? DOC_PAGES[idx] : DOC_PAGES[0];
              const pageIdx = idx >= 0 ? idx : 0;
              activePageId = page.id;

              tocButtons.forEach((btn) => {
                btn.setAttribute('data-active', String(btn.dataset.pageId === page.id));
              });

              const prev = pageIdx > 0 ? DOC_PAGES[pageIdx - 1] : null;
              const next = pageIdx < DOC_PAGES.length - 1 ? DOC_PAGES[pageIdx + 1] : null;

              const actionBtnHtml = page.action
                ? page.action.kind === 'scenario'
                  ? `<button type="button" class="btn brand" data-doc-scenario="${esc(page.action.target)}">${esc(page.action.label)}</button>`
                  : `<button type="button" class="btn" data-doc-source="${esc(page.action.target)}">${esc(page.action.label)}</button>`
                : '';

              stage.innerHTML = `
                <div class="doc-page-header">
                  <div class="doc-breadcrumb">
                    <span>Docs</span>
                    <span>/</span>
                    <span>${esc(page.group)}</span>
                    <span>/</span>
                    <strong>${page.num} ${esc(page.title)}</strong>
                  </div>
                  <div class="doc-title-row">
                    <h1>${esc(page.title)}</h1>
                    ${actionBtnHtml}
                  </div>
                  <p class="doc-page-summary">${esc(page.summary)}</p>
                </div>

                <div class="doc-page-body doc-section">
                  ${page.renderBody()}
                </div>

                <nav class="doc-pager" aria-label="章节翻页">
                  ${
                    prev
                      ? `<button type="button" class="doc-pager-card prev" data-jump-page="${prev.id}">
                          <span class="doc-pager-dir">← 上一章</span>
                          <strong>${prev.num} ${esc(prev.title)}</strong>
                        </button>`
                      : `<div></div>`
                  }
                  ${
                    next
                      ? `<button type="button" class="doc-pager-card next" data-jump-page="${next.id}">
                          <span class="doc-pager-dir">下一章 →</span>
                          <strong>${next.num} ${esc(next.title)}</strong>
                        </button>`
                      : `<div></div>`
                  }
                </nav>
              `;

              bindCopyButtons(stage);
              scrollRoot.scrollTop = 0;

              stage.querySelectorAll<HTMLElement>('[data-jump-page]').forEach((el) => {
                el.addEventListener('click', () => {
                  const target = el.getAttribute('data-jump-page');
                  if (target) renderPage(target, true);
                });
              });

              stage.querySelectorAll<HTMLElement>('[data-doc-scenario]').forEach((el) => {
                el.addEventListener('click', () => {
                  const scenario = el.getAttribute('data-doc-scenario') as PlaygroundScenarioId;
                  void bridge.execute('portal.runScenario', { scenario });
                });
              });

              stage.querySelectorAll<HTMLElement>('[data-doc-source]').forEach((el) => {
                el.addEventListener('click', () => {
                  const file = el.getAttribute('data-doc-source') || 'docs-plugin.ts';
                  void bridge.execute('portal.toggleSource', { file, forceOpen: true });
                });
              });

              if (syncHash) {
                const nextHash = `#docs/${page.id}`;
                if (window.location.hash !== nextHash) {
                  history.replaceState(null, '', nextHash);
                }
              }
            };

            openPageFn = renderPage;

            tocButtons.forEach((btn) => {
              btn.addEventListener('click', () => {
                const id = btn.dataset.pageId;
                if (id) renderPage(id, true);
              });
            });

            searchInput.addEventListener('input', () => {
              const q = searchInput.value.trim().toLowerCase();
              tocButtons.forEach((btn) => {
                const hay = `${btn.textContent ?? ''} ${btn.dataset.keywords ?? ''}`.toLowerCase();
                btn.hidden = Boolean(q) && !hay.includes(q);
              });
              groupBoxes.forEach((box) => {
                const anyVisible = [...box.querySelectorAll<HTMLButtonElement>('.docs-toc-btn')].some(
                  (b) => !b.hidden,
                );
                box.hidden = !anyVisible;
              });
            });

            renderPage(activePageId, false);

            return {
              element: wrapper,
              cleanup() {
                openPageFn = null;
              },
            };
          },
        },
      },
    ],
  });
}
