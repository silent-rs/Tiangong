import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const starsRoot = path.resolve(scriptDir, '..');
const frontendRoot = path.resolve(starsRoot, '../../frontend');
const ext = process.platform === 'win32' ? '.cmd' : '';

const [tool, ...rawArgs] = process.argv.slice(2);
if (!tool) {
  console.error('Usage: node scripts/run-tool.mjs <vite|vitest|tsc> [...args]');
  process.exit(1);
}

const localBin = path.join(starsRoot, 'node_modules', '.bin', `${tool}${ext}`);
const fallbackBin = path.join(frontendRoot, 'node_modules', '.bin', `${tool}${ext}`);

let binPath = '';
let cwd = starsRoot;
let args = [...rawArgs];

if (fs.existsSync(localBin)) {
  binPath = localBin;
  cwd = starsRoot;
} else if (fs.existsSync(fallbackBin)) {
  binPath = fallbackBin;
  cwd = frontendRoot;
  if (tool === 'tsc' && !args.includes('-p') && !args.includes('--project')) {
    args = ['-p', path.join(starsRoot, 'tsconfig.json'), ...args];
  } else if (tool === 'vite' && !args.includes('--config') && !args.includes('-c')) {
    args = [...args, '--config', path.join(starsRoot, 'vite.config.ts')];
  } else if (tool === 'vitest' && !args.includes('--config') && !args.includes('-c')) {
    args = [...args, '--config', path.join(starsRoot, 'vitest.config.ts')];
  }
} else {
  console.error(`未找到工具 "${tool}"，请先在包目录或宿主 frontend 目录安装依赖。`);
  process.exit(1);
}

if (tool === 'vite' && args.includes('--config')) {
  const index = args.indexOf('--config') + 1;
  args[index] = path.resolve(starsRoot, args[index]);
}
if (tool === 'tsc' && args.includes('-p')) {
  const index = args.indexOf('-p') + 1;
  args[index] = path.resolve(starsRoot, args[index]);
}

const child = spawn(binPath, args, {
  cwd,
  stdio: 'inherit',
  shell: process.platform === 'win32',
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
