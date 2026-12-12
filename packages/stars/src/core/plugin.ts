import type { StarPlugin } from '../types';

const PLUGIN_ID_PATTERN = /^[a-z][a-z0-9_-]*$/;

/**
 * 声明一个结构化的繁星插件包，提供完整 TypeScript 推导与 ID 语法检查：
 * - 自动为所有 `mounts` 注入 `ownerId` 与默认 `trust`；
 * - 支持在 `commands` 与 `setup` 中使用短名（如 `addTask` 自动规范化为 `<pluginId>.addTask`）；
 * - 通过 `engine.use(plugin)` 一键原子挂载，卸载时全量回收视图、样式、命令与副作用。
 */
export function defineStarPlugin(plugin: StarPlugin): StarPlugin {
  if (!plugin.id || !PLUGIN_ID_PATTERN.test(plugin.id)) {
    throw new Error(
      `插件 ID "${plugin.id}" 不合法（仅允许小写字母开头，含小写字母/数字/短横线/下划线，如 quick-macro）`,
    );
  }
  return plugin;
}

/** 若传入不含 `.` 的短名称，自动补全为 `<ownerId>.<name>`；含 `.` 则原样透传供总线校验归属。 */
export function normalizePluginNamespace(ownerId: string, name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return trimmed;
  return trimmed.includes('.') ? trimmed : `${ownerId}.${trimmed}`;
}
