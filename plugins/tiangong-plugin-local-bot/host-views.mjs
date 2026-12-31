// MessageInput 的选择器和 TokenStatsBlock 尚未单独导出。构建时只读取视图，
// 不加载 MessageInput 的普通会话副作用，不修改宿主文件。找不到唯一视图就停止构建。
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(resolve('package.json'));
const ts = require('typescript');

function composer() {
  const file = 'src/components/MessageInput.tsx';
  const ast = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
  const nodes = [];
  function visit(n) { nodes.push(n); ts.forEachChild(n, visit); }
  visit(ast);
  function one(name, match) {
    const found = nodes.filter(match);
    if (found.length !== 1) throw Error(`${file}: 请核对 ${name} 的宿主接口`);
    return found[0];
  }
  const fn = name => one(name, n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  const variable = name => one(name, n => ts.isVariableDeclaration(n) && n.name.getText() === name).parent.parent;
  const toolbar = one('模型选择区', n => ts.isJsxElement(n) && n.children.filter(c =>
    ts.isJsxElement(c) && c.openingElement.tagName.getText() === 'Select').length === 2).parent;
  const stats = fn('TokenStatsBlock');
  const start = variable('compressionProgress');
  if (start.parent !== stats.body) throw Error('请核对速度区的输入');
  const view = toolbar.getText()
    .replace('<SessionInputPluginHost slot="session.input-status" />', 'null')
    .replace('<Select value={reasoningEffort}', '<Select disabled={modelSelectorDisabled || !sessionModelRef} value={reasoningEffort}')
    .replace('<SelectItem value={MODEL_DEFAULT_VALUE}', '<SelectItem disabled value={MODEL_DEFAULT_VALUE}');
  if (view.includes('SessionInputPluginHost') || !view.includes('disabled={modelSelectorDisabled ||')) throw Error('选择区适配失败');
  return `
    import {useId,useMemo} from 'react';
    import {Cpu,Brain,Zap,Clock,Circle} from 'lucide-react';
    import {Select,SelectContent,SelectGroup,SelectItem,SelectLabel,SelectTrigger,SelectValue} from '@/components/ui/select';
    import {formatTps,round1} from '@/utils/tps';
    ${[variable('TOKEN_UNITS'),fn('formatTokenCount'),fn('TokenRing'),variable('MODEL_DEFAULT_VALUE')].map(n=>n.getText()).join('\n')}
    export function Stats({displayTps,totalTokens,compact,displayTokens=0,compressionThreshold=0}) {
      ${stats.body.statements.slice(stats.body.statements.indexOf(start)).map(n=>n.getText()).join('\n')}
    }
    export function Toolbar({sessionModelRef,modelOptions,reasoningEffort,modelSelectorDisabled,modelSelectorTitle,
        handleSessionModelChange,setReasoningEffort,runSummary,currentRunStatus,refreshModelOptions}) {
      const liveDurationLabel=null, compact=true, defaultModelLabel='选择模型';
      ${['modelUnavailable','modelDisplay','modelGroups'].map(n=>variable(n).getText()).join('\n')}
      return (${view});
    }`;
}

export function hostViews() {
  const id = resolve('src/components/bot-composer.virtual.tsx');
  const local = file => fileURLToPath(new URL(file, import.meta.url));
  return {
    name:'local-bot-host-views', enforce:'pre',
    resolveId(source, importer) {
      if (source === 'virtual:composer') return id;
      if (!importer?.includes('/frontend/src/')) return;
      // Vite 已在 resolveId 前展开 @ 别名，绝对路径和别名均须隔离。
      const root = resolve('src').replaceAll('\\', '/') + '/';
      if (source.startsWith(root)) source = '@/'+source.slice(root.length);
      if (['@/utils/attachments','@/api/tauri'].includes(source)) return local('isolated.ts');
      // 私有消息只有正文。不能调用普通会话的消息插件、工作区、工具、搜索和 IPC。
      if (['@/store/useStore','@/store/useSearchStore','@/hooks/useLiveTps','../MessagePluginHost','../MessageRenderHost','./ToolGroup'].includes(source)) return local('isolated.ts');
      if (source === 'md-editor-rt' && importer.includes('/components/')) return local('preview.tsx');
    },
    load(path) { if (path === id) return composer(); },
  };
}
