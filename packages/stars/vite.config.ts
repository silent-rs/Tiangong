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
  },
  build: {
    outDir: path.resolve(rootDir, 'dist-playground'),
    emptyOutDir: true,
  },
};
