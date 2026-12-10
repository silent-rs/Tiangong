/**
 * 规则级受控 CSS 安全校验器：
 * 1. 禁止 @import / @charset / @namespace / @font-face / @layer 等外部加载或全局层叠指令；
 * 2. 禁止外链 url(http://...) / url(https://...) / url(//...) / url(javascript:...) / expression()；
 * 3. 所有普通样式规则的选择器列表中，每一段选择器必须以 `[<attr>="<anchor>"]` 锚点复合选择器开头，
 *    且紧跟在锚点复合选择器后的首个组合符只允许是结束、后代空白或子代 `>`，严禁 `+` / `~` 兄弟逃逸；
 * 4. 递归校验 @media / @supports / @container 内部规则；
 * 5. @keyframes 名称必须带 `star-<owner>-`（或 `star-`）命名空间前缀，防止覆盖宿主或其他插件同名动画。
 */

export interface CssValidationResult {
  ok: boolean;
  reason?: string;
}

export interface CssValidationOptions {
  anchorAttribute?: string;
  /** 归属者 ID：提供时强制 `@keyframes` 名称以 `star-<sanitizedOwner>-` 为前缀，杜绝全局动画重名污染。 */
  ownerId?: string;
}

const FORBIDDEN_AT_RULES = new Set(['import', 'charset', 'namespace', 'font-face', 'layer']);
const NESTED_RULE_AT_RULES = new Set(['media', 'supports', 'container']);
const KEYFRAME_AT_RULES = new Set(['keyframes', '-webkit-keyframes']);

/** 把 ownerId 归一化为合法的 CSS 标识符片段。 */
export function sanitizeCssNamespace(ownerId: string): string {
  return ownerId
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'plugin';
}

/** 校验一段原始 CSS 字符串（剥离注释后检查）。 */
export function validateScopedCss(
  css: string,
  anchorId: string,
  anchorAttributeOrOptions: string | CssValidationOptions = 'data-star-anchor',
): CssValidationResult {
  const options: CssValidationOptions =
    typeof anchorAttributeOrOptions === 'string'
      ? { anchorAttribute: anchorAttributeOrOptions }
      : anchorAttributeOrOptions;
  const anchorAttribute = options.anchorAttribute ?? 'data-star-anchor';
  const keyframePrefix = options.ownerId
    ? `star-${sanitizeCssNamespace(options.ownerId)}-`
    : 'star-';

  if (!css || !css.trim()) {
    return { ok: true };
  }
  if (css.length > 200_000) {
    return { ok: false, reason: 'CSS 体积超过 200KB 上限' };
  }

  const stripped = stripComments(css);
  if (stripped === null) {
    return { ok: false, reason: 'CSS 包含未闭合的注释' };
  }

  const danger = findForbiddenValuePattern(stripped);
  if (danger) {
    return { ok: false, reason: danger };
  }

  const prefix = `[${anchorAttribute}="${anchorId}"]`;
  const altPrefix = `[${anchorAttribute}='${anchorId}']`;
  return validateBlockList(stripped, prefix, altPrefix, keyframePrefix);
}

/** 校验单个 CSS 变量值（用于 `cssTokens` 白名单覆盖）。 */
export function validateCssTokenValue(value: string): CssValidationResult {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256) {
    return { ok: false, reason: 'CSS 变量值不能为空且不得超过 256 字符' };
  }
  if (/[;{}<>]/.test(trimmed)) {
    return { ok: false, reason: 'CSS 变量值包含非法定界符' };
  }
  const danger = findForbiddenValuePattern(trimmed);
  if (danger) {
    return { ok: false, reason: danger };
  }
  return { ok: true };
}

