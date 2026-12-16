<script setup lang="ts">
// 插件创作页（繁星 Shadow 原位视图，兼容旧容器降级路径）：
// - 宿主受限通道（plugin-dev.*）负责项目列表与安装/导入；
// - 按需 node sidecar（sidecar.devkit.*）负责构建、日志与工具链；
// - 同步订阅 tool.requested / tool.closed / plugins.changed 承接 Agent 工具调用与实时刷新。
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  createTiangongBridge,
  createToolProvider,
  getShadowHostRuntime,
  pluginStorage,
  type HostBridge,
  type ToolClosed,
  type ToolInvocation,
} from '@tiangong/plugin-sdk';
import {
  readHostContext,
  shouldHandleInvocation,
  shouldRefreshOnContextChange,
  type PluginCreatorHostContext,
} from './host-context';
import { createInvocationGuard, isAlreadyClosedError } from './invocation-guard';
import { devkitCommand, handleAgentTool, pluginDev, type DevkitResult, type ProjectEntry } from './tools';

interface Props {
  /** 繁星 Shadow 注入的 AnchorContext 或旧容器的 tiangong_host_context。 */
  initialHostContext?: unknown;
  /** 宿主上下文变化订阅；返回取消函数。 */
  subscribeHostContext?: (handler: (context: unknown) => void) => () => void;
}
const props = defineProps<Props>();

interface StarsHostBridge extends HostBridge {
  execute?: (commandId: string, args?: unknown) => Promise<unknown>;
}

type OutputKind = 'info' | 'success' | 'error';
interface OutputPanel {
  kind: OutputKind;
  title: string;
  body: string;
}

type BusyKind = 'build' | 'install' | 'logs';
interface BusyAction {
  kind: BusyKind;
  projectId: string;
}

interface ActiveToolTask {
  invocationId: string;
  action: string;
  targetId: string;
}

const TEMPLATES = [
  { id: 'ui-app', title: '纯 UI 插件', description: '零构建单页面插件（看板、仪表盘类）。' },
  { id: 'ts-tool', title: 'TS 工具插件', description: '页面 + 向 Agent 提供工具（需要 Node 与 yarn）。' },
  { id: 'ts-npx', title: 'npx 脚本插件', description: '命令行脚本 + 能力说明书，Agent 经命令通道执行。' },
] as const;

const REFRESH_TRIGGER_ACTIONS = new Set(['init', 'validate', 'build', 'add', 'run', 'install']);
const ACTION_LABELS: Record<string, string> = {
  init: '初始化',
  validate: '校验',
  build: '构建',
  add: '添加依赖',
  run: '试运行',
  logs: '读取日志',
  install: '安装',
};

const initialRawContext = props.initialHostContext ?? getShadowHostRuntime()?.context;
const hostContext = ref<PluginCreatorHostContext>(readHostContext(initialRawContext));
const bridge = ref<StarsHostBridge | null>(null);
const connected = ref('正在连接宿主桥接…');
const projects = ref<ProjectEntry[]>([]);
const busyAction = ref<BusyAction | null>(null);
const busy = computed(() => busyAction.value !== null);
const activeToolTasks = ref<ActiveToolTask[]>([]);
const output = ref<OutputPanel | null>(null);
const newName = ref('');
const selectedTemplate = ref<string>('ui-app');
const sending = ref(false);

const activeToolSummary = computed(() => {
  const latest = activeToolTasks.value[0];
  if (!latest) return '';
  const label = ACTION_LABELS[latest.action] ?? (latest.action || '处理');
  return latest.targetId ? `Agent 正在${label} ${latest.targetId}…` : `Agent 正在${label}…`;
});

const invocationGuard = createInvocationGuard();
let disposed = false;
let contextReady = false;
let refreshGeneration = 0;
let refreshPending = false;
let providerStop: (() => void) | null = null;
let closedStop: (() => void) | null = null;
let pluginsChangedStop: (() => void) | null = null;
let contextChangeStop: (() => void) | null = null;

