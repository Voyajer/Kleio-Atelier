/**
 * Build the CLI bundle, ONCE, even when several test files ask for it.
 *
 * The doctor integration test spawns the built CLI, so it must never test a
 * stale or missing artifact. This follows the same lock-guarded shape as
 * `build-core-host.ts`: the first builder wins, the others wait for the
 * bundle to appear and reuse it. Verification-only plumbing — no app code
 * touches it.
 */

import { execSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const bundlePath = join(repoRoot, 'apps/desktop/out/main/cli.cjs');
const lockPath = join(repoRoot, 'apps/desktop/out/main/.cli-build.lock');

/** True when the bundle exists and is non-empty. */
function bundleReady(): boolean {
  try {
    return readFileSync(bundlePath, 'utf8').length > 0;
  } catch {
    return false;
  }
}

/**
 * Ensure the CLI bundle exists, building it at most once across all workers.
 * Returns the bundle path. Throws only if the build itself fails.
 */
export function ensureCliBundle(): string {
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
      // Only the CLI bundle is needed here: the full `pnpm build` also
      // rebuilds the native addon and the core host, which this test does
      // not touch.
      execSync('pnpm exec electron-vite build apps/desktop', {
        cwd: repoRoot,
        stdio: 'pipe',
      });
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
  throw new Error('CLI bundle build timed out waiting for the lock holder');
}

/** The built CLI bundle path (used by tests and the launcher contract). */
export const cliBundlePath = bundlePath;

/** True when the bundle is already present (used by tests that skip the build). */
export function cliBundleExists(): boolean {
  return existsSync(bundlePath);
}
