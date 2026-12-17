import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { viteSingleFile } from 'vite-plugin-singlefile';

// 单文件产物：宿主繁星 Shadow 容器以经典脚本执行并按相对路径解析，
// JS/CSS 必须内联自包含，且关闭 modulePreload 避免产物残留 `import.meta`。
export default defineConfig({
  base: './',
  build: {
    modulePreload: false,
  },
  plugins: [vue(), viteSingleFile()],
});
