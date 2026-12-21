/**
 * Integration test for the REAL node-pty host (stage 2c item 1, decision 011).
 *
 * This is the desktop side of the injected boundary: the host implements the
 * core's `PtyHost` interface on top of the native node-pty addon (Electron's
 * ABI, rebuilt by `pnpm run rebuild:native`). The test drives a REAL bash
 * through the host — spawn, write, output, interrupt, kill — with a TEMP
 * data dir (never the user's real `~/.local/share/kleio`), and asserts the
 * rcfile the host writes under it.
 *
 * Only offline, harmless commands are used: echo / printf / ls. No sudo, no
 * network, no writes outside the temp dir. The sudo sentinel test is item 3
 * and must use a fake program, never real sudo.
 */

import { execSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ensureCoreHostBundle } from './build-core-host.js';
import { createNodePtyHost } from './node-pty-host.js';

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));

/**
 * Rebuild the native addon for the RUNTIME this test runs on — but ONLY when
 * the current binary does not load. `pnpm run rebuild:native` targets
 * Electron's ABI, so running it unconditionally would (a) leave the addon
 * unusable for the plain-Node vitest runner and (b) race the sibling
 * core-host.test.ts, which loads the built bundle (and therefore the addon)
 * in its own beforeAll while this rebuild is mid-flight. The conditional
 * rebuild keeps the two test files independent: under plain Node the
 * installed/prebuilt addon loads and nothing is rebuilt; under Electron the
 * rebuild runs once and the addon matches the runtime.
 */
function ensureAddon(): void {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require(`${repoRoot}/node_modules/node-pty`);
  } catch {
    execSync('pnpm run rebuild:native', { cwd: repoRoot, stdio: 'pipe' });
  }
}

/** Wait until `predicate` holds or the deadline passes. */
async function waitFor(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

describe('node-pty host (real bash, temp data dir)', () => {
  let dataDir: string;
  let host: ReturnType<typeof createNodePtyHost>;
  let handle: unknown;

  beforeAll(() => {
    // The native addon must load for the RUNTIME this test runs on. Under
    // plain Node (the vitest runner) the installed/prebuilt addon is used;
    // under Electron the conditional rebuild produces the matching .node.
    ensureAddon();
    dataDir = mkdtempSync(join(tmpdir(), 'kleio-pty-test-'));
    host = createNodePtyHost(dataDir);
  }, 120_000);

  afterAll(() => {
    if (handle !== undefined) {
      try {
        host.kill(handle as never);
      } catch {
        // Already dead.
      }
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('spawns bash, writes a command, and receives its output', async () => {
    let out = '';
    handle = host.spawn({
      file: '/bin/bash',
      args: ['-i'],
      cols: 80,
      rows: 24,
      cwd: tmpdir(),
      env: { TERM: 'xterm-256color', KLEIO_TERMINAL_ID: 'term-test-1' },
    });
    const subscription = host.onData(handle as never, (data) => {
      out += data;
    });
    host.write(handle as never, 'echo PTY-HOST-OK-$((40+2))\n');

    const ok = await waitFor(() => out.includes('PTY-HOST-OK-42'), 8000);
    host.dispose(subscription as never);
    expect(ok).toBe(true);
  }, 15_000);

  it('writes the rcfile the manager generated under the data dir', () => {
    const rcfile = join(dataDir, 'terminal', 'rc-term-test-1.sh');
    const content = readFileSync(rcfile, 'utf8');
    expect(content).toContain('export KLEIO_AGENT=1');
    expect(content).toContain('KLEIO-PROMPT-START');
    expect(content).toContain('PROMPT_COMMAND');
  });

  it('resize reaches the pty (no throw)', () => {
    expect(() => host.resize(handle as never, 100, 30)).not.toThrow();
  });

  it('interrupt sends Ctrl-C and leaves the shell open', async () => {
    let out = '';
    const localHandle = host.spawn({
      file: '/bin/bash',
      args: ['-i'],
      cols: 80,
      rows: 24,
      cwd: tmpdir(),
      env: { TERM: 'xterm-256color', KLEIO_TERMINAL_ID: 'term-test-2' },
    });
    const subscription = host.onData(localHandle as never, (data) => {
      out += data;
    });
    host.write(localHandle as never, 'sleep 30\n');
    // Let the sleep start, then interrupt it.
    await new Promise((resolve) => setTimeout(resolve, 200));
    host.interrupt(localHandle as never);
    // The shell survives: a later command still answers.
    host.write(localHandle as never, 'echo AFTER-C\n');
    const ok = await waitFor(() => out.includes('AFTER-C'), 8000);
    host.dispose(subscription as never);
    host.kill(localHandle as never);
    expect(ok).toBe(true);
  }, 15_000);

  it('kill closes the pty and the exit notification fires', async () => {
    let exited = false;
    const localHandle = host.spawn({
      file: '/bin/bash',
      args: ['-i'],
      cols: 80,
      rows: 24,
      cwd: tmpdir(),
      env: { TERM: 'xterm-256color', KLEIO_TERMINAL_ID: 'term-test-3' },
    });
    const exitSub = host.onExit(localHandle as never, () => {
      exited = true;
    });
    host.write(localHandle as never, 'echo bye\n');
    await new Promise((resolve) => setTimeout(resolve, 200));
    host.kill(localHandle as never);
    const ok = await waitFor(() => exited, 5000);
    host.dispose(exitSub as never);
    expect(ok).toBe(true);
  }, 15_000);

  it('the built core-host bundle loads and refuses an unknown terminal', async () => {
    // The bundle is the production artifact: it must load under this runtime
    // (node-pty resolves at require time) and answer a terminal-input for an
    // unknown terminal with a clean refusal — the manager is wired in.
    const { Worker } = await import('node:worker_threads');
    // Shared, lock-guarded build: core-host.test.ts may be building the same
    // bundle in a parallel worker right now (emptyOutDir would delete it
    // mid-read otherwise).
    const hostPath = ensureCoreHostBundle();
    const worker = new Worker(hostPath, {
      env: { ...process.env, KLEIO_DATA_DIR: dataDir },
    });
    try {
      const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('host did not answer')), 15_000);
        worker.on('message', (message: unknown) => {
          const record = message as { type?: unknown; result?: unknown };
          if (record?.type === 'response') {
            clearTimeout(timeout);
            resolve(record.result as Record<string, unknown>);
          }
        });
        worker.on('error', reject);
        worker.on('message', (message: unknown) => {
          const record = message as { type?: unknown };
          if (record?.type === 'ready') {
            worker.postMessage({
              id: 1,
              command: {
                type: 'terminal-input',
                agentId: 'main',
                chatId: 'main',
                terminalId: 'term-unknown',
                text: 'echo x\n',
              },
            });
          }
        });
      });
      expect(response.ok).toBe(false);
      expect(response.message).toContain('unknown terminal');
    } finally {
      await worker.terminate();
    }
  }, 60_000);
});
