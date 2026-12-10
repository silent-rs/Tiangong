export type CodeLanguage = 'ts' | 'html' | 'css' | 'bash';

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function span(cls: string, raw: string): string {
  return `<span class="tok-${cls}">${escapeHtml(raw)}</span>`;
}

const TS_KEYWORDS = new Set([
  'import',
  'export',
  'from',
  'const',
  'let',
  'var',
  'function',
  'async',
  'await',
  'return',
  'if',
  'else',
  'for',
  'of',
  'in',
  'new',
  'try',
  'catch',
  'throw',
  'true',
  'false',
  'null',
  'undefined',
  'type',
  'interface',
  'readonly',
  'as',
]);

/** 单遍词法扫描高亮 TypeScript / JavaScript，避免多次 replace 误伤已生成的 span 标签。 */
function highlightTs(code: string): string {
  const tokenRe =
    /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`])*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-z_$][A-Za-z0-9_$]*\b(?=\s*\()|\b[a-z_$][A-Za-z0-9_$]*\b)/g;

  let out = '';
  let lastIndex = 0;
  for (const match of code.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += escapeHtml(code.slice(lastIndex, idx));
    }
    const token = match[0];
    const nextChar = code[idx + token.length] ?? '';
    if (token.startsWith('//') || token.startsWith('/*')) {
      out += span('com', token);
    } else if (token.startsWith("'") || token.startsWith('"') || token.startsWith('`')) {
      out += span('str', token);
    } else if (/^\d/.test(token)) {
      out += span('num', token);
    } else if (TS_KEYWORDS.has(token)) {
      out += span('kw', token);
    } else if (/^[A-Z]/.test(token)) {
      out += span('type', token);
    } else if (nextChar === '(') {
      out += span('fn', token);
    } else {
      out += escapeHtml(token);
    }
    lastIndex = idx + token.length;
  }
  if (lastIndex < code.length) {
    out += escapeHtml(code.slice(lastIndex));
  }
  return out;
}

/** 单遍词法扫描高亮 CSS（支持注释、@规则、CSS 变量、属性名、字符串、颜色/数值）。 */
function highlightCss(code: string): string {
  const tokenRe =
    /(\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|@[a-zA-Z-]+|--[a-zA-Z0-9_-]+|#[0-9a-fA-F]{3,8}\b|[a-zA-Z-]+(?=\s*:)|\b\d+(?:\.\d+)?(?:px|rem|em|vh|vw|%|s|ms|deg)?\b)/g;

  let out = '';
  let lastIndex = 0;
  for (const match of code.matchAll(tokenRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += escapeHtml(code.slice(lastIndex, idx));
    }
    const token = match[0];
    if (token.startsWith('/*')) {
      out += span('com', token);
    } else if (token.startsWith('"') || token.startsWith("'")) {
      out += span('str', token);
    } else if (token.startsWith('@')) {
      out += span('kw', token);
    } else if (token.startsWith('--')) {
      out += span('var', token);
    } else if (token.startsWith('#') || /^\d/.test(token)) {
      out += span('num', token);
    } else {
      out += span('prop', token);
    }
    lastIndex = idx + token.length;
  }
  if (lastIndex < code.length) {
    out += escapeHtml(code.slice(lastIndex));
  }
  return out;
}

function highlightHtmlTag(raw: string): string {
  if (raw.startsWith('<!--')) return span('com', raw);
  const innerRe = /^(<\/?)([a-zA-Z][a-zA-Z0-9-]*)([\s\S]*?)(\/?>)$/;
  const parts = innerRe.exec(raw);
  if (!parts) return escapeHtml(raw);
  const [, open, tagName, attrs, close] = parts;
  return `${escapeHtml(open)}${span('tag', tagName)}${highlightHtmlAttrs(attrs)}${escapeHtml(close)}`;
}

/** 高亮 HTML 片段并自动对其中的 `<style>...</style>` 与 `<script>...</script>` 内部语法高亮。 */
function highlightHtml(code: string): string {
  const blockRe =
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)|(<script\b[^>]*>)([\s\S]*?)(<\/script>)|(<!--[\s\S]*?-->|<\/?[a-zA-Z][a-zA-Z0-9-]*\b[^>]*>)/gi;

  let out = '';
  let lastIndex = 0;
  for (const match of code.matchAll(blockRe)) {
    const idx = match.index ?? 0;
    if (idx > lastIndex) {
      out += escapeHtml(code.slice(lastIndex, idx));
    }
    if (match[1] !== undefined) {
      out += `${highlightHtmlTag(match[1])}${highlightCss(match[2] ?? '')}${highlightHtmlTag(match[3] ?? '')}`;
    } else if (match[4] !== undefined) {
      out += `${highlightHtmlTag(match[4])}${highlightTs(match[5] ?? '')}${highlightHtmlTag(match[6] ?? '')}`;
    } else {
      out += highlightHtmlTag(match[7] ?? match[0]);
    }
    lastIndex = idx + match[0].length;
  }
  if (lastIndex < code.length) {
    out += escapeHtml(code.slice(lastIndex));
  }
  return out;
}

