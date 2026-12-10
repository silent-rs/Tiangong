import { defineStarPlugin, type StarPlugin, type StarsEngine } from '@stars';
import { escapeHtml, highlightCode, type CodeLanguage } from '../utils/highlight';
import { attachPortalStyles } from '../utils/portal-styles';
import type { LiveEditablePluginSpec } from './home/nested-plugins';
import type { PortalTab } from './nav-plugin';

export interface SourceFileEntry {
  id: string;
  label: string;
  description: string;
  lang: CodeLanguage;
  code: string;
}

export interface PageSourceConfig {
  pageLabel: string;
  inspectEngine: StarsEngine;
  inspectLabel: string;
  defaultTargetId: string;
  editables: readonly LiveEditablePluginSpec[];
  files: readonly SourceFileEntry[];
}

export interface SourceDrawerPluginOptions {
  portalEngine: StarsEngine;
  pages: Record<PortalTab, PageSourceConfig>;
  initialOpen?: boolean;
  getActiveTab: () => PortalTab;
}

const DEFAULT_DRAWER_WIDTH = 550;
const MIN_DRAWER_WIDTH = 360;

/**
 * 繁星自举源码与高亮实时编辑器插件（它自身也是一个标准繁星插件！）：
 * 1. 自动跟随当前激活的顶栏页签（Home / Docs / Playground），仅展示该页面对应的嵌套插件与源码；
 * 2. 实时编辑区采用像素对齐的「词法高亮底层 + 透明 textarea」叠层，边打字边高亮并 220ms 热更新左侧；
 * 3. 支持左侧 Pointer Capture 拖拽调宽、宽屏一键展开/还原、隐藏以及单插件独立启停。
 */
