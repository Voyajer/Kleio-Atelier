import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineConfig } from 'vite';

/**
 * The core utility process entry is plain Node code, not one of the three
 * Electron bundles electron-vite knows about. This separate Vite config
 * compiles it to `out/core-host/index.js` so the main process can fork it.
 * Run with: `vite build --config vite.config.core-host.ts` (see package.json).
 */
const desktop = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  build: {
    outDir: resolve(desktop, 'out/core-host'),
    target: 'node22',
    ssr: true,
    minify: false,
    sourcemap: true,
    emptyOutDir: true,
    rollupOptions: {
      input: {
        index: resolve(desktop, 'src/core-host/index.ts'),
        'document-parse-worker': resolve(desktop, 'src/core-host/document-parse-worker.ts'),
      },
      // node-pty is a NATIVE module (a .node addon built for Electron's ABI by
      // `pnpm run rebuild:native`): bundling it would break the require of the
      // addon at runtime. Keep it external so the built bundle requires it
      // from node_modules at runtime, exactly like a normal Node dependency.
      external: ['node-pty'],
      output: {
        // utilityProcess.fork() loads the entry with require(), so it must be
        // CommonJS. The .cjs extension keeps that true regardless of the
        // nearest package.json "type" field.
        format: 'cjs',
        entryFileNames: '[name].cjs',
      },
    },
  },
});