/** 剥离块注释（保留字符串字面量内的字符）。 */
function stripComments(input: string): string | null {
  let out = '';
  let i = 0;
  let quote: '"' | "'" | null = null;
  while (i < input.length) {
    const ch = input[i];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < input.length) {
        out += input[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const end = input.indexOf('*/', i + 2);
      if (end < 0) return null;
      out += ' ';
      i = end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return quote ? null : out;
}

/** 拦截外链 url()、javascript:、IE expression() 等高风险声明。 */
function findForbiddenValuePattern(css: string): string | null {
  if (/expression\s*\(/i.test(css)) {
    return 'CSS 禁止使用 expression()';
  }
  if (/-moz-binding\s*:/i.test(css) || /\bbehavior\s*:/i.test(css)) {
    return 'CSS 禁止使用危险行为绑定属性';
  }
  const urlRegex = /url\s*\(\s*([^)]*)\)/gi;
  let match: RegExpExecArray | null;
  while ((match = urlRegex.exec(css)) !== null) {
    const raw = match[1].trim().replace(/^["']|["']$/g, '').trim();
    const lower = raw.toLowerCase();
    const allowed =
      lower.startsWith('data:image/') || (lower.startsWith('#') && !lower.includes('://'));
    if (!allowed) {
      return `CSS 禁止外部或非图片 url(${raw.slice(0, 48)})`;
    }
  }
  return null;
}

/** 词法级扫描顶层规则列表（兼容字符串、括号、嵌套块）。 */
function validateBlockList(
  source: string,
  prefix: string,
  altPrefix: string,
  keyframePrefix: string,
): CssValidationResult {
  let i = 0;
  const len = source.length;
  while (i < len) {
    while (i < len && /\s/.test(source[i])) i += 1;
    if (i >= len) break;

    const headerStart = i;
    let quote: '"' | "'" | null = null;
    let parenDepth = 0;
    let bracketDepth = 0;
    let delimiter: '{' | ';' | null = null;

    while (i < len) {
      const ch = source[i];
      if (quote) {
        if (ch === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i += 1;
        continue;
      }
      if (ch === '(') parenDepth += 1;
      else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
      else if (ch === '[') bracketDepth += 1;
      else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
      else if (parenDepth === 0 && bracketDepth === 0) {
        if (ch === '{' || ch === ';') {
          delimiter = ch;
          break;
        }
        if (ch === '}') {
          return { ok: false, reason: 'CSS 包含多余的闭合花括号' };
        }
      }
      i += 1;
    }

    const header = source.slice(headerStart, i).trim();
    if (!delimiter) {
      if (header.length > 0) {
        return { ok: false, reason: 'CSS 规则未正确闭合' };
      }
      break;
    }

    if (delimiter === ';') {
      if (header.startsWith('@')) {
        const atName = parseAtRuleName(header);
        if (FORBIDDEN_AT_RULES.has(atName)) {
          return { ok: false, reason: `CSS 禁止使用 @${atName}` };
        }
        return { ok: false, reason: `CSS 不允许顶层语句 @${atName}` };
      }
      return { ok: false, reason: 'CSS 不允许裸顶层声明' };
    }

    const bodyStart = i + 1;
    const bodyEnd = findMatchingBrace(source, i);
    if (bodyEnd < 0) {
      return { ok: false, reason: 'CSS 块级花括号未闭合' };
    }
    const body = source.slice(bodyStart, bodyEnd);
    i = bodyEnd + 1;

    if (header.startsWith('@')) {
      const atName = parseAtRuleName(header);
      if (FORBIDDEN_AT_RULES.has(atName)) {
        return { ok: false, reason: `CSS 禁止使用 @${atName}` };
      }
      if (NESTED_RULE_AT_RULES.has(atName)) {
        const inner = validateBlockList(body, prefix, altPrefix, keyframePrefix);
        if (!inner.ok) return inner;
        continue;
      }
      if (KEYFRAME_AT_RULES.has(atName)) {
        const kfName = parseKeyframeName(header);
        if (!kfName || !kfName.startsWith(keyframePrefix)) {
          return {
            ok: false,
            reason: `@keyframes 动画名 "${kfName || '(空)'}" 必须以 ${keyframePrefix} 为前缀以隔离全局命名空间`,
          };
        }
        continue;
      }
      return { ok: false, reason: `CSS 不支持的 at-rule: @${atName}` };
    }

    // 校验普通规则的每一段选择器
    const selectors = splitTopLevelCommas(header);
    if (selectors.length === 0) {
      return { ok: false, reason: 'CSS 选择器为空' };
    }
    for (const selector of selectors) {
      const selCheck = validateAnchorScopedSelector(selector, prefix, altPrefix);
      if (!selCheck.ok) return selCheck;
    }
    if (containsNestedBraceOutsideStrings(body)) {
      return { ok: false, reason: 'CSS 暂不允许普通规则内部嵌套规则块' };
    }
  }
  return { ok: true };
}

function parseAtRuleName(header: string): string {
  const match = /^@([a-zA-Z0-9_-]+)/.exec(header.trim());
  return match ? match[1].toLowerCase() : '';
}

function parseKeyframeName(header: string): string {
  const rest = header
    .trim()
    .replace(/^@(?:(?:-webkit-)?keyframes)\s+/i, '')
    .trim();
  const unquoted = rest.replace(/^["']|["']$/g, '').trim();
  return /^[a-zA-Z0-9_-]+$/.test(unquoted) ? unquoted : '';
}

function findMatchingBrace(source: string, openIndex: number): number {
  let depth = 0;
  let quote: '"' | "'" | null = null;
  for (let i = openIndex; i < source.length; i += 1) {
    const ch = source[i];
    if (quote) {
      if (ch === '\\' && i + 1 < source.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function containsNestedBraceOutsideStrings(body: string): boolean {
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (quote) {
      if (ch === '\\' && i + 1 < body.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '{' || ch === '}') return true;
  }
  return false;
}

function splitTopLevelCommas(selectorList: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;
  for (let i = 0; i < selectorList.length; i += 1) {
    const ch = selectorList[i];
    if (quote) {
      if (ch === '\\' && i + 1 < selectorList.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      const seg = selectorList.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
  }
  const tail = selectorList.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * 校验单条选择器严格限定在目标锚点及其后代范围内：
 * 1. 必须以 `[data-star-anchor="<id>"]` 开头；
 * 2. 扫描锚点自身的复合选择器段（允许紧邻的 `.cls` / `[attr]` / `:pseudo(...)` / `#id`）；
 * 3. 该复合选择器后的首个顶层组合符**禁止**是兄弟组合符 `+` 或 `~`（防止向同级兄弟模块横向泄漏）。
 */
function validateAnchorScopedSelector(
  selector: string,
  prefix: string,
  altPrefix: string,
): CssValidationResult {
  const trimmed = selector.trim();
  const matched = trimmed.startsWith(prefix)
    ? prefix
    : trimmed.startsWith(altPrefix)
      ? altPrefix
      : null;
  if (!matched) {
    return { ok: false, reason: `CSS 选择器 "${trimmed}" 必须以 ${prefix} 为前缀` };
  }

  let i = matched.length;
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let bracketDepth = 0;

  // 扫描完锚点自身的复合选择器（直到遇到顶层空白或顶层组合符 `>` / `+` / `~`）
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === '\\' && i + 1 < trimmed.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (parenDepth === 0 && bracketDepth === 0) {
      if (ch === '+' || ch === '~') {
        return {
          ok: false,
          reason: `CSS 选择器 "${trimmed}" 禁止在目标锚点顶层使用兄弟组合符 "${ch}"（防止影响同级其他模块）`,
        };
      }
      if (ch === '>' || /\s/.test(ch)) {
        break;
      }
      // 紧跟在锚点前缀后的首字符必须是合法复合选择器修饰符（如 `.` `:` `[` `#`）
      if (i === matched.length && ch !== '.' && ch !== ':' && ch !== '[' && ch !== '#') {
        return { ok: false, reason: `CSS 选择器 "${trimmed}" 前缀边界不合法` };
      }
    }
    i += 1;
  }

  // 若遇到空白，跳过空白检查后续首个非空白字符是否为 `+` 或 `~`（例如 `[data-star-anchor="x"] + div`）
  while (i < trimmed.length && /\s/.test(trimmed[i])) i += 1;
  if (i < trimmed.length && (trimmed[i] === '+' || trimmed[i] === '~')) {
    return {
      ok: false,
      reason: `CSS 选择器 "${trimmed}" 禁止在目标锚点顶层使用兄弟组合符 "${trimmed[i]}"（防止影响同级其他模块）`,
    };
  }

  return { ok: true };
}
