import type { AnchorContext, DeclarativeCondition, WhenCondition } from '../types';

/** 按点分路径读取对象字段（例如 `data.empty`、`theme`、`scopeId`）。 */
function readPath(source: unknown, path: string): { found: boolean; value: unknown } {
  if (!path) return { found: false, value: undefined };
  const segments = path.split('.');
  let current: unknown = source;
  for (const segment of segments) {
    if (current == null || typeof current !== 'object') {
      return { found: false, value: undefined };
    }
    if (!(segment in (current as Record<string, unknown>))) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return { found: true, value: current };
}

function isDeclarativeCondition(when: WhenCondition): when is DeclarativeCondition {
  return typeof when === 'object' && when !== null;
}

/**
 * 求值挂载条件 `when`：
 * - 未声明视为恒真；
 * - 函数谓词捕获异常并 fail-closed 返回 false（防止坏条件弄崩整棵锚点树）；
 * - 声明式对象支持 `eq` / `neq` / `exists` / `notExists`。
 */
export function evaluateWhen(when: WhenCondition | undefined, ctx: AnchorContext): boolean {
  if (!when) return true;
  if (typeof when === 'function') {
    try {
      return Boolean(when(ctx));
    } catch {
      return false;
    }
  }
  if (!isDeclarativeCondition(when)) return true;

  if (when.eq) {
    for (const [path, expected] of Object.entries(when.eq)) {
      const { found, value } = readPath(ctx, path);
      if (!found || value !== expected) return false;
    }
  }
  if (when.neq) {
    for (const [path, forbidden] of Object.entries(when.neq)) {
      const { found, value } = readPath(ctx, path);
      if (found && value === forbidden) return false;
    }
  }
  if (when.exists) {
    for (const path of when.exists) {
      const { found, value } = readPath(ctx, path);
      if (!found || value === undefined || value === null || value === '') return false;
    }
  }
  if (when.notExists) {
    for (const path of when.notExists) {
      const { found, value } = readPath(ctx, path);
      if (found && value !== undefined && value !== null && value !== '') return false;
    }
  }
  return true;
}
