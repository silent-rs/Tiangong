import { useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { AudioLines, PhoneOff } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { MentionEditorHandle } from '@/components/MentionEditor';
import { ComposerStats, ComposerActions, ComposerEditor, ComposerFrame, ComposerToolbar, MODEL_DEFAULT_VALUE } from '@/components/ComposerParts';

// A controlled view. Neither the session store nor a host command/transport is available here.
interface ComposerState {
  text: string;
  busy: boolean;
  disabled: boolean;
  status?: string;
  models: (string | { key: string; label: string; provider: string })[];
  model: string;
  modelLocked?: boolean;
  effort: string;
  action?: { icon: 'audio' | 'hangup'; title: string };
  usage?: { tps?: number; total?: number };
}
interface ComposerProvider {
  change(text: string): void;
  send(text: string): void;
  cancel(): void;
  model(name: string): void;
  effort(value: string): void;
  addModel?: () => void;
  attach?: () => void;
  attachTitle?: string;
  action?: () => void;
  escape?: () => void;
}

function BoundComposer({ state, provider }: { state: ComposerState; provider: ComposerProvider }) {
  const editor = useRef<MentionEditorHandle>(null);
  const composing = useRef(false);
  const send = () => {
    const text = editor.current?.getText() ?? '';
    if (state.disabled || state.busy || !text.trim()) return;
    editor.current?.focus();
    provider.send(text);
  };
  // The plugin may use any string as an alias, including the host's default sentinel.
  const options = state.models.map(item => typeof item === 'string'
    ? { key: `model:${item}`, label: item, provider: '模型' }
    : { key: `model:${item.key}`, label: item.label, provider: item.provider || '模型' });
  return (
    <ComposerFrame>
      <ComposerToolbar busy={state.busy} status={state.status}
        sessionModelRef={state.model ? `model:${state.model}` : null}
        modelOptions={options}
        modelSelectorDisabled={state.disabled || state.busy || !!state.modelLocked}
        modelSelectorTitle="选择模型" defaultModelLabel="默认"
        onModelChange={key => key === MODEL_DEFAULT_VALUE && provider.addModel
          ? provider.addModel() : provider.model(key === MODEL_DEFAULT_VALUE ? '' : key.slice(6))}
        onAdd={provider.addModel} reasoningEffort={state.effort}
        effortDisabled={state.disabled || state.busy} setReasoningEffort={provider.effort} />
      <div className="relative">
        <ComposerEditor ref={editor} autoFocus value={state.text} onChange={provider.change}
          placeholder="输入消息..." disabled={state.disabled}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { setTimeout(() => { composing.current = false; }, 0); }}
          onKeyDown={event => {
            if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); send(); }
            if (event.key === 'Escape') provider.escape?.();
          }} />
        <ComposerActions isIdle={!state.busy} disabled={state.disabled} allowGuide={false}
          canSend={!state.disabled && !!state.text.trim()} handleSend={send} handleCancel={provider.cancel}
          handleAttachFiles={provider.attach} attachTitle={provider.attachTitle}>
          {state.action && provider.action && (
            <Button type="button" size="icon" variant="ghost" className="h-8 w-8 rounded-md text-muted-foreground hover:text-foreground"
              title={state.action.title} aria-label={state.action.title} disabled={state.disabled} onClick={() => provider.action?.()}>
              {state.action.icon === 'hangup' ? <PhoneOff className="h-4 w-4 text-destructive" /> : <AudioLines className="h-4 w-4" />}
            </Button>
          )}
        </ComposerActions>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center justify-end gap-2 text-xs text-muted-foreground">
        <span className="ml-auto" /><ComposerStats displayTps={state.usage?.tps} totalTokens={state.usage?.total} /><span className="shrink-0">Enter 发送 · Shift+Enter 换行</span>
      </div>
    </ComposerFrame>
  );
}

export function mountSharedComponent(name: string, node: HTMLElement, provider: unknown) {
  if (name !== 'chat.composer' || !provider || typeof provider !== 'object') throw Error('Unsupported component');
  const actions = provider as ComposerProvider;
  for (const key of ['change', 'send', 'cancel', 'model', 'effort'] as const) {
    if (typeof actions[key] !== 'function') throw Error(`Missing composer callback: ${key}`);
  }
  const root = createRoot(node);
  return {
    update(value: unknown) {
      const state = value as ComposerState;
      if (!state || typeof state.text !== 'string' || !Array.isArray(state.models)
        || !state.models.every(item => typeof item === 'string'
          || (item && typeof item === 'object' && typeof item.key === 'string' && item.key.length > 0
            && typeof item.label === 'string' && typeof item.provider === 'string'))
        || new Set(state.models.map(item => typeof item === 'string' ? item : item.key)).size !== state.models.length
        || typeof state.model !== 'string' || typeof state.effort !== 'string'
        || typeof state.busy !== 'boolean' || typeof state.disabled !== 'boolean'
        || (state.status != null && typeof state.status !== 'string')
        || (state.usage?.total != null && !Number.isFinite(state.usage.total))
        || (state.usage?.tps != null && !Number.isFinite(state.usage.tps))
        || (state.action && typeof state.action.title !== 'string')) throw Error('Invalid composer state');
      root.render(<BoundComposer state={state} provider={actions} />);
    },
    dispose() { root.unmount(); },
  };
}
