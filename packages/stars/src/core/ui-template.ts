import type { StarsEngine } from './engine';
import { boundary, owns } from '../host/scope';
import { internal, protectedUI } from './ui-events';

// Do not clone/import host nodes: properties, custom elements and resource attributes
// must never become live, even transiently. Text and control state belong to the plugin.
const tags = new Set('article section header footer main aside nav div span p b i em strong small h1 h2 h3 h4 ul ol li label fieldset legend input textarea button br hr form'.split(' '));
const styles = [
  'display', 'box-sizing', 'flex-direction', 'flex-wrap', 'flex-grow', 'flex-shrink',
  'align-items', 'align-self', 'justify-content', 'row-gap', 'column-gap',
  'padding', 'margin', 'border', 'border-radius', 'background-color', 'color',
  'font-size', 'font-weight', 'font-style', 'font-family', 'line-height', 'letter-spacing',
  'text-align', 'white-space', 'cursor', 'resize', 'min-height', 'box-shadow',
];
const idRefs = ['for', 'aria-labelledby', 'aria-describedby', 'aria-controls'];
const fields = new Set(['text', 'value', 'checked', 'placeholder', 'disabled', 'label']);
type State = Record<string, string | boolean>;

function build(source: HTMLElement, engine: StarsEngine) {
  const ids = new Set<string>();
  const references: Array<[HTMLElement, string, string]> = [];
  let count = 0;
  function copy(el: Element, depth: number): HTMLElement {
    if (++count > 400 || depth > 32) throw Error('模板过大，请缩小引用范围');
    if (!owns(engine, el) || el.matches(boundary) || protectedUI(engine, el)) throw Error('受保护的模板区域');
    const textbox = el.matches('[contenteditable][role=textbox]');
    const tag = el.localName;
    if (!(el instanceof HTMLElement) || !tags.has(tag) || el.shadowRoot || el.hasAttribute('is')
      || (!textbox && el.hasAttribute('contenteditable')) || el.matches('[role=combobox],[role=listbox],[role=tree],[role=grid]')) {
      throw Error(`模板不支持 ${tag} 或复合控件，请缩小引用范围或显式投射原件`);
    }
    const node = document.createElement(textbox ? 'textarea' : tag === 'form' ? 'div' : tag);
    if (el.id) {
      if (ids.has(el.id)) throw Error('模板内 ID 重复');
      ids.add(el.id);
      node.id = el.id; // Each template has its own shadow tree and ID namespace.
    }
    node.className = el.className;
    for (const attr of idRefs) {
      const value = el.getAttribute(attr);
      if (value) references.push([node, attr, value]);
    }
    if (node instanceof HTMLButtonElement) node.type = 'button';
    if (node instanceof HTMLInputElement && el instanceof HTMLInputElement) {
      if (!['text', 'search', 'checkbox'].includes(el.type)) throw Error('模板仅支持普通文本、搜索和复选框输入');
      node.type = el.type;
      node.autocomplete = 'off';
    }
    if (node instanceof HTMLTextAreaElement) {
      if (el instanceof HTMLTextAreaElement) node.rows = Math.min(el.rows, 20);
      node.autocomplete = 'off';
    }
    const computed = getComputedStyle(el);
    for (const prop of styles) {
      const value = computed.getPropertyValue(prop);
      if (value && !/url\s*\(|var\s*\(|\\/i.test(value)) node.style.setProperty(prop, value);
    }
    if (node instanceof HTMLTextAreaElement) node.style.width = '100%';
    // A rich editor is a leaf: its children can contain private text and mention chips.
    if (textbox) return node;
    for (const child of el.children) {
      if (child.matches(internal) || child.matches('script,style,template,link,meta,[hidden]')) continue;
      node.append(copy(child, depth + 1));
    }
    return node;
  }
  const result = copy(source, 0);
  for (const [node, attr, value] of references) {
    const local = value.split(/\s+/).filter(id => ids.has(id));
    if (local.length) node.setAttribute(attr, local.join(' '));
  }
  return result;
}

function field(node: HTMLElement, property: string) {
  const input = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement;
  if (!fields.has(property)) throw Error(`不支持的绑定属性：${property}`);
  if (property === 'text' && !input && !node.childElementCount) {
    return { write: (v: string | boolean) => { node.textContent = String(v); } };
  }
  if (property === 'label') return { write: (v: string | boolean) => node.setAttribute('aria-label', String(v)) };
  if (property === 'disabled' && (input || node instanceof HTMLButtonElement)) {
    return { write: (v: string | boolean) => { node.disabled = v === true; } };
  }
  if (property === 'checked' && node instanceof HTMLInputElement && node.type === 'checkbox') {
    return { write: (v: string | boolean) => { node.checked = v === true; }, read: () => node.checked };
  }
  if (input && node.type !== 'checkbox') {
    if (property === 'placeholder') return { write: (v: string | boolean) => { node.placeholder = String(v); } };
    if (property === 'value') return {
      write: (v: string | boolean) => { if (node.value !== String(v)) node.value = String(v); }, read: () => node.value,
    };
  }
  throw Error(`模板控件不支持 ${property} 绑定`);
}

/** Slot-local snapshot. No component registry, provider, host form or framework callbacks. */
export function templateSlot(slot: HTMLSlotElement, engine: StarsEngine, declarations: Element[]) {
  const shell = document.createElement('div');
  const tree = shell.attachShadow({ mode: 'open' });
  const fallback = [...slot.childNodes];
  const state: State = Object.create(null);
  const controls = new Map<string, ReturnType<typeof field>>();
  const listeners = new AbortController();
  const save = () => {
    for (const [key, control] of controls) if (control.read) state[key] = control.read();
  };
  for (const type of ['input', 'change', 'click', 'keydown', 'keyup', 'submit']) {
    tree.addEventListener(type, event => {
      if (type === 'input' || type === 'change') save();
      if (type === 'submit') event.preventDefault();
      event.stopPropagation();
    }, { signal: listeners.signal });
  }
  function reset() {
    save();
    controls.clear();
    tree.replaceChildren();
    slot.replaceChildren(...fallback);
    delete slot.dataset.resolved;
    delete slot.dataset.templateError;
  }
  return {
    tree,
    read() { save(); return { ...state }; },
    update(value: unknown) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('模板状态必须是对象');
      for (const [key, v] of Object.entries(value)) {
        if (typeof v !== 'string' && typeof v !== 'boolean') throw Error('模板字段仅支持字符串或布尔值');
        state[key] = v;
        controls.get(key)?.write(v);
      }
    },
    attach(source: HTMLElement) {
      try {
        const copy = build(source, engine);
        tree.append(copy);
        for (const tag of declarations) {
          const css = tag.getAttribute('target')!.slice(slot.name.length + 1);
          const nodes = tree.querySelectorAll(css);
          const key = tag.getAttribute('field');
          if (!key || controls.has(key) || nodes.length !== 1 || !(nodes[0] instanceof HTMLElement)) {
            throw Error('模板绑定必须有独立字段名并命中唯一元素');
          }
          const control = field(nodes[0], tag.getAttribute('property') ?? 'value');
          controls.set(key, control);
          if (Object.prototype.hasOwnProperty.call(state, key)) control.write(state[key]);
        }
        slot.replaceChildren(shell);
        slot.dataset.resolved = 'true';
        return copy;
      } catch (error) {
        controls.clear();
        tree.replaceChildren();
        const message = error instanceof Error ? error.message : '模板提取失败';
        slot.dataset.templateError = message;
        slot.textContent = message;
        return null;
      }
    },
    reset,
    dispose() { listeners.abort(); reset(); },
  };
}
