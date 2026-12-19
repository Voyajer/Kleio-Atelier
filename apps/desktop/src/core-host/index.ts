/**
 * Entry point for the core `utilityProcess`. It owns the agent service and
 * forwards every core event to the main process, which relays it to the renderer.
 *
 * This file runs in a separate process with no Electron renderer APIs, which is
 * the point: the core never learns about the UI (DESIGN.md section 1).
 */
import { createAgentService } from '@kleio/core';
import { eventEnvelopeSchema, rpcRequestSchema } from '@kleio/protocol';
import type { CommandResult, ConnectionConfig, CoreEvent } from '@kleio/protocol';

/**
 * Message port for talking to the main process. Inside an Electron
 * utilityProcess, `node:worker_threads.parentPort` is null — Electron
 * exposes the port as `process.parentPort` instead (verified with a probe
 * script on Electron 45; the old code used only the worker_threads port, so
 * every command silently hung in the real app). A plain
 * `node:worker_threads.Worker` (used by the integration test) provides only
 * the worker_threads port, so accept either. On process.parentPort the
 * payload arrives wrapped as Electron's `{data, ports}` IPC message.
 */
interface PortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (message: never) => void): unknown;
}

interface WorkerThreadsModule {
  parentPort: PortLike | null;
}

/** Load worker_threads defensively; it may not exist in every embedder. */
function workerThreadsPort(): PortLike | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const wt = require('node:worker_threads') as WorkerThreadsModule;
    return wt.parentPort;
  } catch {
    return null;
  }
}

const workerPort = workerThreadsPort();
const electronPort = (process as unknown as { parentPort?: PortLike }).parentPort ?? null;

/** Unwrap Electron's `{data, ports}` IPC envelope if present. */
function unwrap(message: unknown): unknown {
  if (
    typeof message === 'object' &&
    message !== null &&
    'data' in message &&
    typeof (message as { data: unknown }).data !== 'undefined'
  ) {
    return (message as { data: unknown }).data;
  }
  return message;
}

function postToMain(message: unknown): void {
  if (workerPort) workerPort.postMessage(message);
  else electronPort?.postMessage(message);
}

const inboundPort: PortLike | null = workerPort ?? electronPort;

interface HostResponse {
  type: 'response';
  id: number;
  result: CommandResult;
}

interface HostEvent {
  type: 'event';
  envelope: unknown;
}

const service = createAgentService({
  emit: (event: CoreEvent) => {
    const envelope = eventEnvelopeSchema.parse({ event });
    postToMain({ type: 'event', envelope } satisfies HostEvent);
  },
  // Report config changes to the main process so it can persist them. The
  // main process owns the settings file (DESIGN.md section 3: the core never
  // touches Node fs).
  onConfigChange: (config: ConnectionConfig) => {
    postToMain({ type: 'config-changed', config });
  },
});

inboundPort?.on('message', ((message: unknown) => {
  void handleMessage(unwrap(message));
}) as (message: never) => void);

/**
 * Announce that this host is listening, AFTER the listener above is registered.
 *
 * The main process holds its startup commands (the persisted `apply-settings`)
 * until this arrives: `utilityProcess.fork` returns before this module has run,
 * so a command posted synchronously after the fork can be delivered to a child
 * with no listener yet and is silently dropped. That is why saved settings
 * stopped being applied on every start (found by driving the real window, stage
 * 1.5 item 8). Without a port there is nobody to announce to.
 */
if (inboundPort) {
  postToMain({ type: 'ready' });
}

async function handleMessage(message: unknown): Promise<void> {
  const parsed = rpcRequestSchema.safeParse(message);
  if (!parsed.success) {
    postToMain({
      type: 'response',
      id: -1,
      result: {
        ok: false,
        code: 'invalid-command',
        message: 'Malformed request sent to the core',
      },
    } satisfies HostResponse);
    return;
  }

  const result = await service.handle(parsed.data.command);
  postToMain({
    type: 'response',
    id: parsed.data.id,
    result,
  } satisfies HostResponse);
}

// The utility process stays alive until the main process closes it.
process.on('SIGTERM', () => {
  process.exit(0);
});
