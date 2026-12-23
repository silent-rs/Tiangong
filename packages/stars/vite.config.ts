import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default {
  root: path.resolve(rootDir, 'playground'),
  resolve: {
    alias: {
      '@stars': path.resolve(rootDir, 'src'),
    },
  },
  server: {
    port: 15188,
    strictPort: false,
    fs: {
      // 禁止 Vite dev server 访问并转译 tests/（避免请求测试文件时找不到 packages/stars 下的 vitest 而全局弹窗报错）
      deny: ['.env', '.env.*', '*.{crt,pem}', path.resolve(rootDir, 'tests')],
    },
    watch: {
      ignored: ['**/tests/**'],
    },
  },
  build: {
    rollupOptions: { input: {
      main: path.resolve(rootDir, 'playground/index.html'),
      template: path.resolve(rootDir, 'playground/template.html'),
    } },
    outDir: path.resolve(rootDir, 'dist-playground'),
    emptyOutDir: true,
  },
};
