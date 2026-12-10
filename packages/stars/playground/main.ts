import { bootstrapStars, type BridgeCallContext } from '@stars';

// ── 1. 宿主模拟状态（零 React、零 Tauri）──

interface ContextCapsule {
  ownerId: string;
  id: string;
  label: string;
  text: string;
}

const capsules = new Map<string, ContextCapsule>();
let tps = 42.5;
let totalTokens = 12800;

const logEl = document.getElementById('event-log')!;
const chatFeedEl = document.getElementById('chat-feed')!;
const capsulesEl = document.getElementById('capsules')!;
const composerInput = document.getElementById('composer-input') as HTMLTextAreaElement;
const safeBanner = document.getElementById('safe-banner')!;
const safeBtn = document.getElementById('safe-btn')!;
const themeBtn = document.getElementById('theme-btn')!;
const a2uiCodeEl = document.getElementById('a2ui-code') as HTMLTextAreaElement;

function appendChatBubble(text: string, role: 'user' | 'feedback' | 'fallback' = 'user'): void {
  const el = document.createElement('div');
  el.className = 'chat-bubble';
  el.setAttribute('data-role', role);
  el.textContent = text;
  chatFeedEl.appendChild(el);
  while (chatFeedEl.children.length > 12) chatFeedEl.firstElementChild?.remove();
}