function show(kind: OutputKind, title: string, body: string) {
  output.value = { kind, title, body };
}

function notifyHost(type: OutputKind, title: string, message?: string) {
  const activeBridge = bridge.value;
  if (!activeBridge || typeof activeBridge.execute !== 'function') return;
  void activeBridge.execute('host.notify', { type, title, message }).catch(() => {});
}

function formatDuration(durationMs?: number): string {
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs < 0) return '';
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  return `${(durationMs / 1000).toFixed(1)}s`;
}

function formatBuildFailure(result: DevkitResult): string {
  const lines: string[] = [];
  const stepPrefix = result.failed_step ? `[${result.failed_step}] ` : '';
  lines.push(`${stepPrefix}${result.error ?? '未知错误'}`);
  if (result.log_tail && result.log_tail.trim()) {
    lines.push('', '--- 构建日志尾部 ---', result.log_tail.trim());
  } else {
    lines.push('（可点击「日志」或让 Agent 用 plugin_creator 的 action=logs 读完整日志）');
  }
  return lines.join('\n');
}

function isActionBusy(kind: BusyKind, projectId: string): boolean {
  return busyAction.value?.kind === kind && busyAction.value?.projectId === projectId;
}

function removeActiveToolTask(invocationId: string) {
  activeToolTasks.value = activeToolTasks.value.filter(
    (item) => item.invocationId !== invocationId,
  );
}

async function refreshProjects() {
  const activeBridge = bridge.value;
  if (!activeBridge || disposed) return;
  if (!hostContext.value.visible) {
    refreshPending = true;
    return;
  }
  refreshPending = false;
  const generation = ++refreshGeneration;
  try {
    const nextProjects = await pluginDev.list(activeBridge);
    if (disposed || generation !== refreshGeneration) return;
    projects.value = nextProjects;
  } catch (error) {
    if (disposed || generation !== refreshGeneration) return;
    show('error', '项目列表读取失败', error instanceof Error ? error.message : String(error));
  }
}

function applyHostContext(raw: unknown) {
  if (disposed) return;
  const previous = hostContext.value;
  const next = readHostContext(raw);
  hostContext.value = next;
  if (!contextReady) return;
  if (shouldRefreshOnContextChange(previous, next) || (next.visible && refreshPending)) {
    void refreshProjects();
  }
}

/** 开始创建：把需求（名称 + 模板）直接交给当前会话的 Agent 处理——
 *  Agent 依名称起合适的插件 id 并执行 devkit init，后续流程在对话中完成。 */
async function startCreation() {
  const activeBridge = bridge.value;
  if (!activeBridge || sending.value) return;
  const name = newName.value.trim();
  if (!name) {
    show('error', '缺少插件名称', '请填写插件名称（如「番茄钟」），插件 ID 由 Agent 依名称拟定。');
    return;
  }
  sending.value = true;
  const templates: Record<string, string> = {
    'ui-app': '纯 UI 页面插件（无工具）',
    'ts-tool': 'TypeScript 工具插件（页面 + 向你提供工具）',
    'ts-npx': 'npx 脚本插件（命令行脚本 + 能力说明书）',
  };
  const instruction = [
    `请为我创建一个天工插件「${name}」。`,
    `形态：${templates[selectedTemplate.value] ?? selectedTemplate.value}（plugin creator 的 ${selectedTemplate.value} 模板）。`,
    '请用 plugin creator 的 devkit 开始：为它起一个合适的英文插件 id（小写字母数字与 - _ .），执行 init 生成骨架后浏览模板结构，然后向我确认需求要点，再继续实现、validate、build，完成后用 plugin_creator 工具 action=install 安装。',
  ].join('\n');
  try {
    await pluginDev.sendToAgent(activeBridge, instruction);
    if (disposed) return;
    show('success', '已发送给 Agent', `创建「${name}」的请求已交给当前会话的 Agent 处理，请查看对话进展。`);
    notifyHost('success', '已发送给 Agent', `已委派创建「${name}」`);
    newName.value = '';
  } catch (error) {
    if (disposed) return;
    const detail = error instanceof Error ? error.message : String(error);
    show('error', '发送失败', detail);
    notifyHost('error', '发送失败', detail);
  } finally {
    if (!disposed) sending.value = false;
  }
}

