import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

import type { Rule } from '@kleio/core';
import { coreEventSchema, rpcRequestSchema } from '@kleio/protocol';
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

  /**
   * Regression test for the dropped-event bug (stage 1.5 item 8, found by
   * driving the real window against the e2e fake server): the core host posts
   * `{type: 'event', envelope: {event}}`, so the event lives under `envelope`.
   * The old code validated the WHOLE message against `eventEnvelopeSchema`
   * (which is `{event}`), which never matched, so every core event was dropped
   * and the UI never rendered a single delta.
   *
   * This test posts the REAL wire shape the core host produces. The previous
   * version posted `{type: 'event', event}` — the bare shape — which is why it
   * passed while the app was broken: it tested a shape nothing sends.
   */
  it('forwards a real {type: event, envelope: {event}} message to onEvent', () => {
    core.start();

    const event = {
      type: 'status',
      agentId: 'main',
      chatId: 'main',
      seq: 1,
      status: 'idle',
    };
    // Exactly what apps/desktop/src/core-host/index.ts posts.
    mockStub.current.emit('message', { type: 'event', envelope: { event } });

    expect(events).toHaveLength(1);
    // The forwarded event must be a valid CoreEvent per the protocol schema.
    const parsed = coreEventSchema.safeParse(events[0]);
    expect(parsed.success).toBe(true);
  });

  it('drops a malformed event without throwing', () => {
    core.start();

    // A bare event (no envelope) must NOT be forwarded — that is the shape the
    // bug used to accept-and-mangle, and accepting it would hide the next
    // wire-shape mistake.
    mockStub.current.emit('message', {
      type: 'event',
      event: { type: 'status', agentId: 'main', chatId: 'main', seq: 1, status: 'idle' },
    });
    expect(events).toHaveLength(0);

    // An envelope that is not a valid event is dropped too.
    mockStub.current.emit('message', { type: 'event', envelope: { event: { type: 'nope' } } });
    expect(events).toHaveLength(0);
  });

  /**
   * Item 4: the core host reports a failed database open/migration with the
   * REAL reason (`{type: 'database-failed', message}`). The main process must
   * surface it as an error event so the error banner shows the real text — a
   * newer database must tell the user to run `./kleio.sh update`.
   */
  it('surfaces a database-failed message as an error event with the real reason', () => {
    core.start();

    mockStub.current.emit('message', {
      type: 'database-failed',
      message:
        'The database was created by a newer version of Kleio (schema 19; this Kleio knows 14). Update Kleio to continue: run ./kleio.sh update.',
    });

    expect(events).toHaveLength(1);
    const event = events[0]!;
    expect(event.type).toBe('error');
    if (event.type === 'error') {
      expect(event.message).toContain('./kleio.sh update');
      expect(event.code).toBe('unknown');
    }
    // The forwarded event must be a valid CoreEvent per the protocol schema.
    expect(coreEventSchema.safeParse(event).success).toBe(true);
  });

  it('ignores a malformed database-failed message without throwing', () => {
    core.start();

    // No message field, or a non-string one: nothing is emitted, no crash.
    mockStub.current.emit('message', { type: 'database-failed' });
    mockStub.current.emit('message', { type: 'database-failed', message: 42 });
    expect(events).toHaveLength(0);
  });

  /**
   * Regression test for the negative startup id (stage 1.5 item 8, found by
   * driving the real window): `rpcRequestSchema` requires a NON-NEGATIVE id, but
   * the startup namespace started at -1_000_000, so the persisted `apply-settings`
   * failed validation in the core and saved settings were discarded on every
   * start. Whatever id namespace is chosen, it must satisfy the schema.
   */
  it('posts startup commands with an id the core will accept', () => {
    core = new CoreProcess('/fake/host/index.cjs', () => undefined, {
      initialCommands: [{ type: 'get-connection', agentId: 'main', chatId: 'main' }],
    });

    core.start();
    mockStub.current.emit('message', { type: 'ready' });

    const posted = mockStub.current.posted[0];
    // This is the assertion that was missing: the core parses with
    // rpcRequestSchema, so anything it posts must survive that schema.
    const parsed = rpcRequestSchema.safeParse(posted);
    expect(parsed.success).toBe(true);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.message)).toEqual([]);
    }
  });

  /**
   * Regression test for the startup-command race (stage 1.5 item 8, found by
   * driving the real window): the persisted `apply-settings` was posted
   * synchronously after `utilityProcess.fork`, before the child had registered
   * its message listener, so it was dropped and saved settings never came back
   * after a restart. The commands must wait for the core's `ready` message.
   */
  it('holds startup commands until the core announces it is ready', () => {
    const applySettings = {
      type: 'apply-settings' as const,
      agentId: 'main',
      chatId: 'main',
      result: {
        settings: {
          provider: {
            id: 'unsloth',
            name: 'Unsloth Studio',
            type: 'openai-compatible' as const,
            baseUrl: 'http://127.0.0.1:8791/v1',
          },
          model: 'kleio-e2e-reasoning-8b',
        },
      },
    };
    const started: string[] = [];
    core = new CoreProcess('/fake/host/index.cjs', () => undefined, {
      initialCommands: [applySettings],
      onStarted: () => started.push('started'),
    });

    core.start();

    // Nothing may be posted before the child says it is listening.
    expect(mockStub.current.posted).toHaveLength(0);
    expect(started).toHaveLength(0);

    mockStub.current.emit('message', { type: 'ready' });

    expect(mockStub.current.posted).toEqual([{ id: expect.any(Number), command: applySettings }]);
    // The API key re-push must also wait for a core that can accept it.
    expect(started).toEqual(['started']);
  });

  it('flushes each startup command exactly once, in order', () => {
    core = new CoreProcess('/fake/host/index.cjs', () => undefined, {
      initialCommands: [
        { type: 'get-connection', agentId: 'main', chatId: 'main' },
        { type: 'get-state', agentId: 'main', chatId: 'main' },
      ],
    });

    core.start();
    mockStub.current.emit('message', { type: 'ready' });
    // A second `ready` (a restarted core) must not replay the old commands.
    mockStub.current.emit('message', { type: 'ready' });

    const posted = mockStub.current.posted as { command: { type: string } }[];
    expect(posted.map((entry) => entry.command.type)).toEqual(['get-connection', 'get-state']);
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

  /**
   * Stage 1.6 item 1: a key the user typed for ONE probe of an unsaved settings
   * draft must travel as a `set-api-key` instruction with `purpose: 'probe'`,
   * not through the `test-connection` command (decision 001) and not into the
   * keyring. `notify()` validates against `commandSchema`, so this also proves
   * the new `purpose` field survives that schema.
   */
  it('notify() posts a probe-purpose set-api-key command carrying the purpose', () => {
    core.start();

    const posted = core.notify({
      type: 'set-api-key',
      agentId: 'main',
      chatId: 'main',
      value: 'sk-typed-for-one-probe',
      purpose: 'probe',
    });

    expect(posted).toBe(true);
    const [message] = mockStub.current.posted as Array<{ id: number; command: unknown }>;
    // The purpose is what tells the core "consume this for one probe and drop
    // it" instead of "store it as the key chat uses".
    expect(message?.command).toMatchObject({ type: 'set-api-key', purpose: 'probe' });
    // And it must survive the schema the core host parses with.
    expect(rpcRequestSchema.safeParse({ id: message?.id, command: message?.command }).success).toBe(
      true,
    );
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

  /**
   * Stage 2d item 2: the core host reports rule changes here so the main
   * process can persist them. Validated before use: a malformed message is
   * ignored. The wire shape is the ruleSchema array (same as apply-rules).
   */
  it('forwards a rules-changed message to onRulesChanged when the rules are valid', () => {
    const rules: Rule[] = [
      { id: 'rule-1', words: ['echo', 'hi'], decision: 'always', tool: 'terminal', createdAt: 1 },
    ];
    let received: Rule[] | undefined;
    core = new CoreProcess('/fake/host/index.cjs', () => undefined, {
      onRulesChanged: (next) => {
        received = next;
      },
    });

    core.start();
    mockStub.current.emit('message', { type: 'rules-changed', rules });

    expect(received).toEqual(rules);
  });

  it('ignores a malformed rules-changed message without throwing', () => {
    let received: Rule[] | undefined;
    core = new CoreProcess('/fake/host/index.cjs', () => undefined, {
      onRulesChanged: (next) => {
        received = next;
      },
    });

    core.start();
    // A message with no rules field must NOT be forwarded — the wire shape
    // is `{rules: [...]}`, so accepting a missing or malformed array would
    // hide the next wire-shape mistake.
    mockStub.current.emit('message', { type: 'rules-changed' });
    expect(received).toBeUndefined();

    // A rules field that is not an array of valid rules is dropped too.
    mockStub.current.emit('message', { type: 'rules-changed', rules: 'not-an-array' });
    expect(received).toBeUndefined();

    // An array with an invalid rule is dropped too (words must be non-empty).
    mockStub.current.emit('message', {
      type: 'rules-changed',
      rules: [{ id: 'rule-1', words: [], decision: 'always', tool: 'terminal', createdAt: 1 }],
    });
    expect(received).toBeUndefined();
  });
});
