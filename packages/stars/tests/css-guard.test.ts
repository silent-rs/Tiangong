import { afterEach, describe, expect, it, vi } from 'vitest';
import { StyleManager, validateScopedCss } from '../src';

describe('css-guard 规则级防逃逸校验', () => {
  it('合法锚点前缀规则、伪类、@media 与 @keyframes 通过校验', () => {
    const css = `
      /* 局部毛玻璃 */
      [data-star-anchor="composer.box"] .card,
      [data-star-anchor="composer.box"]:hover {
        border-radius: 14px;
        background-image: url("data:image/svg+xml,%3Csvg/%3E");
      }
      @media (min-width: 768px) {
        [data-star-anchor="composer.box"] > div { padding: 12px; }
      }
      @keyframes star-pulse {
        from { opacity: 0.6; }
        to { opacity: 1; }
      }
    `;
    expect(validateScopedCss(css, 'composer.box')).toEqual({ ok: true });
  });

  it('拦截逗号分隔选择器逃逸与顶层兄弟组合器泄露，同时放行后代内部兄弟组合器', () => {
    const bad = `[data-star-anchor="composer.box"], body { display: none; }`;
    const res = validateScopedCss(bad, 'composer.box');
    expect(res.ok).toBe(false);
    expect(res.reason).toContain('前缀');

    // 顶层 + / ~ 兄弟组合器会泄露到同级兄弟模块，必须拦截
    expect(
      validateScopedCss(`[data-star-anchor="composer.box"] + div { display: none; }`, 'composer.box').ok,
    ).toBe(false);
    expect(
      validateScopedCss(`[data-star-anchor="composer.box"]:hover ~ * { opacity: 0; }`, 'composer.box').ok,
    ).toBe(false);
    expect(
      validateScopedCss(`[data-star-anchor="composer.box"] + .sibling .inner { color: red; }`, 'composer.box').ok,
    ).toBe(false);

    // 锚点内部的后代兄弟组合器安全，应放行
    expect(
      validateScopedCss(`[data-star-anchor="composer.box"] .item + .item { margin-left: 8px; }`, 'composer.box').ok,
    ).toBe(true);
    expect(
      validateScopedCss(`[data-star-anchor="composer.box"] > .a ~ .b { opacity: 0.8; }`, 'composer.box').ok,
    ).toBe(true);
  });

  it('校验 @keyframes 命名空间前缀并拦截 @layer 级联污染', () => {
    expect(
      validateScopedCss(
        `@keyframes star-plugin-a-glow { from { opacity: 0.4; } to { opacity: 1; } }`,
        'composer.box',
        { ownerId: 'plugin-a' },
      ),
    ).toEqual({ ok: true });

    // 未加前缀或伪造其他插件前缀的 @keyframes 拦截
    const noPrefix = validateScopedCss(
      `@keyframes pulse { from { opacity: 0; } to { opacity: 1; } }`,
      'composer.box',
      { ownerId: 'plugin-a' },
    );
    expect(noPrefix.ok).toBe(false);
    expect(noPrefix.reason).toContain('star-plugin-a-');

    const wrongOwner = validateScopedCss(
      `@keyframes star-plugin-b-glow { from { opacity: 0; } to { opacity: 1; } }`,
      'composer.box',
      { ownerId: 'plugin-a' },
    );
    expect(wrongOwner.ok).toBe(false);

    // @layer 拦截
    expect(
      validateScopedCss(
        `@layer overrides { [data-star-anchor="composer.box"] { color: red; } }`,
        'composer.box',
      ).ok,
    ).toBe(false);
  });

  it('拦截 @import、@font-face、外链 url 与 expression()', () => {
    expect(validateScopedCss(`@import url("https://evil.example/a.css");`, 'composer.box').ok).toBe(false);
    expect(
      validateScopedCss(
        `[data-star-anchor="composer.box"] { background: url("https://evil.example/leak?x=1"); }`,
        'composer.box',
      ).ok,
    ).toBe(false);
    expect(
      validateScopedCss(
        `[data-star-anchor="composer.box"] { background: url(//evil.example/leak); }`,
        'composer.box',
      ).ok,
    ).toBe(false);
    expect(
      validateScopedCss(
        `[data-star-anchor="composer.box"] { width: expression(alert(1)); }`,
        'composer.box',
      ).ok,
    ).toBe(false);
    expect(
      validateScopedCss(`@font-face { font-family: X; src: url("data:font/woff2;base64,AA"); }`, 'composer.box').ok,
    ).toBe(false);
  });

  it('拦截 @media 内部逃逸和未闭合块', () => {
    expect(
      validateScopedCss(`@media screen { .sidebar { display: none; } }`, 'composer.box').ok,
    ).toBe(false);
    expect(
      validateScopedCss(`[data-star-anchor="composer.box"] { color: red;`, 'composer.box').ok,
    ).toBe(false);
  });
});