/** 页面直连按需 sidecar 构建（与 Agent 工具同一后端）。 */
async function buildProject(entry: ProjectEntry) {
  const activeBridge = bridge.value;
  if (!activeBridge || busy.value) return;
  busyAction.value = { kind: 'build', projectId: entry.id };
  show('info', `正在构建 ${entry.id}…`, '正在经 devkit 执行构建，请稍候…');
  try {
    const result = await devkitCommand(activeBridge, 'build', [entry.id]);
    if (disposed) return;
    if (result.ok) {
      const duration = formatDuration(result.duration_ms);
      const summaryParts = [
        '产物在项目 release/ 目录，可直接安装。',
        duration ? `耗时 ${duration}` : null,
        typeof result.files === 'number' ? `共 ${result.files} 个文件` : null,
      ].filter(Boolean);
      const summary = summaryParts.join(' · ');
      show('success', `${entry.id} 构建完成`, summary);
      notifyHost('success', `${entry.id} 构建完成`, duration ? `耗时 ${duration}` : undefined);
      await recordHistory(`构建 ${entry.id}`);
    } else {
      show('error', `${entry.id} 构建失败`, formatBuildFailure(result));
      notifyHost('error', `${entry.id} 构建失败`, result.error ?? '未知错误');
    }
    await refreshProjects();
  } catch (error) {
    if (disposed) return;
    const detail = error instanceof Error ? error.message : String(error);
    show('error', `${entry.id} 构建失败`, detail);
    notifyHost('error', `${entry.id} 构建失败`, detail);
  } finally {
    if (!disposed) busyAction.value = null;
  }
}

/** 读取指定开发项目的最新构建/运行日志尾部（sidecar.devkit.logs）。 */
async function viewProjectLogs(entry: ProjectEntry) {
  const activeBridge = bridge.value;
  if (!activeBridge || busy.value) return;
  busyAction.value = { kind: 'logs', projectId: entry.id };
  try {
    const result = await devkitCommand(activeBridge, 'logs', [`dev:${entry.id}`]);
    if (disposed) return;
    if (result.ok) {
      const lines = Array.isArray(result.lines) ? result.lines : [];
      const header = result.path ? `日志文件：${result.path}` : '';
      const body = [header, lines.length > 0 ? lines.join('\n') : '（日志为空）']
        .filter(Boolean)
        .join('\n\n');
      show('info', `${entry.id} 构建日志`, body);
    } else {
      show('info', `${entry.id} 暂无日志`, result.error ?? '暂无日志');
    }
  } catch (error) {
    if (disposed) return;
    show('error', `${entry.id} 日志读取失败`, error instanceof Error ? error.message : String(error));
  } finally {
    if (!disposed) busyAction.value = null;
  }
}

async function installProject(entry: ProjectEntry) {
  const activeBridge = bridge.value;
  if (!activeBridge || busy.value) return;
  busyAction.value = { kind: 'install', projectId: entry.id };
  try {
    const result = await pluginDev.install(activeBridge, entry.id);
    if (disposed) return;
    const detail = `状态：${result.state}${result.enabled ? '（已启用）' : ''}。含 extension.tab 贡献时可在拓展区打开。`;
    show('success', `${result.plugin_id} v${result.version} 已安装`, detail);
    notifyHost('success', `${result.plugin_id} v${result.version} 已安装`, result.enabled ? '已启用' : undefined);
    await recordHistory(`安装 ${result.plugin_id} v${result.version}`);
    await refreshProjects();
  } catch (error) {
    if (disposed) return;
    const detail = error instanceof Error ? error.message : String(error);
    show('error', `${entry.id} 安装失败`, detail);
    notifyHost('error', `${entry.id} 安装失败`, detail);
  } finally {
    if (!disposed) busyAction.value = null;
  }
}

