import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * 繁星接入契约：入口 HTML 与清单必须自洽。
 * 拓展区标签是业务实例的唯一所有者；这里不声明 `instance_resources`，
 * 因为文件插件没有页面之外的后端资源（sidecar 为按需进程）。
 */
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const manifest = JSON.parse(
  fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf-8'),
);
const entryHtml = fs.readFileSync(path.join(PLUGIN_ROOT, 'index.html'), 'utf-8');
const distPath = path.join(PLUGIN_ROOT, 'dist/index.html');

/** 与宿主 `parseStarsPluginMeta` 同口径：只认 `<meta name="stars-ui">`。 */
function readStarsMeta(html: string): Record<string, string> | null {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const el = doc.querySelector('meta[name="stars-ui"]');
  if (!el) return null;
  return Object.fromEntries(
    [...el.attributes].map((attribute) => [attribute.name, attribute.value]),
  );
}

describe('工作区文件 · 繁星接入清单契约', () => {
  it('入口声明原位 stars-ui，不脱离拓展区标签位置', () => {
    const meta = readStarsMeta(entryHtml);
    expect(meta).not.toBeNull();
    // 未声明外部目标：由宿主 Slot 就地 replace 渲染，不投射到其他界面节点。
    expect(meta?.['data-stars-anchor']).toBeUndefined();
    expect(meta?.['data-stars-selector']).toBeUndefined();
  });

  it('清单保持 extension.tab 多实例与最小权限，不声明 instance_resources', () => {
    expect(manifest.ui.sandbox).toBe('shadow');
    expect(manifest.ui.contributions).toHaveLength(1);
    const [contribution] = manifest.ui.contributions;
    expect(contribution).toMatchObject({
      slot: 'extension.tab',
      id: 'workspace-files',
      entry: 'dist/index.html',
      open_mode: 'multi',
    });
    expect(contribution.instance_resources).toBeUndefined();
    expect(manifest.permissions).toEqual(['sidecar.invoke', 'bridge.call', 'app.use']);
    expect(manifest.resources).toEqual(['assets']);
  });

  it('版本在清单与 sidecar crate 间一致（xtask build-plugin 会校验）', () => {
    const sidecarManifest = fs.readFileSync(
      path.join(PLUGIN_ROOT, 'sidecar/Cargo.toml'),
      'utf-8',
    );
    const version = /^version\s*=\s*"([^"]+)"/m.exec(sidecarManifest)?.[1];
    expect(version).toBe(manifest.version);
  });

  it('构建产物沿用繁星声明且不含 import.meta（Shadow 以经典脚本执行）', () => {
    if (!fs.existsSync(distPath)) return;
    const dist = fs.readFileSync(distPath, 'utf-8');
    const meta = readStarsMeta(dist);
    expect(meta).not.toBeNull();
    expect(meta?.['data-stars-anchor']).toBeUndefined();
    expect(meta?.['data-stars-selector']).toBeUndefined();
    expect(dist).not.toContain('import.meta');
  });
});
