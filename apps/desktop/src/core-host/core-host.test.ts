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

  it('applies a persisted config sent as apply-settings before any UI command', async () => {
    // Regression for the original problem: a saved config was lost on restart.
    // The main process reads the file and hands it to the core with
    // apply-settings; the core must then serve it to get-connection.
    const response = await request({
      id: 4,
      command: {
        type: 'apply-settings',
        agentId: 'main',
        chatId: 'main',
        result: {
          settings: {
            provider: {
              id: 'unsloth',
              name: 'Saved Studio',
              type: 'openai-compatible',
              baseUrl: 'http://saved:4321/v1',
            },
            model: 'saved-model',
          },
        },
      },
    });
    expect(response.result.ok).toBe(true);

    const connection = await request({
      id: 5,
      command: { type: 'get-connection', agentId: 'main', chatId: 'main' },
    });
    const config = connection.result.config as { provider: { baseUrl: string }; model: string };
    expect(config.provider.baseUrl).toBe('http://saved:4321/v1');
    expect(config.model).toBe('saved-model');
  }, 10_000);

  /**
   * The host must announce that it is listening (stage 1.5 item 8).
   *
   * The main process holds its startup commands — the persisted
   * `apply-settings` — until this arrives, because `utilityProcess.fork`
   * returns before the child module has run and a message posted synchronously
   * after the fork can reach a child with no `message` listener yet. Without
   * the announcement the saved settings are dropped on every start.
   *
   * The order matters as much as the fact: `ready` must come AFTER the
   * listener is registered, so the test asserts a real command posted
   * immediately after `ready` is answered rather than merely that a message
   * of that type appears.
   */
  it('announces ready once the listener is registered, then serves commands', async () => {
    const worker = new Worker(hostEntry);
    const seen: Array<{ type?: unknown }> = [];
    let ready = false;
    let commandsAfterReady: number | null = null;

    try {
      await new Promise<void>((resolve, reject) => {
        const onMessage = (message: unknown): void => {
          const record = message as { type?: unknown };
          seen.push(record);

          if (record.type === 'ready') {
            ready = true;
            // Prove the listener is live the moment `ready` is seen: this is
            // the exact gap the fix closes.
            worker.postMessage({
              id: 7,
              command: { type: 'get-connection', agentId: 'main', chatId: 'main' },
            });
            return;
          }

          if (record.type === 'response' && ready && commandsAfterReady === null) {
            commandsAfterReady = (record as { id?: unknown }).id as number;
            worker.off('message', onMessage);
            resolve();
          }
        };

        worker.on('message', onMessage);
        worker.once('error', reject);
      });

      expect(ready).toBe(true);
      // Exactly one announcement, and it is the first thing the host says.
      expect(seen.filter((entry) => entry.type === 'ready')).toHaveLength(1);
      expect(seen[0]?.type).toBe('ready');
      // The command posted after `ready` was answered, with its own id.
      expect(commandsAfterReady).toBe(7);
    } finally {
      await worker.terminate();
    }
  }, 20_000);

  it('keeps the defaults and emits settings-load-failed for a corrupt apply-settings', async () => {
    const events: Array<Record<string, unknown>> = [];
    const worker = new Worker(hostEntry);
    worker.on('message', (message: unknown) => {
      if (
        typeof message === 'object' &&
        message !== null &&
        (message as { type?: unknown }).type === 'event'
      ) {
        events.push(message as Record<string, unknown>);
      }
    });

    worker.postMessage({
      id: 6,
      command: {
        type: 'apply-settings',
        agentId: 'main',
        chatId: 'main',
        result: { settingsProblem: { code: 'invalid', message: 'Unexpected token' } },
      },
    });

    // Wait for the event to arrive.
    await new Promise((resolve) => setTimeout(resolve, 200));
    await worker.terminate();

    const notice = events.find(
      (event) =>
        (event.envelope as { event?: { type?: string } })?.event?.type === 'settings-load-failed',
    );
    expect(notice).toBeDefined();
    const envelope = notice?.envelope as { event: { type: string; problem: { code: string } } };
    expect(envelope.event.type).toBe('settings-load-failed');
    expect(envelope.event.problem.code).toBe('invalid');
  }, 15_000);

  /**
   * Stage 2a item 2: the `stop-all` command is what the main process posts
   * when the control socket receives `stop`. It must be answered with ok and
   * must not disturb the service — the emergency stop aborts every running
   * turn and cancels pending approvals, which with nothing running is a no-op.
   */
  it('answers the stop-all command with ok', async () => {
    const response = await request({
      id: 8,
      command: { type: 'stop-all', agentId: 'main', chatId: 'main' },
    });

    expect(response.id).toBe(8);
    expect(response.result.ok).toBe(true);
  }, 10_000);
});