function versionLabel(entry: ProjectEntry): string {
  const parts = [
    entry.source_version ? `源码 ${entry.source_version}` : null,
    entry.release_version ? `构建 ${entry.release_version}` : '未构建',
    entry.installed_version ? `已安装 ${entry.installed_version}` : '未安装',
  ].filter(Boolean);
  return parts.join(' · ');
}

onMounted(async () => {
  try {
    const activeBridge = (await createTiangongBridge()) as StarsHostBridge;
    if (disposed) return;
    bridge.value = activeBridge;
    connected.value = '已连接';

    // 先同步宿主上下文（首次注册可能同步回投最新可见性与会话 ID），
    // 确保随后的 tool.requested 重放拿到准确的会话归属，且不重复触发首屏拉取。
    const subscribeContext = props.subscribeHostContext ?? getShadowHostRuntime()?.onContextChange;
    contextChangeStop = subscribeContext?.(applyHostContext) ?? null;

    const provider = createToolProvider(activeBridge);
    closedStop = provider.onClosed((closed: ToolClosed) => {
      invocationGuard.markClosed(closed.invocation_id);
      if (!disposed) removeActiveToolTask(closed.invocation_id);
    });
    providerStop = provider.onRequested(async (invocation: ToolInvocation) => {
      if (disposed || !shouldHandleInvocation(hostContext.value, invocation.session_id)) return;
      const invocationId = invocation.invocation_id;
      if (!invocationGuard.tryClaim(invocationId)) return;

      const args = (invocation.arguments && typeof invocation.arguments === 'object'
        && !Array.isArray(invocation.arguments))
        ? (invocation.arguments as Record<string, unknown>)
        : {};
      const action = String(args.action ?? '');
      const targetId = String(args.id ?? '');
      activeToolTasks.value = [
        { invocationId, action, targetId },
        ...activeToolTasks.value.filter((item) => item.invocationId !== invocationId),
      ];

      try {
        const result = await handleAgentTool(activeBridge, invocation.name, args);
        if (!disposed && !invocationGuard.isClosed(invocationId)) {
          try {
            await provider.resolve({
              invocation_id: invocationId,
              status: 'answered',
              result,
            });
            invocationGuard.markSettled(invocationId);
          } catch (error) {
            invocationGuard.markSettled(invocationId);
            if (!isAlreadyClosedError(error)) {
              console.warn('tool.resolve 失败', error);
            }
          }
        }
        if (!disposed && REFRESH_TRIGGER_ACTIONS.has(action)) {
          void refreshProjects();
        }
      } finally {
        if (!disposed) removeActiveToolTask(invocationId);
      }
    });

    // 插件集变更（Agent 在对话里完成 install 或用户启停插件）经桥接订阅实时
    // 刷新项目列表；视图处于隐藏态时标记待刷新，切回前台时立即补拉。
    pluginsChangedStop = activeBridge.on('plugins.changed', () => {
      void refreshProjects();
    });

    contextReady = true;
    if (hostContext.value.visible) {
      await refreshProjects();
    } else {
      refreshPending = true;
    }
  } catch (error) {
    if (disposed) return;
    connected.value = `桥接连接失败：${error instanceof Error ? error.message : String(error)}`;
  }
});

onBeforeUnmount(() => {
  disposed = true;
  providerStop?.();
  providerStop = null;
  closedStop?.();
  closedStop = null;
  pluginsChangedStop?.();
  pluginsChangedStop = null;
  contextChangeStop?.();
  contextChangeStop = null;
  invocationGuard.releaseOwned();
  activeToolTasks.value = [];
});