function highlightHtmlAttrs(attrs: string): string {
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(\s*=\s*)("[^"]*"|'[^']*')|\b([a-zA-Z_:][-a-zA-Z0-9_:.]*)\b/g;
  let out = '';
  let lastIndex = 0;
  for (const m of attrs.matchAll(attrRe)) {
    const idx = m.index ?? 0;
    if (idx > lastIndex) out += escapeHtml(attrs.slice(lastIndex, idx));
    if (m[1] && m[3]) {
      out += `${span('attr', m[1])}${escapeHtml(m[2])}${span('str', m[3])}`;
    } else if (m[4]) {
      out += span('attr', m[4]);
    } else {
      out += escapeHtml(m[0]);
    }
    lastIndex = idx + m[0].length;
  }
  if (lastIndex < attrs.length) out += escapeHtml(attrs.slice(lastIndex));
  return out;
}

function highlightBash(code: string): string {
  return code
    .split('\n')
    .map((line) => {
      const commentIdx = line.indexOf('#');
      const cmdPart = commentIdx >= 0 ? line.slice(0, commentIdx) : line;
      const comPart = commentIdx >= 0 ? line.slice(commentIdx) : '';
      const cmdHighlighted = cmdPart.replace(
        /^(\s*)(npm|cd|node|vite|vitest|tsc|git)\b|(--?[a-zA-Z0-9-]+)/g,
        (_full, lead: string | undefined, cmd: string | undefined, flag: string | undefined) => {
          if (cmd) return `${escapeHtml(lead ?? '')}${span('cmd', cmd)}`;
          if (flag) return span('attr', flag);
          return escapeHtml(_full);
        },
      );
      return `${cmdHighlighted}${comPart ? span('com', comPart) : ''}`;
    })
    .join('\n');
}

export function highlightCode(code: string, lang: CodeLanguage = 'ts'): string {
  if (lang === 'html') return highlightHtml(code);
  if (lang === 'css') return highlightCss(code);
  if (lang === 'bash') return highlightBash(code);
  return highlightTs(code);
}

export function renderCodeBlock(title: string, code: string, lang: CodeLanguage = 'ts'): string {
  const trimmed = code.trim();
  return `
    <div class="code-block">
      <div class="code-head">
        <span>${escapeHtml(title)}</span>
        <button type="button" class="code-copy-btn" data-copy-code>复制</button>
      </div>
      <pre><code data-lang="${lang}">${highlightCode(trimmed, lang)}</code></pre>
    </div>
  `;
}

export function bindCopyButtons(root: HTMLElement): void {
  root.querySelectorAll<HTMLButtonElement>('[data-copy-code]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const code = btn.closest('.code-block')?.querySelector('code')?.textContent ?? '';
      if (!code) return;
      try {
        await navigator.clipboard.writeText(code);
        const orig = btn.textContent;
        btn.textContent = '已复制 ✓';
        setTimeout(() => {
          btn.textContent = orig;
        }, 1400);
      } catch {
        btn.textContent = '复制失败';
      }
    });
  });
}
