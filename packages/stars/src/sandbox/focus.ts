const TABBABLE_SELECTOR = [
  'a[href]',
  'button:not(:disabled)',
  'input:not(:disabled):not([type="hidden"])',
  'select:not(:disabled)',
  'textarea:not(:disabled)',
  '[contenteditable]:not([contenteditable="false"])',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const PROGRAMMATIC_FALLBACK_SELECTOR = '[tabindex="-1"]';

interface FocusableAnchorLike extends HTMLElement {
  focusContent: (options?: FocusOptions) => boolean;
}

function isHiddenOrInert(el: HTMLElement, stopAt: Node): boolean {
  let cur: Node | null = el;
  while (cur && cur !== stopAt) {
    if (cur instanceof HTMLElement) {
      if (
        cur.hidden ||
        cur.hasAttribute('inert') ||
        cur.getAttribute('aria-hidden') === 'true'
      ) {
        return true;
      }
      if (typeof window !== 'undefined' && typeof window.getComputedStyle === 'function') {
        const style = window.getComputedStyle(cur);
        if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse') {
          return true;
        }
      }
    }
    cur = cur.parentNode;
  }
  return false;
}

function isDisabled(el: HTMLElement): boolean {
  return 'disabled' in el && Boolean((el as HTMLButtonElement).disabled);
}

function tryFocusElement(
  root: ShadowRoot | HTMLElement,
  el: HTMLElement,
  options?: FocusOptions,
): boolean {
  if (!el.isConnected || isDisabled(el) || isHiddenOrInert(el, root)) return false;
  if (typeof (el as Partial<FocusableAnchorLike>).focusContent === 'function') {
    if ((el as FocusableAnchorLike).focusContent(options)) return true;
  }
  el.focus(options);
  const treeRoot = el.getRootNode();
  if (typeof ShadowRoot !== 'undefined' && treeRoot instanceof ShadowRoot) {
    const active = treeRoot.activeElement;
    if (!active) return false;
    return root instanceof ShadowRoot ? true : root.contains(active);
  }
  return root.contains(document.activeElement);
}

/**
 * 将焦点显式移入 ShadowRoot 或元素容器内的首个可用可聚焦控件：
 * 1. 优先响应带 `[autofocus]` 且未禁用、可见的控件；
 * 2. 其次按文档顺序查找可参与 Tab 导航的交互控件（含嵌套 `<star-anchor>`）；
 * 3. 最后兜底 `[tabindex="-1"]` 程序聚焦节点。
 *
 * 相比全局开启 `delegatesFocus: true`，显式聚焦不会在用户点击卡片空白区时误抢焦点，
 * 且在 Shadow / 嵌套 Shadow / Iframe 与 jsdom 下行为完全一致。
 */
export function focusFirstInRoot(
  root: ShadowRoot | HTMLElement,
  options?: FocusOptions,
): boolean {
  const autofocusCandidates = root.querySelectorAll<HTMLElement>('[autofocus]');
  for (const el of autofocusCandidates) {
    if (tryFocusElement(root, el, options)) return true;
  }

  const tabbableCandidates = root.querySelectorAll<HTMLElement>(
    `${TABBABLE_SELECTOR}, star-anchor`,
  );
  for (const el of tabbableCandidates) {
    if (el.tagName.toLowerCase() === 'star-anchor') {
      if (
        !isHiddenOrInert(el, root) &&
        typeof (el as Partial<FocusableAnchorLike>).focusContent === 'function' &&
        (el as FocusableAnchorLike).focusContent(options)
      ) {
        return true;
      }
      continue;
    }
    if (tryFocusElement(root, el, options)) return true;
  }

  const fallbackCandidates = root.querySelectorAll<HTMLElement>(PROGRAMMATIC_FALLBACK_SELECTOR);
  for (const el of fallbackCandidates) {
    if (tryFocusElement(root, el, options)) return true;
  }

  return false;
}