// 安装历史落插件私有存储（storage.private 权限的实际消费），供追溯。
async function recordHistory(text: string) {
  const activeBridge = bridge.value;
  if (!activeBridge || disposed) return;
  try {
    const raw = await pluginStorage.get(activeBridge, 'install_history');
    if (disposed) return;
    const history = raw ? (JSON.parse(raw) as string[]) : [];
    history.unshift(`${new Date().toISOString().slice(0, 19).replace('T', ' ')} ${text}`);
    await pluginStorage.set(activeBridge, 'install_history', JSON.stringify(history.slice(0, 50)));
  } catch {
    // 历史记录是尽力而为的辅助信息，失败不影响主流程。
  }
}
</script>

<template>
  <div class="app">
    <header class="head">
      <h2>插件创作</h2>
      <span class="status" :data-ok="connected === '已连接'">{{ connected }}</span>
      <span v-if="activeToolSummary" class="activity">{{ activeToolSummary }}</span>
    </header>

    <section class="card">
      <h3>新建插件项目</h3>
      <div class="templates">
        <button
          v-for="item in TEMPLATES"
          :key="item.id"
          class="template"
          :class="{ active: selectedTemplate === item.id }"
          type="button"
          @click="selectedTemplate = item.id"
        >
          <strong>{{ item.title }}</strong>
          <span>{{ item.description }}</span>
          <code>{{ item.id }}</code>
        </button>
      </div>
      <div class="row">
        <input v-model="newName" placeholder="插件名称（如：番茄钟）" @keyup.enter="startCreation" />
        <button class="primary" type="button" :disabled="sending" @click="startCreation">
          {{ sending ? '发送中…' : '开始创建' }}
        </button>
      </div>
      <p class="hint">
        点击「开始创建」后，需求会直接交给当前会话的 Agent：它依名称拟定插件
        ID、经 devkit 生成骨架并继续开发；构建、试运行同样在对话中完成，
        本页面负责看板与安装。
      </p>
    </section>

    <section class="card">
      <h3>项目列表</h3>
      <p v-if="projects.length === 0" class="hint">暂无项目。用上方命令让 Agent 创建，或让 Agent 直接执行 devkit init。</p>
      <ul v-else class="projects">
        <li v-for="entry in projects" :key="entry.id">
          <div class="meta">
            <strong>{{ entry.name }}</strong>
            <code>{{ entry.id }}</code>
            <span class="badge">{{ entry.template }}</span>
            <span class="versions">{{ versionLabel(entry) }}</span>
          </div>
          <div class="actions">
            <button
              type="button"
              class="ghost"
              :disabled="busy"
              @click="viewProjectLogs(entry)"
            >
              {{ isActionBusy('logs', entry.id) ? '读取中…' : '日志' }}
            </button>
            <button
              type="button"
              class="ghost"
              :disabled="busy"
              @click="buildProject(entry)"
            >
              {{ isActionBusy('build', entry.id) ? '构建中…' : '构建' }}
            </button>
            <button
              type="button"
              :disabled="busy"
              @click="installProject(entry)"
            >
              {{ isActionBusy('install', entry.id) ? '安装中…' : '安装' }}
            </button>
          </div>
        </li>
      </ul>
    </section>

    <section v-if="output" class="card" :class="`out-${output.kind}`">
      <h3>{{ output.title }}</h3>
      <pre>{{ output.body }}</pre>
    </section>
  </div>
</template>

