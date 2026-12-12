import type { StyleMount, ThemeMode, ThemeTokenPatch } from '../types';
import { validateCssTokenValue, validateScopedCss } from './css-guard';

/** 内置标准设计 Token 白名单（与 shadcn / Tailwind / 天工主题对齐，宿主可自定义扩展）。 */
export const DEFAULT_ALLOWED_THEME_TOKENS: readonly string[] = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'destructive',
  'destructive-foreground',
  'border',
  'input',
  'ring',
  'radius',
  'status-success',
  'status-warning',
  'status-error',
  'status-info',
  'sidebar-background',
  'sidebar-foreground',
  'sidebar-primary',
  'sidebar-primary-foreground',
  'sidebar-accent',
  'sidebar-accent-foreground',
  'sidebar-border',
  'sidebar-ring',
];

interface AppliedStyleEntry {
  mount: StyleMount;
  validatedCss: string;
  validatedTokens: ThemeTokenPatch | null;
}

export interface StyleManagerOptions {
  scopeKey?: string;
  anchorAttribute: string;
  rootAnchor: string;
  allowedThemeTokens?: readonly string[];
  getTheme: () => ThemeMode;
  onTokensChanged?: () => void;
}

/**
 * 受控样式与根主题 Token 管理器：
 * - 局部 CSS 以独立 `<style data-star-style="<mountId>">` 挂载，停用/卸载/安全模式立即移除；
 * - 根锚点 `cssTokens` 以专属 `<style data-star-tokens>` 叠加在 `:root` 与 `.dark` 上，
 *   不污染原有行内样式，卸载即自动还原宿主默认主题，并通知已挂载 iframe 刷新 token 快照。
 */
export class StyleManager {
  private readonly entries = new Map<string, AppliedStyleEntry>();
  private readonly styleElements = new Map<string, HTMLStyleElement>();
  private readonly allowedTokens: Set<string>;
  private tokenStyleEl: HTMLStyleElement | null = null;
  private suspended = false;

  constructor(private readonly options: StyleManagerOptions) {
    this.allowedTokens = new Set(
      options.allowedThemeTokens && options.allowedThemeTokens.length > 0
        ? options.allowedThemeTokens
        : DEFAULT_ALLOWED_THEME_TOKENS,
    );
  }

  /** 校验并应用一条 `op: 'style'` 挂载；校验不通过返回错误原因且不产生副作用。 */
  apply(mount: StyleMount): { ok: true } | { ok: false; reason: string } {
    let validatedCss = '';
    if (mount.css && mount.css.trim()) {
      // 根锚点不允许写任意后代 CSS（防绕过白名单污染全局安全区），仅允许通过 cssTokens 换肤。
      if (mount.anchor === this.options.rootAnchor) {
        return {
          ok: false,
          reason: `根锚点 ${this.options.rootAnchor} 仅支持白名单 cssTokens，不允许注入原始 CSS 规则`,
        };
      }
      const res = validateScopedCss(mount.css, mount.anchor, {
        anchorAttribute: this.options.anchorAttribute,
        ownerId: mount.ownerId,
      });
      if (!res.ok) {
        return { ok: false, reason: res.reason ?? 'CSS 安全校验未通过' };
      }
      validatedCss = mount.css;
    }

    let validatedTokens: ThemeTokenPatch | null = null;
    if (mount.cssTokens) {
      if (mount.anchor !== this.options.rootAnchor) {
        return {
          ok: false,
          reason: `cssTokens 仅允许声明在根锚点 ${this.options.rootAnchor} 上`,
        };
      }
      const checked = this.validateTokenPatch(mount.cssTokens);
      if (!checked.ok) {
        return checked;
      }
      validatedTokens = checked.patch;
    }

    this.entries.set(mount.id, { mount, validatedCss, validatedTokens });
    if (!this.suspended) {
      this.syncCssElement(mount.id);
      if (validatedTokens) {
        this.rebuildTokenStylesheet();
      }
    }
    return { ok: true };
  }

  /** 移除指定样式挂载并立即回滚 DOM 效果。 */
  remove(mountId: string): void {
    const existing = this.entries.get(mountId);
    if (!existing) return;
    this.entries.delete(mountId);
    const el = this.styleElements.get(mountId);
    if (el) {
      el.remove();
      this.styleElements.delete(mountId);
    }
    if (existing.validatedTokens) {
      this.rebuildTokenStylesheet();
    }
  }

  /** 安全模式开关：挂起时立即移除所有插件样式和主题覆盖，恢复时自动重新挂上。 */
  setSuspended(suspended: boolean): void {
    if (this.suspended === suspended) return;
    this.suspended = suspended;
    if (suspended) {
      for (const el of this.styleElements.values()) el.remove();
      this.styleElements.clear();
      if (this.tokenStyleEl) {
        this.tokenStyleEl.remove();
        this.tokenStyleEl = null;
      }
      this.options.onTokensChanged?.();
    } else {
      for (const id of this.entries.keys()) {
        this.syncCssElement(id);
      }
      this.rebuildTokenStylesheet();
    }
  }

  /** 彻底清理所有已注入样式（引擎销毁用）。 */
  dispose(): void {
    this.entries.clear();
    for (const el of this.styleElements.values()) el.remove();
    this.styleElements.clear();
    if (this.tokenStyleEl) {
      this.tokenStyleEl.remove();
      this.tokenStyleEl = null;
    }
  }

