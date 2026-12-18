/**
 * Entry point for the core `utilityProcess`. It owns the agent service and
 * forwards every core event to the main process, which relays it to the renderer.
 *
 * This file runs in a separate process with no Electron renderer APIs, which is
 * the point: the core never learns about the UI (DESIGN.md section 1).
 */
import { parentPort } from 'node:worker_threads';

import { createAgentService } from '@kleio/core';
import { eventEnvelopeSchema, rpcRequestSchema } from '@kleio/protocol';
import type { CommandResult, CoreEvent } from '@kleio/protocol';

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
    parentPort?.postMessage({ type: 'event', envelope } satisfies HostEvent);
  },
});

parentPort?.on('message', (message: unknown) => {
  void handleMessage(message);
});

async function handleMessage(message: unknown): Promise<void> {
  const parsed = rpcRequestSchema.safeParse(message);
  if (!parsed.success) {
    parentPort?.postMessage({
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
  parentPort?.postMessage({
    type: 'response',
    id: parsed.data.id,
    result,
  } satisfies HostResponse);
}

// The utility process stays alive until the main process closes it.
process.on('SIGTERM', () => {
  process.exit(0);
});