<style scoped>
* { box-sizing: border-box; }
.app {
  height: 100%;
  padding: 14px;
  font-family: inherit;
  font-size: 13px;
  background: hsl(var(--background, 0 0% 100%));
  color: hsl(var(--foreground, 222.2 47.4% 11.2%));
  overflow: auto;
}
.head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-bottom: 12px; }
.head h2 { margin: 0; font-size: 15px; }
.status { font-size: 11px; color: hsl(var(--muted-foreground, 215.4 16.3% 46.9%)); }
.status[data-ok='true'] { color: hsl(var(--green, 142.1 76.2% 36.3%)); }
.activity {
  font-size: 11px;
  padding: 1px 8px;
  border-radius: 999px;
  border: 1px solid hsl(var(--border, 214.3 31.8% 91.4%));
  color: hsl(var(--muted-foreground, 215.4 16.3% 46.9%));
}
.card {
  border: 1px solid hsl(var(--border, 214.3 31.8% 91.4%));
  border-radius: var(--radius, 0.5rem);
  padding: 12px;
  margin-bottom: 12px;
}
.card h3 { margin: 0 0 10px; font-size: 13px; }
.templates { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 8px; margin-bottom: 10px; }
.template {
  display: flex; flex-direction: column; gap: 4px; align-items: flex-start;
  padding: 10px; text-align: left; cursor: pointer;
  border: 1px solid hsl(var(--border, 214.3 31.8% 91.4%));
  border-radius: var(--radius, 0.5rem);
  background: transparent; color: inherit;
}
.template.active {
  border-color: hsl(var(--primary, 222.2 47.4% 11.2%));
  box-shadow: 0 0 0 1px hsl(var(--primary, 222.2 47.4% 11.2%));
}
.template span { color: hsl(var(--muted-foreground, 215.4 16.3% 46.9%)); font-size: 11px; }
.template code { font-size: 10px; opacity: 0.7; }
.row { display: flex; gap: 8px; }
.row input {
  flex: 1; padding: 6px 8px;
  border: 1px solid hsl(var(--border, 214.3 31.8% 91.4%));
  border-radius: var(--radius, 0.5rem);
  background: transparent; color: inherit;
}
button {
  padding: 6px 12px; border: none; border-radius: var(--radius, 0.5rem);
  background: hsl(var(--secondary, 210 40% 96.1%));
  color: hsl(var(--secondary-foreground, 222.2 47.4% 11.2%));
  cursor: pointer; font-size: 12px;
}
button:disabled { opacity: 0.5; cursor: not-allowed; }
button.primary {
  background: hsl(var(--primary, 222.2 47.4% 11.2%));
  color: hsl(var(--primary-foreground, 210 40% 98%));
}
button.ghost { background: transparent; color: hsl(var(--muted-foreground, 215.4 16.3% 46.9%)); }
.hint { margin: 8px 0 0; font-size: 11px; color: hsl(var(--muted-foreground, 215.4 16.3% 46.9%)); }
.projects { list-style: none; padding: 0; margin: 0; }
.projects li {
  display: flex; justify-content: space-between; gap: 10px; align-items: center;
  padding: 8px; margin-bottom: 6px;
  border: 1px solid hsl(var(--border, 214.3 31.8% 91.4%));
  border-radius: var(--radius, 0.5rem);
}
.meta { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.meta .badge {
  padding: 1px 6px; font-size: 10px; border-radius: 999px;
  border: 1px solid hsl(var(--border, 214.3 31.8% 91.4%));
  color: hsl(var(--muted-foreground, 215.4 16.3% 46.9%));
}
.meta .versions { font-size: 11px; color: hsl(var(--muted-foreground, 215.4 16.3% 46.9%)); }
.actions { display: flex; gap: 6px; flex-shrink: 0; }
pre {
  margin: 0; padding: 10px; max-height: 300px; overflow: auto;
  border-radius: var(--radius, 0.5rem);
  background: hsl(var(--muted, 210 40% 96.1%));
  font-size: 11px; white-space: pre-wrap; word-break: break-all;
}
.out-error h3 { color: hsl(var(--red, 0 84.2% 60.2%)); }
.out-success h3 { color: hsl(var(--green, 142.1 76.2% 36.3%)); }
</style>
