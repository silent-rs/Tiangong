// Run from frontend/ with its pinned Vite dependency.
import { hostViews } from './host-views.mjs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
const require = createRequire(resolve('package.json'));
// 即使由 Vitest 启动，也必须让 JSX 转换器和 React 使用相同的生产运行时。
process.env.NODE_ENV = 'production';
const { build } = await import(require.resolve('vite'));
const result = await build({
  configFile: false,
  plugins: [hostViews()],
  logLevel: 'error',
  resolve: {
    alias: { '@': resolve('src') },
    dedupe: ['react', 'react-dom', 'md-editor-rt','lucide-react','@tanstack/react-virtual'],
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: {
    write: false,
    lib: { entry: fileURLToPath(new URL('input.tsx',import.meta.url)), name: 'BotInput', formats: ['iife'] },
  },
});
const [chunk, ...rest] = (Array.isArray(result) ? result[0] : result).output;
if (rest.length || !chunk.code) throw Error('Expected a self-contained composer');
if (process.argv[2] === '--library') {
  // 在前端测试中执行同一份自包含脚本，不要求插件目录额外安装 React。
  process.stdout.write(chunk.code);
} else {
  const calls = await readFile(new URL('app/call.js',import.meta.url),'utf8');
  await writeFile(process.argv[2], `${chunk.code}\n;${calls}`);
}
