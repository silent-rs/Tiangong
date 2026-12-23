import { selectCurrentInputCache, selectCurrentInputCacheKey, useStore } from '@/store/useStore';

export const composerSelector = 'main [data-chat-composer] [role="textbox"][contenteditable]';

/** 受控编辑器写入当前会话草稿，不能重写 contenteditable 内部的提及节点。 */
export function insertTextIntoComposer(text: string, root?: ParentNode): boolean {
  if (typeof document === 'undefined' || !text) return false;
  const editors = [...(root ?? document).querySelectorAll<HTMLElement>(composerSelector)].filter(
    el => !el.closest('[data-stars-internal], star-mount-proxy, [data-star-shadow-host], [data-stars-slot-host], [data-plugin-shadow-host], [data-star-mount][data-star-owner]'),
  );
  const editor = editors[0];
  if (editors.length !== 1 || editor.matches('[contenteditable=false]') || editor.closest(
    '[inert], [hidden], [aria-hidden="true"], [aria-disabled="true"], [data-star-replaced], [data-star-protected], [role="dialog"], [role="alertdialog"]',
  )) return false;
  const state = useStore.getState();
  const key = selectCurrentInputCacheKey(state);
  if (!key) return false;
  const draft = selectCurrentInputCache(state);
  if (draft.is_sending) return false;
  state.setInputCacheText(key, draft.text ? `${draft.text}\n${text}` : text);
  editor.focus();
  return true;
}
