// Run from frontend/ with its pinned Vite and React dependencies.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFile, writeFile } from 'node:fs/promises';
const require = createRequire(resolve('package.json'));
const { build } = await import(require.resolve('vite'));
const result = await build({
  configFile: false,
  build: {
    write: false,
    lib: { entry: fileURLToPath(new URL('input.tsx',import.meta.url)), name: 'BotInput', formats: ['iife'] },
  },
});
const [chunk, ...rest] = (Array.isArray(result) ? result[0] : result).output;
if (rest.length || !chunk.code) throw Error('Expected a self-contained composer');
const calls = await readFile(new URL('app/call.js',import.meta.url),'utf8');
await writeFile(process.argv[2], `${chunk.code}\n;${calls}`);
