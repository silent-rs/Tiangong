import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('.', import.meta.url));
export default ({ mode }) => {
  const browser = mode === 'browser';
  return {
    root,
    publicDir: false,
    build: {
      target: 'es2020',
      outDir: path.join(root, 'dist'),
      emptyOutDir: !browser,
      lib: {
        entry: browser ? path.join(root, 'src/browser.ts') : {
          stars: path.join(root, 'src/index.ts'),
          guest: path.join(root, 'src/guest/bridge.ts'),
          'adapters/vue': path.join(root, 'src/adapters/vue.ts'),
          'adapters/react': path.join(root, 'src/adapters/react.ts'),
        },
        name: 'StarsBrowser',
        formats: [browser ? 'iife' : 'es'],
        fileName: (_, entry) => browser ? 'stars.js' : `${entry}.esm.js`,
      },
    },
  };
};