describe('StyleManager 主题变量与样式可逆管理', () => {
  afterEach(() => {
    document.head.innerHTML = '';
  });

  it('app.root 仅允许白名单 cssTokens，卸载与挂起自动回滚并通知刷新', () => {
    const onTokensChanged = vi.fn();
    const mgr = new StyleManager({
      anchorAttribute: 'data-star-anchor',
      rootAnchor: 'app.root',
      getTheme: () => 'light',
      onTokensChanged,
    });

    // 根锚点拒绝原始 CSS
    expect(
      mgr.apply({
        id: 'root.raw',
        ownerId: 'p1',
        anchor: 'app.root',
        op: 'style',
        css: '[data-star-anchor="app.root"] { color: red; }',
      }).ok,
    ).toBe(false);

    // 非根锚点拒绝 cssTokens
    expect(
      mgr.apply({
        id: 'box.tokens',
        ownerId: 'p1',
        anchor: 'composer.box',
        op: 'style',
        cssTokens: { light: { primary: '200 80% 50%' } },
      }).ok,
    ).toBe(false);

    // 非白名单变量拒绝
    expect(
      mgr.apply({
        id: 'bad.var',
        ownerId: 'p1',
        anchor: 'app.root',
        op: 'style',
        cssTokens: { light: { 'evil-var': '1px' } },
      }).ok,
    ).toBe(false);

    // 合法分主题变量生效
    expect(
      mgr.apply({
        id: 'ocean.theme',
        ownerId: 'p1',
        anchor: 'app.root',
        op: 'style',
        cssTokens: {
          light: { primary: '199 89% 38%' },
          dark: { primary: '190 95% 58%' },
        },
      }).ok,
    ).toBe(true);

    const tokenStyle = document.head.querySelector('style[data-star-tokens]');
    expect(tokenStyle?.textContent).toContain('--primary: 199 89% 38%');
    expect(tokenStyle?.textContent).toContain('.dark');
    expect(tokenStyle?.textContent).toContain('--primary: 190 95% 58%');
    expect(onTokensChanged).toHaveBeenCalledTimes(1);

    // 挂起即清空，恢复即重挂
    mgr.setSuspended(true);
    expect(document.head.querySelector('style[data-star-tokens]')).toBeNull();
    mgr.setSuspended(false);
    expect(document.head.querySelector('style[data-star-tokens]')).not.toBeNull();

    // 卸载即回滚
    mgr.remove('ocean.theme');
    expect(document.head.querySelector('style[data-star-tokens]')).toBeNull();

    // StyleManager 会自动透传 ownerId 校验 @keyframes 命名空间
    expect(
      mgr.apply({
        id: 'anim.bad',
        ownerId: 'demo-a',
        anchor: 'composer.box',
        op: 'style',
        css: '@keyframes fade { from { opacity: 0; } to { opacity: 1; } }',
      }).ok,
    ).toBe(false);
    expect(
      mgr.apply({
        id: 'anim.good',
        ownerId: 'demo-a',
        anchor: 'composer.box',
        op: 'style',
        css: '@keyframes star-demo-a-fade { from { opacity: 0; } to { opacity: 1; } }',
      }).ok,
    ).toBe(true);

    mgr.dispose();
  });
});
