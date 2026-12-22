import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import react from '@vitejs/plugin-react';
import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
// `Plugin` is Vite's, and electron-vite does not re-export it. It is a type
// only, so the import disappears at compile time and the config file stays a
// plain ESM module.
import type { Plugin } from 'vite';

/**
 * electron-vite builds three bundles: main, preload and renderer. The config
 * lives next to the app so `electron-vite <root>` finds it automatically.
 * The core utility process entry has its own config: vite.config.core-host.ts.
 */
const desktop = __dirname;

/**
 * Stage 2a defect 3: shipped assets are NOT modules. The tray icon has to be a
 * real file on disk at a path Electron can open, so it cannot be inlined into a
 * bundle the way code can. Vite's `publicDir` does not apply here either: it
 * only copies for the client (renderer) build, and the tray is loaded by the
 * main process.
 *
 * So the copy is done here, as a build plugin, straight into the main bundle's
 * output directory. The main process resolves the icon relative to its own
 * bundle directory (see src/main/tray.ts), which makes the location the same
 * whether the app was started with `electron-vite dev`, `preview`, or by
 * handing Electron the built entry directly.
 *
 * `applyToBrowser` is set for every environment because a `vite build` of the
 * SSR environment reports itself as `ssr` for some plugin hooks while the
 * emit still belongs to this build.
 */
function copyShippedAssets(): Plugin {
  const assetsDir = resolve(desktop, 'assets');
  const outDir = resolve(desktop, 'out/main/assets');
  return {
    name: 'kleio:copy-shipped-assets',
    // `writeBundle` runs once the bundle is on disk. Copying here rather than
    // in `generateBundle` keeps the assets out of the bundle object, so they
    // are not hashed, not inlined and not subject to `emptyOutDir`.
    writeBundle() {
      mkdirSync(outDir, { recursive: true });
      for (const entry of readdirSync(assetsDir)) {
        copyFileSync(join(assetsDir, entry), join(outDir, entry));
      }
    },
  };
}

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin(), copyShippedAssets()],
    build: {
      outDir: resolve(desktop, 'out/main'),
      rolldownOptions: {
        input: {
          index: resolve(desktop, 'src/main/index.ts'),
          cli: resolve(desktop, 'src/main/cli.ts'),
        },
        output: {
          // The root package.json is ESM, so the default output format is es.
          // Electron loads the main entry as CommonJS; the .cjs extension keeps
          // that true regardless of the nearest package.json "type" field.
          // The CLI has the same format so `ELECTRON_RUN_AS_NODE=1 electron
          // out/main/cli.cjs` runs the same Node-side module system as the app.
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
