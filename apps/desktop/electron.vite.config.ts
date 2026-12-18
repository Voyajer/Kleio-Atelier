import { resolve } from 'node:path';

import react from '@vitejs/plugin-react';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';

/**
 * electron-vite builds three bundles: main, preload and renderer. The config
 * lives next to the app so `electron-vite <root>` finds it automatically.
 * The core utility process entry has its own config: vite.config.core-host.ts.
 */
const desktop = __dirname;

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: resolve(desktop, 'out/main'),
      rolldownOptions: {
        input: { index: resolve(desktop, 'src/main/index.ts') },
        output: {
          // The root package.json is ESM, so the default output format is es.
          // Electron loads the main entry as CommonJS; the .cjs extension keeps
          // that true regardless of the nearest package.json "type" field.
          entryFileNames: '[name].cjs',
          format: 'cjs',
        },
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      outDir: resolve(desktop, 'out/preload'),
      rolldownOptions: {
        input: { index: resolve(desktop, 'src/preload/index.ts') },
        output: {
          // Electron only loads CJS or .mjs preload scripts. The .cjs
          // extension keeps that true regardless of the nearest package.json.
          entryFileNames: '[name].cjs',
          format: 'cjs',
        },
      },
    },
  },
  renderer: {
    root: resolve(desktop, 'src/renderer'),
    plugins: [react()],
    build: {
      outDir: resolve(desktop, 'out/renderer'),
      rolldownOptions: {
        input: { index: resolve(desktop, 'src/renderer/index.html') },
      },
    },
  },
});
