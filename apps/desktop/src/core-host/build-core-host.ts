/**
 * Build the core-host bundle, ONCE, even when several test files ask for it
 * (stage 2c item 1).
 *
 * Two test files load the built bundle: `core-host.test.ts` (the general host
 * behaviour) and `node-pty-host.test.ts` (the terminal host). Vitest runs
 * files in parallel workers, so without coordination both would run
 * `vite build` on the same output dir at the same time — and `emptyOutDir`
 * deletes the bundle mid-read, producing a spurious MODULE_NOT_FOUND.
 *
 * The lock is a simple exclusive-create file (`wx` flag) in the output dir's
 * parent: the first builder wins, the others wait for the bundle to appear
 * and reuse it. The lock is removed when the build finishes. This is
 * verification-only plumbing — no app code touches it.
 */

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const bundlePath = join(repoRoot, 'apps/desktop/out/core-host/index.cjs');
const lockPath = join(repoRoot, 'apps/desktop/out/core-host/.build.lock');

/** True when the bundle exists and is non-empty. */
function bundleReady(): boolean {
  try {
    return readFileSync(bundlePath, 'utf8').length > 0;
  } catch {
    return false;
  }
}

/**
 * Ensure the bundle exists, building it at most once across all workers.
 * Returns the bundle path. Throws only if the build itself fails.
 */
export function ensureCoreHostBundle(): string {
  if (bundleReady()) return bundlePath;

  mkdirSync(dirname(lockPath), { recursive: true });

  // Try to claim the lock. `wx` fails if the file exists (another worker is
  // building), so the losers wait for the bundle instead of rebuilding.
  let claimed = false;
  try {
    writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
    claimed = true;
  } catch {
    claimed = false;
  }

  if (claimed) {
    try {
      execSync('pnpm run build:core-host', { cwd: repoRoot, stdio: 'pipe' });
    } finally {
      rmSync(lockPath, { force: true });
    }
    return bundlePath;
  }

  // Another worker is building: wait for the bundle (bounded, then give up
  // loudly rather than hang the suite).
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (bundleReady()) return bundlePath;
    execSync('sleep 0.1', { stdio: 'ignore' });
  }
  throw new Error('core-host bundle build timed out waiting for the lock holder');
}

/** The repo root, for tests that need to run other repo commands. */
export function coreHostRepoRoot(): string {
  return repoRoot;
}

/** True when the bundle is already present (used by tests that skip the build). */
export function coreHostBundleExists(): boolean {
  return existsSync(bundlePath);
}
