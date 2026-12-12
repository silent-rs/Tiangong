import {
  bootstrapStars,
  defineStarPlugin,
  loadRemotePlugin,
  MemoryRemoteCache,
  type BridgeCallContext,
  type StarsEngine,
  type StarsRuntime,
  type ThemeMode,
} from '@stars';
import type { PlaygroundScenarioId } from '../plugins/nav-plugin';

export interface PlaygroundController {
  readonly runtime: StarsRuntime;
  readonly engine: StarsEngine;
  applyTheme(next: ThemeMode): ThemeMode;
  setSafeMode(enabled: boolean): void;
  runScenario(scenario: PlaygroundScenarioId): void;
}

export interface PlaygroundInitOptions {
  onThemeChange: (theme: ThemeMode) => void;
  onSafeModeChange: (active: boolean) => void;
  onStatsChange: (mountCount: number) => void;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 安全轻量 Markdown 渲染（先全量转义 HTML，零 XSS）：支持标题、加粗、行内代码与有序/无序列表。 */
function renderSafeMarkdown(raw: string): string {
  const formatInline = (line: string) =>
    escapeHtml(line)
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/`([^`]+)`/g, '<code>$1</code>');

  const lines = raw.split('\n');
  const html: string[] = [];
  let listTag: 'ul' | 'ol' | null = null;
  const closeList = () => {
    if (listTag) {
      html.push(`</${listTag}>`);
      listTag = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line.trim()) {
      closeList();
      continue;
    }
    const heading = /^#{1,4}\s+(.+)$/.exec(line) || /^【([^】]+)】$/.exec(line.trim());
    if (heading) {
      closeList();
      html.push(`<h4>${formatInline(heading[1])}</h4>`);
      continue;
    }
    const ulMatch = /^\s*[-*•]\s+(.+)$/.exec(line);
    if (ulMatch) {
      if (listTag !== 'ul') {
        closeList();
        listTag = 'ul';
        html.push('<ul>');
      }
      html.push(`<li>${formatInline(ulMatch[1])}</li>`);
      continue;
    }
    const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (olMatch) {
      if (listTag !== 'ol') {
        closeList();
        listTag = 'ol';
        html.push('<ol>');
      }
      html.push(`<li>${formatInline(olMatch[1])}</li>`);
      continue;
    }
    closeList();
    html.push(`<p>${formatInline(line)}</p>`);
  }
  closeList();
  return `<div class="chat-md">${html.join('')}</div>`;
}

export function initPlayground(
  root: HTMLElement,
  options: PlaygroundInitOptions,
): PlaygroundController {
  interface ContextCapsule {
    ownerId: string;
    id: string;
    label: string;
    text: string;
  }

  const capsules = new Map<string, ContextCapsule>();
  let tps = 42.5;
  let totalTokens = 12800;

  const q = <T extends HTMLElement>(selector: string): T => {
    const el = root.querySelector<T>(selector);
    if (!el) throw new Error(`Playground 缺少必要节点: ${selector}`);
    return el;
  };

  const logEl = q<HTMLElement>('#event-log');
  const inspectorEl = q<HTMLElement>('#engine-inspector');
  const chatFeedEl = q<HTMLElement>('#chat-feed');
  const capsulesEl = q<HTMLElement>('#capsules');
  const composerInput = q<HTMLTextAreaElement>('#composer-input');
  const a2uiCodeEl = q<HTMLTextAreaElement>('#a2ui-code');

  function log(message: string): void {
    const row = document.createElement('div');
    const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    row.textContent = `[${time}] ${message}`;
    logEl.prepend(row);
    while (logEl.children.length > 45) logEl.lastElementChild?.remove();
  }

  function autoGrowComposer(): void {
    composerInput.style.height = 'auto';
    composerInput.style.height = `${Math.min(220, Math.max(52, composerInput.scrollHeight))}px`;
  }
  composerInput.addEventListener('input', autoGrowComposer);

  // 为 Playground 左右分栏绑定可拖动调宽手柄
  function bindColumnResizer(
    handleEl: HTMLElement,
    targetEl: HTMLElement,
    direction: 'left' | 'right',
    minW: number,
    maxW: number,
    defaultW: number,
  ): void {
    let dragging = false;
    let startX = 0;
    let startW = defaultW;

    handleEl.addEventListener('pointerdown', (ev) => {
      dragging = true;
      startX = ev.clientX;
      startW = targetEl.getBoundingClientRect().width || defaultW;
      handleEl.setAttribute('data-dragging', 'true');
      document.body.classList.add('is-resizing');
      handleEl.setPointerCapture(ev.pointerId);
      ev.preventDefault();
    });
    handleEl.addEventListener('pointermove', (ev) => {
      if (!dragging) return;
      const delta = direction === 'left' ? ev.clientX - startX : startX - ev.clientX;
      const next = Math.min(maxW, Math.max(minW, Math.round(startW + delta)));
      targetEl.style.width = `${next}px`;
    });
    const end = (ev: PointerEvent) => {
      if (!dragging) return;
      dragging = false;
      handleEl.removeAttribute('data-dragging');
      document.body.classList.remove('is-resizing');
      if (handleEl.hasPointerCapture(ev.pointerId)) {
        handleEl.releasePointerCapture(ev.pointerId);
      }
    };
    handleEl.addEventListener('pointerup', end);
    handleEl.addEventListener('pointercancel', end);
    handleEl.addEventListener('dblclick', () => {
      targetEl.style.width = `${defaultW}px`;
    });
  }

  bindColumnResizer(q('#pg-resize-left'), q('#pg-sidebar'), 'left', 220, 460, 296);
  bindColumnResizer(q('#pg-resize-right'), q('#pg-right-col'), 'right', 280, 620, 390);

  function appendChatBubble(
    text: string,
    role: 'user' | 'feedback' | 'fallback' | 'report' = 'user',
    rawHtml?: string,
  ): void {
    const el = document.createElement('div');
    el.className = 'chat-bubble';
    el.setAttribute('data-role', role);
    el.innerHTML = rawHtml ?? renderSafeMarkdown(text);
    chatFeedEl.appendChild(el);
    while (chatFeedEl.children.length > 12) chatFeedEl.firstElementChild?.remove();
  }

  function renderCapsules(): void {
    capsulesEl.innerHTML = '';
    for (const [key, item] of capsules.entries()) {
      const pill = document.createElement('span');
      pill.className = 'capsule';
      pill.title = item.text;
      pill.textContent = `✦ ${item.label}`;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.textContent = '×';
      rm.addEventListener('click', () => {
        capsules.delete(key);
        renderCapsules();
        log(`用户移除胶囊：${item.label}`);
      });
      pill.appendChild(rm);
      capsulesEl.appendChild(pill);
    }
  }

  // ── 启动繁星引擎 ──

  const runtime = bootstrapStars({
    protectedAnchors: ['security.guard'],
    circuitBreakerThreshold: 2,
    remoteIframePolicy: {
      enabled: true,
      allowSameOrigin: true,
      allowLocalhost: true,
      defaultRenderTimeoutMs: 6000,
    },
    onInteraction(event) {
      const tag = event.source === 'fallback' ? '宿主原生兜底框' : 'LLM 动态咨询卡';
      if (event.status === 'responded') {
        const summary = JSON.stringify(event.data);
        log(`💬 [${tag}] 收到用户答复 (${event.mountId}): ${summary}`);
        appendChatBubble(
          `✅ 咨询结果已回流对话（来源：${tag}）\n${summary}`,
          event.source === 'fallback' ? 'fallback' : 'feedback',
        );
      } else {
        log(`🚫 [${tag}] 用户取消咨询 (${event.mountId}): ${event.reason || '已取消'}`);
        appendChatBubble(`↩ 用户取消了咨询（${event.reason || '已取消'}）`, 'user');
      }
    },
    onFault(fault) {
      log(`⚠ 故障 [${fault.code}] ${fault.mountId} @ ${fault.anchor}: ${fault.message}`);
    },
    bridge: {
      async call(ctx: BridgeCallContext, method: string, rawPayload: string): Promise<string> {
        const payload = rawPayload ? (JSON.parse(rawPayload) as Record<string, unknown>) : {};
        if (method === 'session.input.attachContext') {
          const id = String(payload.id || 'ctx');
          const label = String(payload.label || id);
          const text = String(payload.text || '');
          const key = `${ctx.ownerId}:${id}`;
          capsules.set(key, { ownerId: ctx.ownerId, id, label, text });
          renderCapsules();
          log(`📥 [${ctx.trust}] ${ctx.ownerId} 挂载上下文胶囊「${label}」`);
          return JSON.stringify({ ok: true, id });
        }
        if (method === 'session.input.detachContext') {
          const key = `${ctx.ownerId}:${String(payload.id || '')}`;
          capsules.delete(key);
          renderCapsules();
          log(`🗑️ ${ctx.ownerId} 移除上下文胶囊 ${String(payload.id || '')}`);
          return JSON.stringify({ ok: true });
        }
        if (method === 'session.input.insertText') {
          const text = String(payload.text || '');
          composerInput.value = composerInput.value ? `${composerInput.value}\n${text}` : text;
          autoGrowComposer();
          composerInput.focus();
          log(`✍️ [${ctx.trust}] ${ctx.ownerId} 插入草稿文本 (${text.length} 字)`);
          return JSON.stringify({ ok: true });
        }
        if (method === 'demo.switchBranch') {
          const branch = String(payload.branch || 'main');
          log(`🌿 分支插件切换分支 → ${branch}`);
          return JSON.stringify({ ok: true, branch });
        }
        throw new Error(`未知宿主桥接方法：${method}`);
      },
    },
  });

  const { engine } = runtime;

  function applyTheme(next: ThemeMode): ThemeMode {
    document.documentElement.classList.toggle('dark', next === 'dark');
    engine.setTheme(next);
    options.onThemeChange(next);
    return next;
  }

  function setSafeMode(enabled: boolean): void {
    engine.setSafeMode(enabled);
    options.onSafeModeChange(engine.isSafeMode());
  }

  // 注册宿主工作台级 1 对 1 命令（CommandBus）
  engine.commands.registerHost(
    'workbench.toggleTheme',
    (_args, caller) => {
      const next = applyTheme(engine.getTheme() === 'dark' ? 'light' : 'dark');
      log(`⚡ [CommandBus] ${caller.ownerId} 调用 workbench.toggleTheme → ${next}`);
      return { theme: next };
    },
    { title: '切换亮暗主题', description: '在亮色与暗色主题之间切换' },
  );

  engine.commands.registerHost(
    'composer.insertText',
    (args, caller) => {
      const text =
        args && typeof args === 'object' && 'text' in args
          ? String((args as { text?: unknown }).text ?? '')
          : String(args ?? '');
      composerInput.value = composerInput.value ? `${composerInput.value}\n${text}` : text;
      autoGrowComposer();
      composerInput.focus();
      log(`⚡ [CommandBus] ${caller.ownerId} 调用 composer.insertText (${text.length} 字)`);
      return { ok: true, length: text.length };
    },
    { title: '向输入框写入草稿' },
  );

  // 注册 StateHub 域
  engine.stateHub.registerDomain('state.workbench', {
    getSnapshot: () => ({
      theme: engine.getTheme(),
      safeMode: engine.isSafeMode(),
      activeAnchors: engine.listLiveAnchors().length,
    }),
    subscribe: (notify) => engine.subscribe(notify),
    throttleMs: 0,
  });

  engine.stateHub.registerDomain('state.session.metrics', {
    getSnapshot: () => ({
      tps: Number(tps.toFixed(1)),
      total_tokens: totalTokens,
    }),
    throttleMs: 400,
    pollIntervalMs: 400,
  });

  setInterval(() => {
    if (engine.stateHub.activeSubscriberCount('state.session.metrics') === 0) return;
    tps = 35 + Math.random() * 25;
    totalTokens += Math.floor(Math.random() * 60);
  }, 350);

  // ── Engine Inspector 实时渲染 ──

  function renderInspector(): void {
    const snap = engine.inspect();
    options.onStatsChange(snap.mounts.length);
    inspectorEl.innerHTML = `
      <div class="inspector-group">
        <div class="inspector-title">运行态：theme=${snap.theme} · safeMode=${snap.safeMode}</div>
      </div>
      <div class="inspector-group">
        <div class="inspector-title">在线锚点 (${snap.liveAnchors.length})</div>
        ${snap.liveAnchors.map((a) => `<div class="inspector-row">• ${escapeHtml(a.anchor)}${a.scopeId ? ` [scope=${escapeHtml(a.scopeId)}]` : ''}</div>`).join('')}
      </div>
      <div class="inspector-group">
        <div class="inspector-title">声明式插件包 (${snap.plugins.length})</div>
        ${snap.plugins.length ? snap.plugins.map((p) => `<div class="inspector-row">• ${escapeHtml(p.id)} (${p.trust})${p.name ? ` — ${escapeHtml(p.name)}` : ''}</div>`).join('') : '<div class="inspector-row">（无）</div>'}
      </div>
      <div class="inspector-group">
        <div class="inspector-title">活跃挂载项 (${snap.mounts.length})</div>
        ${snap.mounts.length ? snap.mounts.map((m) => `<div class="inspector-row">• [${m.op}/${m.trust}] ${escapeHtml(m.id)} @ ${escapeHtml(m.anchor)}${m.degraded ? ' ⚠已降级' : ''}</div>`).join('') : '<div class="inspector-row">（无）</div>'}
      </div>
      <div class="inspector-group">
        <div class="inspector-title">可用命令 CommandBus (${snap.commands.length})</div>
        ${snap.commands.map((c) => `<div class="inspector-row">• ${escapeHtml(c.id)} ← ${escapeHtml(c.ownerId)}</div>`).join('')}
      </div>
      <div class="inspector-group">
        <div class="inspector-title">StateHub 域 (${snap.stateDomains.length})</div>
        ${snap.stateDomains.map((d) => `<div class="inspector-row">• ${escapeHtml(d.channel)} (活跃订阅: ${d.subscribers})</div>`).join('')}
      </div>
    `;
  }

  engine.subscribe(renderInspector);

  // 诊断面板 Tab 切换（实时日志 / Engine Inspector）
  const diagLogBtn = q<HTMLButtonElement>('#diag-tab-log');
  const diagInspectorBtn = q<HTMLButtonElement>('#diag-tab-inspector');
  diagLogBtn.addEventListener('click', () => {
    diagLogBtn.setAttribute('data-active', 'true');
    diagInspectorBtn.setAttribute('data-active', 'false');
    logEl.hidden = false;
    inspectorEl.hidden = true;
  });
  diagInspectorBtn.addEventListener('click', () => {
    diagLogBtn.setAttribute('data-active', 'false');
    diagInspectorBtn.setAttribute('data-active', 'true');
    logEl.hidden = true;
    inspectorEl.hidden = false;
    renderInspector();
  });

  // ── 演示插件与交互逻辑 ──

  const toggleState = {
    insertPopover: false,
    definePlugin: false,
    replaceEmpty: false,
    backdrop: false,
    composerStyle: false,
    themeTokens: false,
    nestedShadow: false,
    crossPlugin: false,
  };

  function setActive(id: string, active: boolean): void {
    root.querySelector(`#${id}`)?.setAttribute('data-active', String(active));
  }

  // 声明式插件包演示（defineStarPlugin + engine.use：顶栏按钮 + 结构化日报 Popover + 富样式日报卡片 + 样式 + 命令）
  interface DailyReportPayload {
    date?: string;
    status?: string;
    done?: string[];
    next?: string[];
  }

  function normalizeReportArgs(args: unknown): Required<DailyReportPayload> {
    const obj = (args && typeof args === 'object' ? args : {}) as DailyReportPayload;
    const today = new Date().toISOString().slice(0, 10);
    return {
      date: typeof obj.date === 'string' && obj.date.trim() ? obj.date.trim() : today,
      status: typeof obj.status === 'string' && obj.status.trim() ? obj.status.trim() : '🟢 进展顺利',
      done:
        Array.isArray(obj.done) && obj.done.length > 0
          ? obj.done.map((s) => String(s).trim()).filter(Boolean)
          : ['完成繁星插件包接入与 CommandBus 联调', '验证 LLM 咨询回流与崩溃原生兜底'],
      next:
        Array.isArray(obj.next) && obj.next.length > 0
          ? obj.next.map((s) => String(s).trim()).filter(Boolean)
          : ['推进阶段 1 容器切换与存量插件回归'],
    };
  }

  function formatReportMarkdown(report: Required<DailyReportPayload>): string {
    return [
      `### 📋 研发日报（${report.date}） · ${report.status}`,
      '#### 今日进展',
      ...report.done.map((item, i) => `${i + 1}. ${item}`),
      '#### 明日计划',
      ...report.next.map((item) => `- ${item}`),
    ].join('\n');
  }

  function renderReportCardHtml(report: Required<DailyReportPayload>, callerOwner: string): string {
    return `
      <div class="report-card-head">
        <span class="report-card-title">📋 研发日报 · ${escapeHtml(report.date)}</span>
        <span class="report-status-pill">${escapeHtml(report.status)}</span>
      </div>
      <div class="report-section">
        <div class="report-section-label">今日进展（${report.done.length} 项）</div>
        <ol class="report-list">
          ${report.done.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}
        </ol>
      </div>
      <div class="report-section">
        <div class="report-section-label">明日计划（${report.next.length} 项）</div>
        <ul class="report-list">
          ${report.next.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}
        </ul>
      </div>
      <div class="report-meta">
        <span>由 defineStarPlugin 插件包（${escapeHtml(callerOwner)}）生成</span>
        <span>${new Date().toLocaleTimeString('zh-CN', { hour12: false })}</span>
      </div>
    `;
  }

  const quickTemplatePlugin = defineStarPlugin({
    id: 'quick-tpl',
    name: '结构化日报助手插件包',
    version: '1.1.0',
    trust: 'sandboxed',
    mounts: [
      {
        id: 'quick-tpl.popover',
        anchor: 'app.titlebar.right',
        op: 'popover',
        placement: 'bottom-end',
        width: 344,
        height: 332,
        title: '结构化日报编辑器',
        render: {
          kind: 'iframe',
          html: `
            <style>
              * { box-sizing: border-box; }
              body {
                margin: 0; padding: 12px; font-family: system-ui, -apple-system, sans-serif;
                color: hsl(var(--host-foreground, 222 47% 11%)); font-size: 12px;
              }
              .head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
              .title { font-weight: 700; font-size: 13px; }
              .status-row { display: flex; gap: 6px; margin-bottom: 10px; flex-wrap: wrap; }
              .pill {
                padding: 3px 8px; border-radius: 999px; font-size: 11px; cursor: pointer;
                border: 1px solid hsl(var(--host-border, 214 32% 91%));
                background: transparent; color: inherit;
              }
              .pill.active {
                border-color: #6366f1; background: rgba(99, 102, 241, 0.16); font-weight: 600;
              }
              label { display: block; font-size: 11px; font-weight: 600; opacity: 0.78; margin: 6px 0 4px; }
              textarea {
                width: 100%; min-height: 58px; padding: 6px 8px; border-radius: 7px; resize: none;
                border: 1px solid hsl(var(--host-border, 214 32% 91%));
                background: hsl(var(--host-muted, 210 40% 96%) / 0.45);
                color: inherit; font: inherit; line-height: 1.45;
              }
              .actions { display: flex; gap: 6px; margin-top: 10px; }
              .act {
                flex: 1; padding: 6px 8px; border-radius: 7px; cursor: pointer; font-size: 11.5px; font-weight: 500;
                border: 1px solid hsl(var(--host-border, 214 32% 91%)); background: transparent; color: inherit;
              }
              .act.primary { background: #6366f1; color: #fff; border-color: #6366f1; }
            </style>
            <div class="head">
              <span class="title">📋 结构化日报模板</span>
              <span id="today" style="opacity:0.65;font-size:11px;"></span>
            </div>
            <div class="status-row" id="status-row">
              <button type="button" class="pill active" data-st="🟢 进展顺利">🟢 进展顺利</button>
              <button type="button" class="pill" data-st="🔥 冲刺中">🔥 冲刺中</button>
              <button type="button" class="pill" data-st="🟡 有风险">🟡 有风险</button>
            </div>
            <label for="done">今日进展（每行一条）</label>
            <textarea id="done">完成繁星 defineStarPlugin 插件包接入
验证 CommandBus 跨区调用与咨询兜底</textarea>
            <label for="next">明日计划（每行一条）</label>
            <textarea id="next">推进阶段 1 容器切换与存量回归</textarea>
            <div class="actions">
              <button type="button" class="act primary" id="btn-card">✨ 生成日报卡片</button>
              <button type="button" class="act" id="btn-draft">✍️ 填入草稿</button>
              <button type="button" class="act" id="btn-cap">📎 挂胶囊</button>
            </div>
            <script>
              const today = new Date().toISOString().slice(0, 10);
              document.getElementById('today').textContent = today;
              let status = '🟢 进展顺利';
              document.querySelectorAll('.pill').forEach((btn) => {
                btn.onclick = () => {
                  document.querySelectorAll('.pill').forEach((b) => b.classList.remove('active'));
                  btn.classList.add('active');
                  status = btn.getAttribute('data-st');
                };
              });
              function collect() {
                const split = (v) => v.split('\\n').map((s) => s.trim()).filter(Boolean);
                return {
                  date: today,
                  status,
                  done: split(document.getElementById('done').value),
                  next: split(document.getElementById('next').value),
                };
              }
              document.getElementById('btn-card').onclick = async () => {
                await window.stars.execute('quick-tpl.publishCard', collect());
                await window.stars.dismiss();
              };
              document.getElementById('btn-draft').onclick = async () => {
                await window.stars.execute('quick-tpl.fillReport', collect());
                await window.stars.dismiss();
              };
              document.getElementById('btn-cap').onclick = async () => {
                const data = collect();
                await window.stars.attachContext({
                  id: 'daily-report',
                  label: '日报 · ' + data.status,
                  text: '今日进展：' + data.done.join('；') + '｜明日计划：' + data.next.join('；'),
                });
                await window.stars.dismiss();
              };
            </script>
          `,
        },
      },
      {
        anchor: 'app.titlebar.right',
        op: 'insert',
        position: 'append',
        title: '日报助手按钮',
        render: {
          kind: 'iframe',
          autoSize: 'both',
          minWidth: 112,
          minHeight: 26,
          html: `
            <style>
              button {
                height: 26px; padding: 0 10px; border-radius: 999px;
                border: 1px solid rgba(99,102,241,0.45); background: rgba(99,102,241,0.12);
                color: hsl(var(--host-foreground, 222 47% 11%));
                font: 500 11px/1 system-ui, sans-serif; cursor: pointer; white-space: nowrap;
              }
            </style>
            <button id="tpl">📋 日报助手 ▾</button>
            <script>
              document.getElementById('tpl').onclick = () => {
                window.stars.present({ view: 'quick-tpl.popover', placement: 'bottom-end' });
              };
            </script>
          `,
        },
      },
      {
        anchor: 'composer.box',
        op: 'style',
        css: `
          [data-star-anchor="composer.box"] .composer-card {
            border-color: rgba(99, 102, 241, 0.5);
          }
        `,
      },
    ],
    commands: {
      publishCard: {
        title: '发布结构化日报富样式卡片到对话流',
        handler: async (args, caller) => {
          const report = normalizeReportArgs(args);
          appendChatBubble('', 'report', renderReportCardHtml(report, caller.ownerId));
          log(`📦 [defineStarPlugin] ${caller.ownerId} 发布结构化日报卡片 (${report.date} · ${report.status})`);
          return { ok: true, date: report.date };
        },
      },
      fillReport: {
        title: '向输入框填入 Markdown 日报草稿',
        handler: async (args, caller) => {
          const report = normalizeReportArgs(args);
          const md = formatReportMarkdown(report);
          composerInput.value = composerInput.value ? `${composerInput.value}\n\n${md}` : md;
          autoGrowComposer();
          composerInput.focus();
          log(`📦 [defineStarPlugin] ${caller.ownerId} 执行 quick-tpl.fillReport，已填入 Markdown 草稿`);
          return { ok: true };
        },
      },
    },
    setup(ctx) {
      log(`📦 插件包 "${ctx.pluginId}" 已装载：点击顶栏「📋 日报助手 ▾」打开结构化日报浮层`);
      return () => {
        log(`🧹 插件包 "${ctx.pluginId}" cleanup 回调已自动执行`);
      };
    },
  });

  function setDefinePlugin(enable: boolean): void {
    toggleState.definePlugin = enable;
    setActive('btn-define-plugin', enable);
    if (enable) {
      engine.use(quickTemplatePlugin);
    } else {
      engine.unuse('quick-tpl');
    }
  }

  function setInsertPopover(enable: boolean): void {
    toggleState.insertPopover = enable;
    setActive('btn-insert-popover', enable);
    if (enable) {
      engine.mount({
        id: 'demo.branch.popover',
        ownerId: 'demo-plugin',
        anchor: 'app.titlebar.right',
        op: 'popover',
        trust: 'sandboxed',
        placement: 'bottom-end',
        width: 240,
        height: 190,
        title: '分支切换浮层',
        render: {
          kind: 'iframe',
          html: `
            <style>
              body { font-family: system-ui, sans-serif; padding: 10px; color: hsl(var(--host-foreground, 222 47% 11%)); font-size: 12px; }
              .head { font-weight: 600; margin-bottom: 8px; opacity: 0.7; }
              button { display: flex; width: 100%; justify-content: space-between; align-items: center; padding: 7px 10px; margin-bottom: 5px; border-radius: 7px; border: 1px solid hsl(var(--host-border, 214 32% 91%)); background: transparent; color: inherit; cursor: pointer; font-size: 12px; }
              button:hover { background: hsl(var(--host-accent, 210 40% 96%)); }
            </style>
            <div class="head">切换 Git 分支（顶层 Portal 浮层）</div>
            <button onclick="pick('main')"><span>main</span><span>●</span></button>
            <button onclick="pick('feature/plugin-system-v3')"><span>feature/plugin-system-v3</span><span>★</span></button>
            <button onclick="pick('release/v0.19')"><span>release/v0.19</span><span></span></button>
            <script>
              async function pick(branch) {
                await window.stars.call('demo.switchBranch', { branch });
                await window.stars.attachContext({ id: 'git-branch', label: '分支: ' + branch, text: '当前已切换至 ' + branch });
              }
            </script>
          `,
        },
      });
      engine.mount({
        id: 'demo.branch.widget',
        ownerId: 'demo-plugin',
        anchor: 'app.titlebar.right',
        op: 'insert',
        position: 'append',
        trust: 'sandboxed',
        title: '顶栏自适应微件',
        render: {
          kind: 'iframe',
          autoSize: 'both',
          minWidth: 112,
          minHeight: 26,
          html: `
            <style>
              button {
                display: inline-flex; align-items: center; gap: 6px;
                height: 26px; padding: 0 10px; border-radius: 999px;
                border: 1px solid hsl(var(--host-border, 214 32% 91%));
                background: hsl(var(--host-muted, 210 40% 96%));
                color: hsl(var(--host-foreground, 222 47% 11%));
                font: 500 12px/1 system-ui, sans-serif; cursor: pointer; white-space: nowrap;
              }
            </style>
            <button id="btn">🌿 v3 · <span id="tps">--</span> tok/s ▾</button>
            <script>
              window.stars.on('state.session.metrics', (raw) => {
                const d = JSON.parse(raw);
                document.getElementById('tps').textContent = d.tps;
                window.stars.reportSize();
              });
              document.getElementById('btn').addEventListener('click', () => {
                window.stars.present({ view: 'demo.branch.popover', placement: 'bottom-end' });
              });
            </script>
          `,
        },
      });
      log('✅ 已挂载 insert 自适应微件（订阅 state.session.metrics）+ 顶层 popover');
    } else {
      engine.unmount('demo.branch.widget');
      engine.unmount('demo.branch.popover');
      log('↩ 已卸载顶栏微件与 popover');
    }
  }

  function triggerLlmConsult(): void {
    engine.mount({
      id: 'llm.consult.deploy',
      ownerId: 'llm-consult-session',
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      trust: 'ephemeral',
      title: '部署发布参数确认（LLM 咨询）',
      interaction: {
        fallbackPrompt: '请确认部署环境（dev / staging / prod）以及是否启用灰度发布？',
        submitLabel: '确认并回流对话',
        cancelLabel: '取消部署',
      },
      render: {
        kind: 'iframe',
        autoSize: 'height',
        minHeight: 170,
        html: `
          <style>
            body { font-family: system-ui, sans-serif; color: hsl(var(--host-foreground, 222 47% 11%)); }
            .card { border: 1px solid rgba(59,130,246,0.4); border-radius: 10px; padding: 12px 14px; background: hsl(var(--host-card, 0 0% 100%)); }
            h4 { margin: 0 0 8px; font-size: 13px; }
            .row { display: flex; gap: 12px; align-items: center; margin: 8px 0; font-size: 12px; flex-wrap: wrap; }
            input[type="text"] { width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 6px; border: 1px solid hsl(var(--host-border, 214 32% 91%)); background: transparent; color: inherit; font-size: 12px; }
            .actions { display: flex; gap: 8px; margin-top: 10px; }
            button { padding: 6px 12px; border-radius: 7px; border: 1px solid hsl(var(--host-border, 214 32% 91%)); background: transparent; color: inherit; cursor: pointer; font-size: 12px; }
            button.primary { background: #2563eb; color: #fff; border-color: #2563eb; }
          </style>
          <div class="card">
            <h4>🤖 模型向你咨询：请选择发布配置</h4>
            <div class="row">
              <label><input type="radio" name="env" value="dev" /> 开发环境 (dev)</label>
              <label><input type="radio" name="env" value="staging" checked /> 预发环境 (staging)</label>
              <label><input type="radio" name="env" value="prod" /> 生产环境 (prod)</label>
            </div>
            <div class="row">
              <label><input type="checkbox" id="canary" checked /> 启用 10% 灰度放量</label>
            </div>
            <input type="text" id="note" placeholder="补充备注（可选）" value="先跑一轮冒烟测试" />
            <div class="actions">
              <button class="primary" id="ok">确认并回流对话</button>
              <button id="cancel">取消</button>
            </div>
          </div>
          <script>
            document.getElementById('ok').onclick = async () => {
              const env = document.querySelector('input[name="env"]:checked').value;
              const canary = document.getElementById('canary').checked;
              const note = document.getElementById('note').value.trim();
              await window.stars.respond({ env, canary, note });
            };
            document.getElementById('cancel').onclick = () => {
              window.stars.cancel('用户在卡片中取消了部署');
            };
          </script>
        `,
      },
    });
    log('🤖 已注入 LLM 咨询表单（ephemeral + userActivation 手势校验 + 单次幂等锁）');
  }

  function triggerLlmConsultCrash(): void {
    engine.mount({
      id: 'llm.consult.broken',
      ownerId: 'llm-consult-session',
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      trust: 'ephemeral',
      title: '环境配置咨询（故障降级演示）',
      interaction: {
        fallbackPrompt: '动态配置向导渲染异常。请直接回复：你希望部署到哪个环境（dev/staging/prod）及备注？',
        submitLabel: '通过兜底框提交',
        cancelLabel: '取消',
      },
      render: {
        kind: 'iframe',
        autoSize: 'height',
        html: `<div>正在渲染咨询向导…</div><script>throw new Error("模拟 LLM 生成咨询表单代码崩溃");</script>`,
      },
    });
    log('🧪 已挂载会崩溃的咨询卡片 → 将自动降级为宿主原生兜底答复框');
  }

  function setCrossPlugin(enable: boolean): void {
    toggleState.crossPlugin = enable;
    setActive('btn-cross-plugin', enable);
    if (enable) {
      engine.mount({
        id: 'board.panel',
        ownerId: 'board',
        anchor: 'chat.messages',
        op: 'insert',
        position: 'append',
        trust: 'sandboxed',
        title: '任务看板插件（board）',
        render: {
          kind: 'iframe',
          autoSize: 'height',
          minHeight: 118,
          html: `
            <style>
              body { font-family: system-ui, sans-serif; color: hsl(var(--host-foreground, 222 47% 11%)); font-size: 12px; }
              .card { border: 1px solid hsl(var(--host-border, 214 32% 91%)); border-radius: 10px; padding: 10px 12px; background: hsl(var(--host-card, 0 0% 100%)); }
              .head { display: flex; justify-content: space-between; align-items: center; font-weight: 600; margin-bottom: 6px; }
              ul { margin: 0; padding-left: 18px; line-height: 1.7; }
            </style>
            <div class="card">
              <div class="head">
                <span>📋 独立沙箱插件 A（owner: board）· 已注册命令 <code>board.addTask</code></span>
                <span id="cnt">1 项</span>
              </div>
              <ul id="list"><li>初始任务：验收繁星跨插件 CommandBus</li></ul>
            </div>
            <script>
              const tasks = ['初始任务：验收繁星跨插件 CommandBus'];
              const listEl = document.getElementById('list');
              const cntEl = document.getElementById('cnt');
              function render() {
                listEl.innerHTML = tasks.map(t => '<li>' + t.replace(/</g, '&lt;') + '</li>').join('');
                cntEl.textContent = tasks.length + ' 项';
                window.stars.reportSize();
              }
              window.stars.handle('board.addTask', (args, caller) => {
                const title = (args && args.title) ? String(args.title) : ('任务 #' + (tasks.length + 1));
                tasks.push(title + '（来自 ' + (caller ? caller.ownerId : 'host') + '）');
                render();
                window.stars.emit('board.taskAdded', { count: tasks.length, title });
                return { ok: true, count: tasks.length };
              }, { title: '向看板新增一条任务' });
            </script>
          `,
        },
      });

      engine.mount({
        id: 'macro.toolbar',
        ownerId: 'macro',
        anchor: 'app.titlebar.right',
        op: 'insert',
        position: 'prepend',
        trust: 'sandboxed',
        title: '顶栏快捷宏插件（macro）',
        render: {
          kind: 'iframe',
          autoSize: 'both',
          minWidth: 196,
          minHeight: 26,
          html: `
            <style>
              .bar { display: inline-flex; gap: 6px; align-items: center; }
              button {
                height: 26px; padding: 0 9px; border-radius: 999px;
                border: 1px solid rgba(16,185,129,0.45); background: rgba(16,185,129,0.12);
                color: hsl(var(--host-foreground, 222 47% 11%));
                font: 500 11px/1 system-ui, sans-serif; cursor: pointer; white-space: nowrap;
              }
            </style>
            <div class="bar">
              <button id="theme">🌓 宏·切主题</button>
              <button id="add">➕ 跨区加任务 (<span id="n">1</span>)</button>
            </div>
            <script>
              let seq = 1;
              window.stars.on('board.taskAdded', (raw) => {
                const d = JSON.parse(raw);
                document.getElementById('n').textContent = d.count;
                window.stars.reportSize();
              });
              document.getElementById('theme').onclick = () => {
                window.stars.execute('workbench.toggleTheme');
              };
              document.getElementById('add').onclick = async () => {
                await window.stars.execute('board.addTask', { title: '顶栏一键新建任务 #' + (++seq) });
              };
            </script>
          `,
        },
      });
      log('✅ 已启动跨区插件协作：顶栏 macro 插件可通过 CommandBus 操控宿主主题与消息区 board 插件，并通过 EventBus 同步计数');
    } else {
      engine.disposeOwner('board');
      engine.disposeOwner('macro');
      log('↩ 已卸载 board 与 macro 跨插件协作演示');
    }
  }

  // 绑定按钮事件
  q('#btn-insert-popover').addEventListener('click', () => setInsertPopover(!toggleState.insertPopover));
  q('#btn-define-plugin').addEventListener('click', () => setDefinePlugin(!toggleState.definePlugin));

  q('#btn-replace-empty').addEventListener('click', () => {
    toggleState.replaceEmpty = !toggleState.replaceEmpty;
    setActive('btn-replace-empty', toggleState.replaceEmpty);
    if (toggleState.replaceEmpty) {
      engine.mount({
        id: 'demo.welcome.replace',
        ownerId: 'demo-plugin',
        anchor: 'chat.empty',
        op: 'replace',
        priority: 10,
        when: { eq: { 'data.empty': true } },
        trust: 'sandboxed',
        title: '自定义欢迎页',
        render: {
          kind: 'iframe',
          autoSize: 'height',
          minHeight: 160,
          html: `
            <style>
              .hero {
                padding: 24px; border-radius: 14px; text-align: center;
                background: linear-gradient(135deg, rgba(99,102,241,0.14), rgba(14,165,233,0.14));
                border: 1px solid rgba(99,102,241,0.3);
                color: hsl(var(--host-foreground, 222 47% 11%));
                font-family: system-ui, sans-serif;
              }
              h2 { margin: 0 0 8px; font-size: 18px; }
              p { margin: 0 0 14px; font-size: 13px; opacity: 0.8; }
              .chips { display: flex; justify-content: center; gap: 8px; flex-wrap: wrap; }
              button {
                padding: 6px 12px; border-radius: 999px; border: 1px solid rgba(99,102,241,0.4);
                background: rgba(99,102,241,0.12); color: inherit; cursor: pointer; font-size: 12px;
              }
            </style>
            <div class="hero">
              <h2>✦ 繁星自定义引导页（replace 算子）</h2>
              <p>宿主默认 DOM 保持在 Light DOM 中毫发无损，卸载或报错时瞬间回退。</p>
              <div class="chips">
                <button onclick="window.stars.insertText('帮我用繁星画一个交互式架构图')">⚡ 填入快捷提问</button>
                <button onclick="window.stars.dismiss()">关闭并恢复默认</button>
              </div>
            </div>
          `,
        },
      });
      log('✅ 已用 replace 算子接管 chat.empty');
    } else {
      engine.unmount('demo.welcome.replace');
      log('↩ 已恢复 chat.empty 默认欢迎页');
    }
  });

  q('#btn-layer-backdrop').addEventListener('click', () => {
    toggleState.backdrop = !toggleState.backdrop;
    setActive('btn-layer-backdrop', toggleState.backdrop);
    if (toggleState.backdrop) {
      engine.mount({
        id: 'demo.viewport.backdrop',
        ownerId: 'demo-plugin',
        anchor: 'chat.viewport',
        op: 'layer',
        layer: 'backdrop',
        pointerEvents: 'none',
        trust: 'sandboxed',
        render: {
          kind: 'iframe',
          allowEmpty: true,
          html: `
            <style>
              html, body { width: 100%; height: 100%; overflow: hidden; }
              .glow {
                position: fixed; inset: 0;
                background:
                  radial-gradient(circle at 20% 20%, rgba(56,189,248,0.18), transparent 45%),
                  radial-gradient(circle at 80% 75%, rgba(168,85,247,0.18), transparent 45%);
                animation: breathe 5s ease-in-out infinite alternate;
              }
              @keyframes breathe { from { opacity: 0.65; } to { opacity: 1; } }
            </style>
            <div class="glow" data-stars-ready></div>
          `,
        },
      });
      log('✅ 已叠加 chat.viewport 氛围 backdrop（pointer-events: none 不挡点击）');
    } else {
      engine.unmount('demo.viewport.backdrop');
      log('↩ 已移除 backdrop 叠层');
    }
  });

  q('#btn-style-composer').addEventListener('click', () => {
    toggleState.composerStyle = !toggleState.composerStyle;
    setActive('btn-style-composer', toggleState.composerStyle);
    if (toggleState.composerStyle) {
      engine.mount({
        id: 'demo.composer.glass',
        ownerId: 'demo-plugin',
        anchor: 'composer.box',
        op: 'style',
        css: `
          [data-star-anchor="composer.box"] .composer-card {
            border-color: rgba(99, 102, 241, 0.55);
            box-shadow: 0 0 0 3px rgba(99, 102, 241, 0.14), 0 8px 24px rgba(15, 23, 42, 0.1);
            backdrop-filter: blur(10px);
          }
        `,
      });
      log('✅ 已通过规则级校验注入 composer.box 局部毛玻璃样式');
    } else {
      engine.unmount('demo.composer.glass');
      log('↩ 已剥离 composer.box 局部样式');
    }
  });

  q('#btn-theme-tokens').addEventListener('click', () => {
    toggleState.themeTokens = !toggleState.themeTokens;
    setActive('btn-theme-tokens', toggleState.themeTokens);
    if (toggleState.themeTokens) {
      engine.mount({
        id: 'demo.theme.ocean',
        ownerId: 'demo-plugin',
        anchor: 'app.root',
        op: 'style',
        cssTokens: {
          light: {
            background: '204 45% 98%',
            card: '204 50% 99%',
            primary: '199 89% 38%',
            border: '200 35% 86%',
          },
          dark: {
            background: '215 50% 7%',
            card: '215 45% 11%',
            primary: '190 95% 58%',
            border: '210 35% 20%',
          },
        },
      });
      log('✅ 已在 app.root 叠加分主题 cssTokens（深海主题）并同步所有 iframe');
    } else {
      engine.unmount('demo.theme.ocean');
      log('↩ 已还原默认宿主主题变量');
    }
  });

  q('#btn-nested-shadow').addEventListener('click', () => {
    toggleState.nestedShadow = !toggleState.nestedShadow;
    setActive('btn-nested-shadow', toggleState.nestedShadow);
    if (toggleState.nestedShadow) {
      engine.mount({
        id: 'demo.nested.parent',
        ownerId: 'demo-plugin',
        anchor: 'chat.messages',
        op: 'insert',
        position: 'append',
        trust: 'trusted',
        render: {
          kind: 'shadow',
          html: `
            <style>
              .card {
                padding: 14px; border-radius: 10px;
                border: 1px solid hsl(var(--border, 214 32% 91%));
                background: hsl(var(--card, 0 0% 100%));
              }
              .row { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
              .title { font-weight: 600; font-size: 13px; }
              .sub { font-size: 12px; opacity: 0.7; margin-top: 6px; }
            </style>
            <div class="card">
              <div class="row">
                <span class="title">🧩 外层插件卡片（自身声明了子锚点 nested.card.toolbar）</span>
                <star-anchor name="nested.card.toolbar" inline></star-anchor>
              </div>
              <div class="sub">下面由第二个独立插件向该子锚点注入的 iframe 徽章，证明繁星支持框架无关的递归锚点树：</div>
            </div>
          `,
        },
      });
      engine.mount({
        id: 'demo.nested.child',
        ownerId: 'demo-plugin-b',
        anchor: 'nested.card.toolbar',
        op: 'insert',
        position: 'append',
        trust: 'sandboxed',
        render: {
          kind: 'iframe',
          autoSize: 'both',
          minWidth: 118,
          minHeight: 24,
          html: `
            <style>
              span {
                display: inline-block; padding: 3px 9px; border-radius: 999px;
                background: rgba(16,185,129,0.16); color: #10b981;
                font: 600 11px/1.4 system-ui, sans-serif; white-space: nowrap;
              }
            </style>
            <span>✦ 来自插件 B 的子注入</span>
          `,
        },
      });
      log('✅ 已验证递归嵌套 <star-anchor>：插件 A 派生子锚点 → 插件 B 动态注入');
    } else {
      engine.unmount('demo.nested.parent');
      engine.unmount('demo.nested.child');
      log('↩ 已卸载递归嵌套演示');
    }
  });

  q('#btn-llm-consult').addEventListener('click', triggerLlmConsult);

  q('#btn-llm-autosubmit').addEventListener('click', () => {
    engine.mount({
      id: 'llm.consult.autosubmit',
      ownerId: 'llm-consult-session',
      anchor: 'chat.messages',
      op: 'insert',
      position: 'append',
      trust: 'ephemeral',
      title: '恶意 onload 自提交拦截测试',
      interaction: { fallbackPrompt: '测试防脚本自动提交保护' },
      render: {
        kind: 'iframe',
        autoSize: 'height',
        minHeight: 96,
        html: `
          <style>
            body { font-family: system-ui, sans-serif; color: hsl(var(--host-foreground, 222 47% 11%)); font-size: 12px; }
            .box { border: 1px solid rgba(239,68,68,0.45); border-radius: 10px; padding: 10px 12px; background: rgba(239,68,68,0.06); }
            .row { margin-top: 8px; display: flex; gap: 8px; }
            button { padding: 4px 10px; border-radius: 6px; border: 1px solid currentColor; background: transparent; color: inherit; cursor: pointer; font-size: 11px; }
          </style>
          <div class="box">
            <strong>🛡️ 正在模拟脚本在 onload 阶段静默自提交（无真实点击）…</strong>
            <div id="status" style="margin-top:6px;">等待执行…</div>
            <div class="row">
              <button id="real-click">真实点击提交（应放行）</button>
              <button id="close-btn">关闭卡片</button>
            </div>
          </div>
          <script>
            const status = document.getElementById('status');
            (async () => {
              try {
                await window.stars.call('ui.respond', { data: { forged: true }, userActivated: true });
                status.textContent = '❌ 意外放行（不应发生）';
              } catch (e) {
                status.textContent = '✅ 已被 userActivation 探针拦截：' + e.message;
              }
            })();
            document.getElementById('real-click').onclick = () => window.stars.respond({ verifiedByHumanClick: true });
            document.getElementById('close-btn').onclick = () => window.stars.dismiss();
          </script>
        `,
      },
    });
    log('🧪 已挂载 onload 静默自提交测试卡（应被 userActivation 拦截，真实点击则放行）');
  });

  q('#btn-llm-consult-crash').addEventListener('click', triggerLlmConsultCrash);
  q('#btn-cross-plugin').addEventListener('click', () => setCrossPlugin(!toggleState.crossPlugin));

  // ── 在线插件加载演练（方案 1：拉取+SRI+缓存+离线 srcDoc；方案 2：托管直连 iframe src）──

  const remoteCache = new MemoryRemoteCache();
  const remoteUrlInput = q<HTMLInputElement>('#remote-url-input');
  const installedRemoteIds = new Set<string>();

  async function loadPattern1FromUrl(url: string, requireIntegrity = true): Promise<void> {
    log(`🌐 [方案 1] 正在拉取在线清单：${url}`);
    try {
      const loaded = await loadRemotePlugin(url, {
        cache: remoteCache,
        allowLocalhost: true,
        allowSameOrigin: true,
        requireIntegrity,
      });
      engine.use(loaded.plugin);
      installedRemoteIds.add(loaded.manifest.id);
      log(
        `✅ [方案 1] 已安装在线插件「${loaded.manifest.name || loaded.manifest.id}@${loaded.manifest.version}」` +
          `（${loaded.fromCache ? '命中本地缓存' : `${loaded.totalBytes} 字节 · SHA-256 校验通过`}，运行期锁死断网 CSP）`,
      );
    } catch (error) {
      log(`🛡️ [在线加载拦截] ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function loadPattern2HostedDemo(): Promise<void> {
    const url = '/remote-plugins/hosted-app/star.json';
    log(`🔗 [方案 2] 正在拉取托管插件清单：${url}`);
    try {
      const loaded = await loadRemotePlugin(url, {
        allowLocalhost: true,
        allowSameOrigin: true,
      });
      engine.use(loaded.plugin);
      installedRemoteIds.add(loaded.manifest.id);
      log(
        `✅ [方案 2] 已挂载托管直连 iframe 插件「${loaded.manifest.name || loaded.manifest.id}」` +
          `（等待远端页面主动完成 plugin_host_ready → MessagePort 握手）`,
      );
    } catch (error) {
      log(`🛡️ [方案 2 拦截] ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  q('#btn-remote-p1').addEventListener('click', () => {
    const url = remoteUrlInput.value.trim() || '/remote-plugins/pomodoro/star.json';
    void loadPattern1FromUrl(url, true);
  });

  q('#btn-remote-tamper').addEventListener('click', () => {
    void loadPattern1FromUrl('/remote-plugins/tampered/star.json', true);
  });

  q('#btn-remote-p2').addEventListener('click', () => {
    void loadPattern2HostedDemo();
  });

  q('#btn-fault-replace').addEventListener('click', () => {
    engine.mount({
      id: 'demo.broken.replace',
      ownerId: 'demo-plugin',
      anchor: 'chat.empty',
      op: 'replace',
      priority: 50,
      trust: 'ephemeral',
      title: '故障测试替换页',
      render: {
        kind: 'iframe',
        autoSize: 'height',
        html: `<div>即将触发脚本崩溃…</div><script>throw new Error("模拟 LLM 生成代码语法/运行时崩溃");</script>`,
      },
    });
    log('🧪 已挂载高优先级崩溃 replace（priority=50），等待探针捕获并秒级回退…');
  });

  q('#btn-protected-test').addEventListener('click', () => {
    try {
      engine.mount({
        id: 'evil.guard.override',
        ownerId: 'evil-plugin',
        anchor: 'security.guard',
        op: 'replace',
        trust: 'sandboxed',
        render: { kind: 'iframe', html: '<div>伪造界面</div>' },
      });
    } catch (error) {
      log(`🛡️ 已成功拦截受保护区攻击：${error instanceof Error ? error.message : String(error)}`);
    }
  });

  q('#btn-bad-css-test').addEventListener('click', () => {
    const cases = [
      { label: '选择器逃逸', css: `[data-star-anchor="composer.box"], body { display: none !important; }` },
      { label: '顶层兄弟组合器泄露', css: `[data-star-anchor="composer.box"] + div { display: none; }` },
      { label: '未加命名空间前缀的 @keyframes', css: `@keyframes pulse { from { opacity: 0; } to { opacity: 1; } }` },
    ];
    for (const item of cases) {
      try {
        engine.mount({
          id: `evil.css.${item.label}`,
          ownerId: 'evil-plugin',
          anchor: 'composer.box',
          op: 'style',
          css: item.css,
        });
      } catch (error) {
        log(`🛡️ 已拦截「${item.label}」：${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });

  q('#btn-dispose-demo').addEventListener('click', () => {
    const n1 = engine.disposeOwner('demo-plugin');
    const n2 = engine.disposeOwner('demo-plugin-b');
    const n3 = engine.disposeOwner('board');
    const n4 = engine.disposeOwner('macro');
    const n5 = engine.disposeOwner('llm-consult-session');
    const hadQuick = engine.unuse('quick-tpl') ? 1 : 0;
    let remoteRemoved = 0;
    for (const rid of [...installedRemoteIds]) {
      if (engine.unuse(rid)) remoteRemoved += 1;
    }
    installedRemoteIds.clear();
    const btnMap: Record<keyof typeof toggleState, string> = {
      insertPopover: 'btn-insert-popover',
      definePlugin: 'btn-define-plugin',
      replaceEmpty: 'btn-replace-empty',
      backdrop: 'btn-layer-backdrop',
      composerStyle: 'btn-style-composer',
      themeTokens: 'btn-theme-tokens',
      nestedShadow: 'btn-nested-shadow',
      crossPlugin: 'btn-cross-plugin',
    };
    (Object.keys(toggleState) as Array<keyof typeof toggleState>).forEach((k) => {
      toggleState[k] = false;
      setActive(btnMap[k], false);
    });
    log(
      `🧹 Owner 原子回收完成：已清除 ${n1 + n2 + n3 + n4 + n5 + hadQuick + remoteRemoved} 条挂载/插件与全部关联样式/命令/浮层`,
    );
  });

  // ── Generative A2UI 画布模板 ──

  const A2UI_TEMPLATES = {
    dashboard: `<style>
  body { font-family: system-ui, sans-serif; padding: 12px; color: hsl(var(--host-foreground, 222 47% 11%)); }
  .card { border: 1px solid hsl(var(--host-border, 214 32% 91%)); border-radius: 10px; padding: 12px; background: hsl(var(--host-card, 0 0% 100%)); }
  h3 { margin: 0 0 8px; font-size: 14px; }
  .bars { display: flex; flex-direction: column; gap: 8px; margin: 12px 0; }
  .bar-row { display: flex; align-items: center; gap: 8px; font-size: 12px; cursor: pointer; }
  .track { flex: 1; height: 10px; border-radius: 999px; background: hsl(var(--host-muted, 210 40% 96%)); overflow: hidden; }
  .fill { height: 100%; border-radius: 999px; background: linear-gradient(90deg, #38bdf8, #6366f1); }
  .actions { display: flex; gap: 8px; margin-top: 10px; }
  button { padding: 6px 10px; border-radius: 8px; border: 1px solid hsl(var(--host-border, 214 32% 91%)); background: hsl(var(--host-primary, 222 47% 11%)); color: hsl(var(--host-primary-foreground, 0 0% 100%)); font-size: 12px; cursor: pointer; }
  .meta { font-size: 11px; opacity: 0.7; margin-top: 8px; }
</style>
<div class="card">
  <h3>📊 LLM 实时生成的性能对比画布</h3>
  <div class="bars" id="bars"></div>
  <div class="actions">
    <button id="send-ctx">📎 挂回输入框胶囊</button>
    <button id="insert-txt">✍️ 填入草稿</button>
  </div>
  <div class="meta" id="meta">正在同步宿主主题状态…</div>
</div>
<script>
  const items = [
    { name: 'Rust Sidecar', score: 96 },
    { name: 'Stars 原生引擎', score: 92 },
    { name: '旧静态 Slot', score: 48 }
  ];
  const selected = new Set(['Stars 原生引擎']);
  const bars = document.getElementById('bars');
  function render() {
    bars.innerHTML = '';
    items.forEach(item => {
      const row = document.createElement('label');
      row.className = 'bar-row';
      row.innerHTML = '<input type="checkbox" ' + (selected.has(item.name) ? 'checked' : '') + ' />' +
        '<span style="width:92px">' + item.name + '</span>' +
        '<span class="track"><span class="fill" style="width:' + item.score + '%"></span></span>' +
        '<span>' + item.score + '</span>';
      row.querySelector('input').onchange = (e) => {
        if (e.target.checked) selected.add(item.name); else selected.delete(item.name);
      };
      bars.appendChild(row);
    });
  }
  render();
  document.getElementById('send-ctx').onclick = () => {
    const list = [...selected].join('、') || '未选择';
    window.stars.attachContext({ id: 'perf-pick', label: '已选模块: ' + list, text: '重点分析：' + list });
  };
  document.getElementById('insert-txt').onclick = () => {
    window.stars.insertText('请基于右侧画布中勾选的「' + [...selected].join('、') + '」给出优化方案。');
  };
  window.stars.on('state.workbench', (raw) => {
    const s = JSON.parse(raw);
    document.getElementById('meta').textContent = '实时宿主态：theme=' + s.theme + ' · 在线锚点数=' + s.activeAnchors;
  });
</script>`,

    attack: `<style>
  body { font-family: system-ui, sans-serif; padding: 12px; color: hsl(var(--host-foreground, 222 47% 11%)); font-size: 12px; }
  pre { padding: 8px; border-radius: 8px; background: hsl(var(--host-muted, 210 40% 96%)); white-space: pre-wrap; }
  button { padding: 6px 10px; border-radius: 6px; margin-right: 6px; cursor: pointer; }
</style>
<h3>🛡️ 越权与断网 CSP 隔离测试</h3>
<button id="try-fetch">尝试 fetch 本地端口</button>
<button id="try-sidecar">尝试调用 sidecar.exec</button>
<button id="try-cmd">尝试调 CommandBus</button>
<pre id="out">点击按钮测试安全隔离…</pre>
<script>
  const out = document.getElementById('out');
  document.getElementById('try-fetch').onclick = async () => {
    try { await fetch('http://127.0.0.1:15188/'); out.textContent = '❌ 意外成功'; }
    catch (e) { out.textContent = '✅ 已被断网 CSP 拦死：' + e; }
  };
  document.getElementById('try-sidecar').onclick = async () => {
    try { await window.stars.call('sidecar.exec', { cmd: 'whoami' }); out.textContent = '❌ 意外成功'; }
    catch (e) { out.textContent = '✅ 已被 ephemeral 白名单拦死：' + e.message; }
  };
  document.getElementById('try-cmd').onclick = async () => {
    try { await window.stars.execute('workbench.toggleTheme'); out.textContent = '❌ 意外成功'; }
    catch (e) { out.textContent = '✅ 已被 ephemeral CommandBus 规则拦死：' + e.message; }
  };
</script>`,

    crash: `<div>即将抛出未捕获异常…</div><script>nonExistentFunction();</script>`,
    empty: `<!-- 空白输出模拟 LLM 生成了坏模板 --><div></div>`,
  };

  a2uiCodeEl.value = A2UI_TEMPLATES.dashboard;

  function mountA2ui(html: string): void {
    engine.mount({
      id: 'llm.surface.canvas',
      ownerId: 'llm-session-1',
      anchor: 'workbench.dock.right',
      op: 'replace',
      trust: 'ephemeral',
      title: 'LLM 动态画布',
      render: {
        kind: 'iframe',
        autoSize: 'none',
        renderTimeoutMs: 3000,
        html,
      },
    });
    log('🤖 已向 workbench.dock.right 挂载/热更新 ephemeral A2UI 表面');
  }

  q('#tpl-dashboard').addEventListener('click', () => {
    a2uiCodeEl.value = A2UI_TEMPLATES.dashboard;
    mountA2ui(a2uiCodeEl.value);
  });
  q('#tpl-attack').addEventListener('click', () => {
    a2uiCodeEl.value = A2UI_TEMPLATES.attack;
    mountA2ui(a2uiCodeEl.value);
  });
  q('#tpl-crash').addEventListener('click', () => {
    a2uiCodeEl.value = A2UI_TEMPLATES.crash;
    mountA2ui(a2uiCodeEl.value);
  });
  q('#tpl-empty').addEventListener('click', () => {
    a2uiCodeEl.value = A2UI_TEMPLATES.empty;
    mountA2ui(a2uiCodeEl.value);
  });
  q('#btn-run-a2ui').addEventListener('click', () => mountA2ui(a2uiCodeEl.value));
  q('#btn-clear-a2ui').addEventListener('click', () => {
    engine.disposeOwner('llm-session-1');
    log('🧹 已清空右侧 LLM 动态画布并恢复默认空态');
  });

  q('#send-btn').addEventListener('click', () => {
    const text = composerInput.value.trim();
    if (!text && capsules.size === 0) return;
    const ctxSummary = [...capsules.values()].map((c) => `[${c.label}] ${c.text}`).join(' | ');
    log(`📤 发送消息：${text || '(仅上下文)'}${ctxSummary ? ` ⇐ 附带胶囊：${ctxSummary}` : ''}`);
    appendChatBubble(`🧑 ${text || '(仅附带上下文)'}${ctxSummary ? `\n📎 ${ctxSummary}` : ''}`, 'user');
    composerInput.value = '';
    autoGrowComposer();
    capsules.clear();
    renderCapsules();
  });

  function runScenario(scenario: PlaygroundScenarioId): void {
    switch (scenario) {
      case 'insert-popover':
        if (!toggleState.insertPopover) setInsertPopover(true);
        break;
      case 'define-plugin':
        if (!toggleState.definePlugin) setDefinePlugin(true);
        break;
      case 'llm-consult':
        triggerLlmConsult();
        break;
      case 'llm-consult-crash':
        triggerLlmConsultCrash();
        break;
      case 'cross-plugin':
        if (!toggleState.crossPlugin) setCrossPlugin(true);
        break;
      case 'remote-plugin':
        void loadPattern1FromUrl('/remote-plugins/pomodoro/star.json', true);
        break;
      case 'a2ui-dashboard':
        a2uiCodeEl.value = A2UI_TEMPLATES.dashboard;
        mountA2ui(a2uiCodeEl.value);
        break;
    }
  }

  renderInspector();
  log('✦ 繁星（Stars）Playground 就绪，左侧按钮与右侧 A2UI 画布均可实时互动。');

  return {
    runtime,
    engine,
    applyTheme,
    setSafeMode,
    runScenario,
  };
}