  private validateTokenPatch(
    patch: ThemeTokenPatch,
  ): { ok: true; patch: ThemeTokenPatch } | { ok: false; reason: string } {
    const checkMap = (
      map: Record<string, string> | undefined,
    ): { ok: true; map?: Record<string, string> } | { ok: false; reason: string } => {
      if (!map) return { ok: true };
      const cleaned: Record<string, string> = {};
      for (const [rawKey, value] of Object.entries(map)) {
        const key = rawKey.replace(/^--/, '').trim();
        if (!this.allowedTokens.has(key)) {
          return { ok: false, reason: `主题变量 --${key} 不在白名单内` };
        }
        const valueCheck = validateCssTokenValue(String(value));
        if (!valueCheck.ok) {
          return { ok: false, reason: `主题变量 --${key} 非法：${valueCheck.reason}` };
        }
        cleaned[key] = String(value).trim();
      }
      return { ok: true, map: cleaned };
    };

    const common = checkMap(patch.common);
    if (!common.ok) return common;
    const light = checkMap(patch.light);
    if (!light.ok) return light;
    const dark = checkMap(patch.dark);
    if (!dark.ok) return dark;

    return {
      ok: true,
      patch: {
        ...(common.map ? { common: common.map } : {}),
        ...(light.map ? { light: light.map } : {}),
        ...(dark.map ? { dark: dark.map } : {}),
      },
    };
  }

  private syncCssElement(mountId: string): void {
    if (typeof document === 'undefined') return;
    const entry = this.entries.get(mountId);
    if (!entry || !entry.validatedCss) {
      const old = this.styleElements.get(mountId);
      if (old) {
        old.remove();
        this.styleElements.delete(mountId);
      }
      return;
    }
    let styleEl = this.styleElements.get(mountId);
    if (!styleEl) {
      styleEl = document.createElement('style');
      styleEl.setAttribute('data-star-style', mountId);
      styleEl.setAttribute('data-star-owner', entry.mount.ownerId);
      if (this.options.scopeKey && typeof CSSScopeRule === 'undefined') {
        styleEl.type = 'text/plain'; // 不支持 @scope 时保留诊断内容，不把规则降级为全局 CSS
      }
      document.head.appendChild(styleEl);
      this.styleElements.set(mountId, styleEl);
    }
    const key = this.options.scopeKey;
    // 不支持 @scope 的浏览器忽略该块，不能降级为注入全局规则。
    styleEl.textContent = key
      ? `@scope ([data-stars-root="${key}"]) to (stars-host, [data-stars-root]) {\n${entry.validatedCss}\n}`
      : entry.validatedCss;
  }

  refreshTheme(): void {
    if (this.options.scopeKey && this.tokenStyleEl) this.rebuildTokenStylesheet();
  }

  private rebuildTokenStylesheet(): void {
    if (typeof document === 'undefined') return;
    const ordered = [...this.entries.values()]
      .filter((entry) => entry.validatedTokens !== null)
      .sort((a, b) => (a.mount.order ?? 0) - (b.mount.order ?? 0));

    if (ordered.length === 0 || this.suspended) {
      if (this.tokenStyleEl) {
        this.tokenStyleEl.remove();
        this.tokenStyleEl = null;
      }
      this.options.onTokensChanged?.();
      return;
    }

    const rootVars = new Map<string, string>();
    const darkVars = new Map<string, string>();
    for (const { validatedTokens } of ordered) {
      if (!validatedTokens) continue;
      if (validatedTokens.common) {
        for (const [k, v] of Object.entries(validatedTokens.common)) {
          rootVars.set(k, v);
          darkVars.set(k, v);
        }
      }
      if (validatedTokens.light) {
        for (const [k, v] of Object.entries(validatedTokens.light)) {
          rootVars.set(k, v);
        }
      }
      if (validatedTokens.dark) {
        for (const [k, v] of Object.entries(validatedTokens.dark)) {
          darkVars.set(k, v);
        }
      }
    }

    const lines: string[] = [];
    if (rootVars.size > 0) {
      const decls = [...rootVars.entries()].map(([k, v]) => `  --${k}: ${v};`).join('\n');
      lines.push(`:root {\n${decls}\n}`);
    }
    if (darkVars.size > 0) {
      const decls = [...darkVars.entries()].map(([k, v]) => `  --${k}: ${v};`).join('\n');
      lines.push(`.dark {\n${decls}\n}`);
    }

    if (!this.tokenStyleEl) {
      this.tokenStyleEl = document.createElement('style');
      this.tokenStyleEl.setAttribute('data-star-tokens', 'true');
      document.head.appendChild(this.tokenStyleEl);
    }
    const key = this.options.scopeKey;
    if (key) {
      const root = `[data-stars-root="${key}"]`;
      const vars = this.options.getTheme() === 'dark' ? darkVars : rootVars;
      const declarations = [...vars].map(([k, v]) => `--${k}: ${v};`).join(' ');
      // CSS custom properties inherit even across @scope boundaries. Reset only our
      // overrides at child boundaries; a child's own rules have higher specificity.
      const reset = [...vars.keys()].map(k => `--${k}: initial;`).join(' ');
      this.tokenStyleEl.textContent = `${root},[data-stars-portal="${key}"] { ${declarations} }\n` +
        `:where(${root} stars-host, ${root} [data-stars-root]) { ${reset} }`;
    } else {
      this.tokenStyleEl.textContent = lines.join('\n');
    }
    this.options.onTokensChanged?.();
  }
}
