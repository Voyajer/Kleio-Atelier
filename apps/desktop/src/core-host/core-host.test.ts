import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Integration test against the REAL built core host entry, without Electron.
 *
 * The host reads messages through `parentPort` from node:worker_threads, so a
 * Worker can load the built CJS bundle exactly like utilityProcess does. The
 * bundle is rebuilt in beforeAll so this never tests a stale artifact.
 *
 * Only offline commands are used here: the host's agent service performs real
 * network calls only for list-models / test-connection / send-message.
 */

const repoRoot = fileURLToPath(new URL('../../../..', import.meta.url));
const hostEntry = fileURLToPath(new URL('../../out/core-host/index.cjs', import.meta.url));

describe('core host (built entry, real agent service)', () => {
  let worker: Worker;

  beforeAll(() => {
    execSync('pnpm run build:core-host', { cwd: repoRoot, stdio: 'pipe' });
    worker = new Worker(hostEntry);
  }, 30_000);

  afterAll(async () => {
    await worker?.terminate();
  });

  /** Post one message and resolve with the next `response`-type message. */
  const request = (payload: unknown): Promise<{ id: number; result: Record<string, unknown> }> =>
    new Promise((resolve, reject) => {
      const onMessage = (message: unknown): void => {
        if (
          typeof message === 'object' &&
          message !== null &&
          (message as { type?: unknown }).type === 'response'
        ) {
          worker.off('message', onMessage);
          const response = message as { id: number; result: Record<string, unknown> };
          resolve(response);
        }
      };
      worker.on('message', onMessage);
      worker.once('error', reject);
      worker.postMessage(payload);
    });

  it('answers a full {id, command} request with ok result, config and state', async () => {
    const response = await request({
      id: 1,
      command: { type: 'get-connection', agentId: 'main', chatId: 'main' },
    });

    expect(response.id).toBe(1);
    expect(response.result.ok).toBe(true);

    const config = response.result.config as { provider: { id: string; baseUrl: string } };
    const state = response.result.state as { reachable: boolean };
    expect(config.provider.id).toBe('unsloth');
    expect(config.provider.baseUrl).toBe('http://localhost:8888/v1');
    expect(state).toEqual({ reachable: false, models: [] });
  });

  it('replies with an invalid-command failure for a bare command (the old bug)', async () => {
    // The old sender posted the bare command without the {id, command} envelope.
    // The host must reject it instead of hanging.
    const response = await request({ type: 'get-connection', agentId: 'main', chatId: 'main' });

    expect(response.result.ok).toBe(false);
    const result = response.result as { ok: boolean; code?: string };
    expect(result.code).toBe('invalid-command');
  }, 10_000);

  it('unwraps the Electron {data, ports} IPC envelope (process.parentPort delivery)', async () => {
    // Inside a real utilityProcess, process.parentPort delivers messages
    // wrapped as {data, ports}. The host must unwrap them; before the fix it
    // listened on worker_threads.parentPort, which is null there, so every
    // command hung. A Worker simulates both delivery shapes.
    const response = await request({
      data: { id: 3, command: { type: 'get-connection', agentId: 'main', chatId: 'main' } },
      ports: [],
    });

    expect(response.id).toBe(3);
    expect(response.result.ok).toBe(true);
  }, 10_000);
});
