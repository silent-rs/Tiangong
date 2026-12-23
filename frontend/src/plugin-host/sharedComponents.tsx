import { createRef } from 'react';
import { createRoot } from 'react-dom/client';
import { mountReactView } from 'stars-ui/adapters/react';
import type { MentionEditorHandle } from '@/components/MentionEditor';
import { Composer, ComposerStats, MODEL_DEFAULT_VALUE } from '@/components/ComposerParts';

interface ComposerState {
  text: string;
  busy: boolean;
  disabled: boolean;
  status?: string;
  models: { key: string; label: string; provider: string }[];
  model: string;
  modelLocked?: boolean;
  effort: string;
  usage?: { tps?: number; total?: number };
}
interface ComposerProvider {
  change(text: string): void;
  send(text: string): void;
  cancel(): void;
  model(name: string): void;
  effort(value: string): void;
  attach?: () => void;
  attachTitle?: string;
  escape?: () => void;
}

/** 仅把插件协议转换为普通 Composer 的受控属性，不读取会话 Store。 */
export function mountComposer(node: HTMLElement, provider: unknown) {
  if (!provider || typeof provider !== 'object') throw Error('Unsupported component');
  const actions = provider as ComposerProvider;
  for (const key of ['change', 'send', 'cancel', 'model', 'effort'] as const) {
    if (typeof actions[key] !== 'function') throw Error(`Missing composer callback: ${key}`);
  }
  const editor = createRef<MentionEditorHandle>();
  const view = mountReactView(node, createRoot);
  return {
    dispose: view.dispose,
    update(value: unknown) {
      const state = value as ComposerState;
      if (!state || typeof state.text !== 'string' || !Array.isArray(state.models)
        || typeof state.model !== 'string' || typeof state.effort !== 'string'
        || typeof state.busy !== 'boolean' || typeof state.disabled !== 'boolean'
        || (state.status != null && typeof state.status !== 'string')
        || (state.usage?.total != null && !Number.isFinite(state.usage.total))
        || (state.usage?.tps != null && !Number.isFinite(state.usage.tps))) throw Error('Invalid composer state');
      const keys = new Set<string>();
      const modelOptions = state.models.map(item => {
        if (!item || typeof item.key !== 'string' || !item.key || keys.has(item.key)
          || typeof item.label !== 'string' || typeof item.provider !== 'string') throw Error('Invalid composer model');
        keys.add(item.key);
        return { key: `model:${item.key}`, label: item.label, provider: item.provider || '模型' };
      });
      const locked = state.busy || state.disabled;
      view.update(<Composer editorRef={editor}
        toolbar={{
          busy: state.busy, status: state.status, modelOptions, sessionModelRef: state.model ? `model:${state.model}` : null,
          modelSelectorDisabled: locked || !!state.modelLocked, modelSelectorTitle: '选择模型', defaultModelLabel: '默认',
          onModelChange: key => actions.model(key === MODEL_DEFAULT_VALUE ? '' : key.slice(6)),
          reasoningEffort: state.effort, effortDisabled: locked, setReasoningEffort: actions.effort,
        }}
        editor={{ autoFocus: true, value: state.text, onChange: actions.change, placeholder: '输入消息...',
          onKeyDown: event => { if (event.key === 'Escape') actions.escape?.(); } }}
        actions={{ isIdle: !state.busy, disabled: state.disabled, allowGuide: false, canSend: !locked && !!state.text.trim(),
          handleCancel: actions.cancel, handleAttachFiles: actions.attach, attachTitle: actions.attachTitle,
          handleSend() {
            const text = editor.current?.getText();
            if (locked || !text?.trim()) return;
            editor.current?.focus();
            actions.send(text);
          },
        }}
        footer={<div className="ml-auto flex flex-wrap items-center justify-end gap-2">
          <ComposerStats displayTps={state.usage?.tps} totalTokens={state.usage?.total} />
          <span>Enter 发送 · Shift+Enter 换行</span>
        </div>} />);
    },
  };
}
