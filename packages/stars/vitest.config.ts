import path from 'node:path';
import { fileURLToPath } from 'node:url';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

export default {
  root: rootDir,
  test: {
    environment: 'jsdom',
    include: ['tests/**/*.test.ts'],
  },
};