export function createSourceDrawerPlugin(options: SourceDrawerPluginOptions): StarPlugin {
  let open = options.initialOpen ?? true;
  let expanded = false;
  let autoApply = true;
  let drawerWidth = DEFAULT_DRAWER_WIDTH;
  let userPinnedOnPlayground = false;

  // 每个顶栏页签独立记住上次浏览的文件/可编辑插件
  const activeIdByPage: Record<PortalTab, string> = {
    home: options.pages.home.defaultTargetId,
    docs: options.pages.docs.defaultTargetId,
    playground: options.pages.playground.defaultTargetId,
  };

  // 保存所有可编辑插件的草稿文本，切页或收起再打开不丢编辑进度
  const drafts = new Map<string, string>();
  for (const cfg of Object.values(options.pages)) {
    for (const item of cfg.editables) {
      drafts.set(item.id, item.defaultCode);
    }
  }

  const statusMap = new Map<string, { kind: 'ok' | 'err' | 'warn'; text: string }>();

  const uiListeners = new Set<() => void>();
  const notifyUi = () => {
    for (const fn of uiListeners) fn();
  };

  const getCurrentPageConfig = (): PageSourceConfig => options.pages[options.getActiveTab()];
  const getCurrentActiveId = (): string => activeIdByPage[options.getActiveTab()];

  const findEditableOnCurrentPage = (id: string): LiveEditablePluginSpec | undefined =>
    getCurrentPageConfig().editables.find((e) => e.id === id);

  function toggleDrawer(args?: unknown): { open: boolean; file: string } {
    const page = options.getActiveTab();
    const cfg = options.pages[page];
    const obj = (args && typeof args === 'object' ? args : {}) as {
      file?: string;
      forceOpen?: boolean;
    };
    if (obj.file) {
      const existsHere =
        obj.file === 'inspect' ||
        cfg.editables.some((e) => e.id === obj.file) ||
        cfg.files.some((f) => f.id === obj.file);
      if (existsHere) {
        activeIdByPage[page] = obj.file;
      }
    }
    if (obj.forceOpen === true) {
      open = true;
    } else if (obj.forceOpen === false) {
      open = false;
    } else {
      open = !open;
    }
    if (page === 'playground') {
      userPinnedOnPlayground = open;
    }
    notifyUi();
    return { open, file: activeIdByPage[page] };
  }

  return defineStarPlugin({
    id: 'stars-source',
    name: '自举源码与高亮实时编辑器插件',
    version: '1.3.0',
    trust: 'trusted',
    commands: {
      toggle: {
        title: '展开或隐藏当前页面的繁星自举源码与实时编辑器',
        handler(args) {
          return toggleDrawer(args);
        },
      },
    },
    setup(ctx) {
      // 页签切换时始终跟随切换为当前页的源码上下文；进入三栏 Playground 默认收起免遮挡
      const stopRoute = ctx.on('portal.routeChanged', (raw) => {
        try {
          const data = JSON.parse(raw) as { tab?: PortalTab };
          if (!data.tab) return;
          if (data.tab === 'playground' && !userPinnedOnPlayground) {
            open = false;
          }
          notifyUi();
        } catch {
          // ignore
        }
      });
      return () => stopRoute();
    },
    mounts: [
      {
        id: 'stars-source.nav-toggle',
        anchor: 'portal.nav.actions',
        op: 'insert',
        position: 'prepend',
        order: 10,
        title: '自举源码开关按钮',
        render: {
          kind: 'element',
          render({ anchorElement }) {
            attachPortalStyles(anchorElement);
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn';
            const sync = () => {
              btn.setAttribute('data-active', String(open));
              btn.textContent = open ? '</> 隐藏本页源码' : '</> 本页源码 / 编辑';
            };
            btn.addEventListener('click', () => {
              toggleDrawer();
            });
            sync();
            uiListeners.add(sync);
            return {
              element: btn,
              cleanup() {
                uiListeners.delete(sync);
              },
            };
          },
        },
      },
      {
        id: 'stars-source.panel',
        anchor: 'portal.source.drawer',
        op: 'replace',
        priority: 20,
        title: '繁星自举实时编辑器面板',
        render: {
          kind: 'element',
          render({ anchorElement, bridge }) {
            attachPortalStyles(anchorElement);

            const aside = document.createElement('aside');
            aside.className = 'source-drawer';

            const handle = document.createElement('div');
            handle.className = 'source-resize-handle';
            handle.title = '按住左右拖动调节宽度 · 双击恢复默认宽度';
            handle.setAttribute('role', 'separator');
            handle.setAttribute('aria-orientation', 'vertical');

            const main = document.createElement('div');
            main.className = 'source-drawer-main';
            aside.append(handle, main);

            const applyWidth = () => {
              const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
              const maxW = Math.max(MIN_DRAWER_WIDTH, Math.floor(vw * 0.84));
              const targetW = expanded
                ? Math.min(maxW, Math.max(760, Math.floor(vw * 0.72)))
                : Math.min(maxW, Math.max(MIN_DRAWER_WIDTH, drawerWidth));
              aside.style.width = `${targetW}px`;
            };

            let dragging = false;
            let startX = 0;
            let startW = DEFAULT_DRAWER_WIDTH;

            handle.addEventListener('pointerdown', (ev) => {
              dragging = true;
              startX = ev.clientX;
              startW = aside.getBoundingClientRect().width || drawerWidth;
              expanded = false;
              handle.setAttribute('data-dragging', 'true');
              document.body.classList.add('is-resizing');
              handle.setPointerCapture(ev.pointerId);
              ev.preventDefault();
            });
            handle.addEventListener('pointermove', (ev) => {
              if (!dragging) return;
              const vw = window.innerWidth;
              const maxW = Math.max(MIN_DRAWER_WIDTH, Math.floor(vw * 0.84));
              const nextW = Math.min(
                maxW,
                Math.max(MIN_DRAWER_WIDTH, Math.round(startW + (startX - ev.clientX))),
              );
              drawerWidth = nextW;
              aside.style.width = `${nextW}px`;
            });
            const endDrag = (ev: PointerEvent) => {
              if (!dragging) return;
              dragging = false;
              handle.removeAttribute('data-dragging');
              document.body.classList.remove('is-resizing');
              if (handle.hasPointerCapture(ev.pointerId)) {
                handle.releasePointerCapture(ev.pointerId);
              }
            };
            handle.addEventListener('pointerup', endDrag);
            handle.addEventListener('pointercancel', endDrag);
            handle.addEventListener('dblclick', () => {
              expanded = false;
              drawerWidth = DEFAULT_DRAWER_WIDTH;
              applyWidth();
              renderContent();
            });

            const onWindowResize = () => {
              if (open) applyWidth();
            };
            window.addEventListener('resize', onWindowResize);

            let debounceTimer: ReturnType<typeof setTimeout> | null = null;
            let statusBarEl: HTMLElement | null = null;
            let togglePluginBtnEl: HTMLButtonElement | null = null;

            const renderHighlightedBackdrop = (
              backdropCodeEl: HTMLElement,
              code: string,
              lang: CodeLanguage,
            ) => {
              // 末尾换行补一个空格，保证底层 <pre> 与 <textarea> 的末尾空行高度严格一致
              const trailing = code.endsWith('\n') ? ' ' : '';
              backdropCodeEl.innerHTML = `${highlightCode(code, lang)}${trailing}`;
            };

            const syncStatusOnly = (editable: LiveEditablePluginSpec) => {
              if (!statusBarEl) return;
              const fault = options.portalEngine.getFault(`${editable.pluginId}.main`);
              if (fault) {
                statusBarEl.setAttribute('data-kind', 'err');
                statusBarEl.textContent = `⚠ 运行期异常已触发自动回退：${fault.message}`;
                return;
              }
              if (!editable.isEnabled()) {
                statusBarEl.setAttribute('data-kind', 'warn');
                statusBarEl.textContent = `🔌 插件 "${editable.pluginId}" 已停用（左侧显示骨架 Light DOM 兜底槽）`;
                return;
              }
              const custom = statusMap.get(editable.id);
              if (custom) {
                statusBarEl.setAttribute('data-kind', custom.kind);
                statusBarEl.textContent = custom.text;
              } else {
                statusBarEl.setAttribute('data-kind', 'ok');
                statusBarEl.textContent = `✅ 就绪 · 直接修改下方高亮代码即可实时热更新 @ ${editable.anchor}`;
              }
            };

            const applyEditableCode = (editable: LiveEditablePluginSpec, code: string) => {
              drafts.set(editable.id, code);
              try {
                editable.applyCode(code);
                const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
                statusMap.set(editable.id, {
                  kind: 'ok',
                  text: `✅ [${t}] 已热更新至左侧锚点 ${editable.anchor}`,
                });
              } catch (error) {
                statusMap.set(editable.id, {
                  kind: 'err',
                  text: `🛡️ 已被繁星安全守卫拦截：${error instanceof Error ? error.message : String(error)}`,
                });
              }
              syncStatusOnly(editable);
              if (togglePluginBtnEl) {
                const enabled = editable.isEnabled();
                togglePluginBtnEl.textContent = enabled ? '🔌 停用插件' : '▶ 重新启用';
              }
            };

            const renderContent = () => {
              if (debounceTimer !== null) {
                clearTimeout(debounceTimer);
                debounceTimer = null;
              }
              aside.hidden = !open;
              if (!open) return;
              applyWidth();

              const page = options.getActiveTab();
              const cfg = options.pages[page];
              let activeId = activeIdByPage[page];
              const validHere =
                activeId === 'inspect' ||
                cfg.editables.some((e) => e.id === activeId) ||
                cfg.files.some((f) => f.id === activeId);
              if (!validHere) {
                activeId = cfg.defaultTargetId;
                activeIdByPage[page] = activeId;
              }

              const editable = cfg.editables.find((e) => e.id === activeId);
              const isInspect = activeId === 'inspect';
              const readonlyFile =
                !editable && !isInspect
                  ? (cfg.files.find((f) => f.id === activeId) ?? cfg.files[0] ?? null)
                  : null;

              const editableRowHtml =
                cfg.editables.length > 0
                  ? `
                    <div class="source-tabs-row">
                      <span class="tabs-row-label">实时编辑（修改即热更新当前页面）</span>
                      <div class="source-tabs">
                        ${cfg.editables
                          .map(
                            (e) =>
                              `<button type="button" class="source-tab editable" data-src-file="${escapeHtml(e.id)}" data-active="${e.id === activeId}" title="插件 ID: ${escapeHtml(e.pluginId)} @ ${escapeHtml(e.anchor)}">✏️ ${escapeHtml(e.label)}</button>`,
                          )
                          .join('')}
                      </div>
                    </div>
                  `
                  : '';

              const readonlyTabsHtml = [
                ...cfg.files.map(
                  (f) =>
                    `<button type="button" class="source-tab" data-src-file="${escapeHtml(f.id)}" data-active="${f.id === activeId}">${escapeHtml(f.label)}</button>`,
                ),
                `<button type="button" class="source-tab" data-src-file="inspect" data-active="${isInspect}">${escapeHtml(cfg.inspectLabel)}</button>`,
              ].join('');

              let rawCopyText = '';
              let bodyHtml = '';

              if (editable) {
                const code = drafts.get(editable.id) ?? editable.defaultCode;
                rawCopyText = code;
                const enabled = editable.isEnabled();
                bodyHtml = `
                  <div class="live-toolbar">
                    <div class="live-meta">
                      <span class="live-level">${escapeHtml(editable.level)}</span>
                      <span class="live-anchor">@ ${escapeHtml(editable.anchor)}</span>
                    </div>
                    <div class="live-controls">
                      <label class="live-check" title="停止输入 220ms 后自动热更新左侧">
                        <input type="checkbox" id="live-auto-check" ${autoApply ? 'checked' : ''} />
                        <span>⚡ 实时生效</span>
                      </label>
                      <button type="button" class="btn compact brand" id="live-apply-btn" title="Cmd/Ctrl + Enter">▶ 应用</button>
                      <button type="button" class="btn compact" id="live-reset-btn">↺ 重置</button>
                      <button type="button" class="btn compact" id="live-toggle-plugin">${enabled ? '🔌 停用插件' : '▶ 重新启用'}</button>
                    </div>
                  </div>
                  <div class="live-status" id="live-status-bar" data-kind="ok"></div>
                  <div class="source-desc">${escapeHtml(editable.description)}</div>
                  <div class="live-editor-wrap">
                    <pre class="live-editor-highlight" id="live-highlight-pre" aria-hidden="true"><code id="live-code-backdrop"></code></pre>
                    <textarea id="live-code-editor" class="live-editor-input" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off"></textarea>
                  </div>
                `;
              } else if (isInspect) {
                const snap = cfg.inspectEngine.inspect();
                rawCopyText = JSON.stringify(snap, null, 2);
                const desc = `${cfg.inspectLabel}：${snap.plugins.length} 个插件 · ${snap.liveAnchors.length} 个在线锚点 · ${snap.mounts.length} 条挂载 · ${snap.commands.length} 条命令`;
                bodyHtml = `
                  <div class="source-desc">${escapeHtml(desc)}</div>
                  <div class="source-code-scroll">
                    <pre class="source-pre"><code>${highlightCode(rawCopyText, 'ts')}</code></pre>
                  </div>
                `;
              } else if (readonlyFile) {
                rawCopyText = readonlyFile.code;
                const lineCount = readonlyFile.code.split('\n').length;
                const desc = `${readonlyFile.description}（只读真实源码 · 共 ${lineCount} 行 · 可拖动左边缘调宽）`;
                bodyHtml = `
                  <div class="source-desc">${escapeHtml(desc)}</div>
                  <div class="source-code-scroll">
                    <pre class="source-pre"><code>${highlightCode(readonlyFile.code, readonlyFile.lang)}</code></pre>
                  </div>
                `;
              }

              main.innerHTML = `
                <div class="source-drawer-head">
                  <div class="source-drawer-title">
                    <span>&lt;/&gt; ${escapeHtml(cfg.pageLabel)}</span>
                  </div>
                  <div class="source-drawer-actions">
                    <button type="button" class="btn compact" id="src-expand-btn" title="${expanded ? '还原面板宽度' : '宽屏展开查看完整代码'}">${expanded ? '⤡ 还原' : '⤢ 展开'}</button>
                    <button type="button" class="btn compact" id="src-copy-btn">复制</button>
                    <button type="button" class="btn compact danger" id="src-portal-safe" title="旁路门户全部插件，查看原生 Light DOM 兜底">门户安全模式</button>
                    <button type="button" class="btn compact" id="src-hide-btn" title="隐藏源码面板">✕</button>
                  </div>
                </div>
                <div class="source-tabs-group">
                  ${editableRowHtml}
                  <div class="source-tabs-row">
                    <span class="tabs-row-label">当前页源码 &amp; 诊断</span>
                    <div class="source-tabs">${readonlyTabsHtml}</div>
                  </div>
                </div>
                ${bodyHtml}
              `;

              main.querySelectorAll<HTMLButtonElement>('[data-src-file]').forEach((btn) => {
                btn.addEventListener('click', () => {
                  const id = btn.dataset.srcFile;
                  if (id) {
                    activeIdByPage[page] = id;
                    renderContent();
                  }
                });
              });

              main.querySelector('#src-expand-btn')?.addEventListener('click', () => {
                expanded = !expanded;
                applyWidth();
                renderContent();
              });

              main.querySelector('#src-hide-btn')?.addEventListener('click', () => {
                toggleDrawer({ forceOpen: false });
              });

              main.querySelector('#src-portal-safe')?.addEventListener('click', () => {
                void bridge.execute('portal.togglePortalSafeMode');
              });

              const copyBtn = main.querySelector('#src-copy-btn');
              copyBtn?.addEventListener('click', async () => {
                const textToCopy = editable
                  ? (drafts.get(editable.id) ?? editable.defaultCode)
                  : rawCopyText;
                try {
                  await navigator.clipboard.writeText(textToCopy);
                  copyBtn.textContent = '已复制 ✓';
                  setTimeout(() => {
                    copyBtn.textContent = '复制';
                  }, 1400);
                } catch {
                  copyBtn.textContent = '复制失败';
                }
              });

              statusBarEl = main.querySelector<HTMLElement>('#live-status-bar');
              togglePluginBtnEl = main.querySelector<HTMLButtonElement>('#live-toggle-plugin');

              if (editable) {
                const editor = main.querySelector<HTMLTextAreaElement>('#live-code-editor')!;
                const backdropPre = main.querySelector<HTMLElement>('#live-highlight-pre')!;
                const backdropCode = main.querySelector<HTMLElement>('#live-code-backdrop')!;

                const initialCode = drafts.get(editable.id) ?? editable.defaultCode;
                editor.value = initialCode;
                renderHighlightedBackdrop(backdropCode, initialCode, editable.lang);
                syncStatusOnly(editable);

                const syncScroll = () => {
                  backdropPre.scrollTop = editor.scrollTop;
                  backdropPre.scrollLeft = editor.scrollLeft;
                };
                editor.addEventListener('scroll', syncScroll);

                editor.addEventListener('input', () => {
                  const val = editor.value;
                  drafts.set(editable.id, val);
                  // 高亮零延迟同步，仅应用热更新走 220ms 防抖
                  renderHighlightedBackdrop(backdropCode, val, editable.lang);
                  syncScroll();
                  if (!autoApply) return;
                  if (debounceTimer !== null) clearTimeout(debounceTimer);
                  debounceTimer = setTimeout(() => {
                    debounceTimer = null;
                    applyEditableCode(editable, editor.value);
                  }, 220);
                });

                editor.addEventListener('keydown', (ev) => {
                  if ((ev.metaKey || ev.ctrlKey) && ev.key === 'Enter') {
                    ev.preventDefault();
                    if (debounceTimer !== null) {
                      clearTimeout(debounceTimer);
                      debounceTimer = null;
                    }
                    applyEditableCode(editable, editor.value);
                    return;
                  }
                  if (ev.key === 'Tab') {
                    ev.preventDefault();
                    const s = editor.selectionStart;
                    const e = editor.selectionEnd;
                    editor.value = `${editor.value.slice(0, s)}  ${editor.value.slice(e)}`;
                    editor.selectionStart = editor.selectionEnd = s + 2;
                    editor.dispatchEvent(new Event('input'));
                  }
                });

                const autoCheck = main.querySelector<HTMLInputElement>('#live-auto-check')!;
                autoCheck.addEventListener('change', () => {
                  autoApply = autoCheck.checked;
                });

                main.querySelector('#live-apply-btn')?.addEventListener('click', () => {
                  applyEditableCode(editable, editor.value);
                });

                main.querySelector('#live-reset-btn')?.addEventListener('click', () => {
                  editor.value = editable.defaultCode;
                  renderHighlightedBackdrop(backdropCode, editable.defaultCode, editable.lang);
                  syncScroll();
                  applyEditableCode(editable, editable.defaultCode);
                });

                togglePluginBtnEl?.addEventListener('click', () => {
                  const nextEnabled = !editable.isEnabled();
                  editable.setEnabled(nextEnabled);
                  if (nextEnabled) {
                    statusMap.set(editable.id, {
                      kind: 'ok',
                      text: `✅ 已重新启用插件 "${editable.pluginId}"`,
                    });
                  } else {
                    statusMap.delete(editable.id);
                  }
                  if (togglePluginBtnEl) {
                    togglePluginBtnEl.textContent = nextEnabled ? '🔌 停用插件' : '▶ 重新启用';
                  }
                  syncStatusOnly(editable);
                });
              }
            };

            renderContent();
            uiListeners.add(renderContent);

            const subscribedEngines = new Set<StarsEngine>([
              options.portalEngine,
              ...Object.values(options.pages).map((p) => p.inspectEngine),
            ]);
            const engineUnsubs = [...subscribedEngines].map((eng) =>
              eng.subscribe(() => {
                if (!open) return;
                const activeId = getCurrentActiveId();
                if (activeId === 'inspect') {
                  if (getCurrentPageConfig().inspectEngine === eng) renderContent();
                  return;
                }
                const editable = findEditableOnCurrentPage(activeId);
                if (editable && eng === options.portalEngine) {
                  syncStatusOnly(editable);
                }
              }),
            );

            return {
              element: aside,
              cleanup() {
                if (debounceTimer !== null) clearTimeout(debounceTimer);
                uiListeners.delete(renderContent);
                for (const stop of engineUnsubs) stop();
                window.removeEventListener('resize', onWindowResize);
                document.body.classList.remove('is-resizing');
              },
            };
          },
        },
      },
    ],
  });
}
