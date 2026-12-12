import { cpSync, copyFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const at = path => fileURLToPath(new URL(`../${path}`, import.meta.url));
for (const dir of ['schemas', 'examples']) cpSync(at(dir), at(`dist/${dir}`), { recursive: true });
copyFileSync(at('dist/stars.js'), at('dist/stars.min.js'));
