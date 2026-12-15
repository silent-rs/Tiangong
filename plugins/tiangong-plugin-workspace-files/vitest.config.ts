import vue from '@vitejs/plugin-vue';
import { defineConfig } from 'vitest/config';
// 文件插件页面在 Shadow / iframe 容器里都跑在真实 DOM 上，测试用 jsdom 复现挂载环境；
// 用例直接挂载 App.vue，验证真实组件而不是入口探针。
export default defineConfig({
  plugins: [vue()],
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts', '*.test.ts'],
  },
});
