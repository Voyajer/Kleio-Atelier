#!/usr/bin/env node
/**
 * Run the built Kleio CLI with Electron's Node runtime.
 *
 * The app's native node-pty addon is built for Electron's ABI, so the doctor
 * CLI cannot use the developer shell's plain Node runtime. This launcher
 * preserves the existing CLI arguments and forces ELECTRON_RUN_AS_NODE=1,
 * which makes the Electron binary behave as Node without starting the GUI.
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

const scriptDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(scriptDir, '..');
const cliPath = join(repoRoot, 'apps/desktop/out/main/cli.cjs');

if (!existsSync(cliPath)) {
  console.error(`Kleio CLI bundle not found: ${cliPath}`);
  console.error('Run `pnpm build` first.');
  process.exit(1);
}

const electronPath = process.env.KLEIO_ELECTRON ?? resolveElectron(repoRoot);
const child = spawn(electronPath, [cliPath, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env: {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
  },
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(code ?? 1);
});

function resolveElectron(root) {
  const pkgPath = join(root, 'node_modules/electron/package.json');
  if (!existsSync(pkgPath)) {
    console.error(`Electron package not found: ${pkgPath}`);
    console.error('Run `pnpm install` first.');
    process.exit(1);
  }

  // Electron's package entry exports the executable path as its default string.
  const electronPath = require('electron');
  if (typeof electronPath !== 'string' || electronPath.length === 0) {
    console.error('Electron package did not expose a binary path.');
    process.exit(1);
  }
  return resolve(root, electronPath);
}