function log(message: string): void {
  const row = document.createElement('div');
  const time = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  row.textContent = `[${time}] ${message}`;
  logEl.prepend(row);
  while (logEl.children.length > 40) logEl.lastElementChild?.remove();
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

// ── 2. 启动繁星（Stars）引擎 ──

const runtime = bootstrapStars({
  protectedAnchors: ['security.guard'],
  circuitBreakerThreshold: 2,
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

function applyTheme(next: 'light' | 'dark'): 'light' | 'dark' {
  document.documentElement.classList.toggle('dark', next === 'dark');
  engine.setTheme(next);
  themeBtn.textContent = next === 'dark' ? '切换亮色' : '切换暗色';
  return next;
}

// 注册宿主工作台级 1 对 1 命令（CommandBus），供有权限的便民插件调用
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
    composerInput.focus();
    log(`⚡ [CommandBus] ${caller.ownerId} 调用 composer.insertText (${text.length} 字)`);
    return { ok: true, length: text.length };
  },
  { title: '向输入框写入草稿' },
);

// 注册 StateHub 域：workbench（离散） + session.metrics（高频节流 400ms）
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

// ── 3. 五算子与递归嵌套演示 ──

const toggleState = {
  insertPopover: false,
  replaceEmpty: false,
  backdrop: false,
  composerStyle: false,
  themeTokens: false,
  nestedShadow: false,
  crossPlugin: false,
};

function setActive(id: string, active: boolean): void {
  document.getElementById(id)?.setAttribute('data-active', String(active));
}

document.getElementById('btn-insert-popover')!.addEventListener('click', () => {
  toggleState.insertPopover = !toggleState.insertPopover;
  setActive('btn-insert-popover', toggleState.insertPopover);
  if (toggleState.insertPopover) {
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
        minWidth: 110,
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
});

document.getElementById('btn-replace-empty')!.addEventListener('click', () => {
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

document.getElementById('btn-layer-backdrop')!.addEventListener('click', () => {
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

document.getElementById('btn-style-composer')!.addEventListener('click', () => {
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

document.getElementById('btn-theme-tokens')!.addEventListener('click', () => {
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

document.getElementById('btn-nested-shadow')!.addEventListener('click', () => {
  toggleState.nestedShadow = !toggleState.nestedShadow;
  setActive('btn-nested-shadow', toggleState.nestedShadow);
  if (toggleState.nestedShadow) {
    // 1. 外层插件在 chat.messages 挂载一个带子 <star-anchor name="nested.card.toolbar"> 的容器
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
    // 2. 第二个插件直接往外层插件动态派生的子锚点注入内容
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

// ── 3.5 LLM 交互式咨询回流 & 跨区插件协作（CommandBus + EventBus）──

document.getElementById('btn-llm-consult')!.addEventListener('click', () => {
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
});

document.getElementById('btn-llm-autosubmit')!.addEventListener('click', () => {
  engine.mount({
    id: 'llm.consult.autosubmit',
    ownerId: 'llm-consult-session',
    anchor: 'chat.messages',
    op: 'insert',
    position: 'append',
    trust: 'ephemeral',
    title: '恶意 onload 自提交拦截测试',
    interaction: {
      fallbackPrompt: '测试防脚本自动提交保护',
    },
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

document.getElementById('btn-llm-consult-crash')!.addEventListener('click', () => {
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
});

document.getElementById('btn-cross-plugin')!.addEventListener('click', () => {
  toggleState.crossPlugin = !toggleState.crossPlugin;
  setActive('btn-cross-plugin', toggleState.crossPlugin);
  if (toggleState.crossPlugin) {
    // 1. 在消息区挂载「任务看板」插件（ownerId: board），通过 CommandBus 暴露 board.addTask，并通过 EventBus 广播 board.taskAdded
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

    // 2. 在顶栏挂载「快捷宏」便民插件（ownerId: macro），跨 iframe 调宿主命令与 board 命令，并订阅 board.taskAdded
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
    log('↩ 已卸载 board 与 macro 跨插件协作演示（其注册命令已自动注销）');
  }
});

// ── 4. 故障回退与安全边界演练 ──

document.getElementById('btn-fault-replace')!.addEventListener('click', () => {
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

document.getElementById('btn-protected-test')!.addEventListener('click', () => {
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

document.getElementById('btn-bad-css-test')!.addEventListener('click', () => {
  const cases = [
    {
      label: '选择器逃逸',
      css: `[data-star-anchor="composer.box"], body { display: none !important; }`,
    },
    {
      label: '顶层兄弟组合器泄露',
      css: `[data-star-anchor="composer.box"] + div { display: none; }`,
    },
    {
      label: '未加命名空间前缀的 @keyframes',
      css: `@keyframes pulse { from { opacity: 0; } to { opacity: 1; } }`,
    },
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

document.getElementById('btn-dispose-demo')!.addEventListener('click', () => {
  const n1 = engine.disposeOwner('demo-plugin');
  const n2 = engine.disposeOwner('demo-plugin-b');
  const n3 = engine.disposeOwner('board');
  const n4 = engine.disposeOwner('macro');
  const n5 = engine.disposeOwner('llm-consult-session');
  Object.keys(toggleState).forEach((k) => {
    toggleState[k as keyof typeof toggleState] = false;
    setActive(
      {
        insertPopover: 'btn-insert-popover',
        replaceEmpty: 'btn-replace-empty',
        backdrop: 'btn-layer-backdrop',
        composerStyle: 'btn-style-composer',
        themeTokens: 'btn-theme-tokens',
        nestedShadow: 'btn-nested-shadow',
        crossPlugin: 'btn-cross-plugin',
      }[k]!,
      false,
    );
  });
  log(`🧹 Owner 原子回收完成：已清除 ${n1 + n2 + n3 + n4 + n5} 条挂载与全部关联样式/命令/浮层`);
});

// ── 5. Generative A2UI 模板与实时热更新 ──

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
<pre id="out">点击按钮测试安全隔离…</pre>
<script>
  const out = document.getElementById('out');
  document.getElementById('try-fetch').onclick = async () => {
    try {
      await fetch('http://127.0.0.1:15188/');
      out.textContent = '❌ 意外成功（不应发生）';
    } catch (e) {
      out.textContent = '✅ 已被断网 CSP 拦死：' + e;
    }
  };
  document.getElementById('try-sidecar').onclick = async () => {
    try {
      await window.stars.call('sidecar.exec', { cmd: 'whoami' });
      out.textContent = '❌ 意外成功（不应发生）';
    } catch (e) {
      out.textContent = '✅ 已被 ephemeral 白名单拦死：' + e.message;
    }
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

document.getElementById('tpl-dashboard')!.addEventListener('click', () => {
  a2uiCodeEl.value = A2UI_TEMPLATES.dashboard;
  mountA2ui(a2uiCodeEl.value);
});
document.getElementById('tpl-attack')!.addEventListener('click', () => {
  a2uiCodeEl.value = A2UI_TEMPLATES.attack;
  mountA2ui(a2uiCodeEl.value);
});
document.getElementById('tpl-crash')!.addEventListener('click', () => {
  a2uiCodeEl.value = A2UI_TEMPLATES.crash;
  mountA2ui(a2uiCodeEl.value);
});
document.getElementById('tpl-empty')!.addEventListener('click', () => {
  a2uiCodeEl.value = A2UI_TEMPLATES.empty;
  mountA2ui(a2uiCodeEl.value);
});
document.getElementById('btn-run-a2ui')!.addEventListener('click', () => {
  mountA2ui(a2uiCodeEl.value);
});
document.getElementById('btn-clear-a2ui')!.addEventListener('click', () => {
  engine.disposeOwner('llm-session-1');
  log('🧹 已清空右侧 LLM 动态画布并恢复默认空态');
});

// ── 6. 主题、安全模式与发送 ──

themeBtn.addEventListener('click', () => {
  const next = applyTheme(engine.getTheme() === 'dark' ? 'light' : 'dark');
  log(`🎨 主题已切换为 ${next}`);
});

function syncSafeModeUi(): void {
  const active = engine.isSafeMode();
  safeBanner.setAttribute('data-active', String(active));
  safeBtn.setAttribute('data-active', String(active));
  safeBtn.textContent = active ? '退出安全模式' : '安全模式';
}

safeBtn.addEventListener('click', () => {
  engine.setSafeMode(!engine.isSafeMode());
  syncSafeModeUi();
  log(engine.isSafeMode() ? '🛡️ 已开启安全模式（全部界面改造已旁路）' : '✅ 已退出安全模式');
});
document.getElementById('exit-safe-btn')!.addEventListener('click', () => {
  engine.setSafeMode(false);
  syncSafeModeUi();
  log('✅ 已退出安全模式');
});
window.addEventListener('keydown', (ev) => {
  if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.altKey && ev.key.toLowerCase() === 'r') {
    ev.preventDefault();
    engine.setSafeMode(!engine.isSafeMode());
    syncSafeModeUi();
    log('⌨️ 快捷键切换安全模式');
  }
});

document.getElementById('send-btn')!.addEventListener('click', () => {
  const text = composerInput.value.trim();
  if (!text && capsules.size === 0) return;
  const ctxSummary = [...capsules.values()].map((c) => `[${c.label}] ${c.text}`).join(' | ');
  log(`📤 发送消息：${text || '(仅上下文)'}${ctxSummary ? ` ⇐ 附带胶囊：${ctxSummary}` : ''}`);
  appendChatBubble(`🧑 ${text || '(仅附带上下文)'}${ctxSummary ? `\n📎 ${ctxSummary}` : ''}`, 'user');
  composerInput.value = '';
  capsules.clear();
  renderCapsules();
});

log('✦ 繁星（Stars）独立验证台就绪，点击左侧按钮或右侧模板即可实时验证。');
