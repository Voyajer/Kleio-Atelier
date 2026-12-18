import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

import { coreEventSchema } from '@kleio/protocol';
import type { CoreEvent } from '@kleio/protocol';

/**
 * Regression test for the RPC wire mismatch: the main process must post the
 * FULL validated request `{id, command}` to the utility process, because
 * apps/desktop/src/core-host/index.ts parses messages with rpcRequestSchema.
 * Posting only the bare command made every UI command hang.
 */

/** Stub standing in for Electron's UtilityProcess. */
class UtilityProcessStub extends EventEmitter {
  readonly posted: unknown[] = [];
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();

  postMessage(value: unknown): void {
    this.posted.push(value);
  }

  kill(): void {
    this.emit('exit', 0);
  }
}

// vi.mock factories may only close over variables whose name starts with `mock`
// (vitest hoists the factory above module evaluation).
const mockStub: { current: UtilityProcessStub } = { current: new UtilityProcessStub() };

vi.mock('electron', () => ({
  utilityProcess: {
    fork: vi.fn(() => mockStub.current),
  },
}));

import { CoreProcess } from './core-process.js';

describe('CoreProcess', () => {
  let events: CoreEvent[];
  let core: CoreProcess;

  beforeEach(() => {
    mockStub.current = new UtilityProcessStub();
    events = [];
    core = new CoreProcess('/fake/host/index.cjs', (event) => {
      events.push(event);
    });
  });

  afterEach(() => {
    core.stop();
  });

  const getConnectionRequest = {
    id: 7,
    command: { type: 'get-connection', agentId: 'main', chatId: 'main' },
  };

  it('posts the full {id, command} request, not just the command', async () => {
    core.start();

    const promise = core.send(getConnectionRequest);
    await vi.waitFor(() => expect(mockStub.current.posted).toHaveLength(1));

    // This is the regression: the old bug posted only parsed.data.command.
    expect(mockStub.current.posted[0]).toEqual(getConnectionRequest);

    mockStub.current.emit('message', { type: 'response', id: 7, result: { ok: true } });
    await expect(promise).resolves.toEqual({ ok: true });
  });

  it('resolves the pending promise from the matching response', async () => {
    core.start();

    const promise = core.send({
      id: 42,
      command: { type: 'get-state', agentId: 'main', chatId: 'main' },
    });
    await vi.waitFor(() => expect(mockStub.current.posted).toHaveLength(1));

    // A response with a different id must not resolve our promise.
    mockStub.current.emit('message', { type: 'response', id: 1, result: { ok: true } });
    mockStub.current.emit('message', { type: 'response', id: 42, result: { ok: true } });

    await expect(promise).resolves.toEqual({ ok: true });
  });

  it('forwards valid event envelopes to onEvent', () => {
    core.start();

    const event = {
      type: 'status',
      agentId: 'main',
      chatId: 'main',
      seq: 1,
      status: 'idle',
    };
    mockStub.current.emit('message', { type: 'event', event });

    expect(events).toHaveLength(1);
    // The forwarded event must be a valid CoreEvent per the protocol schema.
    const parsed = coreEventSchema.safeParse(events[0]);
    expect(parsed.success).toBe(true);
  });

  it('returns a failure result for a malformed request without posting', async () => {
    core.start();

    const result = await core.send({ id: 1, command: { type: 'nope' } });

    expect(result).toEqual({ ok: false, code: 'invalid-command', message: 'Malformed request' });
    expect(mockStub.current.posted).toHaveLength(0);
  });

  it('emits a valid error CoreEvent when the process exits unexpectedly', async () => {
    core.start();

    const promise = core.send(getConnectionRequest);
    await vi.waitFor(() => expect(mockStub.current.posted).toHaveLength(1));

    mockStub.current.emit('exit', 1);

    // The pending request still resolves with a failure result.
    const result = await promise;
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('unknown');

    // And the renderer hears about it through onEvent.
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event?.type).toBe('error');
    if (event?.type === 'error') {
      expect(event.message).toContain('stopped unexpectedly');
      expect(event.retryable).toBe(false);
    }
    // The synthetic event must satisfy the protocol schema.
    const parsed = coreEventSchema.safeParse(event);
    expect(parsed.success).toBe(true);
  });

  it('resolves send() with a failure and emits an error event when not running', async () => {
    // Deliberately not calling start().
    const result = await core.send(getConnectionRequest);

    expect(result).toEqual({ ok: false, code: 'unknown', message: 'The core is not running' });
    expect(events).toHaveLength(1);
    const [event] = events;
    expect(event?.type).toBe('error');
    const parsed = coreEventSchema.safeParse(event);
    expect(parsed.success).toBe(true);
  });

  it('notify() posts a validated set-api-key command without waiting for a reply', () => {
    core.start();

    const posted = core.notify({
      type: 'set-api-key',
      agentId: 'main',
      chatId: 'main',
      value: 'sk-fake-test-key-12345',
    });

    expect(posted).toBe(true);
    expect(mockStub.current.posted).toHaveLength(1);
    const [message] = mockStub.current.posted as Array<{ id: number; command: unknown }>;
    // The command is posted whole; the response (if any) is simply dropped
    // because no promise is pending under the notify id.
    expect(message?.command).toMatchObject({ type: 'set-api-key' });
  });

  it('notify() refuses a malformed command without posting', () => {
    core.start();

    const posted = core.notify({ type: 'not-a-command' });

    expect(posted).toBe(false);
    expect(mockStub.current.posted).toHaveLength(0);
  });

  it('notify() fails silently when the core is not running', () => {
    const posted = core.notify({
      type: 'set-api-key',
      agentId: 'main',
      chatId: 'main',
      value: 'sk-fake-test-key-12345',
    });

    expect(posted).toBe(false);
  });
});
