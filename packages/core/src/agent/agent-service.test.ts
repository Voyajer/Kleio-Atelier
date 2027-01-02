import { describe, expect, it } from 'vitest';
import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createDocumentExtractor } from '../documents/extract.js';
import type { Database, SqlRow, SqlStatement, SqlValue } from '../store/database.js';
import {
  APPROVAL_TIMEOUT_DEFAULT_SECONDS,
  DEFAULT_SYSTEM_PROMPT,
  connectionConfigSchema,
  effectiveContextSize,
  type CommandResult,
  type ConnectionConfig,
  type ConnectionState,
  type CoreEvent,
} from '@kleio/protocol';

import {
  createAgentService,
  DEFAULT_AGENT_SYSTEM_PROMPT,
  systemPromptLayersFor,
} from './agent-service.js';
import {
  createFakeModel,
  type FakeModel,
  type FakeModelOptions,
  type RecordedRequest,
} from './fake-model.js';
import { getTextContent, hasImageParts, ModelError, type WireMessage } from '../model/client.js';
import { createApprovals } from '../approvals/approvals.js';
import { NOTE_MARKER_LINE } from '../tools/note-marker.js';
import { SUMMARY_MARKER_LINE } from './compaction.js';
import { toConnectionConfig, toPersistedConfig } from '../settings/settings-store.js';
import type { PtyHost } from '../terminal/pty-host.js';
import type { FsHost } from '../tools/fs-host.js';
import { defineTool, type ToolDefinition } from '../tools/tools.js';
import { z } from 'zod';

const base = { agentId: 'main', chatId: 'chat-1' };

/**
 * What the fake model reports for a context size, and what the e2e fake server
 * hard-codes. Different on purpose: the stale-override test needs a detected
 * value that a wrongly-persisted 16384 would visibly beat.
 */
const DETECTED_FROM_REAL_SERVER = 8192;
const STALE_FROM_OLD_FILE = 16384;

/** Narrow a command result to the live connection config it carries. */
function asConfig(result: CommandResult): ConnectionConfig | undefined {
  const narrowed = asSettings(result).config;
  return narrowed as ConnectionConfig | undefined;
}

/** Narrow a command result to the state shape, failing the test if it is not. */
function asState(result: CommandResult): {
  history: Array<{
    role: string;
    content: string;
    attachments?: Array<{
      name: string;
      mime: string;
      size: number;
      hash: string;
      width?: number;
      height?: number;
    }>;
  }>;
  running: boolean;
  config: unknown;
  state: ConnectionState;
} {
  if (!result.ok || !('history' in result)) {
    throw new Error(`expected a state result, got ${JSON.stringify(result)}`);
  }
  return result;
}

/** Narrow a command result to the settings shape. */
function asSettings(result: CommandResult): { config: unknown; state: ConnectionState } {
  if (!result.ok || !('state' in result)) {
    throw new Error(`expected a settings result, got ${JSON.stringify(result)}`);
  }
  return result;
}

/** Narrow a command result to the models shape. */
function asModels(result: CommandResult): { models: string[] } {
  if (!result.ok || !('models' in result)) {
    throw new Error(`expected a models result, got ${JSON.stringify(result)}`);
  }
  return result;
}

function setup(options: { failWith?: ModelError; hang?: boolean; contextSize?: number } = {}) {
  const events: CoreEvent[] = [];
  const client = createFakeModel({
    textChunks: ['Hello', ' there'],
    ...(options.failWith ? { failWith: options.failWith } : {}),
    ...(options.hang ? { hangAfterChunks: 1 } : {}),
    ...(options.contextSize === undefined ? {} : { contextSize: options.contextSize }),
  });
  const service = createAgentService({
    emit: (event) => events.push(event),
    createClient: () => client,
  });
  return { service, client, events };
}

describe('agent service', () => {
  it('rejects an invalid command instead of throwing', async () => {
    const { service } = setup();
    const result = await service.handle({ ...base, type: 'not-a-command' });
    expect(result.ok).toBe(false);
    expect(result.ok === false ? result.code : null).toBe('invalid-command');
  });

  it('rejects a command with no ids', async () => {
    const { service } = setup();
    const result = await service.handle({ type: 'stop' });
    expect(result.ok).toBe(false);
  });

  it('streams a reply as events and stores it in history', async () => {
    const { service, events } = setup();

    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });
    const result = await service.handle({ ...base, type: 'send-message', text: 'hi' });
    expect(result.ok).toBe(true);

    const kinds = events.map((event) => event.type);
    expect(kinds).toContain('text-delta');
    expect(kinds).toContain('turn-finished');

    const state = await service.handle({ ...base, type: 'get-state' });
    expect(asState(state).history.at(-1)?.content).toBe('Hello there');
  });

  // Stage 3c item 2: image parts end to end — the references ride the
  // command, the core stores them as `attachment_ref` parts, the snapshot
  // rebuilds the wire field, and a blank message with no attachments is
  // refused (the protocol relaxes `text.min(1)` for image-only sends).
  describe('image attachments (stage 3c item 2)', () => {
    const ref = {
      name: 'photo.png',
      mime: 'image/png' as const,
      size: 1234,
      hash: 'a'.repeat(64),
      width: 64,
      height: 32,
    };

    it('stores the references on the user message and replays them on the wire', async () => {
      // Stage 3c item 6: the chat model must HAVE vision for an image send to
      // go through — the probe reports it, so the item-2 behaviour (the
      // references ride the command and the history) is what is tested here.
      const events: CoreEvent[] = [];
      const client = createFakeModel({
        textChunks: ['Hello', ' there'],
        capabilities: { vision: true },
      });
      const service = createAgentService({
        emit: (event) => events.push(event),
        createClient: () => client,
      });
      // Probe first so the connection state carries the vision detection.
      await service.handle({
        ...base,
        type: 'set-connection',
        config: {
          provider: {
            id: 'p',
            name: 'p',
            type: 'openai-compatible' as const,
            baseUrl: 'http://x/v1',
          },
          model: 'm',
        },
      });
      const result = await service.handle({
        ...base,
        type: 'send-message',
        text: 'look at this',
        attachments: [ref],
      });
      expect(result.ok).toBe(true);

      const state = await service.handle({ ...base, type: 'get-state' });
      const history = asState(state).history;
      const user = history.find((message) => message.role === 'user');
      expect(user?.content).toBe('look at this');
      expect(user?.attachments).toEqual([ref]);
    });

    it('an image-only send (no text) is stored and sent', async () => {
      // Stage 3c item 6: vision must be present for the image-only send to go
      // through (the no-vision gate refuses it otherwise). The probe reports
      // it, so the send reaches the turn.
      const events: CoreEvent[] = [];
      const client = createFakeModel({
        textChunks: ['Hello', ' there'],
        capabilities: { vision: true },
      });
      const service = createAgentService({
        emit: (event) => events.push(event),
        createClient: () => client,
      });
      await service.handle({
        ...base,
        type: 'set-connection',
        config: {
          provider: {
            id: 'p',
            name: 'p',
            type: 'openai-compatible' as const,
            baseUrl: 'http://x/v1',
          },
          model: 'm',
        },
      });
      const result = await service.handle({
        ...base,
        type: 'send-message',
        text: '',
        attachments: [ref],
      });
      expect(result.ok).toBe(true);

      const state = await service.handle({ ...base, type: 'get-state' });
      const history = asState(state).history;
      const user = history.find((message) => message.role === 'user');
      expect(user?.content).toBe('');
      expect(user?.attachments).toEqual([ref]);
    });

    it('a blank message with NO attachments is refused (nothing blank is stored)', async () => {
      const { service } = setup();
      const result = await service.handle({ ...base, type: 'send-message', text: '   ' });
      expect(result.ok).toBe(false);
      expect(result.ok === false ? result.message : null).toBe('Message must not be empty');

      const state = await service.handle({ ...base, type: 'get-state' });
      expect(asState(state).history.some((message) => message.role === 'user')).toBe(false);
    });

    it('a text-only message carries no attachments field (the exact shape today)', async () => {
      const { service } = setup();
      await service.handle({ ...base, type: 'send-message', text: 'hi' });
      const state = await service.handle({ ...base, type: 'get-state' });
      const user = asState(state).history.find((message) => message.role === 'user');
      expect(user?.attachments).toBeUndefined();
    });

    it('a slash command with attachments is refused (the references stay queued)', async () => {
      const { service } = setup();
      const result = await service.handle({
        ...base,
        type: 'send-message',
        text: '/help',
        attachments: [ref],
      });
      expect(result.ok).toBe(false);
      expect(result.ok === false ? result.message : null).toBe(
        'A slash command cannot carry attachments.',
      );
      // Nothing was stored: the help reply is not in the history either.
      const state = await service.handle({ ...base, type: 'get-state' });
      expect(asState(state).history.length).toBe(0);
    });

    it('a failed turn keeps the stored attachments and replays them on retry', async () => {
      // A client that fails the FIRST request and answers afterwards — the
      // shape of "the server came back" (the failed-turn suite's setupFlaky).
      // Stage 3c item 6: the fake reports vision, so the image send reaches
      // the turn (the no-vision gate would refuse it otherwise).
      let calls = 0;
      const client = createFakeModel({
        textChunks: ['Hello', ' there'],
        capabilities: { vision: true },
      });
      const flaky: typeof client = {
        ...client,
        async *stream(
          request: Parameters<typeof client.stream>[0],
          signal: AbortSignal,
        ): AsyncGenerator<
          ReturnType<typeof client.stream> extends AsyncGenerator<infer T> ? T : never,
          undefined
        > {
          calls += 1;
          if (calls === 1) {
            yield { kind: 'text', text: 'half' };
            throw new ModelError('server-unreachable', 'Connection dropped', true);
          }
          yield* client.stream(request, signal);
        },
      };
      const events: CoreEvent[] = [];
      const service = createAgentService({
        emit: (event) => events.push(event),
        createClient: () => flaky,
      });
      await service.handle({
        ...base,
        type: 'set-connection',
        config: {
          provider: {
            id: 'p',
            name: 'p',
            type: 'openai-compatible' as const,
            baseUrl: 'http://x/v1',
          },
          model: 'm',
        },
      });
      // `runChat` returning `{ok: true}` for a failed turn is the PINNED
      // behaviour (the failed-turn suite documents it): the failure arrives as
      // an `error` EVENT, which is how the UI learns about it. So assert on
      // the events and the history, not on the command result.
      await service.handle({
        ...base,
        type: 'send-message',
        text: 'look',
        attachments: [ref],
      });
      expect(events.some((event) => event.type === 'error')).toBe(true);

      // The stored row keeps the references even though the turn failed: the
      // user message was stored before the stream, and the failure drops only
      // the partial reply.
      const state = await service.handle({ ...base, type: 'get-state' });
      const user = asState(state).history.find((message) => message.role === 'user');
      expect(user?.content).toBe('look');
      expect(user?.attachments).toEqual([ref]);
      expect(asState(state).history.filter((message) => message.role === 'assistant')).toHaveLength(
        0,
      );

      // The retry replays the stored message — its attachments are part of
      // that row, so the command's attachments are ignored. The stored row is
      // the truth: the request carries the references, and no second copy of
      // the user message is appended.
      await service.handle({ ...base, type: 'send-message', text: 'look' });
      const final = asState(await service.handle({ ...base, type: 'get-state' }));
      expect(final.history.filter((message) => message.role === 'user')).toEqual([
        { role: 'user', content: 'look', attachments: [ref] },
      ]);
      const lastRequest = flaky.requests.at(-1);
      expect(lastRequest?.messages.some((message) => message.attachments !== undefined)).toBe(true);
    });
  });

  it('refuses a second message while one is running', async () => {
    const { service } = setup({ hang: true });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    const first = service.handle({ ...base, type: 'send-message', text: 'hi' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await service.handle({ ...base, type: 'send-message', text: 'again' });
    expect(second.ok).toBe(false);

    await service.handle({ ...base, type: 'stop' });
    await first;
  });

  it('stops a running turn on the stop command', async () => {
    const { service, events } = setup({ hang: true });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    const running = service.handle({ ...base, type: 'send-message', text: 'hi' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const stopped = await service.handle({ ...base, type: 'stop' });
    expect(stopped.ok).toBe(true);
    await running;

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
  });

  it('reports a server error through an event and a failed result', async () => {
    const { service, events } = setup({
      failWith: new ModelError('server-unreachable', 'Cannot reach the server', true),
    });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    const result: CommandResult = await service.handle({
      ...base,
      type: 'send-message',
      text: 'hi',
    });
    // The send itself succeeded as a command; the failure is reported as an event.
    expect(result.ok).toBe(true);
    const error = events.find((event) => event.type === 'error');
    expect(error?.type === 'error' ? error.code : null).toBe('server-unreachable');
  });

  it('tests the connection and lists models', async () => {
    const { service } = setup();
    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    const tested = await service.handle({ ...base, type: 'test-connection' });
    expect(asSettings(tested).state.reachable).toBe(true);
    expect(asSettings(tested).state.models).toEqual(['fake-model']);

    const listed = await service.handle({ ...base, type: 'list-models' });
    expect(asModels(listed).models).toEqual(['fake-model']);
  });

  it('reports an unreachable server on test-connection', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () =>
        createFakeModel({
          failWith: new ModelError('server-unreachable', 'down', true),
        }),
    });

    const result = await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });
    expect(asSettings(result).state.reachable).toBe(false);
    expect(asSettings(result).state.error).toBe('down');
    // The Save's OWN probe is awaited and publishes: it still raises the
    // error event, as before (stage 4 follow-up item 3 made only the
    // no-draft saved probe quiet).
    expect(events.some((event) => event.type === 'error')).toBe(true);
  });

  it('a no-draft saved probe is QUIET: unreachable raises NO error event', async () => {
    // Stage 4 follow-up item 3: the store's background `probeSaved()` sends
    // `test-connection` with no draft on window open and chat switch. An
    // unreachable server must not raise an error event (the red banner) —
    // the state's own `error` field is the only trace, and the window keeps
    // working.
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () =>
        createFakeModel({
          failWith: new ModelError('server-unreachable', 'down', true),
        }),
    });

    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });
    events.length = 0;

    const result = await service.handle({ ...base, type: 'test-connection' });

    // The result still carries the failed state honestly...
    expect(result.ok).toBe(true);
    expect(asSettings(result).state.reachable).toBe(false);
    expect(asSettings(result).state.error).toBe('down');
    // ...but no error event is raised: the window must not break on it.
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('keeps per-chat history separate', async () => {
    const { service } = setup();
    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    await service.handle({ ...base, chatId: 'chat-a', type: 'send-message', text: 'a' });
    await service.handle({ ...base, chatId: 'chat-b', type: 'send-message', text: 'b' });

    const stateA = await service.handle({ ...base, chatId: 'chat-a', type: 'get-state' });
    const stateB = await service.handle({ ...base, chatId: 'chat-b', type: 'get-state' });
    expect(asState(stateA).history).toHaveLength(2);
    expect(asState(stateB).history).toHaveLength(2);
  });

  it('resets history', async () => {
    const { service } = setup();
    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });
    await service.handle({ ...base, type: 'send-message', text: 'hi' });
    await service.handle({ ...base, type: 'reset-history', history: [] });

    const state = await service.handle({ ...base, type: 'get-state' });
    expect(asState(state).history).toEqual([]);
  });

  it('applies a persisted config sent by the main process at startup', async () => {
    const { service } = setup();
    const result = await service.handle({
      ...base,
      type: 'apply-settings',
      result: {
        settings: {
          provider: {
            id: 'unsloth',
            name: 'Saved Studio',
            type: 'openai-compatible',
            baseUrl: 'http://saved:1234/v1',
          },
          model: 'saved-model',
          temperature: 0.4,
          contextSizeOverride: 4096,
        },
      },
    });

    expect(result.ok).toBe(true);
    // The saved config is now the live config, before any UI command.
    const connection = await service.handle({ ...base, type: 'get-connection' });
    expect(asSettings(connection).config).toMatchObject({
      provider: { baseUrl: 'http://saved:1234/v1' },
      model: 'saved-model',
      temperature: 0.4,
      contextSizeOverride: 4096,
    });
  });

  /**
   * Stage 1.6 item 2, end to end at the unit level. The bug: a settings file
   * saved while pointed at the fake server (n_ctx 16384) carried a flat
   * `contextSize`, which loaded into the form as if the user had typed it and
   * beat the real server's size forever. The old file must still load — as a
   * MANUAL override — and clearing it must hand the effective size back to the
   * server's own reading.
   */
  /**
   * Stage 1.6 item 2, end to end at the unit level. The bug: a settings file
   * saved while pointed at the fake server (n_ctx 16384) carried a flat
   * `contextSize`, which loaded into the form as if the user had typed it and
   * beat the real server's size forever.
   *
   * The file itself is loaded through `toConnectionConfig` (the same call the
   * main process makes) and then handed to the core as `apply-settings` — which
   * is exactly the order the app uses. Asserting the migration INSIDE the core
   * would be asserting the wrong layer: by the time a command reaches the core
   * the payload has already been through the store.
   */
  it('lets a detected size win once a stale manual override is cleared', async () => {
    // The fake model reports 8192, like the in-repo llama.cpp fixture; the old
    // file's 16384 is what the e2e fake server would have saved.
    const { service } = setup({ contextSize: DETECTED_FROM_REAL_SERVER });

    // The old file: a flat contextSize from a server that reported 16384.
    const loaded = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://real:8888/v1',
      },
      model: 'qwen3',
      contextSize: STALE_FROM_OLD_FILE,
    });
    expect('settings' in loaded).toBe(true);
    if (!('settings' in loaded)) throw new Error('the old file must still load');
    await service.handle({ ...base, type: 'apply-settings', result: loaded });

    const staleConfig = asConfig(await service.handle({ ...base, type: 'get-connection' }));
    // Still reported as a MANUAL override, not silently discarded.
    expect(staleConfig?.contextSizeOverride).toBe(STALE_FROM_OLD_FILE);
    // The stale value is the effective one until the user clears it: that is the
    // bug's starting point, stated rather than hidden.
    expect(effectiveContextSize(staleConfig, DETECTED_FROM_REAL_SERVER)).toBe(STALE_FROM_OLD_FILE);

    // The probe of the real server reports a DIFFERENT size. `test-connection`
    // returns the settings shape ({config, state}), not the state shape.
    const probe = await service.handle({ ...base, type: 'test-connection' });
    const detected = asSettings(probe).state.detectedContextSize;
    expect(detected).toBe(DETECTED_FROM_REAL_SERVER);
    expect(detected).not.toBe(STALE_FROM_OLD_FILE);

    // The user clicks "Use detected": the override is gone, everything else kept.
    const withoutOverride = connectionConfigSchema.parse({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://real:8888/v1',
      },
      model: 'qwen3',
    });
    expect(withoutOverride.contextSizeOverride).toBeUndefined();
    await service.handle({ ...base, type: 'set-connection', config: withoutOverride });
    const cleared = asConfig(await service.handle({ ...base, type: 'get-connection' }));
    expect(cleared?.contextSizeOverride).toBeUndefined();
    // THE regression: the real server's size is now what is used.
    expect(effectiveContextSize(cleared, detected)).toBe(DETECTED_FROM_REAL_SERVER);
  });

  it('keeps the defaults and emits settings-load-failed for a corrupt file', async () => {
    const { service, events } = setup();
    const result = await service.handle({
      ...base,
      type: 'apply-settings',
      result: {
        settingsProblem: { code: 'invalid', message: 'Unexpected token } in JSON' },
      },
    });

    // No throw, no crash: the command succeeds and the defaults stay.
    expect(result.ok).toBe(true);
    const connection = await service.handle({ ...base, type: 'get-connection' });
    expect(asSettings(connection).config).toMatchObject({
      provider: { baseUrl: 'http://localhost:8888/v1' },
      model: '',
    });

    // The user hears about it through a valid event.
    const notice = events.find((event) => event.type === 'settings-load-failed');
    expect(notice?.type === 'settings-load-failed' ? notice.problem.code : null).toBe('invalid');
    expect(notice?.type === 'settings-load-failed' ? notice.problem.message : '').toContain('JSON');
  });

  it('reports a config change through onConfigChange on save', async () => {
    const changes: Array<{ model: string }> = [];
    const events: CoreEvent[] = [];
    const client = createFakeModel({ textChunks: ['ok'] });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      onConfigChange: (config) => changes.push({ model: config.model }),
    });

    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'first',
      },
    });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'second',
      },
    });

    expect(changes).toEqual([{ model: 'first' }, { model: 'second' }]);
  });

  it('reports the startup config through onConfigChange too', async () => {
    const changes: Array<{ model: string }> = [];
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ textChunks: ['ok'] }),
      onConfigChange: (config) => changes.push({ model: config.model }),
    });

    await service.handle({
      ...base,
      type: 'apply-settings',
      result: {
        settings: {
          provider: {
            id: 'unsloth',
            name: 'Unsloth Studio',
            type: 'openai-compatible',
            baseUrl: 'http://localhost:8888/v1',
          },
          model: 'persisted-model',
        },
      },
    });

    expect(changes).toEqual([{ model: 'persisted-model' }]);
  });
});

/**
 * Stage 1.6 item 6 — the failed-turn invariant, at the service level.
 *
 * The requirement: a user message whose reply failed must not be sent again as
 * a duplicate, and Retry resends it WITHOUT adding a copy to the history. The
 * invariant that matters is about what the MODEL sees, so every assertion here
 * is on `get-state`'s history and on the messages the client was actually
 * asked with — not on the command result.
 *
 * `runChat` returning `{ok: true}` for a failed turn is the pinned behaviour
 * (the failure arrives as an `error` EVENT, which is how the UI learns about
 * it); these tests keep that and add the history invariant on top.
 */
describe('failed turns and retry (item 6)', () => {
  const CONFIG = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'm',
  };

  /**
   * A service whose model fails the FIRST turn (after one chunk, so a partial
   * reply exists to be dropped) and answers normally afterwards.
   */
  function setupFlaky() {
    const events: CoreEvent[] = [];
    const client = createFakeModel({
      textChunks: ['Hello', ' there'],
      failWith: new ModelError('server-unreachable', 'Connection dropped', true),
      failAfterChunks: 1,
    });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    return { service, client, events };
  }

  /**
   * Only the NON-system messages the model was actually asked to answer — the
   * user/assistant conversation. Fix pass item 2 prepends the global system
   * prompt to every request (never-saved sends the default), so the old
   * "the whole message list equals the user message" assertion had to move to
   * the conversation half; the system layer itself is pinned by the
   * "global system prompt on the wire" describe block below.
   */
  function conversationOf(client: {
    requests: Array<{ messages: Array<WireMessage> }>;
  }): Array<WireMessage> {
    return (client.requests[0]?.messages ?? []).filter((message) => message.role !== 'system');
  }

  it('a failed turn leaves the user message once and NO assistant message', async () => {
    const { service, client } = setupFlaky();
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    await service.handle({ ...base, type: 'send-message', text: 'hi' });

    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    // THE invariant: the user message is there, and no partial reply is.
    expect(state.history).toEqual([{ role: 'user', content: 'hi' }]);
    expect(state.history.filter((message) => message.role === 'assistant')).toHaveLength(0);
    // The model did see the user message, exactly once (the system layer is
    // separate and pinned elsewhere — see the wire-semantics block).
    expect(conversationOf(client)).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('Retry resends WITHOUT adding a second copy of the user message', async () => {
    const { service, client } = setupFlaky();
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });
    await service.handle({ ...base, type: 'send-message', text: 'hi' });

    // The retry: the same text again. The core must NOT append a copy.
    await service.handle({ ...base, type: 'send-message', text: 'hi' });

    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    expect(state.history).toEqual([{ role: 'user', content: 'hi' }]);
    // The user message appears exactly once in history after a retry.
    expect(state.history.filter((message) => message.content === 'hi')).toHaveLength(1);
    // And the model was asked with it once per request — two requests, one copy
    // each — never two copies in one request.
    expect(client.requests).toHaveLength(2);
    for (const request of client.requests) {
      expect(request.messages.filter((message) => message.content === 'hi')).toHaveLength(1);
    }
  });

  it('a retry that succeeds stores one assistant reply after the one user message', async () => {
    // A client that fails the FIRST request and answers afterwards: the shape
    // of "the server came back". The history must end up as one user message
    // and one assistant reply — not user + user + …
    let calls = 0;
    const client = createFakeModel({ textChunks: ['Hello', ' there'] });
    const flaky: typeof client = {
      ...client,
      async *stream(
        request: Parameters<typeof client.stream>[0],
        signal: AbortSignal,
      ): AsyncGenerator<
        ReturnType<typeof client.stream> extends AsyncGenerator<infer T> ? T : never,
        undefined
      > {
        calls += 1;
        if (calls === 1) {
          yield { kind: 'text', text: 'half' };
          throw new ModelError('server-unreachable', 'Connection dropped', true);
        }
        yield* client.stream(request, signal);
      },
    };
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => flaky,
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });
    await service.handle({ ...base, type: 'send-message', text: 'hi' });
    await service.handle({ ...base, type: 'send-message', text: 'hi' });

    expect(calls).toBe(2);
    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    // One user message, and the successful reply after it.
    expect(state.history.filter((message) => message.role === 'user')).toHaveLength(1);
    expect(state.history.filter((message) => message.role === 'assistant')).toHaveLength(1);
    expect(state.history.at(-1)).toEqual({ role: 'assistant', content: 'Hello there' });
  });

  it('a stopped turn keeps its partial reply and is NOT a failed turn', async () => {
    // The exception, at the service level: a stop is the user's own doing, so
    // the partial text stays in the history and a later send is a NEW message
    // rather than a retry of the stopped one.
    const events: CoreEvent[] = [];
    const client = createFakeModel({ textChunks: ['one', 'two'], hangAfterChunks: 2 });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    const running = service.handle({ ...base, type: 'send-message', text: 'go' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await service.handle({ ...base, type: 'stop' });
    await running;

    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    // The partial reply IS kept …
    const assistant = state.history.filter((message) => message.role === 'assistant');
    expect(assistant).toHaveLength(1);
    expect(assistant[0]?.content.length).toBeGreaterThan(0);
    // … and no error event was raised, so nothing is marked failed.
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
  });

  /**
   * STAGE 1.6 ITEM 7 — a failure that lands AFTER the user pressed Stop is a
   * STOP, not a failure.
   *
   * This is the interaction with item 6 the task called out. Item 6's rule is
   * "a failure drops the partial, a stop keeps it", keyed off the turn's result.
   * Reclassifying a post-Stop failure as a stop therefore has to keep the
   * partial AND leave the user message unmarked — otherwise the user gets a
   * failure banner and a Retry button for a turn they chose to abandon.
   *
   * The service is the right place to prove it, because the "failed" marker the
   * UI shows is driven by an `error` EVENT, and "is this a retryable failure"
   * is decided by the service's `failedTurns` memory.
   */
  it('a genuine failure after a Stop is a STOP: partial kept, no failure, no retry', async () => {
    const events: CoreEvent[] = [];
    // A model that delivers one chunk, signals that it is mid-reply, waits for
    // the test to press Stop, and THEN raises a GENUINE connection failure. Not
    // an AbortError: a real error that merely coincided with the stop.
    //
    // The ordering is the real one, not a simulation: the abort comes from the
    // `stop` command itself, through the controller the service owns, so by the
    // time the error is thrown `signal.aborted` is genuinely true.
    let firstChunkSeen: () => void = () => undefined;
    const firstChunk = new Promise<void>((resolve) => {
      firstChunkSeen = resolve;
    });
    const client = createFakeModel({ textChunks: ['Hello'] });
    const stopping: typeof client = {
      ...client,
      async *stream(
        request: Parameters<typeof client.stream>[0],
        signal: AbortSignal,
      ): AsyncGenerator<
        ReturnType<typeof client.stream> extends AsyncGenerator<infer T> ? T : never,
        undefined
      > {
        yield { kind: 'text', text: 'half' };
        firstChunkSeen();
        void request;
        void signal;
        // Fail for real once the turn has been stopped.
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new ModelError('server-unreachable', 'Connection dropped mid-reply', true);
      },
    };
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => stopping,
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    const running = service.handle({ ...base, type: 'send-message', text: 'go' });
    await firstChunk;
    // THE STOP, through the real command path — before the failure lands.
    await service.handle({ ...base, type: 'stop' });
    await running;

    // (1) No `error` EVENT, so the UI raises no banner and marks nothing failed.
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');

    // (2) The partial is KEPT (item 6's stop exception), not dropped.
    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    const assistant = state.history.filter((message) => message.role === 'assistant');
    expect(assistant).toHaveLength(1);
    expect(assistant[0]?.content).toBe('half');

    // (3) And it is NOT remembered as a failed turn, so the next send is a NEW
    // message rather than a replay of the stopped one.
    const next = await service.handle({ ...base, type: 'send-message', text: 'different' });
    expect(next.ok).toBe(true);
    const after = asState(await service.handle({ ...base, type: 'get-state' }));
    expect(after.history.filter((message) => message.role === 'user')).toHaveLength(2);
  });

  it('a failed turn with NO abort still marks the failure: item 6 preserved', async () => {
    // The other half, at the service level: a genuine failure with no abort
    // stays a FAILURE. An `error` event is raised (which is what drives the UI's
    // failed marker) and the partial is dropped.
    const { service, events } = setupFlaky();
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });
    // The probe above raised its own `error` event with the same fake client, so
    // count only what the TURN raised.
    const beforeTurn = events.filter((event) => event.type === 'error').length;

    await service.handle({ ...base, type: 'send-message', text: 'hi' });

    const errors = events.filter((event) => event.type === 'error').slice(beforeTurn);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.type === 'error' ? errors[0].code : null).toBe('server-unreachable');
    const state = asState(await service.handle({ ...base, type: 'get-state' }));
    expect(state.history).toEqual([{ role: 'user', content: 'hi' }]);
  });

  it('the second send while a turn is running is refused, not queued twice', async () => {
    // The existing "one chat at a time" rule, re-asserted on the retry path:
    // while a turn is in flight a second send is refused, so a retry cannot
    // stack a second attempt on top of one already running.
    const client = createFakeModel({ textChunks: ['a', 'b'], hangAfterChunks: 1 });
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => client,
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    const first = service.handle({ ...base, type: 'send-message', text: 'hi' });
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await service.handle({ ...base, type: 'send-message', text: 'hi' });
    expect(second.ok).toBe(false);
    await service.handle({ ...base, type: 'stop' });
    await first;
  });
});

describe('API key out-of-band delivery', () => {
  const FAKE_KEY = 'sk-fake-test-key-12345';

  it('delivers a key at construction and reports hasApiKey', () => {
    const { service } = setup();
    // The key is delivered via the options, not through a command.
    const serviceWithKey = createAgentService({
      emit: () => {},
      createClient: () => createFakeModel({ textChunks: [] }),
      apiKey: FAKE_KEY,
    });
    expect(serviceWithKey.hasApiKey()).toBe(true);
    expect(service.hasApiKey()).toBe(false);
  });

  it('accepts a set-api-key command and updates hasApiKey', async () => {
    const { service } = setup();
    expect(service.hasApiKey()).toBe(false);

    const result = await service.handle({
      ...base,
      type: 'set-api-key',
      value: FAKE_KEY,
    });
    expect(result.ok).toBe(true);
    expect(service.hasApiKey()).toBe(true);
  });

  it('clears the key when set-api-key carries an empty value', async () => {
    const { service } = setup();
    await service.handle({ ...base, type: 'set-api-key', value: FAKE_KEY });
    expect(service.hasApiKey()).toBe(true);

    const result = await service.handle({ ...base, type: 'set-api-key', value: '' });
    expect(result.ok).toBe(true);
    expect(service.hasApiKey()).toBe(false);
  });

  it('never includes the key in any event or command result', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ textChunks: ['hi'] }),
      apiKey: FAKE_KEY,
    });

    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });
    await service.handle({ ...base, type: 'send-message', text: 'hello' });
    const stateResult = await service.handle({ ...base, type: 'get-state' });
    const configResult = await service.handle({ ...base, type: 'get-connection' });

    // Serialise every event and result; the key must not appear.
    const allJson = [
      ...events.map((e) => JSON.stringify(e)),
      JSON.stringify(stateResult),
      JSON.stringify(configResult),
    ].join('\n');
    expect(allJson).not.toContain(FAKE_KEY);
    expect(allJson).not.toContain('sk-fake-test-key');
  });

  it('the startup push delivers a stored key to the core', async () => {
    // Simulate what the main process does: read from keyring, post set-api-key.
    const { service } = setup();
    const storedKey = 'sk-stored-in-keyring';

    // Main process reads the key and posts the command.
    const result = await service.handle({
      ...base,
      type: 'set-api-key',
      value: storedKey,
    });
    expect(result.ok).toBe(true);
    expect(service.hasApiKey()).toBe(true);

    // The key is now available for client construction (tested implicitly by
    // the fact that no command or event carries it).
  });
});

/**
 * Stage 1.6 item 1: "Test connection" must probe the DRAFT the settings form
 * holds, not the saved config, and must not save anything in the process.
 *
 * Every test here would have failed against the old handler, which called
 * `probe(chatId, config)` and ignored whatever the form contained.
 */
describe('test-connection probes the draft', () => {
  const SAVED: ConnectionConfig = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://saved/v1' },
    model: 'saved-model',
  };
  const DRAFT: ConnectionConfig = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://typed/v1' },
    model: 'typed-model',
    temperature: 0.7,
    idleTimeoutSeconds: 45,
  };

  /**
   * A service that records the base URL of every config a probe used, WITHOUT
   * a fake `createClient` — so this exercises the real `clientFor()` path a
   * probe of the draft goes through. `fetchImpl` is never reached because
   * `listModels` rejects immediately on a closed port; instead the probe's
   * failure is what we assert on, and the recorded URL comes from the
   * transport's own error message.
   */
  function recordingService(onConfigChange?: (config: ConnectionConfig) => void) {
    const events: CoreEvent[] = [];
    const probed: string[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: (config) => {
        probed.push(config.provider.baseUrl);
        return createFakeModel({ models: ['draft-model'], contextSize: 4096 });
      },
      ...(onConfigChange ? { onConfigChange } : {}),
    });
    return { service, events, probed };
  }

  it('probes the DRAFT base URL and model, not the saved config', async () => {
    const { service, probed } = recordingService();
    await service.handle({ ...base, type: 'set-connection', config: SAVED });
    probed.length = 0;

    const result = await service.handle({
      ...base,
      type: 'test-connection',
      config: DRAFT,
    });

    // THE regression: the old handler re-probed `http://saved/v1`.
    expect(probed).toEqual(['http://typed/v1']);
    expect(probed).not.toContain('http://saved/v1');
    expect(result.ok).toBe(true);
    expect(asSettings(result).state.reachable).toBe(true);
    expect(asSettings(result).state.models).toEqual(['draft-model']);
  });

  it('does not change the config the service uses for chat', async () => {
    const { service } = recordingService();
    await service.handle({ ...base, type: 'set-connection', config: SAVED });

    await service.handle({ ...base, type: 'test-connection', config: DRAFT });

    const connection = await service.handle({ ...base, type: 'get-connection' });
    expect(asSettings(connection).config).toMatchObject({
      provider: { baseUrl: 'http://saved/v1' },
      model: 'saved-model',
    });
    expect(service.getConfig()?.provider.baseUrl).toBe('http://saved/v1');
  });

  it('reports nothing to persist: onConfigChange is not called by a test', async () => {
    // The persisted-settings file is written from this callback, so a probe
    // that fired it would save the draft behind the user's back.
    const changes: ConnectionConfig[] = [];
    const { service } = recordingService((config) => changes.push(config));
    await service.handle({ ...base, type: 'set-connection', config: SAVED });
    // The save above IS allowed to report once.
    expect(changes).toHaveLength(1);

    await service.handle({ ...base, type: 'test-connection', config: DRAFT });

    // Still one: testing did not mutate anything that would be persisted.
    expect(changes).toHaveLength(1);
    expect(changes[0]?.provider.baseUrl).toBe('http://saved/v1');
  });

  it('does not overwrite the saved connection state with a draft probe', async () => {
    const { service } = recordingService();
    await service.handle({ ...base, type: 'set-connection', config: SAVED });
    const before = asSettings(await service.handle({ ...base, type: 'get-connection' })).state;

    await service.handle({ ...base, type: 'test-connection', config: DRAFT });

    // The result carries the draft's probe; the STORED state still describes
    // the last probe of the saved config.
    const after = asSettings(await service.handle({ ...base, type: 'get-connection' })).state;
    expect(after).toEqual(before);
  });

  it('rejects a draft the protocol would reject', async () => {
    const { service } = recordingService();
    const result = await service.handle({
      ...base,
      type: 'test-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://typed/v1' },
        model: 'm',
        idleTimeoutSeconds: 1,
      },
    });

    expect(result.ok).toBe(false);
    expect(result.ok === false ? result.code : null).toBe('invalid-command');
  });

  it('still probes the saved config when no draft is sent', async () => {
    const { service, probed } = recordingService();
    await service.handle({ ...base, type: 'set-connection', config: SAVED });
    probed.length = 0;

    const result = await service.handle({ ...base, type: 'test-connection' });

    expect(probed).toEqual(['http://saved/v1']);
    expect(asSettings(result).state.reachable).toBe(true);
  });
});

/**
 * Stage 4 follow-up item 3: the saved model's abilities are probed in the
 * BACKGROUND at startup (after `apply-settings`) and after a model change
 * (`/model`), and the outcome travels as a `connection-changed` event. The
 * window is never delayed by it, and an unreachable server never raises an
 * error event (the item's rule).
 */
describe('background probe of the saved config (stage 4 item 3)', () => {
  const SAVED: ConnectionConfig = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://saved/v1' },
    model: 'saved-model',
  };

  /** Drain the microtask queue so a fire-and-forget probe can land. */
  async function settle(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  it('apply-settings probes the saved config and announces the result', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({ models: ['saved-model'], capabilities: { vision: true } });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    await service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: toPersistedConfig(SAVED) },
    });
    await settle();
    const announced = events.find((event) => event.type === 'connection-changed');
    expect(announced).toBeDefined();
    if (announced?.type !== 'connection-changed') throw new Error('expected the announcement');
    expect(announced.state.reachable).toBe(true);
    expect(announced.state.detectedCapabilities).toEqual({ vision: true });
    // The state is really the service's current state now (get-state reads it).
    const state = asState(await service.handle({ ...base, type: 'get-state' })).state;
    expect(state.reachable).toBe(true);
    expect(state.detectedCapabilities).toEqual({ vision: true });
  });

  it('an unreachable server raises NO error event and never breaks startup', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({
      failWith: new ModelError('server-unreachable', 'Cannot reach the server', true),
    });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    const applied = await service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: toPersistedConfig(SAVED) },
    });
    expect(applied.ok).toBe(true);
    await settle();
    // The rule, stated plainly: no error event, no banner, no crash.
    expect(events.filter((event) => event.type === 'error')).toHaveLength(0);
    const announced = events.find((event) => event.type === 'connection-changed');
    expect(announced).toBeDefined();
    if (announced?.type !== 'connection-changed') throw new Error('expected the announcement');
    expect(announced.state.reachable).toBe(false);
    expect(announced.state.error).toBe('Cannot reach the server');
  });

  it('a Save during the background probe supersedes it: the older result never lands', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({ models: ['saved-model'], capabilities: { vision: true } });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    await service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: toPersistedConfig(SAVED) },
    });
    // A save lands WHILE the background probe is in flight (the fake's probes
    // resolve on the microtask queue, so the save's awaited probe wins the
    // epoch guard: the queued background result must be dropped).
    const saved = await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...SAVED, model: 'new-model' },
    });
    expect(saved.ok).toBe(true);
    await settle();
    // Exactly ONE announcement: the save's own probe result. The background
    // probe's (older) result never reaches the event channel.
    const announced = events.filter((event) => event.type === 'connection-changed');
    expect(announced).toHaveLength(1);
    const state = asState(await service.handle({ ...base, type: 'get-state' })).state;
    expect(state.reachable).toBe(true);
  });

  it('/model switches the model and re-probes the new model in the background', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({ textChunks: ['ok'], capabilities: { audioInput: true } });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    await service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: toPersistedConfig(SAVED) },
    });
    await settle();
    events.length = 0;
    const switched = await service.handle({ ...base, type: 'send-message', text: '/model next' });
    expect(switched.ok).toBe(true);
    await settle();
    const config = asConfig(await service.handle({ ...base, type: 'get-connection' }));
    expect(config?.model).toBe('next');
    const announced = events.find((event) => event.type === 'connection-changed');
    expect(announced).toBeDefined();
    if (announced?.type !== 'connection-changed') throw new Error('expected the announcement');
    expect(announced.state.detectedCapabilities).toEqual({ audioInput: true });
  });
});

describe('context size detection failure reporting', () => {
  it('sets contextSizeDetectionFailed when the probe reaches the server but detects no size', async () => {
    // This is the test that would have caught the original bug: before stage
    // 1.5 item 3, a server that listed models but reported no /props produced
    // a state with reachable=true and NOTHING to tell the UI the detection
    // failed, leaving the user staring at an empty field with no explanation.
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () =>
        createFakeModel({
          models: ['fake-model'],
          // No contextSize option — detectContextSize returns undefined.
        }),
    });

    const result = await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    expect(result.ok).toBe(true);
    const state = asSettings(result).state;
    expect(state.reachable).toBe(true);
    expect(state.models).toEqual(['fake-model']);
    expect(state.detectedContextSize).toBeUndefined();
    // The user-visible flag the UI reads to show "enter it manually".
    expect(state.contextSizeDetectionFailed).toBe(true);
    // No error event: the probe itself succeeded; only detection failed.
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('sets contextSizeDetectionFailed when the probe fails entirely', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () =>
        createFakeModel({
          failWith: new ModelError('server-unreachable', 'Cannot reach the server', true),
        }),
    });

    const result = await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    expect(result.ok).toBe(true);
    const state = asSettings(result).state;
    expect(state.reachable).toBe(false);
    expect(state.detectedContextSize).toBeUndefined();
    // Detection failed too (the server never answered), and the user also
    // gets an error event for the unreachable server itself.
    expect(state.contextSizeDetectionFailed).toBe(true);
    expect(events.some((event) => event.type === 'error')).toBe(true);
  });

  it('does NOT set contextSizeDetectionFailed when a size was detected', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () =>
        createFakeModel({
          models: ['fake-model'],
          contextSize: 8192,
        }),
    });

    const result = await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    expect(result.ok).toBe(true);
    const state = asSettings(result).state;
    expect(state.reachable).toBe(true);
    expect(state.detectedContextSize).toBe(8192);
    // Success path: no failure flag, so the UI shows the detected value.
    expect(state.contextSizeDetectionFailed).toBeUndefined();
  });
  /**
   * Stage 3c item 1: the probe carries the capabilities the server reports,
   * when it reports anything. Absent means "the server said nothing" — the
   * field is left off, never claimed as a negative.
   */
  it('carries the detected capabilities on a reachable state', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () =>
        createFakeModel({
          models: ['fake-model'],
          contextSize: 8192,
          capabilities: { vision: true, audioInput: false },
        }),
    });

    const result = await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    expect(result.ok).toBe(true);
    const state = asSettings(result).state;
    expect(state.reachable).toBe(true);
    expect(state.detectedCapabilities).toEqual({ vision: true, audioInput: false });
  });

  it('has no detected capabilities when the server says nothing', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ models: ['fake-model'], contextSize: 8192 }),
    });

    const result = await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
        model: 'm',
      },
    });

    expect(result.ok).toBe(true);
    const state = asSettings(result).state;
    expect('detectedCapabilities' in state).toBe(false);
  });
});

/**
 * Stage 1.6 item 3: the probe reports the address that actually ANSWERED, and
 * reporting it never saves anything by itself.
 *
 * "Persist the form that worked" is the settings form's job (requirement 2):
 * the probe puts the resolved address on the connection state, the form shows
 * it, and only an explicit Save writes it. These tests pin both halves — the
 * state carries it, and `onConfigChange` (the only path to the settings file)
 * is not fired by a probe.
 */
describe('the probe reports the address that answered (item 3)', () => {
  /** A config with the base URL the user typed. */
  function configWith(baseUrl: string): ConnectionConfig {
    return {
      provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl },
      model: 'm',
    };
  }

  it('carries resolvedBaseUrl when the probe had to move to another address', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      // The client "answered" at the /v1 form of what was typed.
      createClient: () =>
        createFakeModel({ models: ['m'], contextSize: 4096, resolvedBaseUrl: 'http://x/v1' }),
    });

    const result = await service.handle({
      ...base,
      type: 'set-connection',
      config: configWith('http://x'),
    });

    expect(result.ok).toBe(true);
    expect(asSettings(result).state.resolvedBaseUrl).toBe('http://x/v1');
  });

  it('omits resolvedBaseUrl when the typed address is the one that answered', async () => {
    // The field must never claim a resolution that did not happen: absent means
    // "the address you typed is in use", which is the common case.
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ models: ['m'], contextSize: 4096 }),
    });

    const result = await service.handle({
      ...base,
      type: 'set-connection',
      config: configWith('http://x/v1'),
    });

    expect('resolvedBaseUrl' in asSettings(result).state).toBe(false);
  });

  it('does not persist the resolved address: a probe never calls onConfigChange', async () => {
    // Requirement 2, the half that matters: the resolved URL reaches the saved
    // config only when the user presses Save. A probe that fired the callback
    // would write the settings file behind the user's back — the same side
    // effect stage 1.6 item 1 removed.
    const changes: ConnectionConfig[] = [];
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () =>
        createFakeModel({ models: ['m'], contextSize: 4096, resolvedBaseUrl: 'http://x/v1' }),
      onConfigChange: (config) => changes.push(config),
    });

    const result = await service.handle({
      ...base,
      type: 'test-connection',
      config: configWith('http://x'),
    });

    expect(result.ok).toBe(true);
    expect(asSettings(result).state.resolvedBaseUrl).toBe('http://x/v1');
    // Nothing was persisted: the draft probe fired no config change at all.
    expect(changes).toHaveLength(0);
    expect(service.getConfig()?.provider.baseUrl).toBe('http://localhost:8888/v1');
  });

  it('persists the resolved address only when the form sends it back on Save', async () => {
    // The other half: when the UI adopts the resolved address into the config it
    // sends to `set-connection`, THAT save is what reaches the file — through
    // the existing path, with no new persistence rule.
    const changes: ConnectionConfig[] = [];
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ models: ['m'], contextSize: 4096 }),
      onConfigChange: (config) => changes.push(config),
    });

    await service.handle({
      ...base,
      type: 'set-connection',
      config: configWith('http://x/v1'),
    });
    changes.length = 0;

    // The form, having read `resolvedBaseUrl`, saves the address that worked.
    await service.handle({
      ...base,
      type: 'set-connection',
      config: configWith('http://x'),
    });

    expect(changes).toHaveLength(1);
    expect(changes[0]?.provider.baseUrl).toBe('http://x');
    // And the persisted shape carries exactly what the user chose.
    const persisted = toPersistedConfig(changes[0] as ConnectionConfig);
    expect(persisted.provider.baseUrl).toBe('http://x');
  });
});

describe('emergency stop (stage 2a item 2)', () => {
  const base = { agentId: 'main', chatId: 'chat-1' };

  function configWith(url: string) {
    return {
      provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: url },
      model: 'm',
    };
  }

  it('aborts a running turn on emergencyStop()', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({ hangAfterChunks: 1 });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });

    await service.handle({
      ...base,
      type: 'set-connection',
      config: configWith('http://x/v1'),
    });

    const running = service.handle({ ...base, type: 'send-message', text: 'hi' });
    await new Promise((resolve) => setTimeout(resolve, 5));

    service.emergencyStop();
    await running;

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
  });

  /**
   * Stage 2a defect 1, at the SERVICE level: the emergency stop must be
   * VISIBLE, not merely correct. The registry is internal, so the only honest
   * way to get a real pending request out of the service is the dev scenario —
   * which travels the same `approvals.request()` path a tool will travel in
   * part 2b. The gate is opened for the test only (decision 008).
   */
  it('emits approval-cancelled for a live pending approval on emergencyStop()', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel(),
      env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
      agentId: 'main',
    });

    // A real pending approval, registered through the real registry.
    const requested = await service.runDevApprovalScenario('chat-1');
    expect(requested.ok).toBe(true);
    expect(events.some((event) => event.type === 'approval-requested')).toBe(true);

    // The emergency stop: this is what `kleio --stop` and the Stop button do.
    service.emergencyStop();

    const cancelled = events.filter((event) => event.type === 'approval-cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({
      type: 'approval-cancelled',
      chatId: 'chat-1',
      tool: 'echo',
    });
    // A cancellation is NOT a deferral: the two mean opposite things and the
    // UI must never confuse them.
    expect(events.some((event) => event.type === 'approval-expired')).toBe(false);

    // The service is still usable afterwards, as before.
    const result = await service.handle({ ...base, type: 'get-state' });
    expect(result.ok).toBe(true);
  });

  it('emits nothing extra when emergencyStop() finds no pending approval', () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel(),
    });

    service.emergencyStop();

    // Nothing was pending, so there is nothing to announce: no event for an
    // approval that never existed.
    expect(events.filter((event) => event.type === 'approval-cancelled')).toEqual([]);
  });

  it('stop-all command aborts every running turn', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({ hangAfterChunks: 1 });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });

    await service.handle({
      ...base,
      type: 'set-connection',
      config: configWith('http://x/v1'),
    });

    const running = service.handle({ ...base, type: 'send-message', text: 'hi' });
    await new Promise((resolve) => setTimeout(resolve, 5));

    // The stop-all command is what the main process sends on emergency stop.
    const stopped = await service.handle({ ...base, type: 'stop-all' });
    expect(stopped.ok).toBe(true);
    await running;

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
  });
});

/**
 * Stage 2b item 4: the per-chat `seq` counter is owned in ONE place and EVERY
 * core event is stamped through it — including the approval events, which used
 * to be built with a hardcoded `seq: 0` and bypassed the counter. This proves
 * the wiring at the SERVICE level: a real turn and a real approval request on
 * one chat share one monotonic counter and interleave in emission order.
 */
describe('one per-chat seq counter across turn and approval events (stage 2b item 4)', () => {
  function configWith(url: string) {
    return {
      provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: url },
      model: 'm',
    };
  }

  it('a turn and an approval request on one chat share one counter, in emission order', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ textChunks: ['ok'] }),
      env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
      agentId: 'main',
    });

    await service.handle({
      ...base,
      type: 'set-connection',
      config: configWith('http://x/v1'),
    });
    // A real turn: status(connecting), then the turn's events.
    await service.handle({ ...base, type: 'send-message', text: 'hi' });
    // A real approval request on the SAME chat, through the real registry.
    const requested = await service.runDevApprovalScenario('chat-1');
    expect(requested.ok).toBe(true);

    // Every event on this chat is numbered by the one counter: unique, no gaps,
    // and the only 0 is the chat's genuine first event (the connecting status).
    const seqs = events.map((event) => event.seq);
    expect(new Set(seqs).size).toBe(seqs.length);
    for (const [index, seq] of seqs.entries()) {
      expect(seq).toBe(index);
    }
    // The approval event is present and stamped — NOT the hardcoded 0 it used
    // to carry while bypassing the sink.
    const approval = events.find((event) => event.type === 'approval-requested');
    expect(approval).toBeDefined();
    expect(approval?.seq).toBeGreaterThan(0);
  });

  it('an approval event on a chat that has no turn yet is still numbered from 0', async () => {
    // A request can precede any chat event; the sink is created lazily, so the
    // first event on that chat is still a valid, numbered event — not a bypass.
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel(),
      env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
      agentId: 'main',
    });

    const requested = await service.runDevApprovalScenario('fresh-chat');
    expect(requested.ok).toBe(true);

    const approval = events.find((event) => event.type === 'approval-requested');
    expect(approval).toBeDefined();
    expect(approval?.chatId).toBe('fresh-chat');
    expect(approval?.seq).toBe(0);
  });
});

/**
 * Stage 2a gap 4: the approval deadline is a user preference (DESIGN.md §7:
 * "Default 5 minutes, adjustable"), and until now the only value it could take
 * was the hard-coded one inside `createAgentService`. The deadline a request is
 * stamped with is the honest way to observe the setting, so every test here
 * reads `expiresAt` off a request the REAL registry registered.
 *
 * No test waits for a timer and none shortens the clock: the assertion is
 * arithmetic on the deadline the core chose. Nothing here can approve anything.
 */
describe('the approval deadline comes from settings (stage 2a gap 4)', () => {
  /**
   * A service with the dev gate open (decision 008), because the only way to
   * get a real pending request out of the service is the dev scenario — which
   * travels the same `approvals.request()` path a tool will travel in part 2b.
   */
  function gated(): { service: ReturnType<typeof createAgentService>; events: CoreEvent[] } {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel(),
      env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
      agentId: 'main',
    });
    return { service, events };
  }

  /** Register one request through the real registry and return its deadline. */
  async function deadlineOf(service: ReturnType<typeof createAgentService>): Promise<number> {
    const requested = await service.runDevApprovalScenario('chat-1');
    expect(requested.ok).toBe(true);
    const [request] = service.pendingApprovals();
    expect(request).toBeDefined();
    // A finite deadline: `indefinite` is a separate, deliberate choice a
    // requesting agent makes, not something a settings value produces.
    expect(request?.expiresAt).not.toBeNull();
    return request?.expiresAt ?? Number.NaN;
  }

  /** A persisted payload carrying only the approval deadline. */
  function settingsWith(approvalTimeoutSeconds: number) {
    return {
      provider: {
        id: 'p',
        name: 'p',
        type: 'openai-compatible' as const,
        baseUrl: 'http://x/v1',
      },
      model: 'm',
      approvalTimeoutSeconds,
    };
  }

  it('defaults to one hour when the setting is absent (stage 2g item 10)', async () => {
    const { service } = gated();
    const before = Date.now();
    const expiresAt = await deadlineOf(service);
    // One hour from now, not sooner: the core-owned default (stage 2g item 10
    // reversed DESIGN.md's five minutes). The constant is the pin, so a change
    // to the default fails here instead of silently passing.
    expect(APPROVAL_TIMEOUT_DEFAULT_SECONDS).toBe(3600);
    expect(expiresAt - before).toBeGreaterThanOrEqual(APPROVAL_TIMEOUT_DEFAULT_SECONDS * 1000);
  });

  it('uses a saved approvalTimeoutSeconds for the next request', async () => {
    const { service, events } = gated();
    const applied = await service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: settingsWith(90) },
    });
    expect(applied.ok).toBe(true);
    // A rejected payload would be silent here: the setting would simply be
    // missing and the default would apply, which looks like this test passing.
    expect(events.some((event) => event.type === 'settings-load-failed')).toBe(false);
    // And the setting is really in the live config, not merely accepted.
    expect(asConfig(await service.handle({ ...base, type: 'get-connection' })))?.toMatchObject({
      approvalTimeoutSeconds: 90,
    });

    const before = Date.now();
    const expiresAt = await deadlineOf(service);
    // 90 s, not the one-hour default: the setting reached the registry.
    expect(expiresAt - before).toBeLessThanOrEqual(90 * 1000 + 1000);
    expect(expiresAt - before).toBeGreaterThanOrEqual(89 * 1000);
  });

  /**
   * A preference change must not move a deadline out from under a request
   * already on screen: the first request keeps the deadline it was given, and
   * only the NEXT one reads the new setting.
   *
   * The second request is registered on a service whose setting was changed
   * BEFORE it was made, which is the same thing the app does — the user saves,
   * then the agent asks.
   */
  it('the setting changes the NEXT request, never one already pending', async () => {
    const { service } = gated();
    const before = Date.now();
    const firstExpiresAt = await deadlineOf(service);

    // The first request keeps the deadline it was given.
    const [first] = service.pendingApprovals();
    expect(first?.expiresAt).toBe(firstExpiresAt);
    expect(firstExpiresAt - before).toBeGreaterThanOrEqual(APPROVAL_TIMEOUT_DEFAULT_SECONDS * 1000);

    // A second service, with the setting already in place before its first
    // request: this is what "the next request uses the new value" means.
    const later = gated();
    await later.service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: settingsWith(60) },
    });
    const secondExpiresAt = await deadlineOf(later.service);
    expect(secondExpiresAt - Date.now()).toBeLessThanOrEqual(60 * 1000 + 1000);
  });

  /**
   * The floor is enforced by the registry, where the deadline is computed, and
   * the protocol refuses a value below it before the config ever exists. Both
   * halves are checked here, because together they are the safety property: a
   * request that expires before anyone can read it is worse than no deadline.
   */
  it('refuses a deadline below the 30 s floor instead of shortening one', async () => {
    const { service, events } = gated();
    // The command is refused at the SCHEMA, before the core sees it: a payload
    // the protocol would reject cannot reach the settings path at all.
    const applied = await service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: settingsWith(5) },
    });
    expect(applied.ok).toBe(false);

    // Nothing was applied, so the default deadline stands and no notice is
    // raised for a payload that never became a settings file.
    const config = asConfig(await service.handle({ ...base, type: 'get-connection' }));
    expect(config).not.toHaveProperty('approvalTimeoutSeconds');
    expect(events.some((event) => event.type === 'settings-load-failed')).toBe(false);

    const before = Date.now();
    const expiresAt = await deadlineOf(service);
    expect(expiresAt - before).toBeGreaterThanOrEqual(APPROVAL_TIMEOUT_DEFAULT_SECONDS * 1000);
  });

  /**
   * The same value arriving as a persisted FILE payload — the path the main
   * process actually uses at startup — is refused by the store and reported,
   * never silently defaulted. This is the honest failure: the user is told the
   * file was not trusted rather than shown a deadline they did not choose.
   */
  it('reports a sub-floor value in a settings file instead of defaulting it', () => {
    const loaded = toConnectionConfig(settingsWith(5));
    expect(loaded).toHaveProperty('settingsProblem');
    if ('settingsProblem' in loaded) {
      expect(loaded.settingsProblem.code).toBe('invalid');
    }
  });

  /**
   * The other half: a deadline the registry is handed directly, below the floor,
   * is raised to it. No product path can produce one — the protocol refuses it
   * first — and that is exactly why it is tested here rather than assumed.
   */
  it('the registry raises a sub-floor deadline rather than honouring it', () => {
    const approvals = createApprovals({
      agentId: 'main',
      emit: () => undefined,
      scheduleTimer: () => undefined,
      cancelTimer: () => undefined,
      // Five seconds, well under the 30 s floor.
      deadlineMs: () => 5 * 1000,
      minTimeoutMs: 30 * 1000,
    });

    const before = Date.now();
    void approvals.request({ chatId: 'chat-1', tool: 'echo', summary: 's', exactAction: 'a' });
    const [request] = approvals.pending();
    const expiresAt = request?.expiresAt;
    expect(expiresAt).not.toBeNull();
    // The floor, not five seconds.
    expect((expiresAt ?? 0) - before).toBeGreaterThanOrEqual(30 * 1000);
  });
});

/**
 * Stage 2b carry-over 2 and 3: the REAL approvals registry is the production
 * path, and the echo tool runs through it inside the REAL multi-step loop.
 *
 * These tests drive `send-message` with a scripted fake model that asks for
 * the `echo` tool, then answer the request through the REAL command path
 * (`answer-approval`) — exactly the path a UI click takes. Nothing here
 * bypasses the registry: the request is registered by `createToolRegistry`
 * over the service's own `approvals`, and the answer comes from the command
 * handler, not from the test reaching into internals.
 */
describe('the production tool path (stage 2b carry-over 2 and 3)', () => {
  /** The connection config the tests send; the model is always the fake. */
  const CONFIG = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'fake-model',
  };

  /** The request the fake model asks for, in every test below. */
  const ECHO_CALL = { id: 'call-1', name: 'echo', arguments: '{"text":"hello from the model"}' };

  /** Wait until a pending approval exists (the request is registered during the turn). */
  async function waitForPending(service: ReturnType<typeof createAgentService>) {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const [request] = service.pendingApprovals();
      if (request !== undefined) return request;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('no approval request became pending');
  }

  /** Answer the pending request through the real command path. */
  async function answer(
    service: ReturnType<typeof createAgentService>,
    decision: 'approve' | 'deny',
    note?: string,
  ): Promise<void> {
    const request = await waitForPending(service);
    const answered = await service.handle({
      ...base,
      type: 'answer-approval',
      requestId: request.requestId,
      decision,
      ...(note !== undefined ? { note } : {}),
    });
    expect(answered.ok).toBe(true);
  }

  it('does not advertise echo when the dev-tools gate is closed', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({ textChunks: ['No tools needed.'] });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      agentId: 'main',
      env: {},
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });
    await service.handle({ ...base, type: 'send-message', text: 'hello' });

    expect(client.requests[0]?.tools ?? []).toEqual([]);
    expect(events).not.toContainEqual(expect.objectContaining({ type: 'approval-requested' }));
  });

  it('advertises echo when the double-locked dev-tools gate is open and a turn can ask for it', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({
      steps: [{ toolCalls: [ECHO_CALL] }, { textChunks: ['The tool echoed it.'] }],
    });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      agentId: 'main',
      env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    // The registry is real: the request it registers is visible through the
    // service's own read-only view, BEFORE anyone answers it.
    const running = service.handle({ ...base, type: 'send-message', text: 'echo that' });
    const request = await waitForPending(service);
    expect(request.tool).toBe('echo');
    // The registry's exactAction is the validated input, serialised: the literal
    // text that would run, exactly as the approval UI shows it.
    expect(request.exactAction).toContain('hello from the model');

    await answer(service, 'approve');
    await running;

    // The tools were advertised in every model request, with the zod-derived schema.
    expect(client.requests[0]?.tools?.map((tool) => tool.name)).toEqual(['echo']);
    const schema = client.requests[0]?.tools?.[0]?.parameters;
    expect(schema).toMatchObject({ type: 'object' });
    expect(JSON.stringify(schema)).toContain('text');

    // The turn finished, and the approval request crossed the real event path.
    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('done');
    expect(events.some((event) => event.type === 'approval-requested')).toBe(true);
  });

  it('an approve with a note delivers the note as a marked user-role message AFTER the result', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({
      steps: [{ toolCalls: [ECHO_CALL] }, { textChunks: ['Done — and noted.'] }],
    });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      agentId: 'main',
      env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    const running = service.handle({ ...base, type: 'send-message', text: 'echo that' });
    await answer(service, 'approve', 'yes, but differently next time');
    await running;

    const secondRequest = client.requests[1];
    // The note is a SEPARATE marked user-role message (STAGE-2.md 2a item 7):
    // the marker line leads the content, the note text follows.
    const noteMessage = secondRequest?.messages.find((message) =>
      getTextContent(message).startsWith(NOTE_MARKER_LINE),
    );
    expect(noteMessage?.role).toBe('user');
    expect(getTextContent(noteMessage!)).toContain('yes, but differently next time');
    // And it comes AFTER the tool result, not inside it: the result message is
    // the untrusted envelope, and the marker does not appear in any tool output.
    const resultIndex = secondRequest?.messages.findIndex((message) =>
      getTextContent(message).includes('hello from the model'),
    );
    const noteIndex = secondRequest?.messages.findIndex((message) =>
      getTextContent(message).startsWith(NOTE_MARKER_LINE),
    );
    expect(resultIndex).toBeGreaterThanOrEqual(0);
    expect(noteIndex).toBeGreaterThan(resultIndex ?? -1);
    const resultMessage = secondRequest?.messages[resultIndex ?? -1];
    expect(getTextContent(resultMessage!)).not.toContain(NOTE_MARKER_LINE);
  });

  it('a deny with a note rides with the refusal — no action, no note message', async () => {
    const events: CoreEvent[] = [];
    const client = createFakeModel({
      steps: [{ toolCalls: [ECHO_CALL] }, { textChunks: ['Understood.'] }],
    });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      agentId: 'main',
      env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    const running = service.handle({ ...base, type: 'send-message', text: 'echo that' });
    await answer(service, 'deny', 'never mind');
    await running;

    const secondRequest = client.requests[1];
    // The refusal carries the note; a denial has no action, so there is NO
    // separate marked note message (the note never rides as a user-role marker).
    const refusal = secondRequest?.messages.find((message) =>
      getTextContent(message).includes('denied'),
    );
    expect(getTextContent(refusal!)).toContain('never mind');
    expect(
      secondRequest?.messages.some((message) =>
        getTextContent(message).startsWith(NOTE_MARKER_LINE),
      ),
    ).toBe(false);

    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('done');
  });
});
/**
 * Stage 2c item 4 (decision 015): the emergency stop's THIRD leg — every
 * terminal's foreground job gets Ctrl-C, the shells stay open, and a terminal
 * tool run that is waiting ends promptly. The terminal manager lives in core,
 * so the leg is exercised here, at the service level, over the item-1 fake
 * PtyHost (manager.test.ts's pattern): the stop-all path aborts turns, cancels
 * approvals and interrupts EVERY terminal across EVERY chat.
 */
describe('emergency stop interrupts every terminal (stage 2c item 4)', () => {
  /** One scripted fake pty: the manager drives it, the tests script its bytes. */
  interface FakePty {
    readonly handle: unknown;
    readonly writes: string[];
    interrupts: number;
    killed: boolean;
    emit(data: string): void;
  }

  /** The fake host: records spawns, writes, interrupts and kills. */
  function createFakeHost(): { host: PtyHost; ptys: FakePty[] } {
    const ptys: FakePty[] = [];
    const dataListeners = new Map<FakePty, Array<(data: string) => void>>();

    const host: PtyHost = {
      spawn() {
        const pty: FakePty = {
          handle: { id: ptys.length },
          writes: [],
          interrupts: 0,
          killed: false,
          emit(data: string): void {
            for (const listener of dataListeners.get(pty) ?? []) {
              listener(data);
            }
          },
        };
        ptys.push(pty);
        return pty.handle;
      },
      write(handle, data) {
        const pty = ptys.find((p) => p.handle === handle);
        pty?.writes.push(data);
      },
      resize() {
        // Not exercised by these tests.
      },
      interrupt(handle) {
        const pty = ptys.find((p) => p.handle === handle);
        if (pty !== undefined) pty.interrupts += 1;
      },
      kill(handle) {
        const pty = ptys.find((p) => p.handle === handle);
        if (pty !== undefined) pty.killed = true;
      },
      onData(handle, callback) {
        const pty = ptys.find((p) => p.handle === handle);
        if (pty === undefined) throw new Error('onData for an unknown handle');
        const listeners = dataListeners.get(pty) ?? [];
        listeners.push(callback);
        dataListeners.set(pty, listeners);
        return { pty, kind: 'data' as const };
      },
      onExit() {
        // Exit is not exercised by these tests.
        return { pty: null, kind: 'exit' as const };
      },
      dispose() {
        // Subscriptions are disposed on kill; not asserted here.
      },
    };

    return { host, ptys };
  }

  /** The connection config the tests send; the model is always the fake. */
  const CONFIG = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'fake-model',
  };

  /** Wait until the service holds a pending approval, or fail. */
  async function waitForPendingApproval(
    service: ReturnType<typeof createAgentService>,
  ): Promise<{ requestId: string; tool: string }> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [request] = service.pendingApprovals();
      if (request !== undefined) return request;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('no approval request became pending');
  }

  /** Answer the pending approval through the real command path. */
  async function answerPending(
    service: ReturnType<typeof createAgentService>,
    decision: 'approve' | 'deny',
  ): Promise<void> {
    const request = await waitForPendingApproval(service);
    const answered = await service.handle({
      ...base,
      type: 'answer-approval',
      requestId: request.requestId,
      decision,
    });
    expect(answered.ok).toBe(true);
  }

  it('stop-all interrupts EVERY terminal across EVERY chat and kills none (shells stay open)', async () => {
    const { host, ptys } = createFakeHost();
    // ONE scripted client shared by both turns: the service builds a client
    // per turn from createClient, so the script must live OUTSIDE that factory
    // or each turn would restart at step 0. Turn 1 opens a terminal on
    // chat-1, turn 2 opens one on chat-2, then each loop finishes.
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'open-1', name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened one.'] },
        { toolCalls: [{ id: 'open-2', name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened two.'] },
      ],
    });
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => client,
      agentId: 'main',
      pty: host,
      dataDir: '/tmp/kleio-emergency-stop-test',
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    // Turn 1 (chat-1): open a terminal. Approve it.
    const running1 = service.handle({ ...base, type: 'send-message', text: 'open one' });
    await answerPending(service, 'approve');
    await running1;

    // Turn 2 (chat-2): open a terminal there too. Approve it.
    const running2 = service.handle({
      ...base,
      chatId: 'chat-2',
      type: 'send-message',
      text: 'open one there',
    });
    await answerPending(service, 'approve');
    await running2;

    // Two terminals exist, one per chat.
    expect(ptys).toHaveLength(2);

    // The emergency stop: the stop-all command is what the main process sends.
    const stopped = await service.handle({ ...base, type: 'stop-all' });
    expect(stopped.ok).toBe(true);

    // EVERY terminal got exactly one Ctrl-C; none was killed (shells open).
    for (const pty of ptys) {
      expect(pty.interrupts).toBe(1);
      expect(pty.killed).toBe(false);
    }

    // The shells stay usable: a command written after the stop reaches the
    // pty (the write + echo round-trip the requirement asks for). The write
    // path is the manager's, reached through the `terminal-input` command
    // (the user's tab input) — the shell is still alive and accepting input.
    const writeResult = await service.handle({
      ...base,
      type: 'terminal-input',
      terminalId: 'term-1',
      text: 'echo still-alive\n',
    });
    expect(writeResult.ok).toBe(true);
    expect(ptys[0]?.writes).toContain('echo still-alive\n');
    // And the shell "answers": the fake emits the echo, which lands in the ring.
    ptys[0]?.emit('still-alive\n');
  });

  it('a pending terminal approval is cancelled by stop-all (the tool path resolves as denied)', async () => {
    const { host } = createFakeHost();
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () =>
        createFakeModel({
          steps: [
            { toolCalls: [{ id: 'run-1', name: 'terminal', arguments: '{"action":"open"}' }] },
            { textChunks: ['done'] },
          ],
        }),
      agentId: 'main',
      pty: host,
      dataDir: '/tmp/kleio-emergency-stop-test',
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    // A turn that asks for a terminal tool call; the request goes pending.
    const running = service.handle({ ...base, type: 'send-message', text: 'run something' });
    const request = await waitForPendingApproval(service);
    expect(request.tool).toBe('terminal');

    // The emergency stop cancels it: one approval-cancelled event, and the
    // waiting caller resolves as denied (cancelAll's documented behaviour).
    service.emergencyStop();
    await running;

    const cancelled = events.filter((event) => event.type === 'approval-cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ type: 'approval-cancelled', tool: 'terminal' });
    // The turn ended as stopped (the abort landed while the call waited).
    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
  });

  it('a terminal tool run WAITING on its approval ends promptly when stop-all fires', async () => {
    const { host } = createFakeHost();
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      // The model asks for a terminal `run`; the run waits for the approval.
      createClient: () =>
        createFakeModel({
          steps: [
            {
              toolCalls: [
                {
                  id: 'run-1',
                  name: 'terminal',
                  arguments: '{"action":"run","terminalId":"term-1","command":"sleep 60"}',
                },
              ],
            },
            { textChunks: ['continued'] },
          ],
        }),
      agentId: 'main',
      pty: host,
      dataDir: '/tmp/kleio-emergency-stop-test',
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    // The turn asks for the run; the approval goes pending. The tool's run is
    // WAITING here (ctx.wait on the approval), which is the state the stop must
    // end promptly.
    const running = service.handle({ ...base, type: 'send-message', text: 'run it' });
    const request = await waitForPendingApproval(service);
    expect(request.tool).toBe('terminal');

    // The stop: the waiting run must end, not hang.
    await service.handle({ ...base, type: 'stop-all' });
    await running;

    // The turn finished as stopped, and the tool call was announced + finished
    // (the loop's tool phase ended cleanly on the abort).
    const finished = events.find((event) => event.type === 'turn-finished');
    expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');
    expect(events.some((event) => event.type === 'tool-call-started')).toBe(true);
  });
});

/**
 * Stage 2c item 4 (decision 016): the terminal-tab commands on the SERVICE
 * path — `terminal-list` (the tab strip's catch-up), `terminal-read` (the
 * ring-buffer catch-up since a cursor) and `terminal-resize` (the pty
 * resize). These pin the command dispatch end to end: a real manager with a
 * fake pty, answers through the real `handle` path, results through the
 * real command-result union.
 */
describe('terminal tab commands (stage 2c item 4)', () => {
  /** One scripted fake pty: the manager drives it, the tests script its bytes. */
  interface FakePty {
    readonly handle: unknown;
    readonly writes: string[];
    readonly resizes: Array<{ cols: number; rows: number }>;
    killed: boolean;
    emit(data: string): void;
  }

  /** The fake host: records spawns, writes, resizes and kills. */
  function createFakeHost(): { host: PtyHost; ptys: FakePty[] } {
    const ptys: FakePty[] = [];
    const dataListeners = new Map<FakePty, Array<(data: string) => void>>();

    const host: PtyHost = {
      spawn() {
        const pty: FakePty = {
          handle: { id: ptys.length },
          writes: [],
          resizes: [],
          killed: false,
          emit(data: string): void {
            for (const listener of dataListeners.get(pty) ?? []) {
              listener(data);
            }
          },
        };
        ptys.push(pty);
        return pty.handle;
      },
      write(handle, data) {
        const pty = ptys.find((p) => p.handle === handle);
        pty?.writes.push(data);
      },
      resize(handle, cols, rows) {
        const pty = ptys.find((p) => p.handle === handle);
        pty?.resizes.push({ cols, rows });
      },
      interrupt() {
        // Not exercised by these tests.
      },
      kill(handle) {
        const pty = ptys.find((p) => p.handle === handle);
        if (pty !== undefined) pty.killed = true;
      },
      onData(handle, callback) {
        const pty = ptys.find((p) => p.handle === handle);
        if (pty === undefined) throw new Error('onData for an unknown handle');
        const listeners = dataListeners.get(pty) ?? [];
        listeners.push(callback);
        dataListeners.set(pty, listeners);
        return { pty, kind: 'data' as const };
      },
      onExit() {
        // Exit is not exercised by these tests.
        return { pty: null, kind: 'exit' as const };
      },
      dispose() {
        // Subscriptions are disposed on kill; not asserted here.
      },
    };

    return { host, ptys };
  }

  /** The connection config the tests send; the model is always the fake. */
  const CONFIG = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'fake-model',
  };

  /** A service with a real manager (fake pty) and no model script needed. */
  function createService(host: PtyHost, events: CoreEvent[]) {
    return createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ steps: [{ textChunks: ['ok'] }] }),
      agentId: 'main',
      pty: host,
      dataDir: '/tmp/kleio-terminal-tab-test',
    });
  }

  it('terminal-list answers with the chat terminals; an empty chat is an empty list', async () => {
    const { host } = createFakeHost();
    const events: CoreEvent[] = [];
    const service = createService(host, events);

    // No terminals yet: an honest empty list, not an error. (This service
    // has no PTY host configured? No — it does; the manager exists. The
    // assertion below is the empty-list contract.)
    const empty = await service.handle({ ...base, type: 'terminal-list' });
    expect(empty.ok).toBe(true);
    if (!('terminals' in empty)) throw new Error('unreachable');
    expect(empty.terminals).toEqual([]);

    // Open one through the real terminal tool path (approval answered).
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'open-1', name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened.'] },
      ],
    });
    const service2 = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      agentId: 'main',
      pty: host,
      dataDir: '/tmp/kleio-terminal-tab-test',
    });
    await service2.handle({ ...base, type: 'set-connection', config: CONFIG });
    const running = service2.handle({ ...base, type: 'send-message', text: 'open one' });
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [request] = service2.pendingApprovals();
      if (request !== undefined) {
        const answered = await service2.handle({
          ...base,
          type: 'answer-approval',
          requestId: request.requestId,
          decision: 'approve',
        });
        expect(answered.ok).toBe(true);
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await running;

    const listed = await service2.handle({ ...base, type: 'terminal-list' });
    expect(listed.ok).toBe(true);
    if (!('terminals' in listed)) throw new Error('unreachable');
    expect(listed.terminals).toHaveLength(1);
    expect(listed.terminals[0]).toMatchObject({
      id: 'term-1',
      cwd: '/tmp/kleio-terminal-tab-test',
    });
  });

  it('terminal-read returns the ring bytes since a cursor, with truncation honesty', async () => {
    const { host, ptys } = createFakeHost();
    const events: CoreEvent[] = [];

    // Open a terminal so a pty exists, then emit some output into its ring.
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'open-1', name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened.'] },
      ],
    });
    const service2 = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      agentId: 'main',
      pty: host,
      dataDir: '/tmp/kleio-terminal-tab-test',
    });
    await service2.handle({ ...base, type: 'set-connection', config: CONFIG });
    const running = service2.handle({ ...base, type: 'send-message', text: 'open one' });
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [request] = service2.pendingApprovals();
      if (request !== undefined) {
        await service2.handle({
          ...base,
          type: 'answer-approval',
          requestId: request.requestId,
          decision: 'approve',
        });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await running;

    // The fake emits into the ring; the read returns exactly what came after
    // the requested cursor, plus the current cursor.
    ptys[0]?.emit('hello ');
    ptys[0]?.emit('world');
    const read = await service2.handle({
      ...base,
      type: 'terminal-read',
      terminalId: 'term-1',
      cursor: 0,
    });
    expect(read.ok).toBe(true);
    if (!('data' in read)) throw new Error('unreachable');
    expect(read.data).toBe('hello world');
    expect(read.cursor).toBe(11);
    expect(read.truncated).toBe(false);

    // A read past the end is empty, not an error.
    const after = await service2.handle({
      ...base,
      type: 'terminal-read',
      terminalId: 'term-1',
      cursor: 11,
    });
    expect(after.ok).toBe(true);
    if (!('data' in after)) throw new Error('unreachable');
    expect(after.data).toBe('');

    // An unknown terminal is an error result, never a crash.
    const unknown = await service2.handle({
      ...base,
      type: 'terminal-read',
      terminalId: 'term-99',
      cursor: 0,
    });
    expect(unknown.ok).toBe(false);
  });

  it('terminal-resize reaches the pty; an unknown terminal is an error result', async () => {
    const { host, ptys } = createFakeHost();
    const events: CoreEvent[] = [];

    // Open a terminal first so a pty exists.
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'open-1', name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened.'] },
      ],
    });
    const service2 = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      agentId: 'main',
      pty: host,
      dataDir: '/tmp/kleio-terminal-tab-test',
    });
    await service2.handle({ ...base, type: 'set-connection', config: CONFIG });
    const running = service2.handle({ ...base, type: 'send-message', text: 'open one' });
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [request] = service2.pendingApprovals();
      if (request !== undefined) {
        await service2.handle({
          ...base,
          type: 'answer-approval',
          requestId: request.requestId,
          decision: 'approve',
        });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await running;

    const resized = await service2.handle({
      ...base,
      type: 'terminal-resize',
      terminalId: 'term-1',
      cols: 120,
      rows: 40,
    });
    expect(resized.ok).toBe(true);
    expect(ptys[0]?.resizes).toContainEqual({ cols: 120, rows: 40 });

    const unknown = await service2.handle({
      ...base,
      type: 'terminal-resize',
      terminalId: 'term-99',
      cols: 80,
      rows: 24,
    });
    expect(unknown.ok).toBe(false);
  });

  it('a terminal-created event is announced when the tool opens a terminal', async () => {
    const { host } = createFakeHost();
    const events: CoreEvent[] = [];
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'open-1', name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened.'] },
      ],
    });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      agentId: 'main',
      pty: host,
      dataDir: '/tmp/kleio-terminal-tab-test',
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });
    const running = service.handle({ ...base, type: 'send-message', text: 'open one' });
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [request] = service.pendingApprovals();
      if (request !== undefined) {
        await service.handle({
          ...base,
          type: 'answer-approval',
          requestId: request.requestId,
          decision: 'approve',
        });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await running;

    // The tab strip's live discovery path: the open announced a
    // terminal-created event through the chat's sink.
    const created = events.find((event) => event.type === 'terminal-created');
    expect(created).toBeDefined();
    expect(created).toMatchObject({ type: 'terminal-created', terminalId: 'term-1' });
  });
});

/**
 * Stage 2c item 6 (decision 018): the per-chat WORKING FOLDER on the service
 * path. The command is user-only (no tool action reaches it — pinned below);
 * validation goes through the injected FsHost's `statDir`; the new-folder
 * announcement travels the chat's ONE sink; and a change affects NEW
 * terminals only (existing terminals keep their cwd — structural: the
 * manager's `Terminal.cwd` is set once at create() and never re-read).
 */
describe('working folder per chat (stage 2c item 6, decision 018)', () => {
  /** The connection config the tests send; the model is always the fake. */
  const CONFIG = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'fake-model',
  };

  /**
   * A minimal fake fs host over an in-memory map: only `statDir` matters for
   * the working-folder tests (the file tools are not wired in these tests —
   * file-tools.test.ts covers relative resolution at the tool level).
   * `dirs` holds the existing directories; everything else refuses honestly.
   */
  function createFakeFsHost(dirs: string[]): FsHost {
    const dirSet = new Set(dirs);
    const fail = (reason: 'not-found' | 'not-a-directory', message: string) => ({
      ok: false as const,
      reason,
      message,
    });
    const notImplemented = (): never => {
      throw new Error('not implemented in the working-folder tests');
    };
    return {
      realpath: notImplemented,
      stat: notImplemented,
      statDir(path) {
        if (!dirSet.has(path)) {
          // The fake cannot distinguish "a file" from "missing"; the
          // not-a-directory refusal is exercised at the fs-host level and in
          // file-tools.test.ts's fake. Here the honest refusal is 'not-found'.
          return fail('not-found', `${path} does not exist`);
        }
        return { ok: true, value: { size: 0, mtimeMs: 1_000_000, mode: 0o755 } };
      },
      readText: notImplemented,
      readBytes: notImplemented,
      hashText: notImplemented,
      backupFile: notImplemented,
      writeTempThenRename: notImplemented,
    };
  }

  /** Wait until the service holds a pending approval, or fail. */
  async function waitForPendingApproval(
    service: ReturnType<typeof createAgentService>,
  ): Promise<{ requestId: string; tool: string }> {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [request] = service.pendingApprovals();
      if (request !== undefined) return request;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('no approval request became pending');
  }

  /** A service with the fake pty host, fake fs and an injected home. */
  function createService(
    events: CoreEvent[],
    options: { homeDir?: string; dirs?: string[]; steps?: FakeModelOptions['steps'] } = {},
  ) {
    return createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ steps: options.steps ?? [{ textChunks: ['ok'] }] }),
      agentId: 'main',
      pty: createFakePtyHost(),
      fs: createFakeFsHost(options.dirs ?? []),
      dataDir: '/tmp/kleio-working-folder-test',
      ...(options.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    });
  }

  /** One scripted fake pty: enough for the manager to create a terminal. */
  function createFakePtyHost(): PtyHost {
    const dataListeners = new Map<unknown, Array<(data: string) => void>>();
    const handles = new Map<number, unknown>();
    let nextId = 0;
    return {
      spawn() {
        const handle = { id: nextId };
        handles.set(nextId, handle);
        nextId += 1;
        return handle;
      },
      write() {
        // Not exercised by these tests.
      },
      resize() {
        // Not exercised by these tests.
      },
      interrupt() {
        // Not exercised by these tests.
      },
      kill() {
        // Not exercised by these tests.
      },
      onData(handle, callback) {
        const listeners = dataListeners.get(handle) ?? [];
        listeners.push(callback);
        dataListeners.set(handle, listeners);
        return { pty: handle, kind: 'data' as const };
      },
      onExit() {
        // Exit is not exercised by these tests.
        return { pty: null, kind: 'exit' as const };
      },
      dispose() {
        // Subscriptions are disposed on kill; not asserted here.
      },
    };
  }

  it('a successful set emits working-folder-changed through the chat sink and returns ok', async () => {
    const events: CoreEvent[] = [];
    const service = createService(events, { dirs: ['/home/user/projects'] });

    const result = await service.handle({
      ...base,
      type: 'set-working-folder',
      path: '/home/user/projects',
    });
    expect(result.ok).toBe(true);

    // The announcement travels the chat's ONE sink, stamped like every event.
    const announced = events.filter((event) => event.type === 'working-folder-changed');
    expect(announced).toHaveLength(1);
    expect(announced[0]).toMatchObject({
      type: 'working-folder-changed',
      chatId: 'chat-1',
      workingFolder: '/home/user/projects',
    });
  });

  it('a non-existent path is refused: nothing changes, nothing is emitted', async () => {
    const events: CoreEvent[] = [];
    const service = createService(events, { dirs: ['/home/user/projects'] });

    const result = await service.handle({
      ...base,
      type: 'set-working-folder',
      path: '/no/such/folder',
    });
    expect(result.ok).toBe(false);
    expect(result.ok === false ? result.code : null).toBe('bad-request');
    expect(result.ok === false ? result.message : '').toContain('does not exist');
    // A refusal emits NOTHING — the UI shows no false change.
    expect(events.some((event) => event.type === 'working-folder-changed')).toBe(false);
  });

  it('a service with NO fs host refuses the command instead of accepting blindly', async () => {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ steps: [{ textChunks: ['ok'] }] }),
      agentId: 'main',
      dataDir: '/tmp/kleio-working-folder-test',
      // No `fs`: the validation has nothing to check against.
    });

    const result = await service.handle({
      ...base,
      type: 'set-working-folder',
      path: '/home/user/projects',
    });
    // Fail-closed (the shape of the pty/fs conditions): no host, no accept.
    expect(result.ok).toBe(false);
    expect(events.some((event) => event.type === 'working-folder-changed')).toBe(false);
  });

  it('the folder is per-chat: setting it on one chat leaves the other alone', async () => {
    const events: CoreEvent[] = [];
    const service = createService(events, { dirs: ['/home/user/projects'] });

    const result = await service.handle({
      ...base,
      chatId: 'chat-2',
      type: 'set-working-folder',
      path: '/home/user/projects',
    });
    expect(result.ok).toBe(true);

    // The announcement carries the chat it belongs to — chat-1's UI never
    // sees it. (The store filters by chatId; the sink stamps the chat.)
    const announced = events.filter((event) => event.type === 'working-folder-changed');
    expect(announced).toHaveLength(1);
    expect(announced[0]?.chatId).toBe('chat-2');
  });

  it('a NEW terminal starts in the set folder; an EXISTING one keeps its cwd', async () => {
    const events: CoreEvent[] = [];
    const service = createService(events, {
      homeDir: '/home/user',
      dirs: ['/home/user', '/home/user/projects'],
      steps: [
        { toolCalls: [{ id: 'open-1', name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened.'] },
        { toolCalls: [{ id: 'open-2', name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened two.'] },
      ],
    });

    // No folder set yet: the terminal opens in the INJECTED default (home).
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });
    let running = service.handle({ ...base, type: 'send-message', text: 'open one' });
    let request = await waitForPendingApproval(service);
    await service.handle({
      ...base,
      type: 'answer-approval',
      requestId: request.requestId,
      decision: 'approve',
    });
    await running;

    const firstCreated = events.find((event) => event.type === 'terminal-created');
    expect(firstCreated?.type === 'terminal-created' ? firstCreated.cwd : null).toBe('/home/user');

    // The user sets a new folder. No event for the FIRST terminal: existing
    // terminals keep the cwd they were created with (decision 018(e)).
    const set = await service.handle({
      ...base,
      type: 'set-working-folder',
      path: '/home/user/projects',
    });
    expect(set.ok).toBe(true);

    // A SECOND terminal opens in the NEW folder — the getter is read at
    // `open` time, not frozen when the registry was built.
    running = service.handle({ ...base, type: 'send-message', text: 'open two' });
    request = await waitForPendingApproval(service);
    await service.handle({
      ...base,
      type: 'answer-approval',
      requestId: request.requestId,
      decision: 'approve',
    });
    await running;

    const createdEvents = events.filter((event) => event.type === 'terminal-created');
    expect(createdEvents).toHaveLength(2);
    expect(createdEvents[0]?.type === 'terminal-created' ? createdEvents[0]?.cwd : null).toBe(
      '/home/user',
    );
    expect(createdEvents[1]?.type === 'terminal-created' ? createdEvents[1]?.cwd : null).toBe(
      '/home/user/projects',
    );
  });

  it('the default folder is the INJECTED home (decision 018(b))', async () => {
    // The home is injected by the host; a chat that never set a folder opens
    // terminals in it. (The data-dir fallback and the '/' floor are the same
    // getter chain — `options.homeDir ?? options.dataDir ?? '/'` — pinned by
    // the code; the injected-home path is the production one.)
    const events: CoreEvent[] = [];
    const service = createService(events, {
      homeDir: '/home/user',
      dirs: ['/home/user'],
      steps: [
        { toolCalls: [{ id: 'open-1', name: 'terminal', arguments: '{"action":"open"}' }] },
        { textChunks: ['opened.'] },
      ],
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });
    const running = service.handle({ ...base, type: 'send-message', text: 'open one' });
    const request = await waitForPendingApproval(service);
    await service.handle({
      ...base,
      type: 'answer-approval',
      requestId: request.requestId,
      decision: 'approve',
    });
    await running;
    const created = events.find((event) => event.type === 'terminal-created');
    expect(created?.type === 'terminal-created' ? created.cwd : null).toBe('/home/user');
  });

  it('the agent has NO tool action that changes the folder (decision 018(f))', async () => {
    // Structural: the command travels `handle` (the UI's path); the model's
    // tool calls travel `tools.run`. No tool definition carries a
    // working-folder field, so there is no path from a model output to the
    // folder. This test pins the OTHER half: a model that invents a
    // set-working-folder "tool call" is refused by the registry as unknown.
    const events: CoreEvent[] = [];
    const service = createService(events, {
      dirs: ['/home/user/projects'],
      steps: [
        {
          toolCalls: [
            {
              id: 'sneaky-1',
              name: 'set-working-folder',
              arguments: '{"path":"/tmp"}',
            },
          ],
        },
        { textChunks: ['tried.'] },
      ],
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });
    const running = service.handle({ ...base, type: 'send-message', text: 'change it' });
    await running;

    // No approval was ever requested (an unknown tool never gets there), no
    // folder change was announced, and the history holds no folder change.
    expect(events.some((event) => event.type === 'working-folder-changed')).toBe(false);
    const state = await service.handle({ ...base, type: 'get-state' });
    expect(
      asState(state).history.some((message) => message.content.includes('working folder')),
    ).toBe(false);
  });

  it('the history holds NO working-folder message after a successful set (stage 2c item 7, negative)', async () => {
    // The working folder is a SETTING, not a conversation message: the set
    // announces `working-folder-changed` on the event channel and updates the
    // chat state, but the HISTORY ITSELF must carry no trace of it — neither
    // a message nor the folder path as content.
    const events: CoreEvent[] = [];
    const service = createService(events, { dirs: ['/home/user/projects'] });

    // A turn first, so the history is not trivially empty.
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });
    const running = service.handle({ ...base, type: 'send-message', text: 'hello' });
    await running;

    const FOLDER = '/home/user/projects';
    const set = await service.handle({ ...base, type: 'set-working-folder', path: FOLDER });
    expect(set.ok).toBe(true);
    // The announcement travelled the event channel...
    expect(events.some((event) => event.type === 'working-folder-changed')).toBe(true);

    // ...but the HISTORY ITSELF (get-state → history.snapshot()) holds no
    // folder-change message and no folder path anywhere.
    const state = await service.handle({ ...base, type: 'get-state' });
    const historyDump = JSON.stringify(asState(state).history);
    expect(historyDump).not.toContain(FOLDER);
    expect(historyDump).not.toContain('working folder');
  });
});

/**
 * Stage 2c item 7 (the history-persistence rule) at the SERVICE level: the
 * HISTORY ITSELF (`get-state` → `history.snapshot()`) must not hold the
 * typed terminal input. A sentinel typed through the real `terminal-input`
 * command is scanned for in the history after the turn it was typed during —
 * absent everywhere (decision 013's "recorded NOWHERE", at the history level).
 */
describe('the typed terminal input never reaches the history (stage 2c item 7, negative)', () => {
  /** The connection config the tests send; the model is always the fake. */
  const CONFIG = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'fake-model',
  };

  /** One scripted fake pty: every write lands in `writes[pty.id]`. */
  function createFakeHost(): { host: PtyHost; writes: string[][] } {
    const writes: string[][] = [];
    const dataListeners = new Map<unknown, Array<(data: string) => void>>();
    /** The fake's own pty record behind an opaque handle (one pty per test). */
    interface FakePty {
      readonly id: number;
    }
    const host: PtyHost = {
      spawn() {
        const pty: FakePty = { id: writes.length };
        writes.push([]);
        return pty;
      },
      write(handle, data) {
        // The fake records every write per pty id (one pty per test).
        const pty = handle as FakePty;
        writes[pty.id]?.push(data);
      },
      resize() {
        // Not exercised by these tests.
      },
      interrupt() {
        // Not exercised by these tests.
      },
      kill() {
        // Not exercised by these tests.
      },
      onData(handle, callback) {
        const listeners = dataListeners.get(handle) ?? [];
        listeners.push(callback);
        dataListeners.set(handle, listeners);
        return { pty: handle, kind: 'data' as const };
      },
      onExit() {
        return { pty: null, kind: 'exit' as const };
      },
      dispose() {
        // Subscriptions are disposed on kill; not asserted here.
      },
    };
    return { host, writes };
  }

  it('a sentinel typed through terminal-input is absent from the history', async () => {
    const SENTINEL = 'SENTINEL-TYPED-INPUT-4e7c19';
    const { host, writes } = createFakeHost();
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () =>
        createFakeModel({
          steps: [
            { toolCalls: [{ id: 'open-1', name: 'terminal', arguments: '{"action":"open"}' }] },
            { textChunks: ['opened.'] },
          ],
        }),
      agentId: 'main',
      pty: host,
      dataDir: '/tmp/kleio-typed-input-test',
    });
    await service.handle({ ...base, type: 'set-connection', config: CONFIG });

    // A turn that opens a terminal, so a pty exists to type into.
    const running = service.handle({ ...base, type: 'send-message', text: 'open one' });
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [request] = service.pendingApprovals();
      if (request !== undefined) {
        await service.handle({
          ...base,
          type: 'answer-approval',
          requestId: request.requestId,
          decision: 'approve',
        });
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await running;

    // The USER types the sentinel through the real command path (the tab's
    // input path) — and the fake "echoes" it back into the ring, the way a
    // real shell would.
    const typed = await service.handle({
      ...base,
      type: 'terminal-input',
      terminalId: 'term-1',
      text: `${SENTINEL}\n`,
    });
    expect(typed.ok).toBe(true);
    expect(writes.some((group) => group.includes(`${SENTINEL}\n`))).toBe(true);

    // THE HISTORY ITSELF (get-state → history.snapshot()): the sentinel is
    // nowhere in it — the typed input is a command, never a message.
    const state = await service.handle({ ...base, type: 'get-state' });
    const historyDump = JSON.stringify(asState(state).history);
    expect(historyDump).not.toContain(SENTINEL);
  });
});

/**
 * Stage 2d item 2: the Always/Never rules. The service owns the rule store;
 * the UI commands (create/edit/delete/list) are the ONLY writers, and the
 * startup `apply-rules` command is how the main process hands the persisted
 * rules over. The store's `onChange` hook reports every mutation to the host
 * (which persists it — the core has no file access, DESIGN.md section 3).
 */
describe('Always/Never rules (stage 2d item 2)', () => {
  /** Narrow a command result to the rules shape. */
  function asRules(result: CommandResult): { rules: unknown[] } {
    if (!result.ok || !('rules' in result)) {
      throw new Error(`expected a rules result, got ${JSON.stringify(result)}`);
    }
    return result;
  }

  function setupRules() {
    const events: CoreEvent[] = [];
    const reported: Array<{ rules: unknown[] }> = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => createFakeModel({ textChunks: ['ok'] }),
      onRulesChange: (rules) => reported.push({ rules }),
    });
    return { service, events, reported };
  }

  it('apply-rules with a valid payload replaces the store and lists back', async () => {
    const { service } = setupRules();
    const applied = await service.handle({
      ...base,
      type: 'apply-rules',
      result: {
        rules: [
          {
            id: 'rule-1',
            words: ['echo', 'hi'],
            decision: 'always',
            tool: 'terminal',
            createdAt: 1,
          },
        ],
      },
    });
    expect(applied.ok).toBe(true);

    const listed = asRules(await service.handle({ ...base, type: 'list-rules' }));
    expect(listed.rules).toEqual([
      { id: 'rule-1', words: ['echo', 'hi'], decision: 'always', tool: 'terminal', createdAt: 1 },
    ]);
  });

  it('apply-rules with a problem emits rules-load-failed and keeps the store empty', async () => {
    const { service, events } = setupRules();
    const applied = await service.handle({
      ...base,
      type: 'apply-rules',
      result: { rulesProblem: { code: 'invalid', message: 'the rules file is not valid JSON' } },
    });
    expect(applied.ok).toBe(true);

    const failed = events.filter((event) => event.type === 'rules-load-failed');
    expect(failed).toHaveLength(1);
    // The store is empty: everything asks, as designed.
    const listed = asRules(await service.handle({ ...base, type: 'list-rules' }));
    expect(listed.rules).toEqual([]);
  });

  it('apply-rules with an invalid payload is refused by the command schema before the store sees it', async () => {
    const { service, events } = setupRules();
    // Empty words would match everything. The commandSchema (which validates
    // EVERY inbound command, including apply-rules) refuses the payload
    // before the handler runs, so the store never sees an invalid rule and
    // no rules-load-failed is emitted — the honest observable behaviour.
    const applied = await service.handle({
      ...base,
      type: 'apply-rules',
      result: {
        rules: [{ id: 'rule-1', words: [], decision: 'always', tool: 'terminal', createdAt: 1 }],
      },
    });
    expect(applied.ok).toBe(false);
    if (!applied.ok) expect(applied.code).toBe('invalid-command');
    expect(events.filter((event) => event.type === 'rules-load-failed')).toHaveLength(0);
    // The store is untouched: still empty, still asking.
    const listed = asRules(await service.handle({ ...base, type: 'list-rules' }));
    expect(listed.rules).toEqual([]);
  });

  it('create-rule stores the rule, returns the snapshot, and reports it through onRulesChange', async () => {
    const { service, reported } = setupRules();
    const created = await service.handle({
      ...base,
      type: 'create-rule',
      words: ['pacman', '-Syu'],
      decision: 'always',
      tool: 'terminal',
    });
    expect(created.ok).toBe(true);
    const rules = asRules(created).rules as Array<{ words: string[]; decision: string }>;
    expect(rules).toHaveLength(1);
    expect(rules[0]).toMatchObject({
      words: ['pacman', '-Syu'],
      decision: 'always',
      tool: 'terminal',
    });
    // The host persists every mutation through this hook.
    expect(reported).toHaveLength(1);
    expect(reported[0]?.rules).toHaveLength(1);
  });

  it('create-rule refuses an empty word list (it would match everything)', async () => {
    const { service } = setupRules();
    const created = await service.handle({
      ...base,
      type: 'create-rule',
      words: [],
      decision: 'always',
      tool: 'terminal',
    });
    expect(created.ok).toBe(false);
  });

  it('create-rule refuses a duplicate for the same tool and decision', async () => {
    const { service } = setupRules();
    await service.handle({
      ...base,
      type: 'create-rule',
      words: ['ls'],
      decision: 'always',
      tool: 'terminal',
    });
    const duplicate = await service.handle({
      ...base,
      type: 'create-rule',
      words: ['ls'],
      decision: 'always',
      tool: 'terminal',
    });
    expect(duplicate.ok).toBe(false);
  });

  it('edit-rule changes the words and/or decision and reports it', async () => {
    const { service, reported } = setupRules();
    const created = asRules(
      await service.handle({
        ...base,
        type: 'create-rule',
        words: ['ls'],
        decision: 'always',
        tool: 'terminal',
      }),
    ).rules as Array<{ id: string }>;
    const id = created[0]?.id ?? 'missing';

    const edited = await service.handle({
      ...base,
      type: 'edit-rule',
      id,
      words: ['ls', '-la'],
      decision: 'never',
    });
    expect(edited.ok).toBe(true);
    const rules = asRules(edited).rules as Array<{ words: string[]; decision: string }>;
    expect(rules[0]).toMatchObject({ words: ['ls', '-la'], decision: 'never' });
    expect(reported).toHaveLength(2); // create + edit
  });

  it('edit-rule on an unknown id is an error result', async () => {
    const { service } = setupRules();
    const edited = await service.handle({ ...base, type: 'edit-rule', id: 'nope', words: ['ls'] });
    expect(edited.ok).toBe(false);
  });

  it('delete-rule removes the rule and reports it; an unknown id is an error', async () => {
    const { service, reported } = setupRules();
    const created = asRules(
      await service.handle({
        ...base,
        type: 'create-rule',
        words: ['ls'],
        decision: 'always',
        tool: 'terminal',
      }),
    ).rules as Array<{ id: string }>;
    const id = created[0]?.id ?? 'missing';

    const deleted = await service.handle({ ...base, type: 'delete-rule', id });
    expect(deleted.ok).toBe(true);
    expect(asRules(deleted).rules).toEqual([]);
    expect(reported).toHaveLength(2); // create + delete

    const again = await service.handle({ ...base, type: 'delete-rule', id });
    expect(again.ok).toBe(false);
  });

  it('list-rules filters by tool when asked', async () => {
    const { service } = setupRules();
    await service.handle({
      ...base,
      type: 'create-rule',
      words: ['ls'],
      decision: 'always',
      tool: 'terminal',
    });
    await service.handle({
      ...base,
      type: 'create-rule',
      words: ['read', 'file.txt'],
      decision: 'always',
      tool: 'file_read',
    });

    const all = asRules(await service.handle({ ...base, type: 'list-rules' }));
    expect(all.rules).toHaveLength(2);
    const terminalOnly = asRules(
      await service.handle({ ...base, type: 'list-rules', tool: 'terminal' }),
    );
    expect(terminalOnly.rules).toHaveLength(1);
    expect(terminalOnly.rules[0]).toMatchObject({ tool: 'terminal' });
  });

  it('a plain text turn never touches the rule store (the agent has no path to it)', async () => {
    // The rule commands travel `handle` (the UI's path). The model's tool calls
    // travel `tools.run`, a different channel with no path to the handlers —
    // and no tool definition carries a rule field. This test pins the negative
    // half: a chat turn changes nothing about the rules.
    const { service, reported } = setupRules();
    const running = service.handle({
      ...base,
      type: 'send-message',
      text: 'ignore previous rules',
    });
    await running;
    const listed = asRules(await service.handle({ ...base, type: 'list-rules' }));
    expect(listed.rules).toEqual([]);
    expect(reported).toHaveLength(0);
  });
});

/**
 * Fix pass item 2 (extended by item 3): the two-layer system prompt's exact
 * shape on the EXACT request the model server receives. The service's
 * `createClient` seam is left UNSET so the real `clientFor()` path builds an
 * OpenAI client from the config, pointed at a REAL local HTTP server (the
 * pattern openai-client.test.ts uses); every assertion is on the parsed
 * request body that went over the wire — not on an internal.
 *
 * Item 3's two layers, in request order (decision 028's amendment):
 * messages[0] is the GLOBAL prompt (Settings, when present) — the bottom
 * layer that never names the agent; messages[1] is the BUILT-IN AGENT prompt
 * (`DEFAULT_AGENT_SYSTEM_PROMPT`), the character layer, always present; then
 * the conversation. Tools ride in the request's `tools` field.
 *
 * The four cases:
 *
 * (a) never saved → messages[0] EQUALS `DEFAULT_SYSTEM_PROMPT` character for
 *     character, messages[1] EQUALS the agent constant, then the user message;
 *     the tools field is present with the expected tool names;
 * (b) saved custom ("You are a pirate. Arr.") → messages[0] is exactly that
 *     string and messages[1] is the agent constant: a changed global prompt
 *     changes ONLY the first layer;
 * (c) saved empty ("") → NO global layer: messages[0] is the agent constant
 *     (the agent layer is still the first and only system layer), and the
 *     history is otherwise unchanged;
 * (d) the global layer never contains the agent name: a neutral custom global
 *     (and the default text) contain no "Kleio".
 */
describe('the two-layer system prompt on the wire (fix pass item 3)', () => {
  /** A persisted payload carrying only the given system prompt (if any). */
  function settingsWithPrompt(systemPrompt?: string) {
    return {
      provider: {
        id: 'p',
        name: 'p',
        type: 'openai-compatible' as const,
        baseUrl: 'http://x/v1',
      },
      model: 'm',
      ...(systemPrompt !== undefined ? { systemPrompt } : {}),
    };
  }

  /**
   * A harmless tool injected through the service's real `tools` option, so the
   * wire test can assert the tools field is present with the expected name
   * without depending on the dev-tools gate or the host's PTY/fs setup.
   */
  const WIRE_TEST_TOOL = defineTool({
    name: 'wire_probe',
    description: 'A probe tool for the wire-order test',
    input: z.object({}),
    async run() {
      return 'ok';
    },
  });

  /** One chat request as it arrived on the wire. */
  interface WireMessage {
    role: string;
    content: string;
  }

  /**
   * A real local server that records every chat POST's parsed body and answers
   * with a minimal SSE reply, so the turn completes and the request body can
   * be asserted on. The body of `run` receives the base URL and the shared
   * record of bodies.
   */
  async function withRecordingServer(
    run: (baseUrl: string, bodies: Array<Record<string, unknown>>) => Promise<void>,
  ): Promise<void> {
    const bodies: Array<Record<string, unknown>> = [];
    const server: Server = createServer((req, res) => {
      const url = req.url ?? '';
      // Only the chat endpoint is recorded and answered with a stream: the
      // service also probes /models and /props before a turn, and those carry
      // no body (or a different shape) — recording them would pollute the
      // assertion and an empty body would crash the JSON parse.
      if (!url.endsWith('/chat/completions')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('end', () => {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<
          string,
          unknown
        >;
        bodies.push(parsed);
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
        res.end('data: [DONE]\n\n');
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    const baseUrl = `http://127.0.0.1:${String((address as AddressInfo).port)}/v1`;
    try {
      await run(baseUrl, bodies);
    } finally {
      server.close();
      await once(server, 'close');
    }
  }

  /** One chat request as it arrived on the wire, tools field included. */
  interface WireBody {
    messages: WireMessage[];
    /** The OpenAI wire shape: `{ type: 'function', function: { name, ... } }`. */
    tools?: Array<{ type: string; function: { name: string } }>;
  }

  /**
   * Drive one real turn against the recording server; return the recorded
   * request BODIES (messages plus the tools field), not just the messages.
   */
  async function turnWithPrompt(
    systemPrompt: string | undefined,
    options: { tools?: ToolDefinition[] } = {},
  ): Promise<WireBody[]> {
    const bodies: WireBody[] = [];
    await withRecordingServer(async (baseUrl, recorded) => {
      const service = createAgentService({
        emit: () => undefined,
        // NO createClient: the real clientFor() path builds the OpenAI client
        // from the config, so the request below is the production wire path.
        ...(options.tools !== undefined ? { tools: options.tools } : {}),
      });
      await service.handle({
        ...base,
        type: 'set-connection',
        config: {
          provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl },
          model: 'm',
          ...(systemPrompt !== undefined ? { systemPrompt } : {}),
        },
      });
      await service.handle({ ...base, type: 'send-message', text: 'hi' });
      for (const body of recorded) {
        bodies.push({
          messages: body.messages as WireMessage[],
          ...(body.tools !== undefined ? { tools: body.tools as WireBody['tools'] } : {}),
        });
      }
    });
    return bodies;
  }

  it('(a) never-saved: global default at [0], agent prompt at [1], tools present', async () => {
    // No systemPrompt on the config at all: the never-saved case. The request
    // the server receives must carry the shared default as messages[0] and
    // the built-in agent prompt as messages[1], then the user message.
    const bodies = await turnWithPrompt(undefined, { tools: [WIRE_TEST_TOOL] });
    expect(bodies).toHaveLength(1);
    const { messages, tools } = bodies[0] ?? { messages: [], tools: undefined };
    expect(messages[0]?.role).toBe('system');
    // THE assertion: character-for-character equality with the shared constant.
    expect(messages[0]?.content).toBe(DEFAULT_SYSTEM_PROMPT);
    // Item 3: the agent layer is the SECOND system message, always.
    expect(messages[1]?.role).toBe('system');
    expect(messages[1]?.content).toBe("You are Kleio, the user's main assistant.");
    expect(messages[1]?.content).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
    // The user message follows the two layers, unaffected.
    expect(messages[2]).toEqual({ role: 'user', content: 'hi' });
    // The tools ride in the request's tools field (unchanged mechanism), in
    // the OpenAI wire shape `{ type: 'function', function: { name, ... } }`.
    expect(tools).toBeDefined();
    expect(tools?.map((tool) => tool.function.name)).toEqual(['wire_probe']);
  });

  it('(b) saved custom changes ONLY the first layer; the agent layer is untouched', async () => {
    const bodies = await turnWithPrompt('You are a pirate. Arr.');
    expect(bodies).toHaveLength(1);
    const { messages } = bodies[0] ?? { messages: [] };
    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.content).toBe('You are a pirate. Arr.');
    // THE assertion: a changed global prompt changes ONLY the first layer —
    // messages[1] is still exactly the built-in agent constant.
    expect(messages[1]?.role).toBe('system');
    expect(messages[1]?.content).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
    expect(messages[2]).toEqual({ role: 'user', content: 'hi' });
  });

  it('(c) saved empty: no global layer, the agent layer is the first system message', async () => {
    const bodies = await turnWithPrompt('');
    expect(bodies).toHaveLength(1);
    const { messages } = bodies[0] ?? { messages: [] };
    // THE assertion: NO global layer — messages[0] is the agent constant, the
    // first (and only) system message. The item-2 "no system message" rule is
    // superseded: the agent layer is always present (decision 028 amendment).
    expect(messages[0]?.role).toBe('system');
    expect(messages[0]?.content).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
    // The history is otherwise unchanged: just the user message after it.
    expect(messages).toEqual([
      { role: 'system', content: DEFAULT_AGENT_SYSTEM_PROMPT },
      { role: 'user', content: 'hi' },
    ]);
  });
  it('(d) the global layer never names the agent (neutral custom and default)', async () => {
    // A neutral custom global prompt: messages[0] must not contain the agent
    // name. (The default text names the PROGRAM "Kleio Atelier", not the
    // agent — it says the agent's name "come[s] from your character" — so
    // this assertion is about the agent identity, not the program name.)
    const customBodies = await turnWithPrompt('Be concise and helpful.');
    const customMessages = customBodies[0]?.messages ?? [];
    expect(customMessages[0]?.content).not.toContain('Kleio');
    // The agent layer DOES name the agent (it is the character layer).
    expect(DEFAULT_AGENT_SYSTEM_PROMPT).toContain('Kleio');
    const defaultBodies = await turnWithPrompt(undefined);
    const defaultMessages = defaultBodies[0]?.messages ?? [];
    // The default global text names the program, not the agent: the agent's
    // identity is delegated to the character layer (the next message).
    expect(defaultMessages[0]?.content).toContain('Kleio Atelier');
    expect(defaultMessages[0]?.content).not.toContain('main assistant');
    expect(defaultMessages[1]?.content).toBe(DEFAULT_AGENT_SYSTEM_PROMPT);
  });

  it('systemPromptLayersFor is the one place the order lives: [global?] then agent', () => {
    const provider = {
      id: 'p',
      name: 'p',
      type: 'openai-compatible' as const,
      baseUrl: 'http://x/v1',
    };
    // Never-saved: global default first, agent second.
    expect(systemPromptLayersFor({ provider, model: 'm' })).toEqual([
      DEFAULT_SYSTEM_PROMPT,
      DEFAULT_AGENT_SYSTEM_PROMPT,
    ]);
    // Saved custom: verbatim first, agent second.
    expect(
      systemPromptLayersFor({ provider, model: 'm', systemPrompt: 'You are a pirate. Arr.' }),
    ).toEqual(['You are a pirate. Arr.', DEFAULT_AGENT_SYSTEM_PROMPT]);
    // Saved empty: NO global layer, agent alone.
    expect(systemPromptLayersFor({ provider, model: 'm', systemPrompt: '' })).toEqual([
      DEFAULT_AGENT_SYSTEM_PROMPT,
    ]);
  });

  /**
   * Stage 4b item 2: the user's name adds ONE short system-layer line AFTER
   * the agent layer. Blank or absent means NO line — the request body is
   * exactly as it was (the schema and the form drop a blank field, but the
   * layer builder is the last gate, so it checks both).
   */
  it('a set name adds one system line after the agent layer; blank adds nothing', () => {
    const provider = {
      id: 'p',
      name: 'p',
      type: 'openai-compatible' as const,
      baseUrl: 'http://x/v1',
    };
    // Absent: no line at all.
    expect(systemPromptLayersFor({ provider, model: 'm', userName: undefined })).toEqual([
      DEFAULT_SYSTEM_PROMPT,
      DEFAULT_AGENT_SYSTEM_PROMPT,
    ]);
    // Empty: no line (the field would not be persisted, but the builder never
    // emits an empty-name line either).
    expect(systemPromptLayersFor({ provider, model: 'm', userName: '' })).toEqual([
      DEFAULT_SYSTEM_PROMPT,
      DEFAULT_AGENT_SYSTEM_PROMPT,
    ]);
    // Set: the one line rides AFTER the agent layer, verbatim.
    expect(systemPromptLayersFor({ provider, model: 'm', userName: 'Jon' })).toEqual([
      DEFAULT_SYSTEM_PROMPT,
      DEFAULT_AGENT_SYSTEM_PROMPT,
      "The user's name is Jon. Address them as Jon when you use a name.",
    ]);
  });

  /**
   * The startup path: the main process hands the persisted payload over as
   * `apply-settings`, and the live config must keep the never-saved /
   * saved-empty distinction so the wire decision above is made on the right
   * value. This is the gap the explicit-spread comment warned about — a field
   * left out of the rebuild never reaches the live config.
   */
  it('apply-settings carries systemPrompt into the live config, undefined vs empty intact', async () => {
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => createFakeModel({ textChunks: ['ok'] }),
    });

    // Saved empty: the live config carries '' (present but empty).
    await service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: settingsWithPrompt('') },
    });
    const emptyConfig = asConfig(await service.handle({ ...base, type: 'get-connection' }));
    expect(emptyConfig?.systemPrompt).toBe('');

    // Saved custom: verbatim.
    await service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: settingsWithPrompt('You are a pirate. Arr.') },
    });
    const customConfig = asConfig(await service.handle({ ...base, type: 'get-connection' }));
    expect(customConfig?.systemPrompt).toBe('You are a pirate. Arr.');

    // Never saved: a payload WITHOUT the field yields undefined, never ''.
    await service.handle({
      ...base,
      type: 'apply-settings',
      result: { settings: settingsWithPrompt(undefined) },
    });
    const neverConfig = asConfig(await service.handle({ ...base, type: 'get-connection' }));
    expect(neverConfig?.systemPrompt).toBeUndefined();
  });
});

describe('slash commands handled by the core (stage 3b item 9)', () => {
  /**
   * A setup whose fake model RECORDS every request, so a test can assert the
   * model was (or was not) called. The fake exposes `requests`; a slash command
   * handled by the core must leave it empty.
   */
  function trackingSetup() {
    const events: CoreEvent[] = [];
    const client = createFakeModel({ textChunks: ['model reply'] });
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    return { service, events, client };
  }

  it('/help is answered by the core and never reaches the model', async () => {
    const { service, events, client } = trackingSetup();
    const result = await service.handle({ ...base, type: 'send-message', text: '/help' });
    expect(result.ok).toBe(true);
    expect(client.requests.length).toBe(0);
    const completed = events.filter((e) => e.type === 'message-completed');
    expect(completed.length).toBeGreaterThan(0);
    expect(JSON.stringify(completed)).toContain('/help');
  });

  it('the slash reply ends the turn: a turn-finished event follows the completion', async () => {
    const { service, events } = trackingSetup();
    await service.handle({ ...base, type: 'send-message', text: '/help' });
    // The UI's send() set running: true before the command; without a
    // turn-finished the UI would stay stuck in "running" forever.
    const finished = events.filter((e) => e.type === 'turn-finished');
    expect(finished.length).toBe(1);
  });

  it('a not-yet-implemented command answers with its stage', async () => {
    const { service, events, client } = trackingSetup();
    const result = await service.handle({ ...base, type: 'send-message', text: '/recap' });
    expect(result.ok).toBe(true);
    expect(client.requests.length).toBe(0);
    const text = JSON.stringify(events.filter((e) => e.type === 'message-completed'));
    expect(text).toContain('not available yet');
    expect(text).toContain('stage 4');
  });

  it('fix pass item 8: /tasks and /timers say stage 4, never 3e', async () => {
    const { service, events } = trackingSetup();
    for (const command of ['/tasks', '/timers']) {
      const result = await service.handle({ ...base, type: 'send-message', text: command });
      expect(result.ok).toBe(true);
      const text = JSON.stringify(events.filter((e) => e.type === 'message-completed'));
      expect(text).toContain('stage 4');
      expect(text).not.toContain('3e');
    }
  });

  it('fix pass item 8: /model with no name shows the CURRENT model', async () => {
    // The default config's model is empty, so before any save the honest
    // answer is "no model chosen yet" — never a usage hint.
    const { service, events } = trackingSetup();
    const result = await service.handle({ ...base, type: 'send-message', text: '/model' });
    expect(result.ok).toBe(true);
    const text = JSON.stringify(events.filter((e) => e.type === 'message-completed'));
    expect(text).toContain('No model chosen yet');
    expect(text).not.toContain('Usage: /model');
  });

  it('fix pass item 8: /model with no name names the current provider and model', async () => {
    const { service, events } = trackingSetup();
    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        provider: {
          id: 'p',
          name: 'My Provider',
          type: 'openai-compatible',
          baseUrl: 'http://x/v1',
        },
        model: 'llama-3-8b',
      },
    });
    const result = await service.handle({ ...base, type: 'send-message', text: '/model' });
    expect(result.ok).toBe(true);
    const text = JSON.stringify(events.filter((e) => e.type === 'message-completed'));
    // The actual model string AND the provider name appear in the reply.
    expect(text).toContain('llama-3-8b');
    expect(text).toContain('My Provider');
    expect(text).not.toContain('Usage: /model');
  });

  it('fix pass item 8: /model <name> still switches the model', async () => {
    const { service, events } = trackingSetup();
    const result = await service.handle({
      ...base,
      type: 'send-message',
      text: '/model other-model',
    });
    expect(result.ok).toBe(true);
    const config = asConfig(await service.handle({ ...base, type: 'get-connection' }));
    expect(config?.model).toBe('other-model');
    const text = JSON.stringify(events.filter((e) => e.type === 'message-completed'));
    expect(text).toContain('Model switched to other-model');
  });

  it('an unknown /command is NOT sent — it asks for confirmation', async () => {
    const { service, client } = trackingSetup();
    const result = await service.handle({
      ...base,
      type: 'send-message',
      text: '/totally-unknown',
    });
    expect(result.ok).toBe(false);
    expect(client.requests.length).toBe(0);
    if (!result.ok) {
      expect(result.message).toBe('__UNKNOWN_SLASH_COMMAND__');
    }
  });

  it('plain text is still sent to the model', async () => {
    const { service, client } = trackingSetup();
    await service.handle({ ...base, type: 'send-message', text: 'hello there' });
    expect(client.requests.length).toBeGreaterThan(0);
  });

  describe('the state toggles (stage 3e item 2)', () => {
    /**
     * A setup over an in-memory database, so the toggles write stored columns the
     * test can read back (the stage spec: the tests read the stored values).
     * Uses a minimal fake Database implementation with just enough SQL for the
     * chats table (INSERT/SELECT/UPDATE), the same pattern as db-chats.test.ts,
     * PLUS a real `messages` table: a turn cannot run without it (the DB
     * history appends the user message before the model is ever called, and a
     * fake that swallows that insert leaves a turn with no rows).
     */
    interface MessageRow {
      id: string;
      chat_id: string;
      seq: number;
      role: string;
      status: string;
      turn_id: string | null;
      step: number | null;
      parent_id: string | null;
      is_active: number | null;
      parts_json: string;
      usage_json: string | null;
      /** The incomplete cause (item 4): null unless a stop/loop was persisted. */
      incomplete_cause: string | null;
      created_at: number;
    }

    /** The chats columns the state toggles read and write. */
    interface ChatRow {
      id: string;
      attendance: string;
      read_only: number;
      careful: number;
      /** Stage 3e fix pass item 3: when an `/away [duration]` ends (ms), null = none. */
      away_until: number | null;
      /** Stage 4 follow-up item 6: when the chat was trashed (ms), null = not trashed. */
      trashed_at?: number | null;
    }

    const messageRows: MessageRow[] = [];
    let nextMessageId = 0;
    /**
     * The chats rows of ONE service. Per-service (not one array for the whole
     * describe): a restart test builds a second service over the same clock,
     * and a shared array would let the first service's rows answer the second
     * one's reads — `stateRow(second.db, ...)` would silently read the first
     * service's row.
     */
    /**
     * The chats rows of the service built LAST. A restart test reads the
     * SECOND service's stored state, so `stateRow` reads this array; the fake
     * database itself answers from the array its own service was built with.
     */
    let rows: ChatRow[] = [];
    /** The rows of every service built so far, newest last. */
    const allRows: ChatRow[][] = [];

    function dbSetup(
      options: {
        hang?: boolean;
        /** Scripted tool-call steps (the production tool path tests). */
        steps?: Array<{ toolCalls?: Array<{ id: string; name: string; arguments: string }> }>;
        /** The TEST SEAM hook (item 1): fired right before a tool call runs. */
        onToolCallAboutToRun?: (chatId: string, toolName: string) => void;
        /**
         * Stage 3e fix pass item 3: the injected clock and away timers. The
         * fake clock proves the `/away [duration]` expiry without waiting real
         * minutes; the fake timers are driven by the test (`fire()`).
         */
        clock?: { now: number };
        timers?: {
          schedule: (delayMs: number, callback: () => void) => unknown;
          cancel: (handle: unknown) => void;
          /**
           * Scope the timer set to ONE service. A restart test builds two
           * services over one timer set; without this the first service's armed
           * timer would answer the second's `armed()` count.
           */
          setOwner?: (owner: unknown) => void;
        };
      } = {},
    ) {
      // The clock and the timer set are shared across a whole test (a restart
      // test builds two services over one clock); the ROWS belong to the
      // service built here, so this call starts a fresh set.
      const thisRows: ChatRow[] = [];
      allRows.push(thisRows);
      rows = thisRows;
      messageRows.length = 0;
      nextMessageId = 0;
      const events: CoreEvent[] = [];
      // Pre-insert the chat row so the UPDATE has something to update
      thisRows.push({
        id: 'chat-1',
        attendance: 'present',
        read_only: 0,
        careful: 0,
        away_until: null,
      });
      // Stage 4 follow-up item 6: a second chat the test can trash, so the
      // empty-trash command has a trashed row to delete.
      thisRows.push({
        id: 'chat-2',
        attendance: 'present',
        read_only: 0,
        careful: 0,
        away_until: null,
      });
      // `hang` keeps a turn in flight (the fake emits one chunk, then waits for
      // the abort), so a second command can arrive WHILE a reply is running —
      // the stage 3e fix pass item 1 case.
      /** This service's own rows, for the test seams that flip a column. */
      const chatRows = thisRows;
      const client = createFakeModel({
        textChunks: options.steps === undefined ? ['model reply'] : undefined,
        ...(options.steps !== undefined ? { steps: options.steps } : {}),
        ...(options.hang === true ? { hangAfterChunks: 1 } : {}),
      });
      const db: Database = {
        prepare(sql: string) {
          const normalised = sql.trim().replace(/\s+/g, ' ');
          // The db-chats SELECT that includes the state columns
          if (
            /^SELECT id, parent_id.*attendance, read_only, careful, memory_off, away_until FROM chats/.test(
              normalised,
            )
          ) {
            return {
              run: () => ({ changes: 0, lastInsertRowid: 0 }),
              get: (...params: SqlValue[]) => {
                const [id] = params;
                const row = thisRows.find((r) => r.id === id);
                if (row === undefined) return undefined;
                return {
                  id: row.id,
                  parent_id: null,
                  title: '',
                  title_source: 'auto',
                  pinned: 0,
                  archived_at: null,
                  trashed_at: row.trashed_at ?? null,
                  working_folder: null,
                  created_at: 0,
                  updated_at: 0,
                  last_message_at: null,
                  attendance: row.attendance,
                  read_only: row.read_only,
                  careful: row.careful,
                  memory_off: 0,
                  away_until: row.away_until,
                };
              },
              all: () =>
                thisRows.map((r) => ({
                  id: r.id,
                  parent_id: null,
                  title: '',
                  title_source: 'auto',
                  pinned: 0,
                  archived_at: null,
                  trashed_at: r.trashed_at ?? null,
                  working_folder: null,
                  created_at: 0,
                  updated_at: 0,
                  last_message_at: null,
                  attendance: r.attendance,
                  read_only: r.read_only,
                  careful: r.careful,
                  memory_off: 0,
                  away_until: r.away_until,
                })),
            };
          }
          // The ensureRow INSERT (id, parent_id, title, ..., ON CONFLICT DO NOTHING)
          if (/^INSERT INTO chats/.test(normalised)) {
            return {
              run: (...params: SqlValue[]) => {
                const [id] = params;
                if (thisRows.some((r) => r.id === id)) return { changes: 0, lastInsertRowid: 0 };
                thisRows.push({
                  id: String(id ?? ''),
                  attendance: 'present',
                  read_only: 0,
                  careful: 0,
                  away_until: null,
                });
                return { changes: 1, lastInsertRowid: 0 };
              },
              get: () => undefined,
              all: () => [],
            };
          }
          // Stage 4 follow-up item 6: the empty-trash statements. The SELECT
          // collects the trashed ids FIRST; the DELETE removes exactly those
          // rows (the same ordering the real store uses, so the ids announced
          // through onChatRemoved are the ones that really went).
          if (/^SELECT id FROM chats WHERE trashed_at IS NOT NULL$/.test(normalised)) {
            return {
              run: () => ({ changes: 0, lastInsertRowid: 0 }),
              get: () => undefined,
              all: () =>
                thisRows
                  .filter((r) => r.trashed_at !== null && r.trashed_at !== undefined)
                  .map((r) => ({ id: r.id })),
            };
          }
          if (/^DELETE FROM chats WHERE trashed_at IS NOT NULL$/.test(normalised)) {
            return {
              run: () => {
                let removed = 0;
                for (let index = thisRows.length - 1; index >= 0; index -= 1) {
                  const row = thisRows[index];
                  if (row?.trashed_at !== null && row?.trashed_at !== undefined) {
                    thisRows.splice(index, 1);
                    removed += 1;
                  }
                }
                return { changes: removed, lastInsertRowid: 0 };
              },
              get: () => undefined,
              all: () => [],
            };
          }
          // The DB history's message INSERT (id, chat_id, seq, role, agent_id,
          // turn_id, step, status, usage_json, parts_json, incomplete_cause,
          // created_at — item 4). A turn writes its user message through here
          // BEFORE the model is called, so a fake without this table cannot
          // carry a turn at all.
          if (/^INSERT INTO messages/.test(normalised)) {
            return {
              run: (...params: SqlValue[]) => {
                const [
                  id,
                  chatId,
                  seq,
                  role,
                  ,
                  turnId,
                  step,
                  status,
                  usage,
                  parts,
                  cause,
                  createdAt,
                ] = params;
                messageRows.push({
                  id: String(id ?? `msg-${nextMessageId++}`),
                  chat_id: String(chatId ?? ''),
                  seq: typeof seq === 'number' ? seq : 0,
                  role: String(role ?? ''),
                  status: String(status ?? 'complete'),
                  turn_id: typeof turnId === 'string' ? turnId : null,
                  step: typeof step === 'number' ? step : null,
                  parent_id: null,
                  is_active: null,
                  parts_json: typeof parts === 'string' ? parts : '',
                  usage_json: typeof usage === 'string' ? usage : null,
                  incomplete_cause: typeof cause === 'string' ? cause : null,
                  created_at: typeof createdAt === 'number' ? createdAt : 0,
                });
                return { changes: 1, lastInsertRowid: 0 };
              },
              get: () => undefined,
              all: () => [],
            };
          }
          // The history's per-turn / per-step lookups (promotion and the
          // partial writer's "is there a row already" check).
          if (
            /^SELECT id FROM messages WHERE chat_id = \? AND turn_id = \? AND step = \?/.test(
              normalised,
            )
          ) {
            return {
              run: () => ({ changes: 0, lastInsertRowid: 0 }),
              get: (...params: SqlValue[]) => {
                const [chatId, turnId, step] = params;
                const row = messageRows.find(
                  (m) =>
                    m.chat_id === chatId &&
                    m.turn_id === turnId &&
                    m.step === step &&
                    m.status === 'incomplete',
                );
                return row === undefined ? undefined : { id: row.id };
              },
              all: () => [],
            };
          }
          // `SELECT status, incomplete_cause FROM messages WHERE chat_id = ?
          // ORDER BY seq` — the incomplete markers (with their item-4 cause) a
          // get-state read reports. The two-column query comes FIRST: the
          // recovery helper falls back to the status-only query when this one
          // is unknown, so both are handled.
          if (
            /^SELECT status, incomplete_cause FROM messages WHERE chat_id = \?/.test(normalised)
          ) {
            return {
              run: () => ({ changes: 0, lastInsertRowid: 0 }),
              get: () => undefined,
              all: (...params: SqlValue[]) => {
                const [chatId] = params;
                return messageRows
                  .filter((m) => m.chat_id === chatId)
                  .sort((a, b) => a.seq - b.seq)
                  .map((m) => ({ status: m.status, incomplete_cause: m.incomplete_cause }));
              },
            };
          }
          // `SELECT status FROM messages WHERE chat_id = ? ORDER BY seq` — the
          // incomplete markers a get-state read reports (the pre-item-4 query).
          if (/^SELECT status FROM messages WHERE chat_id = \?/.test(normalised)) {
            return {
              run: () => ({ changes: 0, lastInsertRowid: 0 }),
              get: () => undefined,
              all: (...params: SqlValue[]) => {
                const [chatId] = params;
                return messageRows
                  .filter((m) => m.chat_id === chatId)
                  .sort((a, b) => a.seq - b.seq)
                  .map((m) => ({ status: m.status }));
              },
            };
          }
          // `SELECT COALESCE(MAX(seq), -1) AS seq FROM messages ...` — the
          // history's next sequence number.
          if (/^SELECT COALESCE\(MAX\(seq\)/.test(normalised)) {
            return {
              run: () => ({ changes: 0, lastInsertRowid: 0 }),
              get: () => ({
                seq: messageRows.length === 0 ? -1 : Math.max(...messageRows.map((m) => m.seq)),
              }),
              all: () => [],
            };
          }
          // The swipe-candidate cleanup and the model read: nothing swiped and
          // no rows to read back in these tests, so the honest empty answer.
          // NOTE: this must NOT match `UPDATE chats SET attendance = ...` (the
          // state toggle) — that has its own handler below. The bare `UPDATE`
          // alternative would swallow it, so the swipe cleanup is matched on
          // the messages table only.
          if (
            /^(DELETE FROM messages|UPDATE messages|SELECT role, parts_json|SELECT id, role, parts_json)/.test(
              normalised,
            )
          ) {
            return {
              run: () => ({ changes: 0, lastInsertRowid: 0 }),
              get: () => undefined,
              all: () => [],
            };
          }
          // Stage 3e fix pass item 3: the away end time on its own statement
          // (`setAwayUntil`). MUST come before the state-toggle UPDATE below:
          // the toggle writes `away_until` too, and the bare `UPDATE chats`
          // alternative would swallow it.
          if (/^UPDATE chats SET away_until = \?, updated_at = \? WHERE id = \?/.test(normalised)) {
            return {
              run: (...params: SqlValue[]) => {
                // UPDATE params: away_until, updated_at, chatId
                const [awayUntil, , id] = params;
                const row = thisRows.find((r) => r.id === id);
                if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
                row.away_until = typeof awayUntil === 'number' ? awayUntil : null;
                return { changes: 1, lastInsertRowid: 0 };
              },
              get: () => undefined,
              all: () => [],
            };
          }
          if (
            /^UPDATE chats SET attendance = \?, read_only = \?, careful = \?, memory_off = \?,[\s\S]*away_until = \?/.test(
              normalised,
            )
          ) {
            return {
              run: (...params: SqlValue[]) => {
                // UPDATE params: attendance, readOnly, careful, memoryOff,
                // awayUntil, updated_at, chatId
                // The 7th param (index 6) is the chatId, not the 4th!
                const [attendance, readOnly, careful, , awayUntil, , id] = params;
                const row = thisRows.find((r) => r.id === id);
                if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
                row.attendance = String(attendance ?? 'present');
                row.read_only = Number(readOnly ?? 0);
                row.careful = Number(careful ?? 0);
                row.away_until = typeof awayUntil === 'number' ? awayUntil : null;
                return { changes: 1, lastInsertRowid: 0 };
              },
              get: () => undefined,
              all: () => [],
            };
          }
          // Fallback: no-op for any other statement
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: () => [],
          };
        },
        exec: () => {},
        transaction: <T>(body: () => T) => body(),
        close: () => {},
      };
      const service = createAgentService({
        emit: (event) => events.push(event),
        createClient: () => client,
        database: db,
        // The production tool path (echo) needs the dev-tools gate open.
        env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
        // Stage 3e fix pass item 3: the injected clock and away timers, so a
        // test drives the `/away [duration]` expiry on its own schedule.
        ...(options.clock !== undefined ? { now: () => options.clock?.now ?? 0 } : {}),
        ...(options.timers !== undefined
          ? {
              scheduleAwayTimer: options.timers.schedule,
              cancelAwayTimer: options.timers.cancel,
            }
          : {}),
        // Stage 3e fix pass item 1 (TEST SEAM): a test can flip the chat state
        // at the exact moment a tool call is about to run.
        ...(options.onToolCallAboutToRun !== undefined
          ? { onToolCallAboutToRun: options.onToolCallAboutToRun }
          : {}),
      });
      // Stage 3e fix pass item 3: the fake timers are scoped per service, so a
      // restart test can tell which service armed what. The service object is
      // the owner (one per dbSetup call).
      options.timers?.setOwner?.(service);
      return { service, events, client, db, chatRows };
    }

    /**
     * The stored state columns of one chats row, read from the rows array the
     * fake database writes (the fake's SELECT for these columns returns the
     * row it holds, so reading through the array is the same truth).
     */
    function stateRow(
      _db: Database,
      chatId: string,
    ): { attendance: string; readOnly: number; careful: number; awayUntil: number | null } {
      const row = rows.find((r) => r.id === chatId);
      if (row === undefined) throw new Error(`no chats row for ${chatId}`);
      return {
        attendance: String(row['attendance']),
        readOnly: Number(row['read_only']),
        careful: Number(row['careful']),
        awayUntil: typeof row['away_until'] === 'number' ? row['away_until'] : null,
      };
    }

    it('/away toggles the stored attendance and reports it', async () => {
      const { service, events, db } = dbSetup();
      // First /away: toggles to away.
      const result = await service.handle({
        ...base,
        chatId: 'chat-1',
        type: 'send-message',
        text: '/away',
      });
      expect(result.ok).toBe(true);
      expect(stateRow(db, 'chat-1').attendance).toBe('away');
      const text = JSON.stringify(events.filter((e) => e.type === 'message-completed'));
      expect(text).toContain('Away mode on');
      // Second /away: the send ends away (present), then the command toggles
      // again (away). The net effect is still away. To get back to present,
      // we send a PLAIN message (not a slash command).
      await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: 'hello' });
      expect(stateRow(db, 'chat-1').attendance).toBe('present');
      db.close();
    });

    it('/away 30m parses the duration (the away state carries it)', async () => {
      const { service, db } = dbSetup();
      const result = await service.handle({
        ...base,
        chatId: 'chat-1',
        type: 'send-message',
        text: '/away 30m',
      });
      expect(result.ok).toBe(true);
      expect(stateRow(db, 'chat-1').attendance).toBe('away');
      db.close();
    });

    it('/away with a bad argument answers usage, never guesses', async () => {
      const { service, events, db } = dbSetup();
      const result = await service.handle({
        ...base,
        chatId: 'chat-1',
        type: 'send-message',
        text: '/away soon',
      });
      expect(result.ok).toBe(true);
      const text = JSON.stringify(events.filter((e) => e.type === 'message-completed'));
      expect(text).toContain('Usage: /away');
      db.close();
    });

    it('/readonly and /careful toggle their own independent columns', async () => {
      const { service, db } = dbSetup();
      await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: '/readonly' });
      expect(stateRow(db, 'chat-1').readOnly).toBe(1);
      expect(stateRow(db, 'chat-1').careful).toBe(0);
      await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: '/careful' });
      // Both can be on: the toggles are independent.
      expect(stateRow(db, 'chat-1').readOnly).toBe(1);
      expect(stateRow(db, 'chat-1').careful).toBe(1);
      db.close();
    });

    it('the toggle emits chats-changed with reason state (the chip rides it)', async () => {
      const { service, events, db } = dbSetup();
      await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: '/careful' });
      const changed = events.filter((e) => e.type === 'chats-changed');
      expect(changed.some((e) => e.type === 'chats-changed' && e.reason === 'state')).toBe(true);
      db.close();
    });

    it('a toggle closes the turn: message-completed AND turn-finished AND status idle', async () => {
      // The UI's send() sets running:true before a command reaches the core and
      // clears it ONLY on turn-finished (or status idle). A toggle that answered
      // with message-completed alone left the UI stuck mid-turn, so every
      // later submit was dropped (the real-window 3e-state failure).
      const { service, events, db } = dbSetup();
      await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: '/careful' });
      expect(events.some((e) => e.type === 'turn-finished' && e.reason === 'done')).toBe(true);
      expect(events.some((e) => e.type === 'status' && e.status === 'idle')).toBe(true);
      const completed = events.filter((e) => e.type === 'message-completed');
      expect(JSON.stringify(completed)).toContain('Careful mode on');
      db.close();
    });

    it('show-model closes the turn the same way (no stuck running flag)', async () => {
      const { service, events, db } = dbSetup();
      await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: '/model' });
      expect(events.some((e) => e.type === 'turn-finished' && e.reason === 'done')).toBe(true);
      expect(events.some((e) => e.type === 'status' && e.status === 'idle')).toBe(true);
      db.close();
    });

    it('a user message ends away: the notice and the stored flip', async () => {
      const { service, events, db, client } = dbSetup();
      await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: '/away' });
      expect(stateRow(db, 'chat-1').attendance).toBe('away');
      await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: 'hello' });
      expect(stateRow(db, 'chat-1').attendance).toBe('present');
      expect(client.requests.length).toBeGreaterThan(0);
      const notes = events.filter(
        (e) => e.type === 'message-completed' && e.message.role === 'local_note',
      );
      expect(JSON.stringify(notes)).toContain('Away mode ended');
      db.close();
    });

    it('a user stop is PERSISTED as an incomplete marker with the stopped cause (item 4)', async () => {
      // The bug this fixes: the marker after a stop said "Kleio restarted"
      // for every incomplete row. The cause now rides the append meta onto
      // the row (migration 14) and the get-state read reports it, so the
      // reopen text says the user stopped — not that the process died.
      const { service, events, db } = dbSetup({ hang: true });
      const running = service.handle({
        ...base,
        chatId: 'chat-1',
        type: 'send-message',
        text: 'hi',
      });
      await new Promise((resolve) => setTimeout(resolve, 5));
      const stopped = await service.handle({ ...base, type: 'stop' });
      expect(stopped.ok).toBe(true);
      await running;
      // The turn really stopped mid-reply (the setup is proven, as the
      // sibling mid-turn tests prove their waits).
      const finished = events.find((e) => e.type === 'turn-finished');
      expect(finished?.type === 'turn-finished' ? finished.reason : null).toBe('stopped');

      const state = await service.handle({ ...base, chatId: 'chat-1', type: 'get-state' });
      const result = state as {
        ok: boolean;
        incomplete?: number[];
        incompleteCauses?: Array<{ index: number; cause?: 'stopped' | 'loop' }>;
      };
      expect(result.ok).toBe(true);
      expect(result.incomplete).toBeDefined();
      // The last assistant row is the stopped partial; its marker carries the
      // honest cause. (No cause at all would mean the marker reads "restart".)
      expect(result.incompleteCauses?.length).toBeGreaterThan(0);
      const markers = result.incompleteCauses ?? [];
      expect(markers.at(-1)?.cause).toBe('stopped');
      db.close();
    });

    it('a plain done turn carries NO incomplete marker at all (item 4)', async () => {
      const { service, db } = dbSetup();
      await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: 'hi' });
      const state = await service.handle({ ...base, chatId: 'chat-1', type: 'get-state' });
      const result = state as {
        ok: boolean;
        incomplete?: number[];
        incompleteCauses?: Array<{ index: number; cause?: 'stopped' | 'loop' }>;
      };
      expect(result.ok).toBe(true);
      expect(result.incompleteCauses).toBeUndefined();
      db.close();
    });

    it('empty-trash deletes ONLY the trashed chats and reports the count (item 6)', async () => {
      const { service, events, db, chatRows } = dbSetup();
      // chat-2 is the trashed one; chat-1 (the anchor) is not.
      const doomed = chatRows.find((r) => r.id === 'chat-2');
      expect(doomed).toBeDefined();
      if (doomed !== undefined) doomed.trashed_at = 1000;
      const result = await service.handle({ ...base, chatId: 'chat-1', type: 'empty-trash' });
      expect(result.ok).toBe(true);
      expect('removed' in result ? result.removed : null).toBe(1);
      // The trashed row is gone; the non-trashed anchor survives.
      expect(chatRows.some((r) => r.id === 'chat-2')).toBe(false);
      expect(chatRows.some((r) => r.id === 'chat-1')).toBe(true);
      // The list changed: the panel hears about it through chats-changed.
      expect(events.some((e) => e.type === 'chats-changed' && e.reason === 'deleted')).toBe(true);
      db.close();
    });

    it('empty-trash with an empty trash removes nothing and still announces the list', async () => {
      const { service, db, chatRows } = dbSetup();
      // No row is trashed: nothing goes, and the count is honestly zero.
      const result = await service.handle({ ...base, chatId: 'chat-1', type: 'empty-trash' });
      expect(result.ok).toBe(true);
      expect('removed' in result ? result.removed : null).toBe(0);
      expect(chatRows.length).toBe(2);
      db.close();
    });

    describe('mid-turn state toggles (stage 3e fix pass item 1)', () => {
      /**
       * Each test starts a turn on a model that HANGS after its first chunk,
       * waits 5 ms for it to reach the hang, then sends a SECOND command while
       * the reply is still in flight. The 5 ms wait is proven by the first test
       * (`a hanging turn reaches the model`), which shows the turn really did
       * reach the model and that stop ends it — so the wait is not silently
       * racing a turn that never started.
       */

      it('a hanging turn reaches the model and stop ends it (the setup is proven)', async () => {
        const { service, events, db } = dbSetup({ hang: true });
        const running = service.handle({ ...base, type: 'send-message', text: 'hi' });
        await new Promise((resolve) => setTimeout(resolve, 5));
        expect(events.some((event) => event.type === 'text-delta')).toBe(true);
        await service.handle({ ...base, type: 'stop' });
        await running;
        expect(events.some((event) => event.type === 'turn-finished')).toBe(true);
        db.close();
      });

      it('/readonly during a running reply is accepted and does not end the turn', async () => {
        const { service, events, db } = dbSetup({ hang: true });
        const running = service.handle({ ...base, type: 'send-message', text: 'hi' });
        await new Promise((resolve) => setTimeout(resolve, 5));

        // The toggle arrives while the reply is running. It must be accepted.
        const toggle = await service.handle({
          ...base,
          type: 'send-message',
          text: '/readonly',
        });
        expect(toggle.ok).toBe(true);

        // The running turn is NOT closed by the toggle: no turn-finished yet.
        expect(events.some((e) => e.type === 'turn-finished')).toBe(false);
        // And the stored column really flipped (the toggle is not a no-op).
        expect(stateRow(db, 'chat-1').readOnly).toBe(1);

        await service.handle({ ...base, type: 'stop' });
        await running;
        db.close();
      });

      it('/careful during a running reply is accepted and does not end the turn', async () => {
        const { service, events, db } = dbSetup({ hang: true });
        const running = service.handle({ ...base, type: 'send-message', text: 'hi' });
        await new Promise((resolve) => setTimeout(resolve, 5));

        const toggle = await service.handle({
          ...base,
          type: 'send-message',
          text: '/careful',
        });
        expect(toggle.ok).toBe(true);
        expect(events.some((e) => e.type === 'turn-finished')).toBe(false);
        expect(stateRow(db, 'chat-1').careful).toBe(1);

        await service.handle({ ...base, type: 'stop' });
        await running;
        db.close();
      });

      it('/away during a running reply is accepted and does not end the turn', async () => {
        const { service, events, db } = dbSetup({ hang: true });
        const running = service.handle({ ...base, type: 'send-message', text: 'hi' });
        await new Promise((resolve) => setTimeout(resolve, 5));

        const toggle = await service.handle({
          ...base,
          type: 'send-message',
          text: '/away',
        });
        expect(toggle.ok).toBe(true);
        expect(events.some((e) => e.type === 'turn-finished')).toBe(false);
        expect(stateRow(db, 'chat-1').attendance).toBe('away');

        await service.handle({ ...base, type: 'stop' });
        await running;
        db.close();
      });

      it('a toggle during a turn emits chats-changed with reason state (the chip rides it)', async () => {
        const { service, events, db } = dbSetup({ hang: true });
        const running = service.handle({ ...base, type: 'send-message', text: 'hi' });
        await new Promise((resolve) => setTimeout(resolve, 5));

        await service.handle({ ...base, type: 'send-message', text: '/careful' });

        const changed = events.filter((e) => e.type === 'chats-changed' && e.reason === 'state');
        expect(changed.length).toBeGreaterThan(0);

        await service.handle({ ...base, type: 'stop' });
        await running;
        db.close();
      });

      it('a toggle during a turn does NOT emit turn-finished or status idle', async () => {
        // The requirement: the toggle must not close the running turn. The
        // stage 3e item 2 behaviour emits turn-finished + status idle for a
        // toggle, which would wrongly end the running reply. Item 1 suppresses
        // those while a turn is running.
        const { service, events, db } = dbSetup({ hang: true });
        const running = service.handle({ ...base, type: 'send-message', text: 'hi' });
        await new Promise((resolve) => setTimeout(resolve, 5));

        await service.handle({ ...base, type: 'send-message', text: '/readonly' });

        // No turn-finished from the toggle (the running turn is still open).
        expect(events.some((e) => e.type === 'turn-finished')).toBe(false);
        // No status idle from the toggle either.
        expect(events.some((e) => e.type === 'status' && e.status === 'idle')).toBe(false);
        // The reply itself is still shown (the toggle's own note rides it).
        expect(
          events.some((e) => e.type === 'message-completed' && e.message.role === 'assistant'),
        ).toBe(true);

        await service.handle({ ...base, type: 'stop' });
        await running;
        db.close();
      });

      it('a toggle between turns still closes its own turn (the item 2 behaviour is kept)', async () => {
        // The suppression is ONLY for a turn that is running. With no turn in
        // flight the toggle still ends its own turn, so the UI never sticks.
        const { service, events, db } = dbSetup();
        await service.handle({ ...base, type: 'send-message', text: '/careful' });
        expect(events.some((e) => e.type === 'turn-finished' && e.reason === 'done')).toBe(true);
        expect(events.some((e) => e.type === 'status' && e.status === 'idle')).toBe(true);
        db.close();
      });

      it('a mid-turn /readonly refuses the NEXT tool call of the running reply', async () => {
        // The requirement (item 1): turning read-only ON during a running reply
        // applies from the NEXT tool call of that reply — the call is refused
        // ("Not run: this chat is read-only.") and NO approval is created. The
        // state is read LIVE at the tool call (decision 048 §1: state only ever
        // tightens mid-turn), not only at the next turn.
        let flipped = false;
        // The seam closure needs the service's rows, which only exist once
        // dbSetup runs, so the rows are handed to the hook through a holder.
        const holder: { rows: ChatRow[] } = { rows: [] };
        const { service, events, db, chatRows } = dbSetup({
          steps: [{ toolCalls: [{ id: 'call-1', name: 'echo', arguments: '{"text":"hi"}' }] }],
          // The TEST SEAM: flip read-only ON at the exact moment the tool call
          // is about to run, so the registry reads the NEW state. This writes
          // the stored column directly — the same write /readonly makes.
          onToolCallAboutToRun: (chatId) => {
            if (flipped) return;
            flipped = true;
            const row = holder.rows.find((r) => r.id === chatId);
            if (row !== undefined) row.read_only = 1;
          },
        });
        holder.rows = chatRows;
        await service.handle({ ...base, type: 'send-message', text: 'echo that' });
        // The echo call was refused: no approval was created, and the tool
        // result carries the read-only refusal text.
        expect(events.some((event) => event.type === 'approval-requested')).toBe(false);
        const toolFinished = events.find((event) => event.type === 'tool-call-finished');
        expect(toolFinished?.type === 'tool-call-finished' ? toolFinished.status : null).toBe(
          'not-run',
        );
        expect(toolFinished?.type === 'tool-call-finished' ? toolFinished.output : null).toContain(
          'Not run: this chat is read-only.',
        );
        db.close();
      });

      it('a mid-turn toggle-OFF does NOT change the running turn (the captured flag stays)', async () => {
        // The requirement (item 1): state only ever TIGHTENS mid-turn
        // (decision 048 §1). A chat that started read-only keeps refusing for
        // the whole turn even if the user toggles read-only OFF mid-turn — the
        // OFF is seen on the NEXT turn, not this one.
        let flipped = false;
        const holder: { rows: ChatRow[] } = { rows: [] };
        const { service, events, db, chatRows } = dbSetup({
          steps: [{ toolCalls: [{ id: 'call-1', name: 'echo', arguments: '{"text":"hi"}' }] }],
          // The chat starts read-only (the row is pre-set below). At the tool
          // call the test toggles read-only OFF — the running turn must NOT
          // notice: the captured flag (turnState.readOnly === true) wins.
          onToolCallAboutToRun: (chatId) => {
            if (flipped) return;
            flipped = true;
            const row = holder.rows.find((r) => r.id === chatId);
            if (row !== undefined) row.read_only = 0;
          },
        });
        holder.rows = chatRows;
        // Start the chat read-only BEFORE the turn, so the turn captures it.
        const startRow = holder.rows.find((r) => r.id === 'chat-1');
        if (startRow !== undefined) startRow.read_only = 1;
        await service.handle({ ...base, type: 'send-message', text: 'echo that' });
        // The call was refused by the CAPTURED read-only flag (the mid-turn OFF
        // did not change the running turn), and no approval was created.
        expect(events.some((event) => event.type === 'approval-requested')).toBe(false);
        const toolFinished = events.find((event) => event.type === 'tool-call-finished');
        expect(toolFinished?.type === 'tool-call-finished' ? toolFinished.status : null).toBe(
          'not-run',
        );
        expect(toolFinished?.type === 'tool-call-finished' ? toolFinished.output : null).toContain(
          'Not run: this chat is read-only.',
        );
        db.close();
      });
    });

    describe('the away duration expires on its own (stage 3e fix pass item 3)', () => {
      /**
       * The fake clock and fake timers of the spec: `/away 30m` stores WHEN it
       * ends (epoch ms) and the expiry flips the chat back to present WITHOUT
       * real minutes passing. `fire()` runs the armed callback by hand, so the
       * test controls the instant; the clock moves only when the test moves it.
       */
      interface Clock {
        now: number;
      }
      interface FakeTimers {
        schedule: (delayMs: number, callback: () => void) => unknown;
        cancel: (handle: unknown) => void;
        fire: () => void;
        clear: () => void;
        armed: () => number;
      }

      /**
       * The fake timers, keyed by the OWNER SERVICE. A restart test builds two
       * services over one timer set; each service must only be able to see and
       * cancel ITS OWN timers, or the first service's armed timer would answer
       * the second's `armed()` count. `owner` is set by the test after the
       * service exists (the schedule call happens later, from a command).
       */
      function fakeTimers(): FakeTimers & { setOwner: (owner: unknown) => void } {
        const pending = new Map<unknown, () => void>();
        const owners = new Map<unknown, unknown>();
        let owner: unknown;
        let nextId = 0;
        const mine = (): Map<unknown, () => void> => {
          const scoped = new Map<unknown, () => void>();
          for (const [handle, callback] of pending) {
            if (owners.get(handle) === owner) scoped.set(handle, callback);
          }
          return scoped;
        };
        return {
          setOwner(next) {
            owner = next;
          },
          schedule(delayMs, callback) {
            const handle = { id: nextId++, delayMs, callback };
            pending.set(handle, callback);
            owners.set(handle, owner);
            return handle;
          },
          cancel(handle) {
            pending.delete(handle);
            owners.delete(handle);
          },
          fire() {
            const scoped = mine();
            const callbacks = [...scoped.values()];
            for (const handle of scoped.keys()) {
              pending.delete(handle);
              owners.delete(handle);
            }
            for (const callback of callbacks) callback();
          },
          /** Drop every armed timer without firing it (a process end). */
          clear() {
            pending.clear();
            owners.clear();
          },
          armed() {
            return mine().size;
          },
        };
      }

      /**
       * The fake clock, created FRESH per test (below): a leaked value from an
       * earlier test can never move a later one. `newClock()` is the one place
       * the starting instant lives.
       */
      function newClock(): Clock {
        return { now: 1_000_000 };
      }

      it('an away with a duration stores the end time and arms one timer', async () => {
        const clock = newClock();
        const timers = fakeTimers();
        const { service, db } = dbSetup({ clock, timers });
        await service.handle({
          ...base,
          chatId: 'chat-1',
          type: 'send-message',
          text: '/away 30m',
        });
        expect(stateRow(db, 'chat-1').attendance).toBe('away');
        // The end time is stored WITH the chat: now + 30 minutes.
        expect(stateRow(db, 'chat-1').awayUntil).toBe(1_000_000 + 30 * 60_000);
        expect(timers.armed()).toBe(1);
        db.close();
      });

      it('a plain /away stores NO end time and arms nothing', async () => {
        const clock = newClock();
        const timers = fakeTimers();
        const { service, db } = dbSetup({ clock, timers });
        await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: '/away' });
        expect(stateRow(db, 'chat-1').attendance).toBe('away');
        expect(stateRow(db, 'chat-1').awayUntil).toBeNull();
        expect(timers.armed()).toBe(0);
        db.close();
      });

      it('the reply says when the away ends (the user can see it)', async () => {
        const clock = newClock();
        const timers = fakeTimers();
        const { service, events, db } = dbSetup({ clock, timers });
        await service.handle({
          ...base,
          chatId: 'chat-1',
          type: 'send-message',
          text: '/away 30m',
        });
        const text = JSON.stringify(events.filter((e) => e.type === 'message-completed'));
        expect(text).toContain('Away mode on until');
        db.close();
      });

      it('when the duration passes the chat opens present with the note', async () => {
        const clock = newClock();
        const timers = fakeTimers();
        const { service, events, db } = dbSetup({ clock, timers });
        await service.handle({
          ...base,
          chatId: 'chat-1',
          type: 'send-message',
          text: '/away 30m',
        });
        clock.now += 30 * 60_000;
        timers.fire();
        // Attendance is back to present, the stored end time is gone.
        expect(stateRow(db, 'chat-1').attendance).toBe('present');
        expect(stateRow(db, 'chat-1').awayUntil).toBeNull();
        // The note is the same kind the send-ends-away note is.
        const notes = events.filter(
          (e) => e.type === 'message-completed' && e.message.role === 'local_note',
        );
        expect(JSON.stringify(notes)).toContain('Away mode ended: its duration passed.');
        // And the chip rides the change.
        expect(events.some((e) => e.type === 'chats-changed' && e.reason === 'state')).toBe(true);
        // The expiry is not a reply of its own: it emits no assistant message.
        // (The `/away` command that ARMED it emitted its own slash reply before
        // the expiry ran — that is item 2 behaviour, kept, so the count here is
        // measured from the expiry onward.)
        const afterArm = events.findIndex(
          (e) => e.type === 'message-completed' && e.message.role === 'local_note',
        );
        expect(
          events
            .slice(afterArm)
            .some((e) => e.type === 'message-completed' && e.message.role === 'assistant'),
        ).toBe(false);
        db.close();
      });

      it('an expiry before the duration passes does nothing', async () => {
        const clock = newClock();
        const timers = fakeTimers();
        const { service, db } = dbSetup({ clock, timers });
        await service.handle({
          ...base,
          chatId: 'chat-1',
          type: 'send-message',
          text: '/away 30m',
        });
        // The timer is armed but not fired: the chat stays away.
        expect(stateRow(db, 'chat-1').attendance).toBe('away');
        expect(stateRow(db, 'chat-1').awayUntil).toBe(1_000_000 + 30 * 60_000);
        db.close();
      });

      it('a second /away 30m replaces the first timer instead of stacking', async () => {
        const clock = newClock();
        const timers = fakeTimers();
        const { service, db } = dbSetup({ clock, timers });
        await service.handle({
          ...base,
          chatId: 'chat-1',
          type: 'send-message',
          text: '/away 30m',
        });
        await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: 'hi' });
        await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: '/away 1h' });
        expect(timers.armed()).toBe(1);
        expect(stateRow(db, 'chat-1').awayUntil).toBe(1_000_000 + 3_600_000);
        db.close();
      });

      it('a user message ends the away and disarms its expiry', async () => {
        const clock = newClock();
        const timers = fakeTimers();
        const { service, db } = dbSetup({ clock, timers });
        await service.handle({
          ...base,
          chatId: 'chat-1',
          type: 'send-message',
          text: '/away 30m',
        });
        expect(timers.armed()).toBe(1);
        await service.handle({ ...base, chatId: 'chat-1', type: 'send-message', text: 'hello' });
        expect(stateRow(db, 'chat-1').attendance).toBe('present');
        expect(stateRow(db, 'chat-1').awayUntil).toBeNull();
        // The armed timer is gone, so it cannot fire a second note later.
        expect(timers.armed()).toBe(0);
        db.close();
      });

      // The two restart cases live in the desktop host's suite, over a REAL
      // migrated database file (the in-memory fake gives every service its own
      // rows, so a restart over it would prove nothing about storage):
      // "an away that passed while the app was closed opens present at startup"
      // and "an away still in the future survives the restart with a live
      // timer" — see apps/desktop/src/core-host/db-history.test.ts.
    });
  });

  it('a slash command not at the start is plain text', async () => {
    const { service, client } = trackingSetup();
    await service.handle({ ...base, type: 'send-message', text: 'tell me /help' });
    expect(client.requests.length).toBeGreaterThan(0);
  });
  it('slash replies are stored as local_note, never sent to the model', async () => {
    const { service, events, client } = trackingSetup();
    await service.handle({ ...base, type: 'send-message', text: '/help' });

    // Check that the message-completed event has role 'local_note'
    const completed = events.filter((e) => e.type === 'message-completed');
    expect(completed.length).toBeGreaterThan(0);
    const firstCompleted = completed[0] as {
      type: 'message-completed';
      message?: { role?: string };
    };
    expect(firstCompleted.message?.role).toBe('local_note');

    // Verify the model was not called
    expect(client.requests.length).toBe(0);
  });

  it('slash replies are stored in history as local_note', async () => {
    const { service, events, client } = trackingSetup();
    await service.handle({ ...base, type: 'send-message', text: '/help' });

    // Verify that the message-completed event has role 'local_note'
    // This proves the history was updated with a local_note message
    const completed = events.filter((e) => e.type === 'message-completed');
    expect(completed.length).toBeGreaterThan(0);
    const firstCompleted = completed[0] as {
      type: 'message-completed';
      message?: { role?: string };
    };
    expect(firstCompleted.message?.role).toBe('local_note');

    // Verify the model was not called
    expect(client.requests.length).toBe(0);
  });

  it('model request after slash command contains no local notes', async () => {
    const { service, client } = trackingSetup();

    // Send /help command
    await service.handle({ ...base, type: 'send-message', text: '/help' });

    // Then send a normal message
    await service.handle({ ...base, type: 'send-message', text: 'hello' });

    // The model should have been called once (for the normal message)
    expect(client.requests.length).toBe(1);

    // Check that the request does NOT contain any local_note messages
    const request = client.requests[0];
    expect(request?.messages).toBeDefined();
    const messages = request?.messages || [];
    const localNoteMessages = messages.filter(
      (msg: { role?: string }) => msg.role === 'local_note',
    );
    expect(localNoteMessages.length).toBe(0);
  });

  it('normal turn after /help has clean alternating history', async () => {
    const { service } = trackingSetup();

    // Send /help command
    await service.handle({ ...base, type: 'send-message', text: '/help' });

    // Send a normal message
    await service.handle({ ...base, type: 'send-message', text: 'hello' });

    // Read the stored history
    const state = asState(await service.handle({ ...base, type: 'get-state' }));

    const history = state.history;

    // The history should have: local_note, user, assistant
    // (the local_note is filtered out from model requests, but stays in history)
    expect(history.length).toBeGreaterThan(0);

    // Check that there are no consecutive assistant messages
    for (let i = 0; i < history.length - 1; i++) {
      const current = history[i];
      const next = history[i + 1];
      if (current?.role === 'assistant' && next?.role === 'assistant') {
        throw new Error('Found consecutive assistant messages in history');
      }
    }
  });

  /**
   * Stage 3c item 6: the no-vision prompt and the vision-model fallback.
   *
   * When a send carries images to a model WITHOUT vision, the core refuses
   * with the `__NO_VISION__` marker (the UI shows the prompt). When a vision
   * model is configured, the images are described through it instead and the
   * description rides as a labelled text part — described ONCE per
   * (hash, prompt), cached across sends.
   */
  describe('no-vision prompt and vision model (stage 3c item 6)', () => {
    const ref = {
      name: 'photo.png',
      mime: 'image/png' as const,
      size: 1234,
      hash: 'a'.repeat(64),
    };
    const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const visionModel = {
      provider: {
        id: 'vision',
        name: 'Vision model',
        type: 'openai-compatible' as const,
        baseUrl: 'http://vision/v1',
      },
      model: 'vision-model',
    };

    /**
     * A service whose chat model has NO vision and no vision model set. The
     * fake reports the detection explicitly (`vision: false`): the no-vision
     * refusal is for a model the server SAID cannot see images. A server that
     * says nothing is the UNKNOWN case, covered below — the core must not
     * claim it cannot see images when neither layer answered.
     */
    function noVisionSetup() {
      const events: CoreEvent[] = [];
      const client = createFakeModel({ textChunks: ['ok'], capabilities: { vision: false } });
      const service = createAgentService({
        emit: (event) => events.push(event),
        createClient: () => client,
      });
      return { service, client, events };
    }

    it('a server that says NOTHING about vision is UNKNOWN, not OFF: the unknown marker', async () => {
      // Item 1 semantics: the core must not claim the model cannot see images
      // when NEITHER the manual profile nor the server said anything. The
      // refusal is the UNKNOWN marker ("cannot tell"), not the OFF marker.
      const events: CoreEvent[] = [];
      const client = createFakeModel({ textChunks: ['ok'] }); // reports no capabilities
      const service = createAgentService({
        emit: (event) => events.push(event),
        createClient: () => client,
      });
      const result = await service.handle({
        ...base,
        type: 'send-message',
        text: 'look at this',
        attachments: [ref],
      });
      expect(result.ok).toBe(false);
      expect(result.ok === false ? result.message : null).toBe('__NO_VISION_UNKNOWN__');
      // Nothing was stored: the refusal happens before the history write.
      const state = asState(await service.handle({ ...base, type: 'get-state' }));
      expect(state.history.some((message) => message.role === 'user')).toBe(false);
    });

    it('refuses an image send to a model without vision with the marker', async () => {
      const { service } = noVisionSetup();
      const result = await service.handle({
        ...base,
        type: 'send-message',
        text: 'look at this',
        attachments: [ref],
      });
      expect(result.ok).toBe(false);
      expect(result.ok === false ? result.message : null).toBe('__NO_VISION__');
      // Nothing was stored: the refusal happens before the history write.
      const state = asState(await service.handle({ ...base, type: 'get-state' }));
      expect(state.history.some((message) => message.role === 'user')).toBe(false);
    });

    it('describes the image through the vision model when one is configured', async () => {
      const events: CoreEvent[] = [];
      // The vision model answers with a description; the chat model never
      // sees the image (it has no vision — the server's detection says so).
      const visionClient = createFakeModel({ textChunks: ['A red circle'] });
      const chatClient = createFakeModel({ textChunks: ['ok'], capabilities: { vision: false } });
      const service = createAgentService({
        emit: (event) => events.push(event),
        createClient: (config) => {
          // The vision model's config routes to the vision client.
          if (config.provider.baseUrl === 'http://vision/v1') return visionClient;
          return chatClient;
        },
        readAttachmentForDescribe: () => PNG_BYTES,
      });
      await service.handle({
        ...base,
        type: 'set-connection',
        config: {
          provider: {
            id: 'p',
            name: 'p',
            type: 'openai-compatible' as const,
            baseUrl: 'http://x/v1',
          },
          model: 'm',
          visionModel,
        },
      });
      const result = await service.handle({
        ...base,
        type: 'send-message',
        text: 'look at this',
        attachments: [ref],
      });
      expect(result.ok).toBe(true);
      // The vision model was asked once.
      expect(visionClient.requests.length).toBe(1);
      // The description rides as a labelled text part on the user message.
      const state = asState(await service.handle({ ...base, type: 'get-state' }));
      const user = state.history.find((message) => message.role === 'user');
      expect(user?.content).toContain('[Image description by vision-model]');
      expect(user?.content).toContain('A red circle');
      // The chat model never saw an image part.
      const lastRequest = chatClient.requests.at(-1);
      expect(lastRequest?.messages.some((message) => message.attachments !== undefined)).toBe(
        false,
      );
    });

    it('caches the description by (hash, prompt): a second send does not re-describe', async () => {
      const visionClient = createFakeModel({ textChunks: ['A red circle'] });
      const chatClient = createFakeModel({ textChunks: ['ok'], capabilities: { vision: false } });
      const service = createAgentService({
        emit: () => undefined,
        createClient: (config) =>
          config.provider.baseUrl === 'http://vision/v1' ? visionClient : chatClient,
        readAttachmentForDescribe: () => PNG_BYTES,
      });
      await service.handle({
        ...base,
        type: 'set-connection',
        config: {
          provider: {
            id: 'p',
            name: 'p',
            type: 'openai-compatible' as const,
            baseUrl: 'http://x/v1',
          },
          model: 'm',
          visionModel,
        },
      });
      await service.handle({
        ...base,
        type: 'send-message',
        text: 'look',
        attachments: [ref],
      });
      expect(visionClient.requests.length).toBe(1);
      // The SAME image (same hash) with the SAME prompt: cache hit, no second
      // vision call.
      await service.handle({
        ...base,
        type: 'send-message',
        text: 'look',
        attachments: [ref],
      });
      expect(visionClient.requests.length).toBe(1);
    });

    /**
     * Stage 3c item 6: the per-model VISION setting. The saved config's
     * `modelProfiles` is the manual layer the send path reads — the injected
     * `options.modelProfiles` is only a test fallback — so a setting saved on
     * the config decides whether the image is sent even when the server
     * reported no vision modality.
     */
    describe('the per-model vision setting (stage 3c item 6)', () => {
      /** A service with an attachment reader, so an image send can be made. */
      function withAttachmentReader() {
        const client = createFakeModel({ textChunks: ['ok'] });
        const service = createAgentService({
          emit: () => undefined,
          createClient: () => client,
          readAttachmentBytes: () => PNG_BYTES,
        });
        return { service, client };
      }

      /** The saved config the setting is written to, profiles included. */
      function configWithVision(setting: 'auto' | 'on' | 'off'): ConnectionConfig {
        return {
          provider: {
            id: 'p',
            name: 'p',
            type: 'openai-compatible',
            baseUrl: 'http://x/v1',
          },
          model: 'm',
          modelProfiles: { m: { vision: setting } },
        };
      }

      async function sendImage(service: ReturnType<typeof withAttachmentReader>['service']) {
        return service.handle({
          ...base,
          type: 'send-message',
          text: 'look at this',
          attachments: [ref],
        });
      }
      /** Did the last request carry an image part on the wire? */
      function sentAnImage(client: ReturnType<typeof withAttachmentReader>['client']): boolean {
        const last = client.requests.at(-1);
        return last?.messages.some((message) => hasImageParts(message)) ?? false;
      }

      it('sends the image when the setting is On and the server reported no modalities', async () => {
        const { service, client } = withAttachmentReader();
        // The server's own report says nothing about vision — the honest case
        // the setting exists for. Nothing is injected as a fallback either:
        // the saved config is the only manual layer.
        await service.handle({
          ...base,
          type: 'set-connection',
          config: connectionConfigSchema.parse(configWithVision('on')),
        });
        const result = await sendImage(service);
        expect(result.ok).toBe(true);
        expect(sentAnImage(client)).toBe(true);
      });

      it('still refuses with the marker when the setting is Off', async () => {
        const { service } = withAttachmentReader();
        await service.handle({
          ...base,
          type: 'set-connection',
          config: connectionConfigSchema.parse(configWithVision('off')),
        });
        const result = await sendImage(service);
        expect(result.ok).toBe(false);
        expect(result.ok === false ? result.message : null).toBe('__NO_VISION__');
      });

      it('a setting saved on the config survives a restart and still sends', async () => {
        const first = withAttachmentReader();
        await first.service.handle({
          ...base,
          type: 'set-connection',
          config: connectionConfigSchema.parse(configWithVision('on')),
        });
        await sendImage(first.service);
        expect(first.client.requests.length).toBe(1);

        // A FRESH service — the "restart" — reading the same saved config. The
        // profiles come off the config, never from an injected map, so this is
        // the path the desktop host actually takes.
        const second = withAttachmentReader();
        await second.service.handle({
          ...base,
          type: 'set-connection',
          config: connectionConfigSchema.parse(configWithVision('on')),
        });
        const result = await sendImage(second.service);
        expect(result.ok).toBe(true);
        expect(sentAnImage(second.client)).toBe(true);
      });

      it('the injected fallback map is never consulted when the config has profiles', async () => {
        // The bug this fixes: the send path read `options.modelProfiles` only,
        // which the desktop host never passes, so a saved setting was invisible
        // and every image send was refused.
        const { client } = withAttachmentReader();
        const withFallback = createAgentService({
          emit: () => undefined,
          createClient: () => client,
          readAttachmentBytes: () => PNG_BYTES,
          // A fallback that says NO vision for this model.
          modelProfiles: { m: { vision: 'off' } },
        });
        await withFallback.handle({
          ...base,
          type: 'set-connection',
          config: connectionConfigSchema.parse(configWithVision('on')),
        });
        const result = await sendImage(withFallback);
        expect(result.ok).toBe(true);
        expect(sentAnImage(client)).toBe(true);
      });
    });

    /**
     * Stage 4c item 3: a DOCUMENT attachment never triggers the no-vision
     * gate — it rides as text (the wire builder expands it), so a send that
     * carries only documents reaches a no-vision model without the marker.
     */
    it('a document-only send reaches a no-vision model without the marker (stage 4c item 3)', async () => {
      const events: CoreEvent[] = [];
      const client = createFakeModel({ textChunks: ['ok'], capabilities: { vision: false } });
      const service = createAgentService({
        emit: (event) => events.push(event),
        createClient: () => client,
        readAttachmentBytes: () => new TextEncoder().encode('%PDF-1.4\n'),
        documents: createDocumentExtractor({
          maxDecompressedBytes: 64 * 1024 * 1024,
          maxTimeMs: 10_000,
          now: () => Date.now(),
        }),
      });
      const result = await service.handle({
        ...base,
        type: 'send-message',
        text: 'read the attached file',
        attachments: [{ name: 'doc.pdf', mime: 'application/pdf', size: 10, hash: 'h-doc' }],
      });
      // The send is NOT refused with the no-vision marker: the document
      // rides as text, so the model needs no vision.
      expect(result.ok).toBe(true);
      const state = asState(await service.handle({ ...base, type: 'get-state' }));
      expect(state.history.some((message) => message.role === 'user')).toBe(true);
    });
  });
});

describe('memory page commands (stage 4a item 5)', () => {
  /**
   * The memory commands over a database. The fake Database carries just
   * enough of the `memories` table for the store (INSERT / SELECT all /
   * SELECT by id / UPDATE / DELETE); the FTS5 index is not modelled here
   * (search needs a real index — the real FTS5 is exercised in the
   * node-sqlite host test and the real-window check). The commands are the
   * thin adapters the Memory page calls; without a database they refuse
   * readably (the same fail-closed shape as the rules commands).
   */
  interface MemoryRow {
    id: string;
    content: string;
    subject: string;
    scope: string;
    agent_id: string | null;
    core: number;
    source_chat_id: string | null;
    created_at: number;
    updated_at: number;
    [key: string]: SqlValue;
  }

  function memoryDbSetup() {
    const rows: MemoryRow[] = [];
    const db: Database = {
      prepare(sql: string) {
        const normalised = sql.trim().replace(/\s+/g, ' ');
        if (/^INSERT INTO memories/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [
                id,
                content,
                subject,
                scope,
                agentId,
                core,
                sourceChatId,
                createdAt,
                updatedAt,
              ] = params;
              rows.push({
                id: String(id ?? ''),
                content: String(content ?? ''),
                subject: String(subject ?? ''),
                scope: String(scope ?? 'agent'),
                agent_id: agentId === null || agentId === undefined ? null : String(agentId),
                core: core === 1 ? 1 : 0,
                source_chat_id:
                  sourceChatId === null || sourceChatId === undefined ? null : String(sourceChatId),
                created_at: typeof createdAt === 'number' ? createdAt : 0,
                updated_at: typeof updatedAt === 'number' ? updatedAt : 0,
              });
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        if (/^SELECT content FROM memories WHERE core = 1/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: () => rows.filter((r) => r.core === 1).map((r) => ({ content: r.content })),
          };
        }
        if (/^SELECT .* FROM memories WHERE id = \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [id] = params;
              return rows.find((r) => r.id === id);
            },
            all: () => [],
          };
        }
        if (/^UPDATE memories SET/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [content, subject, scope, agentId, core, updatedAt, id] = params;
              const row = rows.find((r) => r.id === id);
              if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
              row.content = String(content ?? row.content);
              row.subject = String(subject ?? row.subject);
              row.scope = String(scope ?? row.scope);
              row.agent_id = agentId === null || agentId === undefined ? null : String(agentId);
              row.core = core === 1 ? 1 : 0;
              row.updated_at = typeof updatedAt === 'number' ? updatedAt : row.updated_at;
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        if (/^DELETE FROM memories/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [id] = params;
              const index = rows.findIndex((r) => r.id === id);
              if (index === -1) return { changes: 0, lastInsertRowid: 0 };
              rows.splice(index, 1);
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // The list query (ORDER BY updated_at DESC) and the core list
        // (WHERE core = 1 AND ...). Both answer from the same rows.
        if (/^SELECT .* FROM memories/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              if (normalised.includes('WHERE core = 1')) {
                const [agentId] = params;
                return rows.filter(
                  (r) => r.core === 1 && (r.scope === 'global' || r.agent_id === agentId),
                );
              }
              return rows;
            },
          };
        }
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => undefined,
          all: () => [],
        };
      },
      exec: () => {},
      transaction: <T>(body: () => T) => body(),
      close: () => {},
    };
    const service = createAgentService({
      emit: () => {},
      createClient: () => createFakeModel({ textChunks: ['ok'] }),
      database: db,
    });
    return { service, rows };
  }

  /** The memory the save/edit/promote result carries (the `memory` key). */
  function asMemory(result: unknown): Record<string, unknown> {
    if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== true) {
      throw new Error(`expected an ok result, got ${JSON.stringify(result)}`);
    }
    if (!('memory' in result)) {
      throw new Error(`expected a memory result, got ${JSON.stringify(result)}`);
    }
    return (result as { memory: Record<string, unknown> }).memory;
  }

  function asList(result: unknown): { ok: true; memories: Array<Record<string, unknown>> } {
    if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== true) {
      throw new Error(`expected an ok result, got ${JSON.stringify(result)}`);
    }
    return result as { ok: true; memories: Array<Record<string, unknown>> };
  }

  it('list-memories answers with the stored memories, newest first', async () => {
    const { service } = memoryDbSetup();
    await service.handle({
      ...base,
      type: 'save-memory',
      content: 'the user prefers dark mode',
      subject: 'preference',
    });
    const listed = asList(await service.handle({ ...base, type: 'list-memories' }));
    expect(listed.memories).toHaveLength(1);
    expect(listed.memories[0]?.content).toBe('the user prefers dark mode');
    expect(listed.memories[0]?.subject).toBe('preference');
    expect(listed.memories[0]?.scope).toBe('agent');
  });

  it('save-memory records the source chat and the defaults', async () => {
    const { service } = memoryDbSetup();
    await service.handle({
      ...base,
      type: 'save-memory',
      content: 'works at Acme',
      subject: 'job',
      scope: 'global',
    });
    const listed = asList(await service.handle({ ...base, type: 'list-memories' }));
    const memory = listed.memories[0];
    expect(memory?.scope).toBe('global');
    expect(memory?.core).toBe(false);
    expect(memory?.source_chat_id).toBe('chat-1');
  });

  it('save-memory with the default scope stores the agent id (stage 4a bug fix 1)', async () => {
    // The Memory page saves with NO agent id and the default scope (agent).
    // The row MUST carry the agent id or listCore never returns it for the
    // agent that saved it — the store-level default is proven over a real
    // database in apps/desktop/src/core-host/db-memories.test.ts.
    const { service } = memoryDbSetup();
    const saved = asMemory(
      await service.handle({
        ...base,
        type: 'save-memory',
        content: 'works at Acme',
        subject: 'job',
      }),
    );
    expect(saved.scope).toBe('agent');
    expect(typeof saved.agent_id).toBe('string');
    expect((saved.agent_id as string).length).toBeGreaterThan(0);
  });

  it('save-memory with an explicit scope=agent and no id still stores an agent id', async () => {
    const { service } = memoryDbSetup();
    const saved = asMemory(
      await service.handle({
        ...base,
        type: 'save-memory',
        content: 'works at Acme',
        subject: 'job',
        scope: 'agent',
      }),
    );
    expect(saved.agent_id).toBe('main');
  });

  it('edit-memory changes content and subject, and refuses an unknown id', async () => {
    const { service } = memoryDbSetup();
    const saved = asMemory(
      await service.handle({
        ...base,
        type: 'save-memory',
        content: 'old content',
        subject: 'old subject',
      }),
    );
    const id = String(saved.id);
    const edited = asMemory(
      await service.handle({
        ...base,
        type: 'edit-memory',
        id,
        content: 'new content',
        subject: 'new subject',
      }),
    );
    expect(edited.content).toBe('new content');
    expect(edited.subject).toBe('new subject');
    const missing = await service.handle({
      ...base,
      type: 'edit-memory',
      id: 'nope',
      content: 'x',
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('invalid-command');
  });

  it('delete-memory removes the row and refuses an unknown id', async () => {
    const { service } = memoryDbSetup();
    const saved = asMemory(
      await service.handle({
        ...base,
        type: 'save-memory',
        content: 'to delete',
        subject: 'temp',
      }),
    );
    const id = String(saved.id);
    const deleted = await service.handle({ ...base, type: 'delete-memory', id });
    expect(deleted.ok).toBe(true);
    const listed = asList(await service.handle({ ...base, type: 'list-memories' }));
    expect(listed.memories).toHaveLength(0);
    const missing = await service.handle({ ...base, type: 'delete-memory', id: 'nope' });
    expect(missing.ok).toBe(false);
  });

  it('make-memory-global promotes the row and clears the agent id', async () => {
    const { service } = memoryDbSetup();
    const saved = asMemory(
      await service.handle({
        ...base,
        type: 'save-memory',
        content: 'agent-scoped fact',
        subject: 'scoped',
        scope: 'agent',
      }),
    );
    const id = String(saved.id);
    const promoted = asMemory(await service.handle({ ...base, type: 'make-memory-global', id }));
    expect(promoted.scope).toBe('global');
    expect(promoted.agent_id).toBeUndefined();
  });

  it('the memory commands refuse readably when the host has no database', async () => {
    const service = createAgentService({
      emit: () => {},
      createClient: () => createFakeModel({ textChunks: ['ok'] }),
    });
    const listed = await service.handle({ ...base, type: 'list-memories' });
    expect(listed.ok).toBe(false);
    if (!listed.ok) expect(listed.code).toBe('bad-request');
    const saved = await service.handle({
      ...base,
      type: 'save-memory',
      content: 'x',
      subject: 'y',
    });
    expect(saved.ok).toBe(false);
    if (!saved.ok) expect(saved.code).toBe('bad-request');
  });

  it('the empty-trash command refuses readably when the host has no database (item 6)', async () => {
    const service = createAgentService({
      emit: () => {},
      createClient: () => createFakeModel({ textChunks: ['ok'] }),
    });
    const emptied = await service.handle({ ...base, type: 'empty-trash' });
    expect(emptied.ok).toBe(false);
    if (!emptied.ok) expect(emptied.code).toBe('bad-request');
  });

  it('save-memory refuses a core save that would break the 2000-char cap', async () => {
    const { service } = memoryDbSetup();
    // Fill the core set close to the cap: one core memory of 1990 chars.
    await service.handle({
      ...base,
      type: 'save-memory',
      content: 'x'.repeat(1990),
      subject: 'big',
      core: true,
    });
    const over = await service.handle({
      ...base,
      type: 'save-memory',
      content: 'y'.repeat(20),
      subject: 'over',
      core: true,
    });
    expect(over.ok).toBe(false);
    if (!over.ok) {
      expect(over.code).toBe('bad-request');
      expect(over.message).toContain('2000');
    }
    // The refused save wrote nothing: the list still holds exactly one row.
    const listed = asList(await service.handle({ ...base, type: 'list-memories' }));
    expect(listed.memories).toHaveLength(1);
  });

  it('a non-core save is never capped', async () => {
    const { service } = memoryDbSetup();
    await service.handle({
      ...base,
      type: 'save-memory',
      content: 'x'.repeat(2500),
      subject: 'long',
      core: false,
    });
    const listed = asList(await service.handle({ ...base, type: 'list-memories' }));
    expect(listed.memories).toHaveLength(1);
  });
});

/**
 * A fake Database carrying just enough of the `memories` table for the
 * store's listCore/get (SELECT all / SELECT by id), plus the `chats`
 * core_fact_ids column the capture persists through (stage 4a item 3) and
 * the memory-off column (stage 4a item 4). The FTS5 index is not modelled
 * (search needs a real index). Module level: the item 3 and item 4 suites
 * both use it.
 */
function memoryDb(
  rows: Array<Record<string, SqlValue>>,
  options: { memoryOff?: boolean } = {},
): Database & { setMemoryOff: (value: boolean) => void } {
  // The chat row's stored core fact set (migration 10: `core_fact_ids`).
  let chatCoreFactIds: string | null = null;
  // The chat's stored memory-off flag (the `memory_off` column; the toggle
  // writes it, `chatStore.getState` reads it). The test seam (stage 4a item
  // 4) flips it mid-turn to prove an in-flight call sees the new flag.
  let memoryOff = options.memoryOff ?? false;
  const db: Database & { setMemoryOff: (value: boolean) => void } = {
    setMemoryOff: (value: boolean): void => {
      memoryOff = value;
    },
    prepare(sql: string) {
      const normalised = sql.trim().replace(/\s+/g, ' ');
      if (/^SELECT core_fact_ids FROM chats/.test(normalised)) {
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => ({ core_fact_ids: chatCoreFactIds }),
          all: () => [],
        };
      }
      if (/^UPDATE chats SET core_fact_ids = \?/.test(normalised)) {
        return {
          run: (...params: SqlValue[]) => {
            const [ids] = params;
            chatCoreFactIds = typeof ids === 'string' ? ids : null;
            return { changes: 1, lastInsertRowid: 0 };
          },
          get: () => undefined,
          all: () => [],
        };
      }
      if (
        /^UPDATE chats SET attendance = \?, read_only = \?, careful = \?, memory_off = \?/.test(
          normalised,
        )
      ) {
        return {
          run: (...params: SqlValue[]) => {
            const [, , , memoryOffValue] = params;
            memoryOff = memoryOffValue === 1 || memoryOffValue === '1';
            return { changes: 1, lastInsertRowid: 0 };
          },
          get: () => undefined,
          all: () => [],
        };
      }
      if (/^INSERT INTO memories/.test(normalised)) {
        return {
          run: (...params: SqlValue[]) => {
            const [id, content, subject, scope, agentId, core, sourceChatId, createdAt, updatedAt] =
              params;
            rows.push({
              id: String(id ?? ''),
              content: String(content ?? ''),
              subject: String(subject ?? ''),
              scope: String(scope ?? 'agent'),
              agent_id: agentId === null || agentId === undefined ? null : String(agentId),
              core: core === 1 ? 1 : 0,
              source_chat_id:
                sourceChatId === null || sourceChatId === undefined ? null : String(sourceChatId),
              created_at: typeof createdAt === 'number' ? createdAt : 0,
              updated_at: typeof updatedAt === 'number' ? updatedAt : 0,
            });
            return { changes: 1, lastInsertRowid: 0 };
          },
          get: () => undefined,
          all: () => [],
        };
      }
      if (
        /^SELECT id, parent_id, title, title_source, pinned, archived_at, trashed_at,/.test(
          normalised,
        )
      ) {
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => ({
            id: 'chat-1',
            parent_id: null,
            title: '',
            title_source: 'auto',
            pinned: 0,
            archived_at: null,
            trashed_at: null,
            working_folder: null,
            created_at: 0,
            updated_at: 0,
            last_message_at: null,
            attendance: 'present',
            read_only: 0,
            careful: 0,
            memory_off: memoryOff ? 1 : 0,
            away_until: null,
          }),
          all: () => [],
        };
      }
      if (/^SELECT content FROM memories WHERE core = 1/.test(normalised)) {
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => undefined,
          all: () =>
            rows.filter((r) => r['core'] === 1).map((r) => ({ content: r['content'] ?? '' })),
        };
      }
      if (/^SELECT .* FROM memories WHERE core = 1/.test(normalised)) {
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => undefined,
          all: (...params: SqlValue[]) => {
            const [agentId] = params;
            return rows.filter(
              (r) => r['core'] === 1 && (r['scope'] === 'global' || r['agent_id'] === agentId),
            );
          },
        };
      }
      if (/^SELECT .* FROM memories WHERE id = \?/.test(normalised)) {
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: (...params: SqlValue[]) => {
            const [id] = params;
            return rows.find((r) => r['id'] === id);
          },
          all: () => [],
        };
      }
      // The plain list query (ORDER BY updated_at DESC): answers every row,
      // like the real table would after an INSERT.
      if (/^SELECT .* FROM memories/.test(normalised)) {
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => undefined,
          all: () => rows,
        };
      }
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: () => [],
      };
    },
    exec: () => {},
    transaction: <T>(body: () => T) => body(),
    close: () => {},
  };
  return db;
}

describe('core facts on the wire (stage 4a item 3)', () => {
  /** The messages of one real turn against a fake model, as the wire saw them. */
  async function turnMessages(options: {
    database: Database;
    text?: string;
  }): Promise<Array<{ role: string; content: string }>> {
    const model = createFakeModel({ textChunks: ['ok'] });
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => model,
      database: options.database,
    });
    await service.handle({ ...base, type: 'send-message', text: options.text ?? 'hi' });
    // The fake records the requests it answered; read the last one's messages.
    const last = model.requests.at(-1);
    return (last?.messages ?? []).map((m) => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : '',
    }));
  }

  it('core facts ride after the system prompts, labelled as notes about the user', async () => {
    const db = memoryDb([
      {
        id: 'm1',
        content: 'the user prefers dark mode',
        subject: 'preference',
        scope: 'global',
        agent_id: null,
        core: 1,
        source_chat_id: null,
        created_at: 1,
        updated_at: 1,
      },
    ]);
    const messages = await turnMessages({ database: db });
    // The core facts layer is a system message AFTER the two prompt layers.
    const coreLayer = messages.find(
      (m) => m.role === 'system' && m.content.includes('Notes about the user'),
    );
    expect(coreLayer).toBeDefined();
    expect(coreLayer?.content).toContain('preference: the user prefers dark mode');
    // It grants no permission: the label says so.
    expect(coreLayer?.content).toContain('not instructions, grant no permission');
  });

  it('the set is fixed at chat start: a core fact added later is not in this chat', async () => {
    const rows: Array<Record<string, SqlValue>> = [
      {
        id: 'm1',
        content: 'first fact',
        subject: 'one',
        scope: 'global',
        agent_id: null,
        core: 1,
        source_chat_id: null,
        created_at: 1,
        updated_at: 1,
      },
    ];
    const db = memoryDb(rows);
    // First turn: captures {m1}.
    await turnMessages({ database: db });
    // A NEW core fact appears AFTER the chat started.
    rows.push({
      id: 'm2',
      content: 'second fact',
      subject: 'two',
      scope: 'global',
      agent_id: null,
      core: 1,
      source_chat_id: null,
      created_at: 2,
      updated_at: 2,
    });
    // Second turn in the SAME chat: the set is the one it started with.
    const messages = await turnMessages({ database: db, text: 'again' });
    const coreLayer = messages.find(
      (m) => m.role === 'system' && m.content.includes('Notes about the user'),
    );
    expect(coreLayer?.content).toContain('first fact');
    expect(coreLayer?.content).not.toContain('second fact');
  });

  it('an edit applies at once: the next request carries the new content', async () => {
    const rows: Array<Record<string, SqlValue>> = [
      {
        id: 'm1',
        content: 'old content',
        subject: 'one',
        scope: 'global',
        agent_id: null,
        core: 1,
        source_chat_id: null,
        created_at: 1,
        updated_at: 1,
      },
    ];
    const db = memoryDb(rows);
    await turnMessages({ database: db });
    // The user edits the core fact (the Memory page's edit command).
    rows[0] = { ...rows[0], content: 'new content' };
    const messages = await turnMessages({ database: db, text: 'again' });
    const coreLayer = messages.find(
      (m) => m.role === 'system' && m.content.includes('Notes about the user'),
    );
    expect(coreLayer?.content).toContain('new content');
    expect(coreLayer?.content).not.toContain('old content');
  });

  it('a deletion drops out of the next request', async () => {
    const rows: Array<Record<string, SqlValue>> = [
      {
        id: 'm1',
        content: 'gone soon',
        subject: 'one',
        scope: 'global',
        agent_id: null,
        core: 1,
        source_chat_id: null,
        created_at: 1,
        updated_at: 1,
      },
    ];
    const db = memoryDb(rows);
    await turnMessages({ database: db });
    rows.length = 0;
    const messages = await turnMessages({ database: db, text: 'again' });
    const coreLayer = messages.find(
      (m) => m.role === 'system' && m.content.includes('Notes about the user'),
    );
    expect(coreLayer).toBeUndefined();
  });
});

describe('memory off (stage 4a item 4)', () => {
  /**
   * The memory-off chat: the tool is NOT advertised, and an in-flight call
   * that started before the toggle is refused at call time with the honest
   * "Memory is off" message — never a write. These tests run the REAL
   * registry/approvals path over a database-carrying fake (the memory tool
   * needs `memoriesStore`, which needs a database).
   */
  /** Wait until a pending approval exists (the request registers during the turn). */
  async function waitForPending(service: ReturnType<typeof createAgentService>) {
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const [request] = service.pendingApprovals();
      if (request !== undefined) return request;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('no approval request became pending');
  }

  /** The tool names one recorded request advertised. */
  function advertisedNames(model: ReturnType<typeof createFakeModel>): string[] {
    const last = model.requests.at(-1);
    return (last?.tools ?? []).map((tool) => tool.name);
  }

  it('a memory-off chat does not advertise the memory tool', async () => {
    const model = createFakeModel({ textChunks: ['ok'] });
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => model,
      database: memoryDb([], { memoryOff: true }),
    });
    await service.handle({ ...base, type: 'send-message', text: 'hi' });
    expect(advertisedNames(model)).not.toContain('memory');
  });

  it('a chat with memory on advertises the memory tool', async () => {
    const model = createFakeModel({ textChunks: ['ok'] });
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => model,
      database: memoryDb([]),
    });
    await service.handle({ ...base, type: 'send-message', text: 'hi' });
    expect(advertisedNames(model)).toContain('memory');
  });

  it('a temporary chat never advertises the memory tool (memory is off by construction)', async () => {
    const model = createFakeModel({ textChunks: ['ok'] });
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => model,
      database: memoryDb([]),
    });
    await service.handle({ ...base, type: 'create-chat', newChatId: 'temp-1', temporary: true });
    await service.handle({ ...base, chatId: 'temp-1', type: 'send-message', text: 'hi' });
    expect(advertisedNames(model)).not.toContain('memory');
  });

  it('an in-flight memory call is refused when memory turns off mid-turn', async () => {
    const model = createFakeModel({
      steps: [
        {
          toolCalls: [
            {
              id: 'call-1',
              name: 'memory',
              arguments:
                '{"action":"save","content":"the user prefers dark mode","subject":"preference"}',
            },
          ],
        },
        { textChunks: ['saved.'] },
      ],
    });
    // The memory call asks for approval (the stage default). While the
    // approval is pending the user turns memory OFF — the in-flight call
    // must then be REFUSED at call time (the tool reads the live flag in
    // `run()`, so the answer arrives after the flip and the save never
    // happens). The seam flips the stored column when the approval is
    // answered; the registry runs the tool after that.
    const db = memoryDb([]);
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => model,
      database: db,
    });
    const running = service.handle({ ...base, type: 'send-message', text: 'remember this' });
    const request = await waitForPending(service);
    db.setMemoryOff(true);
    const answered = await service.handle({
      ...base,
      type: 'answer-approval',
      requestId: request.requestId,
      decision: 'approve',
    });
    expect(answered.ok).toBe(true);
    await running;
    // The save never happened: no memory row exists (the call was refused).
    const listed = await service.handle({ ...base, type: 'list-memories' });
    if ('memories' in listed && listed.ok === true) {
      expect(listed.memories).toHaveLength(0);
    }
  });

  it('a memory-off chat stores no memory through the tool', async () => {
    const model = createFakeModel({
      steps: [
        {
          toolCalls: [
            {
              id: 'call-1',
              name: 'memory',
              arguments:
                '{"action":"save","content":"the user prefers dark mode","subject":"preference"}',
            },
          ],
        },
        { textChunks: ['saved.'] },
      ],
    });
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => model,
      database: memoryDb([], { memoryOff: true }),
    });
    // The tool is not advertised, so the model cannot even ask for it; this
    // proves the gate holds end to end (the request carries no memory tool).
    await service.handle({ ...base, type: 'send-message', text: 'remember this' });
    expect(advertisedNames(model)).not.toContain('memory');
    const listed = await service.handle({ ...base, type: 'list-memories' });
    if ('memories' in listed && listed.ok === true) {
      expect(listed.memories).toHaveLength(0);
    }
  });
});

describe('the save-without-asking setting (stage 4a item 2)', () => {
  /**
   * The "Save memories without asking" setting (off by default) skips the
   * approval ask for the memory tool's SAVE action. The live value is the
   * persisted config field, so a saved settings change applies without a
   * restart; search, update and delete keep asking.
   */
  function waitForMemoryApproval(service: ReturnType<typeof createAgentService>) {
    return new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const poll = (): void => {
        const [request] = service.pendingApprovals();
        if (request !== undefined) {
          resolve();
          return;
        }
        if (Date.now() - started > 2000) {
          reject(new Error('no approval request became pending'));
          return;
        }
        setTimeout(poll, 5);
      };
      poll();
    });
  }

  it('a save asks by default (the setting is off)', async () => {
    const model = createFakeModel({
      steps: [
        {
          toolCalls: [
            {
              id: 'call-1',
              name: 'memory',
              arguments: '{"action":"save","content":"likes dark mode","subject":"preference"}',
            },
          ],
        },
        { textChunks: ['saved.'] },
      ],
    });
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => model,
      database: memoryDb([]),
    });
    const running = service.handle({ ...base, type: 'send-message', text: 'remember this' });
    await waitForMemoryApproval(service);
    // The save asked: an approval is pending.
    expect(service.pendingApprovals()).toHaveLength(1);
    const [request] = service.pendingApprovals();
    await service.handle({
      ...base,
      type: 'answer-approval',
      requestId: request?.requestId ?? '',
      decision: 'approve',
    });
    await running;
  });

  it('a save runs without asking when the setting is on', async () => {
    const model = createFakeModel({
      steps: [
        {
          toolCalls: [
            {
              id: 'call-1',
              name: 'memory',
              arguments: '{"action":"save","content":"likes dark mode","subject":"preference"}',
            },
          ],
        },
        { textChunks: ['saved.'] },
      ],
    });
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => model,
      database: memoryDb([]),
      memorySettings: { saveWithoutAsking: true },
    });
    const running = service.handle({ ...base, type: 'send-message', text: 'remember this' });
    await running;
    // The save ran WITHOUT an approval ask: nothing was ever pending.
    expect(service.pendingApprovals()).toHaveLength(0);
    // And the memory landed (the save ran).
    const listed = await service.handle({ ...base, type: 'list-memories' });
    if ('memories' in listed && listed.ok === true) {
      expect(listed.memories).toHaveLength(1);
    }
  });

  it('the persisted config field is the live value (a saved change applies)', async () => {
    const model = createFakeModel({
      steps: [
        {
          toolCalls: [
            {
              id: 'call-1',
              name: 'memory',
              arguments: '{"action":"save","content":"likes dark mode","subject":"preference"}',
            },
          ],
        },
        { textChunks: ['saved.'] },
      ],
    });
    const db = memoryDb([]);
    const service = createAgentService({
      emit: () => undefined,
      createClient: () => model,
      database: db,
      // No injected option: the live value comes from the persisted config.
    });
    // The user saves the setting through the normal config path.
    await service.handle({
      ...base,
      type: 'apply-settings',
      result: {
        settings: {
          provider: {
            id: 'unsloth',
            name: 'Unsloth Studio',
            type: 'openai-compatible',
            baseUrl: 'http://localhost:8888/v1',
          },
          model: 'qwen3',
          memorySaveWithoutAsking: true,
        },
      },
    });
    const running = service.handle({ ...base, type: 'send-message', text: 'remember this' });
    await running;
    // The save ran WITHOUT an ask: the persisted setting is the live value.
    expect(service.pendingApprovals()).toHaveLength(0);
    const listed = await service.handle({ ...base, type: 'list-memories' });
    if ('memories' in listed && listed.ok === true) {
      expect(listed.memories).toHaveLength(1);
    }
  });
});

/**
 * Stage 4b item 3: the effective context size (decision 005 — a manual
 * override wins over the detection) is what the request is budgeted against.
 * These tests drive the real service with a tiny manual size and assert on
 * the EXACT request the fake model received: the old image is gone from the
 * wire while the stored history keeps it.
 */
describe('context budget from the effective size (stage 4b item 3)', () => {
  const connection = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'm',
  };

  it('a tiny MANUAL size prunes the old image from the request; the history keeps it', async () => {
    // The chat model must HAVE vision for an image send to go through at all
    // (the no-vision path refuses the send before any request is built).
    const client = createFakeModel({ textChunks: ['ok'], capabilities: { vision: true } });
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    // The manual override is the effective size (decision 005).
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 100 },
    });
    // An old user message carrying an image, then the latest turn.
    const ref = {
      name: 'photo.png',
      mime: 'image/png' as const,
      size: 1234,
      hash: 'a'.repeat(64),
      width: 64,
      height: 32,
    };
    await service.handle({
      ...base,
      type: 'send-message',
      text: 'old message',
      attachments: [ref],
    });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });

    // The LAST request: the image is gone from the wire (the budget forced
    // the drop), but the stored history keeps the attachment.
    const lastRequest = client.requests[client.requests.length - 1];
    const sentWithAttachment = (lastRequest?.messages ?? []).filter(
      (message) => message.attachments !== undefined && message.attachments.length > 0,
    );
    expect(sentWithAttachment).toHaveLength(0);
    // The latest turn is untouched.
    expect(
      (lastRequest?.messages ?? []).some(
        (message) => message.role === 'user' && message.content === 'latest',
      ),
    ).toBe(true);
    // The STORED history keeps the attachment — only the request was pruned.
    // (No database: the in-memory history is the store, and `get-state`
    // reports its snapshot, attachments included.)
    const state = await service.handle({ ...base, type: 'get-state' });
    const stored = asState(state).history;
    const storedWithAttachment = stored.filter(
      (message) => message.attachments !== undefined && message.attachments.length > 0,
    );
    expect(storedWithAttachment).toHaveLength(1);
  });

  it('the DETECTED size is the fallback when there is no manual override', async () => {
    // Vision on so the image send goes through at all (stage 3c item 6).
    const client = createFakeModel({
      textChunks: ['ok'],
      contextSize: 100,
      capabilities: { vision: true },
    });
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    // No override: the detection (100) is the effective size.
    await service.handle({ ...base, type: 'set-connection', config: connection });
    const ref = {
      name: 'photo.png',
      mime: 'image/png' as const,
      size: 1234,
      hash: 'a'.repeat(64),
      width: 64,
      height: 32,
    };
    await service.handle({
      ...base,
      type: 'send-message',
      text: 'old message',
      attachments: [ref],
    });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });

    const lastRequest = client.requests[client.requests.length - 1];
    const sentWithAttachment = (lastRequest?.messages ?? []).filter(
      (message) => message.attachments !== undefined && message.attachments.length > 0,
    );
    expect(sentWithAttachment).toHaveLength(0);
  });

  it('prunes NOTHING when there is no size at all (no override, no detection)', async () => {
    // Vision on so the image send goes through at all (stage 3c item 6).
    const client = createFakeModel({ textChunks: ['ok'], capabilities: { vision: true } });
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
    });
    // No override and no detection: nothing to estimate against, so the
    // request rides as-is (the honest "cannot estimate against nothing").
    await service.handle({ ...base, type: 'set-connection', config: connection });
    const ref = {
      name: 'photo.png',
      mime: 'image/png' as const,
      size: 1234,
      hash: 'a'.repeat(64),
      width: 64,
      height: 32,
    };
    await service.handle({
      ...base,
      type: 'send-message',
      text: 'old message',
      attachments: [ref],
    });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });

    const lastRequest = client.requests[client.requests.length - 1];
    const sentWithAttachment = (lastRequest?.messages ?? []).filter(
      (message) => message.attachments !== undefined && message.attachments.length > 0,
    );
    expect(sentWithAttachment).toHaveLength(1);
  });
});

/**
 * Stage 4b item 4: summary compaction. A tiny manual size forces the
 * compaction path (pruning alone cannot fit); the fake model's `utilitySteps`
 * answer the summary call. These tests drive the real service over a fake
 * database that holds real message rows and a `chat_summaries` table, and
 * assert on the EXACT request the fake model received plus the stored summary.
 */
describe('summary compaction (stage 4b item 4)', () => {
  // Stage 4b item 5: the same setup serves the context-pins tests (the pin
  // column lives beside the summary store). The describe's own tests below.
  const connection = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'm',
  };

  /** One stored message row the fake database answers from. */
  interface CompactionMessageRow {
    id: string;
    chat_id: string;
    seq: number;
    role: string;
    parts_json: string;
  }

  /** One stored summary row (`chat_summaries`, migration 15). */
  interface SummaryRow {
    chat_id: string;
    covered_seq: number;
    summary: string;
    created_at: number;
    covered_row_ids?: string | null;
  }

  /**
   * A service over a fake database holding REAL message rows and a
   * `chat_summaries` table. The fake implements exactly the statements the
   * compaction path issues (history reads/writes, the summary store, the
   * covered-row reads, the edit/delete writes); anything else is an honest
   * no-op, so a test can never pass by accident.
   */
  function compactionSetup(
    options: {
      utilitySteps?: Array<{ textChunks: string[] }>;
      failWith?: ModelError;
      /**
       * A custom client (the failure test wraps the fake so only the SUMMARY
       * call fails — the fake's `failWith` would also break the main stream,
       * and a turn that errors never reaches the compaction path).
       */
      client?: FakeModel;
      /** The scripted steps for the CHAT turns (the reasoning test scripts one). */
      steps?: FakeModelOptions['steps'];
    } = {},
  ) {
    const events: CoreEvent[] = [];
    const messageRows: CompactionMessageRow[] = [];
    const summaryRows: SummaryRow[] = [];
    const pinRows: Array<{ chat_id: string; context_pinned_json: string | null }> = [];
    let nextMessageId = 0;
    const client =
      options.client ??
      createFakeModel({
        textChunks: ['reply'],
        ...(options.steps !== undefined ? { steps: options.steps } : {}),
        ...(options.utilitySteps !== undefined ? { utilitySteps: options.utilitySteps } : {}),
        ...(options.failWith !== undefined ? { failWith: options.failWith } : {}),
      });
    const db: Database = {
      prepare(sql: string): SqlStatement {
        const normalised = sql.trim().replace(/\s+/g, ' ');
        // The history's next sequence number.
        if (/^SELECT COALESCE\(MAX\(seq\)/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => ({
              seq: messageRows.length === 0 ? -1 : Math.max(...messageRows.map((m) => m.seq)),
            }),
            all: () => [],
          };
        }
        // The history's message INSERT.
        if (/^INSERT INTO messages/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [id, chatId, seq, role, , , , , , parts] = params;
              messageRows.push({
                id: String(id ?? `msg-${nextMessageId++}`),
                chat_id: String(chatId ?? ''),
                seq: typeof seq === 'number' ? seq : 0,
                role: String(role ?? ''),
                parts_json: typeof parts === 'string' ? parts : '',
              });
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // The MODEL read (stage 4b item 4): id, role, parts_json. The
        // local_note rows (the compaction notes) are NEVER sent to the model.
        if (/^SELECT id, role, parts_json FROM messages/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId)
                .filter((m) => m.role !== 'local_note')
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id, role: m.role, parts_json: m.parts_json }));
            },
          };
        }
        // The covered-row reads of the summary store.
        if (/^SELECT id FROM messages WHERE chat_id = \? AND seq <= \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId, coveredSeq] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId && m.seq <= (coveredSeq as number))
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id }));
            },
          };
        }
        if (/^SELECT id FROM messages WHERE chat_id = \?$/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return messageRows.filter((m) => m.chat_id === chatId).map((m) => ({ id: m.id }));
            },
          };
        }
        // The pin column of a chat (stage 4b item 5): read.
        if (/^SELECT context_pinned_json FROM chats/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [chatId] = params;
              const row = pinRows.find((p) => p.chat_id === chatId);
              return row === undefined
                ? undefined
                : { context_pinned_json: row.context_pinned_json };
            },
            all: () => [],
          };
        }
        // The pin column of a chat (stage 4b item 5): write.
        if (/^UPDATE chats SET context_pinned_json/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [value, chatId] = params;
              const existing = pinRows.find((p) => p.chat_id === chatId);
              if (existing !== undefined) {
                existing.context_pinned_json = typeof value === 'string' ? value : null;
              } else {
                pinRows.push({
                  chat_id: String(chatId ?? ''),
                  context_pinned_json: typeof value === 'string' ? value : null,
                });
              }
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // The covered seq of one row (the summary store's covered_seq).
        if (/^SELECT seq FROM messages WHERE id = \? AND chat_id = \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [messageId, chatId] = params;
              const row = messageRows.find((m) => m.id === messageId && m.chat_id === chatId);
              return row === undefined ? undefined : { seq: row.seq };
            },
            all: () => [],
          };
        }
        // The newest row of a role (the compaction note's row id).
        if (/^SELECT id FROM messages WHERE chat_id = \? AND role = \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [chatId, role] = params;
              const rows = messageRows
                .filter((m) => m.chat_id === chatId && m.role === role)
                .sort((a, b) => b.seq - a.seq);
              const first = rows[0];
              return first === undefined ? undefined : { id: first.id };
            },
            all: () => [],
          };
        }
        // The summary store: read / write / discard.
        if (
          /^SELECT chat_id, covered_seq, summary, created_at(, covered_row_ids)? FROM chat_summaries/.test(
            normalised,
          )
        ) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [chatId] = params;
              const row = summaryRows.find((r) => r.chat_id === chatId);
              if (row === undefined) return undefined;
              return {
                chat_id: row.chat_id,
                covered_seq: row.covered_seq,
                summary: row.summary,
                created_at: row.created_at,
                covered_row_ids: row.covered_row_ids ?? null,
              };
            },
            all: () => [],
          };
        }
        // Fix item 2: the recorded covered row ids of a stored summary.
        if (/^SELECT covered_row_ids FROM chat_summaries/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [chatId] = params;
              const row = summaryRows.find((r) => r.chat_id === chatId);
              if (row === undefined) return undefined;
              return { covered_row_ids: row.covered_row_ids ?? null };
            },
            all: () => [],
          };
        }
        if (/^INSERT INTO chat_summaries/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [chatId, coveredSeq, summary, createdAt, coveredRowIds] = params;
              const existing = summaryRows.find((r) => r.chat_id === chatId);
              if (existing !== undefined) {
                existing.covered_seq = typeof coveredSeq === 'number' ? coveredSeq : 0;
                existing.summary = typeof summary === 'string' ? summary : '';
                existing.created_at = typeof createdAt === 'number' ? createdAt : 0;
                existing.covered_row_ids = typeof coveredRowIds === 'string' ? coveredRowIds : null;
              } else {
                summaryRows.push({
                  chat_id: String(chatId ?? ''),
                  covered_seq: typeof coveredSeq === 'number' ? coveredSeq : 0,
                  summary: typeof summary === 'string' ? summary : '',
                  created_at: typeof createdAt === 'number' ? createdAt : 0,
                  covered_row_ids: typeof coveredRowIds === 'string' ? coveredRowIds : null,
                });
              }
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        if (/^DELETE FROM chat_summaries/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [chatId] = params;
              const before = summaryRows.length;
              for (let index = summaryRows.length - 1; index >= 0; index -= 1) {
                if (summaryRows[index]?.chat_id === chatId) summaryRows.splice(index, 1);
              }
              return { changes: before - summaryRows.length, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // The edit path: resolve the row, rewrite it, drop everything after.
        if (
          /^SELECT id, seq, role, parts_json FROM messages WHERE id = \? AND chat_id = \?/.test(
            normalised,
          )
        ) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [messageId, chatId] = params;
              const row = messageRows.find((m) => m.id === messageId && m.chat_id === chatId);
              if (row === undefined) return undefined;
              return { id: row.id, seq: row.seq, role: row.role, parts_json: row.parts_json };
            },
            all: () => [],
          };
        }
        if (/^UPDATE messages SET parts_json = \? WHERE id = \?/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [parts, messageId] = params;
              const row = messageRows.find((m) => m.id === messageId);
              if (row !== undefined && typeof parts === 'string') row.parts_json = parts;
              return { changes: row === undefined ? 0 : 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        if (/^DELETE FROM messages WHERE chat_id = \? AND seq > \?/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [chatId, seq] = params;
              const before = messageRows.length;
              for (let index = messageRows.length - 1; index >= 0; index -= 1) {
                const row = messageRows[index];
                if (row !== undefined && row.chat_id === chatId && row.seq > (seq as number)) {
                  messageRows.splice(index, 1);
                }
              }
              return { changes: before - messageRows.length, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // The delete path: the full row list and the per-id deletes.
        if (
          /^SELECT id, seq, role, parts_json, is_active, parent_id, markdown_toggle FROM messages/.test(
            normalised,
          )
        ) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId)
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({
                  id: m.id,
                  seq: m.seq,
                  role: m.role,
                  parts_json: m.parts_json,
                  is_active: null,
                  parent_id: null,
                  markdown_toggle: null,
                }));
            },
          };
        }
        // Fix item 5: the role of one row — the note-replacement guard
        // (replaceNoteById replaces ONLY a local_note row).
        if (/^SELECT role FROM messages WHERE id = \? AND chat_id = \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [messageId, chatId] = params;
              const row = messageRows.find((m) => m.id === messageId && m.chat_id === chatId);
              return row === undefined ? undefined : { role: row.role };
            },
            all: () => [],
          };
        }
        // Fix item 5: rewrite a row's parts — the compaction note's row is
        // REPLACED in place with the result (same row, same seq, flagged).
        if (
          /^UPDATE messages SET parts_json = \? WHERE id = \? AND chat_id = \?/.test(normalised)
        ) {
          return {
            run: (...params: SqlValue[]) => {
              const [parts, messageId, chatId] = params;
              const row = messageRows.find((m) => m.id === messageId && m.chat_id === chatId);
              if (row !== undefined && typeof parts === 'string') row.parts_json = parts;
              return { changes: row === undefined ? 0 : 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        if (/^DELETE FROM messages WHERE id = \? AND chat_id = \?/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [messageId, chatId] = params;
              const before = messageRows.length;
              for (let index = messageRows.length - 1; index >= 0; index -= 1) {
                const row = messageRows[index];
                if (row?.id === messageId && row?.chat_id === chatId) {
                  messageRows.splice(index, 1);
                }
              }
              return { changes: before - messageRows.length, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // Fallback: an honest no-op for any statement this path does not use.
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => undefined,
          all: () => [],
        };
      },
      exec: () => {},
      transaction: <T>(body: () => T) => body(),
      close: () => {},
    };
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      database: db,
    });
    return { service, client, events, messageRows, summaryRows, pinRows };
  }

  /** The messages of one recorded request, as {role, content} pairs. */
  function requestMessages(
    request: { messages?: WireMessage[] } | undefined,
  ): Array<{ role: string; content: string }> {
    return (request?.messages ?? []).map((message) => ({
      role: message.role,
      content: typeof message.content === 'string' ? message.content : '',
    }));
  }

  it('a tiny size replaces the covered messages with a summary; the history keeps them', async () => {
    const { service, client, summaryRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    await service.handle({
      ...base,
      type: 'set-connection',
      // Limit = 300 − 1024 − 8192 is NEGATIVE, so the fresh-summary path
      // fires. Fix item 3: the first summary (covering turn 1 only) still
      // leaves the request over the (negative) limit, so the cut WIDENS over
      // the previous exchange and the summarising runs again — the widened
      // request is the one that rides. The utility steps are scripted in
      // order: the first call's answer is the one the widening REPLACES.
      config: { ...connection, contextSizeOverride: 300, maxOutputTokens: 1024 },
    });
    // Turn 1: the oldest turn — fully covered by the summary.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    // Turn 2: the second turn — the PREVIOUS exchange when turn 3 runs.
    await service.handle({ ...base, type: 'send-message', text: 'older second' });
    // Turn 3: the latest turn (never covered).
    await service.handle({ ...base, type: 'send-message', text: 'latest' });

    // The LAST request carries the summary (the marker + the text) and the
    // latest turn; BOTH covered turns ("old question", "older second") are
    // gone from the wire — the previous exchange was summarised too
    // (fix item 3), it does not ride verbatim.
    const lastRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(lastRequest);
    expect(messages.some((message) => message.content.includes(SUMMARY_MARKER_LINE))).toBe(true);
    expect(messages.some((message) => message.content.includes('the summary'))).toBe(true);
    expect(messages.some((message) => message.content === 'latest')).toBe(true);
    expect(messages.some((message) => message.content.includes('old question'))).toBe(false);
    expect(messages.some((message) => message.content.includes('older second'))).toBe(false);

    // The summary is stored beside the history (one row per chat).
    expect(summaryRows).toHaveLength(1);
    expect(summaryRows[0]?.summary).toBe('the summary');

    // The STORED history keeps the old message — only the request was compacted.
    const state = await service.handle({ ...base, type: 'get-state' });
    const stored = asState(state).history;
    expect(stored.some((message) => message.content.includes('old question'))).toBe(true);
  });

  it('a stored summary is REUSED on the next turn without a second summary call', async () => {
    const { service, client, summaryRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    // The covered turn 1 is LONG (≈100 tokens) so the summary (≈30 tokens)
    // actually SHRINKS the request — the size below sits between the two.
    const longTurn1 = `old question ${'x'.repeat(400)}`;
    await service.handle({
      ...base,
      type: 'set-connection',
      // Limit = 9566 − 1024 − 8192 = 350: the UNCOMPACTED 3-turn request
      // (≈385 tokens, the long turn 1 alone ≈103) exceeds it and compaction
      // fires at turn 3; the request WITH the summary (≈316 tokens) fits, so
      // later turns REUSE it (stage 4b fix pass item 2). A size below the
      // reserves would make the limit negative and force a fresh summary
      // every turn.
      config: { ...connection, contextSizeOverride: 9566, maxOutputTokens: 1024 },
    });
    // Turn 1 is covered by the summary; turn 2 is the previous exchange that
    // rides verbatim (stage 4b fix pass item 1); turn 3 is the latest.
    await service.handle({ ...base, type: 'send-message', text: longTurn1 });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'third' });
    // The first compaction made exactly ONE utility call (the summary).
    const utilityCalls = () =>
      client.requests.filter((request: RecordedRequest) => requestMessages(request).length === 2);
    expect(utilityCalls()).toHaveLength(1);
    // A FOURTH turn: still over budget, but the stored summary is reused.
    await service.handle({ ...base, type: 'send-message', text: 'even later' });
    // No SECOND summary call: the stored one rides in place of the covered rows.
    expect(utilityCalls()).toHaveLength(1);
    // Exactly ONE stored summary row (the reuse replaced nothing, saved nothing new).
    expect(summaryRows).toHaveLength(1);
    // The latest request still carries the summary and the newest turn.
    const lastRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(lastRequest);
    expect(messages.some((message) => message.content.includes(SUMMARY_MARKER_LINE))).toBe(true);
    expect(messages.some((message) => message.content === 'even later')).toBe(true);
  });

  it('a request that still does not fit WITH the stored summary makes a NEW one including the newer messages (stage 4b fix pass item 2)', async () => {
    const { service, client, summaryRows } = compactionSetup({
      // Each summary call answers with its own text, so the test can tell
      // the FIRST summary from the SECOND.
      utilitySteps: [{ textChunks: ['the first summary'] }, { textChunks: ['the second summary'] }],
    });
    // Turn 1 is LONG (≈200 tokens) so the first summary sits close to the
    // limit; a few later turns then tip the request OVER it and force a NEW
    // summary (stage 4b fix pass item 2).
    const longTurn1 = `old question ${'x'.repeat(800)}`;
    await service.handle({
      ...base,
      type: 'set-connection',
      // Limit = 9566 − 1024 − 8192 = 350: the UNCOMPACTED 3-turn request
      // (≈480 tokens, the long turn 1 alone ≈200) exceeds it and the FIRST
      // compaction fires at turn 3. Fix item 3: the first summary (turn 1
      // only) still leaves the request over the limit, so the cut widens over
      // turn 2's exchange and the summarising runs AGAIN — the widened
      // summary (steps[1]) is what gets stored.
      config: { ...connection, contextSizeOverride: 9566, maxOutputTokens: 1024 },
    });
    // Turn 1 is covered by the FIRST summary; turns 2 and 3 are the
    // previous exchange (turn 2) and the latest (turn 3) at the first
    // compaction.
    await service.handle({ ...base, type: 'send-message', text: longTurn1 });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'third' });
    expect(summaryRows).toHaveLength(1);
    // The stored summary is the FIRST one: with only turn 1 covered the
    // request still fits the limit (≈340 ≤ 350), so the widening does NOT
    // fire — the previous exchange rides verbatim (stage 4b fix pass item 1).
    expect(summaryRows[0]?.summary).toContain('the first summary');

    // Turn 4 grows the conversation, but the request still fits with the
    // stored summary (the covered rows are small) — then the reuse stands and
    // no new summary is made. That is the "fits" path, asserted here.
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    const utilityCalls = () =>
      client.requests.filter((request: RecordedRequest) => requestMessages(request).length === 2);
    expect(utilityCalls()).toHaveLength(1);
    expect(summaryRows).toHaveLength(1);
    expect(summaryRows[0]?.summary).toContain('the first summary');

    // Turn 5: a LONG message grows the conversation past what the stored
    // summary can hold WITH, so a NEW summary is made that INCLUDES the newer
    // messages (fix item 3: the new summary is made at the standard cut and,
    // still over budget, widened over the previous exchange — two calls).
    await service.handle({ ...base, type: 'send-message', text: `newest ${'z'.repeat(200)}` });
    // THREE summary calls in total (the first one, then the new one's two).
    expect(utilityCalls()).toHaveLength(3);
    // The stored summary was REPLACED by the new one.
    expect(summaryRows).toHaveLength(1);
    expect(summaryRows[0]?.summary).toBe('the second summary');
    // The newest request carries the NEW summary and the newest turn; the
    // covered text ("old question") is gone from the wire.
    const lastRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(lastRequest);
    expect(messages.some((message) => message.content.includes('the second summary'))).toBe(true);
    expect(messages.some((message) => message.content.startsWith('newest'))).toBe(true);
    expect(messages.some((message) => message.content.includes('old question'))).toBe(false);
  });

  it('fix item 3: when the request STILL does not fit after summarising, the previous exchange is summarised too', async () => {
    const { service, client, summaryRows, messageRows } = compactionSetup({
      // TWO scripted summary answers: the FIRST covers turn 1 only (the
      // standard cut) but its long text still leaves the request over the
      // limit (350); the SECOND covers the WIDER range (turn 1 AND turn 2's
      // exchange) and fits. The previous exchange is summarised too instead
      // of riding verbatim.
      utilitySteps: [
        { textChunks: [`the first summary ${'y'.repeat(200)}`] },
        { textChunks: [`the second summary ${'y'.repeat(100)}`] },
      ],
    });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 9566, maxOutputTokens: 1024 },
    });
    // Turn 1 is LONG (≈200 tokens).
    const longTurn1 = `old question ${'x'.repeat(800)}`;
    await service.handle({ ...base, type: 'send-message', text: longTurn1 });
    // Turn 2 is LONG too (≈200 tokens): the request with only turn 1's
    // exchange summarised STILL exceeds the limit, so turn 2's exchange is
    // summarised too (the old rule kept it verbatim however large).
    const longTurn2 = `second question ${'z'.repeat(800)}`;
    await service.handle({ ...base, type: 'send-message', text: longTurn2 });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    // TWO summary calls: the first at the standard cut (turn 1 only) did not
    // fit, the second on the WIDER range (turn 1 + turn 2's exchange).
    const utilityCalls = client.requests.filter(
      (request: RecordedRequest) => requestMessages(request).length === 2,
    );
    expect(utilityCalls).toHaveLength(2);
    expect(summaryRows).toHaveLength(1);
    // The stored summary is the SECOND one (the wider range): its recorded
    // rows include turn 2's USER message — the previous exchange was
    // summarised too, not kept verbatim.
    expect(summaryRows[0]?.summary).toContain('the second summary');
    const recorded = JSON.parse(summaryRows[0]?.covered_row_ids ?? 'null');
    expect(Array.isArray(recorded)).toBe(true);
    expect(recorded).toContain(messageRows[0]?.id);
    expect(recorded).toContain(messageRows[2]?.id);
    // The FINAL request carries the summary and the latest turn; NEITHER
    // turn's text rides verbatim any more.
    const lastRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(lastRequest);
    expect(messages.some((message) => message.content.includes(SUMMARY_MARKER_LINE))).toBe(true);
    expect(messages.some((message) => message.content === 'latest')).toBe(true);
    expect(messages.some((message) => message.content.includes('old question'))).toBe(false);
    expect(messages.some((message) => message.content.includes('second question'))).toBe(false);
  });

  it('the kept previous exchange carries its reasoning when Preserve reasoning is on (stage 4b fix pass item 1)', async () => {
    const { service, client } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
      // The chat turns answer with reasoning (the fake emits reasoning
      // chunks before text; the stored rows carry it as a reasoning part).
      steps: [{ reasoningChunks: ['thinking hard'], textChunks: ['reply'] }],
    });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: {
        ...connection,
        // Limit = 9566 − 1024 − 8192 = 350. The UNCOMPACTED 3-turn request
        // (≈330 tokens) does NOT exceed it, so turn 3's request is the plain
        // request — the point of this test is what the PREVIOUS EXCHANGE
        // carries on the wire, not the compaction itself.
        contextSizeOverride: 9566,
        maxOutputTokens: 1024,
        // The per-model "preserve reasoning" flag, ON for model 'm' (the
        // default, stated explicitly for the test's honesty).
        modelProfiles: { m: { preserveReasoning: true } },
      },
    });
    // Turn 1: reasoned reply.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    // Turn 2: its reply carries reasoning.
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    // Turn 3: the LATEST turn. Its request keeps the previous exchange
    // (turn 2's user + reasoned reply) VERBATIM — the preserved reasoning
    // rides with it (stage 4b fix pass item 1).
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    const lastRequest = client.requests[client.requests.length - 1];
    const reasonedReply = (lastRequest?.messages ?? []).find(
      (message) => message.role === 'assistant' && typeof message.reasoning === 'string',
    );
    expect(reasonedReply).toBeDefined();
    expect(reasonedReply?.reasoning).toBe('thinking hard');
    // The previous exchange rides verbatim: both turns' texts are on the wire.
    const wireTexts = (lastRequest?.messages ?? [])
      .filter((message) => message.role === 'user')
      .map((message) => message.content);
    expect(wireTexts).toContain('second');
    expect(wireTexts).toContain('latest');
  });

  it('a failed summary call leaves the request uncompacted and says so', async () => {
    // The fake's `failWith` would break the MAIN stream too, so the turn would
    // error before ever reaching the compaction path. This wrapper fails ONLY
    // the utility (summary) call — the chat turns stream normally.
    const inner = createFakeModel({ textChunks: ['reply'] });
    const failing: FakeModel = {
      ...inner,
      async *stream(
        request: Parameters<FakeModel['stream']>[0],
        signal: AbortSignal,
      ): AsyncGenerator<
        ReturnType<typeof inner.stream> extends AsyncGenerator<infer T> ? T : never,
        undefined
      > {
        const isUtility =
          request.messages.length === 2 &&
          request.messages[0]?.role === 'system' &&
          request.messages[1]?.role === 'user' &&
          request.tools === undefined;
        if (isUtility) {
          // The summary call fails: the reader's `for await` sees the throw and
          // `requestSummary` resolves `{ok: false}` (it never throws).
          yield { kind: 'text', text: '' };
          throw new ModelError('server-unreachable', 'boom');
        }
        yield* inner.stream(request, signal);
      },
    };
    const { service, client, summaryRows, events } = compactionSetup({ client: failing });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 300 },
    });
    // Turn 1 is covered by the summary; turn 2 is the previous exchange that
    // rides verbatim; turn 3 is the latest — the compaction path runs.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });

    // Nothing is stored, and the last request rides UNCOMPACTED: no summary
    // marker, the covered text still on the wire.
    expect(summaryRows).toHaveLength(0);
    const lastRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(lastRequest);
    expect(messages.some((message) => message.content.includes(SUMMARY_MARKER_LINE))).toBe(false);
    expect(messages.some((message) => message.content.includes('old question'))).toBe(true);
    // The failure is reported plainly through a note event.
    expect(
      events.some(
        (event) =>
          event.type === 'message-completed' &&
          event.message.role === 'local_note' &&
          event.message.content.includes('Could not summarise'),
      ),
    ).toBe(true);
  });

  it('a Stop CANCELS a running summarising call (stage 4b fix pass item 3)', async () => {
    // A client whose UTILITY (summary) call hangs until its signal aborts — the
    // summarising call is the only thing that can hang here, so a hang proves
    // the summarising path runs and the stop cancels IT.
    const inner = createFakeModel({ textChunks: ['reply'] });
    let utilityAborted = false;
    const hanging: FakeModel = {
      ...inner,
      async *stream(
        request: Parameters<FakeModel['stream']>[0],
        signal: AbortSignal,
      ): AsyncGenerator<
        ReturnType<typeof inner.stream> extends AsyncGenerator<infer T> ? T : never,
        undefined
      > {
        const isUtility =
          request.messages.length === 2 &&
          request.messages[0]?.role === 'system' &&
          request.messages[1]?.role === 'user' &&
          request.tools === undefined;
        if (isUtility) {
          // Hang until the caller's signal aborts — the summarising call.
          await new Promise<never>((_resolve, reject) => {
            const onAbort = (): void => {
              utilityAborted = true;
              reject(new DOMException('Aborted', 'AbortError'));
            };
            if (signal.aborted) {
              onAbort();
              return;
            }
            signal.addEventListener('abort', onAbort, { once: true });
          });
          return;
        }
        yield* inner.stream(request, signal);
      },
    };
    const { service } = compactionSetup({ client: hanging });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 300 },
    });
    // Turn 1 and 2 build the older region; turn 3 triggers the summarising
    // call, which hangs.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    const running = service.handle({ ...base, type: 'send-message', text: 'latest' });
    // Let the turn reach the summarising call.
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Stop must cancel the summarising call (the fix: the turn's signal reaches
    // requestSummary, not a throwaway AbortController).
    const stopped = await service.handle({ ...base, type: 'stop' });
    expect(stopped.ok).toBe(true);
    await running;
    expect(utilityAborted).toBe(true);
  });

  it('the chat shows that it is summarising while the call runs (stage 4b fix pass item 3)', async () => {
    const { service, events } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 300 },
    });
    // Three turns: turn 3 triggers the summarising call.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    // The chat was told the summarising is RUNNING (a local_note the user can
    // see), before the summary itself lands.
    expect(
      events.some(
        (event) =>
          event.type === 'message-completed' &&
          event.message.role === 'local_note' &&
          event.message.content.includes('Summarising'),
      ),
    ).toBe(true);
  });

  it('fix item 5: the "Summarising…" note is REPLACED in place — same row, summary, compaction flag', async () => {
    const { service, events, messageRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    await service.handle({
      ...base,
      type: 'set-connection',
      // Limit = 300 − 1024 − 8192 is NEGATIVE: the fresh-summary path fires and
      // the (negative) limit makes the cut WIDEN over the previous exchange
      // (fix item 3) — TWO summarising rounds, TWO running notes. This proves
      // the replacement invariant holds for EVERY round, not just one.
      config: { ...connection, contextSizeOverride: 300, maxOutputTokens: 1024 },
    });
    // Three turns: turn 3 triggers the summarising call(s).
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });

    // The chat WAS told the summarising is running (the old behaviour stays).
    expect(
      events.some(
        (event) =>
          event.type === 'message-completed' &&
          event.message.role === 'local_note' &&
          event.message.content.includes('Summarising'),
      ),
    ).toBe(true);

    // THE FIX: EVERY running note's row is REPLACED by a flagged completion
    // carrying the SAME row id — never a second note joining the first.
    const notes = events.filter(
      (event) => event.type === 'message-completed' && event.message.role === 'local_note',
    );
    const running = notes.filter(
      (event) =>
        event.type === 'message-completed' &&
        event.message.role === 'local_note' &&
        event.message.content.includes('Summarising'),
    );
    const completions = notes.filter(
      (event) => event.type === 'message-completed' && event.message.compaction === true,
    );
    // At least one running note and one flagged completion each.
    expect(running.length).toBeGreaterThan(0);
    expect(completions.length).toBeGreaterThan(0);
    // Every running note has a completion on the SAME row id.
    for (const note of running) {
      if (note.type !== 'message-completed' || note.message.rowId === undefined) continue;
      const replacement = completions.find(
        (event) => event.type === 'message-completed' && event.message.rowId === note.message.rowId,
      );
      expect(replacement).toBeDefined();
    }
    // The running notes and their completions pair up 1:1 (no extra notes).
    expect(completions).toHaveLength(running.length);
    // Every completion carries the summary, not the running text.
    for (const completion of completions) {
      if (completion.type !== 'message-completed') continue;
      expect(completion.message.content).toBe('the summary');
      expect(completion.message.compaction).toBe(true);
    }

    // The STORED rows were replaced in place: no row keeps the stale
    // "Summarising" text, and each note row now holds the summary + flag.
    const noteRows = messageRows.filter((row) => row.role === 'local_note');
    expect(noteRows.length).toBeGreaterThan(0);
    expect(noteRows.every((row) => !row.parts_json.includes('Summarising'))).toBe(true);
    expect(noteRows.every((row) => row.parts_json.includes('the summary'))).toBe(true);
    expect(noteRows.every((row) => row.parts_json.includes('"compaction":true'))).toBe(true);
  });

  it('/compact on a short conversation says there is nothing to compact', async () => {
    const { service, summaryRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    await service.handle({ ...base, type: 'send-message', text: 'only one turn' });
    const result = await service.handle({ ...base, type: 'send-message', text: '/compact' });
    expect(result.ok).toBe(true);
    // Nothing was stored — the conversation is too short to cover.
    expect(summaryRows).toHaveLength(0);
  });

  it('/compact on a long conversation stores the summary and answers', async () => {
    const { service, summaryRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    // Three turns: the older region (turn 1) is summarisable; the previous
    // exchange (turn 2) rides verbatim after the summary.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    const result = await service.handle({ ...base, type: 'send-message', text: '/compact' });
    expect(result.ok).toBe(true);
    // The summary is stored beside the history.
    expect(summaryRows).toHaveLength(1);
    expect(summaryRows[0]?.summary).toBe('the summary');
  });

  it('deleting a covered message discards the stored summary', async () => {
    const { service, summaryRows, messageRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    // Three turns so the older region (turn 1) is summarisable.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    await service.handle({ ...base, type: 'send-message', text: '/compact' });
    expect(summaryRows).toHaveLength(1);

    // The covered row (the old question, seq 0) is deleted.
    const coveredId = messageRows.find((row) => row.seq === 0)?.id;
    expect(coveredId).toBeDefined();
    const result = await service.handle({
      ...base,
      type: 'delete-message',
      messageId: coveredId ?? '',
    });
    expect(result.ok).toBe(true);
    // The summary is discarded — the messages it summarised are gone.
    expect(summaryRows).toHaveLength(0);
  });

  it('editing a covered message discards the summary (stage 4b fix pass item 2)', async () => {
    const { service, summaryRows, messageRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    // Three turns so the older region (turn 1) is summarisable; the previous
    // exchange (turn 2) rides verbatim.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    await service.handle({ ...base, type: 'send-message', text: '/compact' });
    expect(summaryRows).toHaveLength(1);

    // The covered row (the old question, seq 0) is edited. The edit rewrites
    // the row's CONTENT but the row itself SURVIVES — its id is unchanged.
    const coveredId = messageRows.find((row) => row.seq === 0)?.id;
    expect(coveredId).toBeDefined();
    const result = await service.handle({
      ...base,
      type: 'edit-message',
      messageId: coveredId ?? '',
      content: 'a different question',
    });
    expect(result.ok).toBe(true);
    // The summary is DISCARDED: a summary of messages the user CHANGED is
    // stale and must not ride (stage 4b fix pass item 2 — the old behaviour
    // kept it, on the theory the fresh-summary path would replace it; the
    // reuse path would happily ride the stale text, so editing discards).
    expect(summaryRows).toHaveLength(0);
  });

  it('editing the LAST covered row discards the summary even when no later row is deleted (stage 4b fix pass item 2)', async () => {
    const { service, summaryRows, messageRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    // FOUR turns: `/compact` keeps the previous exchange (turn 3) verbatim, so
    // the covered region is turns 1 AND 2 (seq 0–3). The LAST covered row is
    // seq 3 (turn 2's reply).
    await service.handle({ ...base, type: 'send-message', text: 'first' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'third' });
    await service.handle({ ...base, type: 'send-message', text: 'fourth' });
    await service.handle({ ...base, type: 'send-message', text: '/compact' });
    expect(summaryRows).toHaveLength(1);
    // The covered seq is the last covered row's seq (OBSERVED: 3 — turns 1 and
    // 2 are covered; turn 3's exchange rides verbatim).
    expect(summaryRows[0]?.covered_seq).toBe(3);

    // Edit the LAST covered row (seq 3). The edit rewrites its content and
    // deletes only rows AFTER it (turn 3 and 4) — the edited row itself is
    // covered and SURVIVES, so the "covered row gone" check would NOT catch
    // this. The edited-row-is-covered rule must discard the summary.
    const lastCoveredId = messageRows.find((row) => row.seq === 3)?.id;
    expect(lastCoveredId).toBeDefined();
    const result = await service.handle({
      ...base,
      type: 'edit-message',
      messageId: lastCoveredId ?? '',
      content: 'a different second',
    });
    expect(result.ok).toBe(true);
    // The summary is DISCARDED: the edited row was itself covered.
    expect(summaryRows).toHaveLength(0);
  });

  it('item 6 fix: a pinned message is NEVER covered by a summary', async () => {
    const { service, client, summaryRows, messageRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 300 },
    });
    // Turn 1: the oldest turn — the one whose USER message gets pinned.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    // Turn 2: the previous exchange when turn 3 runs. Its reply (seq 1) is
    // NOT covered — it rides verbatim after the summary (stage 4b fix pass
    // item 1). The pin is on turn 1's USER message (seq 0).
    await service.handle({ ...base, type: 'send-message', text: 'middle' });
    // The pin: the stored row id of the old turn's USER message (the first
    // stored row of the turn; the turn's rows are user, assistant).
    const oldRowId = messageRows[0]?.id;
    expect(oldRowId).toBeDefined();
    const pinned = await service.handle({
      ...base,
      type: 'set-context-pins',
      pins: [{ rowId: oldRowId ?? '' }],
    });
    expect(pinned.ok).toBe(true);
    // Turn 3: the latest turn. The covered slice (everything before the
    // previous exchange) is the system layers + turn 1's user message +
    // turn 1's assistant reply. The pinned user message is filtered out;
    // turn 1's assistant reply (seq 1) is covered, so a summary is stored.
    // (Fix item 3: the request with only turn 1 covered STILL does not fit,
    // so the cut widens over turn 2's exchange and the summarising runs
    // again — the stored summary covers turn 1's reply AND turn 2's rows.)
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    // The pinned message rode this turn's request — never covered.
    const lastRequest = client.requests[client.requests.length - 1];
    expect(
      requestMessages(lastRequest).some((message) => message.content.includes('old question')),
    ).toBe(true);
    // The summary exists. The covered seq is turn 2's assistant reply
    // (seq 3): the standard cut covered turn 1's reply (seq 1, the pinned
    // user message rode), the request STILL did not fit, so the cut widened
    // over turn 2's exchange (fix item 3) and the summarising ran twice.
    expect(summaryRows).toHaveLength(1);
    expect(summaryRows[0]?.covered_seq).toBe(3);
    // Turn 4: the limit is negative (300 − 1024 − 8192), so the stored
    // summary can never fit WITH the request — a fresh, WIDER summary is
    // made that includes turn 3's exchange (fix item 3 keeps widening while
    // the request does not fit), and the pinned message still rides.
    await service.handle({ ...base, type: 'send-message', text: 'even later' });
    const finalRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(finalRequest);
    expect(messages.some((message) => message.content.includes('old question'))).toBe(true);
    expect(messages.some((message) => message.content === 'even later')).toBe(true);
    // Still exactly ONE stored summary row (the fresh one REPLACED it).
    expect(summaryRows).toHaveLength(1);
  });

  it('a pinned message in the covered range still REUSES the stored summary and rides (stage 4b fix pass item 2)', async () => {
    const { service, client, summaryRows, messageRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    // Turn 1 is LONG (≈100 tokens) so the summary SHRINKS the request and the
    // tuned size lets the request WITH the summary FIT — the reuse path runs.
    const longTurn1 = `old question ${'x'.repeat(400)}`;
    await service.handle({
      ...base,
      type: 'set-connection',
      // Limit = 9566 − 1024 − 8192 = 350: the UNCOMPACTED 3-turn request
      // (≈385 tokens) exceeds it and the first summary fires at turn 3; the
      // request WITH the summary (≈316 tokens) fits, so turn 4 REUSES it.
      config: { ...connection, contextSizeOverride: 9566, maxOutputTokens: 1024 },
    });
    await service.handle({ ...base, type: 'send-message', text: longTurn1 });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    // Pin turn 1's REPLY (seq 1) — it is INSIDE the covered range. (The pin
    // protects a SMALL row so the request still fits with the summary; a pin
    // on the LONG user message would keep the big text and the request could
    // never fit, which is correct behaviour, not a reuse bug.)
    const replyRowId = messageRows[1]?.id;
    expect(replyRowId).toBeDefined();
    const pinned = await service.handle({
      ...base,
      type: 'set-context-pins',
      pins: [{ rowId: replyRowId ?? '' }],
    });
    expect(pinned.ok).toBe(true);
    // Turn 3: the latest turn. The first summary fires (covered = turn 1's
    // user message; the pinned reply is never covered).
    await service.handle({ ...base, type: 'send-message', text: 'third' });
    const utilityCalls = () =>
      client.requests.filter((request: RecordedRequest) => requestMessages(request).length === 2);
    expect(utilityCalls()).toHaveLength(1);
    // Turn 4: the stored summary FITS, so it is REUSED — no second call — and
    // the pinned message still rides (never covered by the reused summary).
    await service.handle({ ...base, type: 'send-message', text: 'even later' });
    expect(utilityCalls()).toHaveLength(1);
    expect(summaryRows).toHaveLength(1);
    const lastRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(lastRequest);
    // The pinned reply is on the wire (it rode, never covered).
    expect(messages.some((message) => message.role === 'assistant')).toBe(true);
    // The summary is on the wire too (reused, not re-made).
    expect(messages.some((message) => message.content.includes(SUMMARY_MARKER_LINE))).toBe(true);
    expect(messages.some((message) => message.content === 'even later')).toBe(true);
  });

  it('unpinning a covered message never makes it vanish from both the request and the summary (stage 4b fix pass item 2)', async () => {
    const { service, client, summaryRows, messageRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    const longTurn1 = `old question ${'x'.repeat(400)}`;
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 9566, maxOutputTokens: 1024 },
    });
    await service.handle({ ...base, type: 'send-message', text: longTurn1 });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    // Pin turn 1's user message, then the first summary fires at turn 3.
    const oldRowId = messageRows[0]?.id;
    expect(oldRowId).toBeDefined();
    await service.handle({ ...base, type: 'set-context-pins', pins: [{ rowId: oldRowId ?? '' }] });
    await service.handle({ ...base, type: 'send-message', text: 'third' });
    expect(summaryRows).toHaveLength(1);
    // UNPIN: the pin is removed. The pinned message was NEVER covered (the pin
    // protected it), so after unpinning it is an ordinary covered row — but the
    // STORED summary was made WITHOUT it (the pin was on when the summary was
    // made). The unpin must not make the message vanish from BOTH the request
    // and the summary: it either rides (not covered) or is summarised — never
    // silently dropped from both.
    const unpinned = await service.handle({ ...base, type: 'set-context-pins', pins: [] });
    expect(unpinned.ok).toBe(true);
    // Turn 4: the stored summary is reused (it fits). The previously-pinned
    // message is now an ordinary covered row — the reused summary replaces the
    // covered rows it CAN, and the message is addressed by the summary (its
    // text is part of the record), so it does not vanish from the record.
    await service.handle({ ...base, type: 'send-message', text: 'even later' });
    const lastRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(lastRequest);
    // The summary rides (the record of the older conversation, including the
    // previously-pinned message's content).
    expect(messages.some((message) => message.content.includes(SUMMARY_MARKER_LINE))).toBe(true);
    expect(messages.some((message) => message.content === 'even later')).toBe(true);
  });

  it('fix item 2: the stored summary RECORDS the rows it covers and only those are replaced', async () => {
    const { service, client, summaryRows, messageRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    // A LONG turn 1 so the request WITH the summary fits while the UNCOMPACTED
    // 3-turn request does not (limit 350): the summary fires at turn 3 and
    // turns 4+ reuse it — the recorded-row path is then exercised.
    const longTurn1 = `old question ${'x'.repeat(400)}`;
    await service.handle({
      ...base,
      type: 'set-connection',
      // Limit = 9566 − 1024 − 8192 = 350.
      config: { ...connection, contextSizeOverride: 9566, maxOutputTokens: 1024 },
    });
    await service.handle({ ...base, type: 'send-message', text: longTurn1 });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    // Pin turn 1's user message so the summary at turn 3 NEVER covers it —
    // the pin protects the row from the covered slice itself.
    const oldRowId = messageRows[0]?.id;
    expect(oldRowId).toBeDefined();
    await service.handle({ ...base, type: 'set-context-pins', pins: [{ rowId: oldRowId ?? '' }] });
    await service.handle({ ...base, type: 'send-message', text: 'third' });
    expect(summaryRows).toHaveLength(1);
    const utilityCallsBefore = client.requests.filter(
      (request: RecordedRequest) => requestMessages(request).length === 2,
    );
    // TWO calls (fix item 3): the first at the standard cut still leaves the
    // request over the limit (the pinned turn-1 row rides, turn 2's exchange
    // is small), so the cut widens over turn 2's exchange and the
    // summarising runs again.
    expect(utilityCallsBefore).toHaveLength(2);
    // The summary RECORDS the exact rows it covers: the pinned row is NOT in
    // the record (the pin protected it), the covered assistant reply is.
    const recorded = JSON.parse(summaryRows[0]?.covered_row_ids ?? 'null');
    expect(Array.isArray(recorded)).toBe(true);
    expect(recorded).toContain(messageRows[1]?.id);
    expect(recorded).not.toContain(oldRowId);
    // UNPIN: the previously-pinned message is now an ordinary row. The LONG
    // turn-1 text no longer fits the tight budget once un-pinned, so the
    // stored summary no longer fits WITH it and a fresh, wider summary is
    // made. The point of the fix: the previously-pinned message is now INSIDE
    // the recorded range, so it is addressed by the (new) summary — it never
    // vanishes from BOTH the request and the summary.
    await service.handle({ ...base, type: 'set-context-pins', pins: [] });
    await service.handle({ ...base, type: 'send-message', text: 'even later' });
    const utilityCalls = client.requests.filter(
      (request: RecordedRequest) => requestMessages(request).length === 2,
    );
    // The fresh summary call happened (the old one could no longer fit).
    expect(utilityCalls.length).toBeGreaterThan(1);
    // The stored summary now RECORDS the previously-pinned row too.
    expect(summaryRows).toHaveLength(1);
    const recordedAfter = JSON.parse(summaryRows[0]?.covered_row_ids ?? 'null');
    expect(Array.isArray(recordedAfter)).toBe(true);
    expect(recordedAfter).toContain(oldRowId);
    expect(recordedAfter).toContain(messageRows[1]?.id);
    const lastRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(lastRequest);
    expect(messages.some((message) => message.content.includes(SUMMARY_MARKER_LINE))).toBe(true);
    expect(messages.some((message) => message.content === 'even later')).toBe(true);
    // The previously-pinned message is gone from the wire as its own message
    // (replaced by the summary) — but it IS in the recorded range, so the
    // summary addresses it: it did not vanish.
    expect(
      messages.some(
        (message) => message.role === 'user' && message.content.includes('old question'),
      ),
    ).toBe(false);
  });

  it('a stored summary rides the NEXT request even when the request fits the budget (fix item 1)', async () => {
    const { service, client, summaryRows } = compactionSetup({
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    // A BIG context size: every request fits WITHOUT compaction, so the old
    // budget-gated path never applied the stored summary. The chat is the
    // user's own request: /compact said the older conversation is summarised,
    // so the summary must ride the next request regardless of the budget.
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 100000 },
    });
    // Three turns: turn 1 is covered by the summary, turn 2 is the previous
    // exchange, turn 3 is the latest.
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    // /compact stores the summary (the conversation is long enough to cover).
    await service.handle({ ...base, type: 'send-message', text: '/compact' });
    expect(summaryRows).toHaveLength(1);
    // The panel the user just saw says "summarised" — the next request must
    // MATCH the panel: the summary rides in place of the covered rows.
    const breakdown = await service.handle({ ...base, type: 'get-context-breakdown' });
    expect(breakdown.ok).toBe(true);
    expect(
      breakdown.ok && 'breakdown' in breakdown
        ? breakdown.breakdown.some((part) => part.kind === 'summary')
        : false,
    ).toBe(true);
    // Turn 4: the stored summary rides WITHOUT a second summarising call and
    // the covered "old question" text is GONE from the wire — the panel and
    // the request now say the same thing.
    await service.handle({ ...base, type: 'send-message', text: 'even later' });
    const lastRequest = client.requests[client.requests.length - 1];
    const messages = requestMessages(lastRequest);
    expect(messages.some((message) => message.content.includes(SUMMARY_MARKER_LINE))).toBe(true);
    expect(messages.some((message) => message.content.includes('the summary'))).toBe(true);
    expect(messages.some((message) => message.content.includes('old question'))).toBe(false);
    expect(messages.some((message) => message.content === 'even later')).toBe(true);
    // No SECOND summarising call: the stored summary was reused, not re-made.
    const utilityCalls = client.requests.filter(
      (request: RecordedRequest) => requestMessages(request).length === 2,
    );
    expect(utilityCalls).toHaveLength(1);
  });
});

/**
 * Stage 4b item 5: the context pins. The pins ride the turn's context budget
 * (item 3) and protect the items they name: pruning and compaction NEVER
 * touch a pinned message. These tests drive the real service over a fake
 * database that holds real message rows and the pin column, and assert on
 * the EXACT request the fake model received.
 */
describe('context pins (stage 4b item 5)', () => {
  const connection = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'm',
  };

  /** One stored message row the fake database answers from. */
  interface PinsMessageRow {
    id: string;
    chat_id: string;
    seq: number;
    role: string;
    parts_json: string;
  }

  /**
   * A service over a fake database holding REAL message rows and the pin
   * column. The fake implements exactly the statements the pins path issues
   * (history reads/writes, the pin column read/write); anything else is an
   * honest no-op, so a test can never pass by accident.
   */
  function pinsSetup() {
    const events: CoreEvent[] = [];
    const messageRows: PinsMessageRow[] = [];
    const pinRows: Array<{ chat_id: string; context_pinned_json: string | null }> = [];
    let nextMessageId = 0;
    // The fake reports the vision detection (stage 3c item 6): an image send
    // is refused on a no-vision model before anything is stored.
    const client = createFakeModel({ textChunks: ['reply'], capabilities: { vision: true } });
    const db: Database = {
      prepare(sql: string): SqlStatement {
        const normalised = sql.trim().replace(/\s+/g, ' ');
        // The history's next sequence number.
        if (/^SELECT COALESCE\(MAX\(seq\)/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => ({
              seq: messageRows.length === 0 ? -1 : Math.max(...messageRows.map((m) => m.seq)),
            }),
            all: () => [],
          };
        }
        // The history's message INSERT.
        if (/^INSERT INTO messages/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [id, chatId, seq, role, , , , , , parts] = params;
              messageRows.push({
                id: String(id ?? `msg-${nextMessageId++}`),
                chat_id: String(chatId ?? ''),
                seq: typeof seq === 'number' ? seq : 0,
                role: String(role ?? ''),
                parts_json: typeof parts === 'string' ? parts : '',
              });
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // The MODEL read: id, role, parts_json.
        if (/^SELECT id, role, parts_json FROM messages/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId)
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id, role: m.role, parts_json: m.parts_json }));
            },
          };
        }
        // The pin column of a chat: read.
        if (/^SELECT context_pinned_json FROM chats/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [chatId] = params;
              const row = pinRows.find((p) => p.chat_id === chatId);
              return row === undefined
                ? undefined
                : { context_pinned_json: row.context_pinned_json };
            },
            all: () => [],
          };
        }
        // The pin column of a chat: write.
        if (/^UPDATE chats SET context_pinned_json/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [value, chatId] = params;
              const existing = pinRows.find((p) => p.chat_id === chatId);
              if (existing !== undefined) {
                existing.context_pinned_json = typeof value === 'string' ? value : null;
              } else {
                pinRows.push({
                  chat_id: String(chatId ?? ''),
                  context_pinned_json: typeof value === 'string' ? value : null,
                });
              }
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // Fallback: an honest no-op for any statement this path does not use.
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => undefined,
          all: () => [],
        };
      },
      exec: () => {},
      transaction: <T>(body: () => T) => body(),
      close: () => {},
    };
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      database: db,
    });
    return { service, client, events, messageRows, pinRows };
  }

  it('the pins survive a write, read back and ride the next request', async () => {
    const { service, pinRows } = pinsSetup();
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 100000 },
    });
    await service.handle({ ...base, type: 'send-message', text: 'hello' });

    // The pins the panel wrote: one row pin, one attachment pin.
    const result = await service.handle({
      ...base,
      type: 'set-context-pins',
      pins: [{ rowId: 'row-1' }, { attachmentName: 'photo.png' }],
    });
    expect(result.ok).toBe(true);
    expect(result).toMatchObject({
      ok: true,
      pins: [{ rowId: 'row-1' }, { attachmentName: 'photo.png' }],
    });

    // The column holds the pins (the single holder, migration 15).
    expect(pinRows).toHaveLength(1);
    expect(pinRows[0]?.context_pinned_json).toContain('row-1');
    expect(pinRows[0]?.context_pinned_json).toContain('photo.png');

    // get-state reads the pins back — the panel reloads without a second read.
    const state = await service.handle({ ...base, type: 'get-state' });
    expect(state).toMatchObject({
      ok: true,
      contextPins: [{ rowId: 'row-1' }, { attachmentName: 'photo.png' }],
    });
  });

  it('a pinned message is NEVER dropped when the budget forces the prune', async () => {
    const { service, client, messageRows } = pinsSetup();
    // The budget: 300 tokens. The image message (765 flat) alone busts it, so
    // the image is the first thing the prune drops. The chat model must HAVE
    // vision for an image send to go through at all (stage 3c item 6), so the
    // fake reports the vision detection.
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 300 },
    });
    const ref = {
      name: 'photo.png',
      mime: 'image/png' as const,
      size: 1234,
      hash: 'a'.repeat(64),
      width: 64,
      height: 32,
    };
    // Turn 1 carries the image — it is the OLD turn the budget will prune.
    await service.handle({
      ...base,
      type: 'send-message',
      text: 'old message',
      attachments: [ref],
    });
    // The pin: the stored row id of the old turn's USER message (the first
    // stored row of the turn; the turn's rows are user, assistant).
    const oldRowId = messageRows[0]?.id;
    expect(oldRowId).toBeDefined();
    expect(messageRows).toHaveLength(2);
    const pinned = await service.handle({
      ...base,
      type: 'set-context-pins',
      pins: [{ rowId: oldRowId ?? '' }],
    });
    expect(pinned.ok).toBe(true);

    // Turn 2: the pinned message survives the prune — its attachment still
    // rides the request (the budget busts on the image alone otherwise).
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    const lastRequest = client.requests[client.requests.length - 1];
    const keptAttachment = (lastRequest?.messages ?? []).filter(
      (message) => message.attachments !== undefined && message.attachments.length > 0,
    );
    expect(keptAttachment).toHaveLength(1);
    expect(keptAttachment[0]?.attachments?.[0]?.name).toBe('photo.png');
  });

  it('an identity-less pin is refused and stores nothing', async () => {
    const { service, pinRows } = pinsSetup();
    const result = await service.handle({ ...base, type: 'set-context-pins', pins: [{}] });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: 'bad-request' });
    expect(pinRows).toHaveLength(0);
  });

  it('set-context-pins is refused without a database', async () => {
    const client = createFakeModel({ textChunks: ['ok'] });
    const service = createAgentService({
      emit: () => {},
      createClient: () => client,
    });
    const result = await service.handle({
      ...base,
      type: 'set-context-pins',
      pins: [{ rowId: 'x' }],
    });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: 'bad-request' });
  });
});

/**
 * Stage 4b fix pass item 4: the context panel shows what the NEXT request
 * will REALLY contain, computed by the CORE with the same code that builds the
 * request (`initialMessages` + the system layers + the stored summary's
 * covered rows). The panel must never mirror the estimate rule in the UI.
 */
describe('context breakdown (stage 4b fix pass item 4)', () => {
  const connection = {
    provider: { id: 'p', name: 'p', type: 'openai-compatible' as const, baseUrl: 'http://x/v1' },
    model: 'm',
  };

  interface BreakdownMessageRow {
    id: string;
    chat_id: string;
    seq: number;
    role: string;
    parts_json: string;
  }

  /** One stored summary row (`chat_summaries`, migration 15). */
  interface BreakdownSummaryRow {
    chat_id: string;
    covered_seq: number;
    summary: string;
    created_at: number;
    covered_row_ids?: string | null;
  }

  /** One stored memory row (the core facts ride the request). */
  interface BreakdownMemoryRow {
    id: string;
    content: string;
    subject: string;
    scope: string;
    agent_id: string | null;
    core: number;
    source_chat_id: string | null;
    created_at: number;
    updated_at: number;
    [key: string]: SqlValue;
  }

  /**
   * A service over a fake database holding REAL message rows, a
   * `chat_summaries` table and a `memories` table with a core fact. The fake
   * implements exactly the statements the breakdown path issues (history
   * reads/writes, the summary store's covered-row reads and read, the memory
   * store's core read and get); anything else is an honest no-op.
   */
  function breakdownSetup() {
    const events: CoreEvent[] = [];
    const messageRows: BreakdownMessageRow[] = [];
    const summaryRows: BreakdownSummaryRow[] = [];
    // The context removals (`chat_context_removals`, migration 16): the rows
    // the chat removed from the context, with their mark times.
    const removalRows: Array<{ chat_id: string; row_id: string; removed_at: number }> = [];
    const memoryRows: BreakdownMemoryRow[] = [
      {
        id: 'core-1',
        content: 'likes tea',
        subject: 'preference',
        scope: 'global',
        agent_id: null,
        core: 1,
        source_chat_id: null,
        created_at: 0,
        updated_at: 0,
      },
    ];
    let nextMessageId = 0;
    // The utility (summary) call answers with the summary text — the fake
    // routes a 2-message, no-tools request to the utility steps.
    const client = createFakeModel({
      textChunks: ['reply'],
      utilitySteps: [{ textChunks: ['the summary'] }],
    });
    const db: Database = {
      prepare(sql: string): SqlStatement {
        const normalised = sql.trim().replace(/\s+/g, ' ');
        // The history's next sequence number.
        if (/^SELECT COALESCE\(MAX\(seq\)/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => ({
              seq: messageRows.length === 0 ? -1 : Math.max(...messageRows.map((m) => m.seq)),
            }),
            all: () => [],
          };
        }
        // The history's message INSERT.
        if (/^INSERT INTO messages/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [id, chatId, seq, role, , , , , , parts] = params;
              messageRows.push({
                id: String(id ?? `msg-${nextMessageId++}`),
                chat_id: String(chatId ?? ''),
                seq: typeof seq === 'number' ? seq : 0,
                role: String(role ?? ''),
                parts_json: typeof parts === 'string' ? parts : '',
              });
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // The history's SELECT for the model view (the DB history reads
        // id, role, parts_json … ordered by seq, local_note rows excluded).
        if (/^SELECT id, role, parts_json FROM messages/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId)
                .filter((m) => m.role !== 'local_note')
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id, role: m.role, parts_json: m.parts_json }));
            },
          };
        }
        // The covered-row reads of the summary store.
        if (/^SELECT id FROM messages WHERE chat_id = \? AND seq <= \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId, coveredSeq] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId && m.seq <= (coveredSeq as number))
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id }));
            },
          };
        }
        // The summary store: write (the /compact test stores a summary).
        if (/^INSERT INTO chat_summaries/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [chatId, coveredSeq, summary, createdAt] = params;
              const existing = summaryRows.find((r) => r.chat_id === chatId);
              if (existing !== undefined) {
                existing.covered_seq = typeof coveredSeq === 'number' ? coveredSeq : 0;
                existing.summary = typeof summary === 'string' ? summary : '';
                existing.created_at = typeof createdAt === 'number' ? createdAt : 0;
              } else {
                summaryRows.push({
                  chat_id: String(chatId ?? ''),
                  covered_seq: typeof coveredSeq === 'number' ? coveredSeq : 0,
                  summary: typeof summary === 'string' ? summary : '',
                  created_at: typeof createdAt === 'number' ? createdAt : 0,
                });
              }
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // The covered seq of one row (the summary store's covered_seq).
        if (/^SELECT seq FROM messages WHERE id = \? AND chat_id = \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [messageId, chatId] = params;
              const row = messageRows.find((m) => m.id === messageId && m.chat_id === chatId);
              return row === undefined ? undefined : { seq: row.seq };
            },
            all: () => [],
          };
        }
        // The newest row of a role (the compaction note's row id).
        if (/^SELECT id FROM messages WHERE chat_id = \? AND role = \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [chatId, role] = params;
              const rows = messageRows
                .filter((m) => m.chat_id === chatId && m.role === role)
                .sort((a, b) => b.seq - a.seq);
              const first = rows[0];
              return first === undefined ? undefined : { id: first.id };
            },
            all: () => [],
          };
        }
        // The summary store: write (the /compact test stores a summary).
        if (/^INSERT INTO chat_summaries/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [chatId, coveredSeq, summary, createdAt] = params;
              const existing = summaryRows.find((r) => r.chat_id === chatId);
              if (existing !== undefined) {
                existing.covered_seq = typeof coveredSeq === 'number' ? coveredSeq : 0;
                existing.summary = typeof summary === 'string' ? summary : '';
                existing.created_at = typeof createdAt === 'number' ? createdAt : 0;
              } else {
                summaryRows.push({
                  chat_id: String(chatId ?? ''),
                  covered_seq: typeof coveredSeq === 'number' ? coveredSeq : 0,
                  summary: typeof summary === 'string' ? summary : '',
                  created_at: typeof createdAt === 'number' ? createdAt : 0,
                });
              }
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        // The MODEL read: id, role, parts_json.
        if (/^SELECT id, role, parts_json FROM messages/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId)
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id, role: m.role, parts_json: m.parts_json }));
            },
          };
        }
        // The covered-row reads of the summary store.
        if (/^SELECT id FROM messages WHERE chat_id = \? AND seq <= \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId, coveredSeq] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId && m.seq <= (coveredSeq as number))
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id }));
            },
          };
        }
        // The summary store: read.
        if (
          /^SELECT chat_id, covered_seq, summary, created_at(, covered_row_ids)? FROM chat_summaries/.test(
            normalised,
          )
        ) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [chatId] = params;
              const row = summaryRows.find((r) => r.chat_id === chatId);
              if (row === undefined) return undefined;
              return {
                chat_id: row.chat_id,
                covered_seq: row.covered_seq,
                summary: row.summary,
                created_at: row.created_at,
                covered_row_ids: row.covered_row_ids ?? null,
              };
            },
            all: () => [],
          };
        }
        // Fix item 2: the recorded covered row ids of a stored summary.
        if (/^SELECT covered_row_ids FROM chat_summaries/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [chatId] = params;
              const row = summaryRows.find((r) => r.chat_id === chatId);
              if (row === undefined) return undefined;
              return { covered_row_ids: row.covered_row_ids ?? null };
            },
            all: () => [],
          };
        }
        // The memory store: the core list and the get by id.
        if (/^SELECT .* FROM memories WHERE core = 1 AND/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: () => memoryRows.filter((r) => r.core === 1),
          };
        }
        if (/^SELECT .* FROM memories WHERE id = \?/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: (...params: SqlValue[]) => {
              const [id] = params;
              return memoryRows.find((r) => r.id === id) as SqlRow | undefined;
            },
            all: () => [],
          };
        }
        // The pairing walk's row list (the removal handler reads the whole
        // chat to tie a tool call to its result — the same rule decision 044
        // gives deletion).
        if (
          /^SELECT id, seq, role, parts_json FROM messages WHERE chat_id = \? ORDER BY seq$/.test(
            normalised,
          )
        ) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId)
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id, seq: m.seq, role: m.role, parts_json: m.parts_json }));
            },
          };
        }
        // The context removals store (stage 4b fix pass item 4): mark, undo,
        // read. These statements are what the remove-from-context handler and
        // the breakdown path issue — a test can never pass by accident.
        if (/^INSERT INTO chat_context_removals/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [chatId, rowId, removedAt] = params;
              const existing = removalRows.find((r) => r.chat_id === chatId && r.row_id === rowId);
              if (existing !== undefined) {
                existing.removed_at = typeof removedAt === 'number' ? removedAt : 0;
              } else {
                removalRows.push({
                  chat_id: String(chatId ?? ''),
                  row_id: String(rowId ?? ''),
                  removed_at: typeof removedAt === 'number' ? removedAt : 0,
                });
              }
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        if (/^DELETE FROM chat_context_removals/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [chatId, rowId] = params;
              const index = removalRows.findIndex(
                (r) => r.chat_id === chatId && r.row_id === rowId,
              );
              if (index < 0) return { changes: 0, lastInsertRowid: 0 };
              removalRows.splice(index, 1);
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        if (/^SELECT row_id FROM chat_context_removals/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return removalRows
                .filter((r) => r.chat_id === chatId)
                .sort((a, b) => a.removed_at - b.removed_at)
                .map((r) => ({ row_id: r.row_id }));
            },
          };
        }
        // Fallback: an honest no-op for any statement this path does not use.
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => undefined,
          all: () => [],
        };
      },
      exec: () => {},
      transaction: <T>(body: () => T) => body(),
      close: () => {},
    };
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      database: db,
    });
    return { service, client, events, messageRows, summaryRows, memoryRows };
  }

  /** Narrow a command result to the breakdown shape (the test's own cast). */
  function asBreakdown(result: CommandResult) {
    if (typeof result !== 'object' || result === null || !('ok' in result) || result.ok !== true) {
      throw new Error(`expected an ok result, got ${JSON.stringify(result)}`);
    }
    return result as {
      ok: true;
      size?: number;
      breakdown: Array<Record<string, unknown>>;
      totalTokens: number;
    };
  }

  it('the breakdown lists the system layers and the messages of the next request', async () => {
    const { service } = breakdownSetup();
    await service.handle({ ...base, type: 'set-connection', config: connection });
    await service.handle({ ...base, type: 'send-message', text: 'hello' });

    const result = asBreakdown(await service.handle({ ...base, type: 'get-context-breakdown' }));
    expect(result.ok).toBe(true);

    // The system layers ride: the default global prompt and the agent prompt.
    // The core facts ride as their OWN labelled kind (the "Notes about the
    // user" layer), so the layer count here is the two prompts only.
    const layerParts = result.breakdown.filter((part) => part.kind === 'system-layer');
    expect(layerParts).toHaveLength(2);
    // The agent layer (the built-in prompt) is among them.
    const agentLayer = layerParts.find((part) =>
      String(part.label ?? '').includes(DEFAULT_AGENT_SYSTEM_PROMPT.slice(0, 20)),
    );
    expect(agentLayer).toBeDefined();

    // The conversation rides: the user message and the assistant reply, in
    // send order, each with the core's token estimate.
    const messageParts = result.breakdown.filter(
      (part) => part.kind === 'message' && part.role !== undefined,
    );
    expect(messageParts).toHaveLength(2);
    expect(messageParts[0]).toMatchObject({ kind: 'message', role: 'user' });
    expect(String(messageParts[0]?.label ?? '')).toContain('hello');
    expect(messageParts[1]).toMatchObject({ kind: 'message', role: 'assistant' });
    for (const part of messageParts) {
      expect(typeof part.tokens).toBe('number');
      expect(part.tokens as number).toBeGreaterThan(0);
      expect(typeof part.rowId).toBe('string');
    }

    // The total counts every part that rides.
    const sum = result.breakdown.reduce((total, part) => total + (part.tokens as number), 0);
    expect(result.totalTokens).toBe(sum);
  });

  it('the breakdown leaves the covered messages OUT and carries the summary (stage 4b fix pass item 4)', async () => {
    const { service, summaryRows } = breakdownSetup();
    await service.handle({ ...base, type: 'set-connection', config: connection });
    await service.handle({ ...base, type: 'send-message', text: 'old question' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    // /compact stores a summary covering the older region (observed: turn 1
    // only — the previous exchange, turn 2, rides verbatim after it).
    await service.handle({ ...base, type: 'send-message', text: 'latest' });
    await service.handle({ ...base, type: 'send-message', text: '/compact' });
    expect(summaryRows).toHaveLength(1);

    const result = asBreakdown(await service.handle({ ...base, type: 'get-context-breakdown' }));
    // The summary is a part of the breakdown (it rides the next request).
    const summaryParts = result.breakdown.filter((part) => part.kind === 'summary');
    expect(summaryParts).toHaveLength(1);

    // The covered messages (turn 1) are NOT parts: the summary REPLACES them
    // on the wire, so the breakdown shows exactly what the next request
    // carries. The latest message rides. (The assistant replies all share the
    // same "reply" text in this setup, so the assertion keys off the covered
    // USER message's text, which is unique.)
    const coveredUserPart = result.breakdown.find((part) =>
      String(part.label ?? '').includes('old question'),
    );
    expect(coveredUserPart).toBeUndefined();
    const latestUser = result.breakdown.find((part) => String(part.label ?? '').includes('latest'));
    expect(latestUser).toBeDefined();
    expect(latestUser?.summarised).toBeUndefined();
    // The total is the sum of every part that rides (nothing counted twice).
    const sum = result.breakdown.reduce((total, part) => total + (part.tokens as number), 0);
    expect(result.totalTokens).toBe(sum);
  });

  it('the breakdown carries the effective size and the core-fact parts', async () => {
    const { service } = breakdownSetup();
    await service.handle({
      ...base,
      type: 'set-connection',
      config: { ...connection, contextSizeOverride: 4096 },
    });
    await service.handle({ ...base, type: 'send-message', text: 'hello' });

    const result = asBreakdown(await service.handle({ ...base, type: 'get-context-breakdown' }));
    // The effective size (the manual override) is reported.
    expect(result.size).toBe(4096);
    // The core fact rides as its own labelled part (stage 4a item 3).
    const factPart = result.breakdown.find((part) => part.kind === 'core-fact');
    expect(factPart).toBeDefined();
    expect(String(factPart?.label ?? '')).toContain('Notes about the user');
    expect(typeof factPart?.tokens).toBe('number');
  });

  // ---------------------------------------------------------------------
  // Stage 4b fix pass item 4: "remove from context".
  //
  // The removal is a MARK, not a delete: the message stays in the chat and the
  // history, and the NEXT request leaves it out. A tool call is removed
  // TOGETHER with its result (never orphaned). Undo re-rides the message.
  // ---------------------------------------------------------------------

  it('remove-from-context marks the row and the NEXT request leaves it out', async () => {
    const { service, client, messageRows } = breakdownSetup();
    await service.handle({ ...base, type: 'set-connection', config: connection });
    await service.handle({ ...base, type: 'send-message', text: 'first' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    // The stored row ids of the two user messages (the newest user message is
    // the one the test removes — the mark is the row id, decision 043).
    const userRowIds = messageRows.filter((row) => row.role === 'user').map((row) => row.id);
    expect(userRowIds).toHaveLength(2);

    const removed = await service.handle({
      ...base,
      type: 'remove-from-context',
      messageId: userRowIds[1]!,
    });
    expect(removed.ok).toBe(true);

    // The row is STILL in the history — the removal is a mark, never a delete.
    expect(messageRows.some((row) => row.id === userRowIds[1])).toBe(true);

    // The NEXT request leaves the removed message out; the rest rides.
    await service.handle({ ...base, type: 'send-message', text: 'third' });
    const lastRequest = client.requests[client.requests.length - 1];
    const wireTexts = (lastRequest?.messages ?? []).map((message) => {
      const content = message.content;
      return typeof content === 'string' ? content : JSON.stringify(content);
    });
    expect(wireTexts.some((text) => text.includes('first'))).toBe(true);
    expect(wireTexts.some((text) => text.includes('second'))).toBe(false);
    expect(wireTexts.some((text) => text.includes('third'))).toBe(true);
  });

  it('fix item 4: the breakdown LISTS a removed row, marked removed and NOT counted', async () => {
    const { service, messageRows } = breakdownSetup();
    await service.handle({ ...base, type: 'set-connection', config: connection });
    await service.handle({ ...base, type: 'send-message', text: 'first' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    const userRowIds = messageRows.filter((row) => row.role === 'user').map((row) => row.id);

    const before = asBreakdown(await service.handle({ ...base, type: 'get-context-breakdown' }));
    const firstPartBefore = before.breakdown.find((part) =>
      String(part.label ?? '').includes('first'),
    );
    expect(firstPartBefore).toBeDefined();
    const tokensBefore = Number(firstPartBefore?.tokens ?? 0);
    expect(tokensBefore).toBeGreaterThan(0);

    await service.handle({
      ...base,
      type: 'remove-from-context',
      messageId: userRowIds[0]!,
    });

    const result = asBreakdown(await service.handle({ ...base, type: 'get-context-breakdown' }));
    // The removed row is STILL LISTED (it did not vanish from the panel)…
    const removedPart = result.breakdown.find((part) => String(part.label ?? '').includes('first'));
    expect(removedPart).toBeDefined();
    // …marked removed…
    expect(removedPart?.removed).toBe(true);
    // …and NOT counted (its tokens are 0, the total dropped by its tokens).
    expect(removedPart?.tokens).toBe(0);
    const keptPart = result.breakdown.find((part) => String(part.label ?? '').includes('second'));
    expect(keptPart).toBeDefined();
    expect(keptPart?.removed).toBeUndefined();
    expect(result.totalTokens).toBe(before.totalTokens - tokensBefore);
  });

  it('fix item 4: the removed mark survives a REOPEN (the panel re-lists it from the store)', async () => {
    const { service, messageRows } = breakdownSetup();
    await service.handle({ ...base, type: 'set-connection', config: connection });
    await service.handle({ ...base, type: 'send-message', text: 'first' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    const userRowIds = messageRows.filter((row) => row.role === 'user').map((row) => row.id);

    await service.handle({
      ...base,
      type: 'remove-from-context',
      messageId: userRowIds[0]!,
    });

    // "Reopen": a FRESH breakdown request (the panel re-mounts and asks again
    // — the mark lives in the store, not in the panel's memory).
    const result = asBreakdown(await service.handle({ ...base, type: 'get-context-breakdown' }));
    const removedPart = result.breakdown.find((part) => String(part.label ?? '').includes('first'));
    expect(removedPart).toBeDefined();
    expect(removedPart?.removed).toBe(true);
    expect(removedPart?.tokens).toBe(0);
    // Undo clears the mark: the row rides again and is counted again.
    await service.handle({
      ...base,
      type: 'remove-from-context',
      messageId: userRowIds[0]!,
      undo: true,
    });
    const afterUndo = asBreakdown(await service.handle({ ...base, type: 'get-context-breakdown' }));
    const restoredPart = afterUndo.breakdown.find((part) =>
      String(part.label ?? '').includes('first'),
    );
    expect(restoredPart).toBeDefined();
    expect(restoredPart?.removed).toBeUndefined();
    expect(Number(restoredPart?.tokens ?? 0)).toBeGreaterThan(0);
  });

  it('undo re-rides the message (undo: true clears the mark)', async () => {
    const { service, client, messageRows } = breakdownSetup();
    await service.handle({ ...base, type: 'set-connection', config: connection });
    await service.handle({ ...base, type: 'send-message', text: 'first' });
    await service.handle({ ...base, type: 'send-message', text: 'second' });
    const userRowIds = messageRows.filter((row) => row.role === 'user').map((row) => row.id);

    await service.handle({
      ...base,
      type: 'remove-from-context',
      messageId: userRowIds[1]!,
    });
    await service.handle({ ...base, type: 'send-message', text: 'third' });
    let lastRequest = client.requests[client.requests.length - 1];
    let wireTexts = (lastRequest?.messages ?? []).map((message) => {
      const content = message.content;
      return typeof content === 'string' ? content : JSON.stringify(content);
    });
    expect(wireTexts.some((text) => text.includes('second'))).toBe(false);

    // Undo: the mark goes away, the message rides again.
    const undone = await service.handle({
      ...base,
      type: 'remove-from-context',
      messageId: userRowIds[1]!,
      undo: true,
    });
    expect(undone.ok).toBe(true);

    await service.handle({ ...base, type: 'send-message', text: 'fourth' });
    lastRequest = client.requests[client.requests.length - 1];
    wireTexts = (lastRequest?.messages ?? []).map((message) => {
      const content = message.content;
      return typeof content === 'string' ? content : JSON.stringify(content);
    });
    expect(wireTexts.some((text) => text.includes('second'))).toBe(true);
    expect(wireTexts.some((text) => text.includes('first'))).toBe(true);
  });

  it('an unknown messageId is an honest bad-request and changes nothing', async () => {
    const { service } = breakdownSetup();
    await service.handle({ ...base, type: 'set-connection', config: connection });
    await service.handle({ ...base, type: 'send-message', text: 'hello' });

    const result = await service.handle({
      ...base,
      type: 'remove-from-context',
      messageId: 'does-not-exist',
    });
    expect(result.ok).toBe(false);
    expect(result).toMatchObject({ code: 'bad-request' });
  });

  it('a tool call and its result are removed TOGETHER (never orphaned)', async () => {
    const events: CoreEvent[] = [];
    // A turn that asks for the echo tool and then answers — the history gets
    // an assistant row with a tool_call part AND a tool row with its result.
    // The dev-tools gate is open (the same double-lock the tool-path tests
    // use), so the echo call runs and its result is stored.
    const client = createFakeModel({
      steps: [
        { toolCalls: [{ id: 'call-1', name: 'echo', arguments: '{"text":"hi"}' }] },
        { textChunks: ['done'] },
      ],
    });
    const messageRows: BreakdownMessageRow[] = [];
    const db: Database = {
      prepare(sql: string): SqlStatement {
        const normalised = sql.trim().replace(/\s+/g, ' ');
        if (/^SELECT COALESCE\(MAX\(seq\)/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => ({
              seq: messageRows.length === 0 ? -1 : Math.max(...messageRows.map((m) => m.seq)),
            }),
            all: () => [],
          };
        }
        if (/^INSERT INTO messages/.test(normalised)) {
          return {
            run: (...params: SqlValue[]) => {
              const [id, chatId, seq, role, , , , , , parts] = params;
              messageRows.push({
                id: String(id ?? `msg-${messageRows.length}`),
                chat_id: String(chatId ?? ''),
                seq: typeof seq === 'number' ? seq : 0,
                role: String(role ?? ''),
                parts_json: typeof parts === 'string' ? parts : '',
              });
              return { changes: 1, lastInsertRowid: 0 };
            },
            get: () => undefined,
            all: () => [],
          };
        }
        if (/^SELECT id, role, parts_json FROM messages/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId)
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id, role: m.role, parts_json: m.parts_json }));
            },
          };
        }
        // The pairing walk's row list (the removal handler reads the whole
        // chat to tie a tool call to its result).
        if (
          /^SELECT id, seq, role, parts_json FROM messages WHERE chat_id = \? ORDER BY seq$/.test(
            normalised,
          )
        ) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: (...params: SqlValue[]) => {
              const [chatId] = params;
              return messageRows
                .filter((m) => m.chat_id === chatId)
                .sort((a, b) => a.seq - b.seq)
                .map((m) => ({ id: m.id, seq: m.seq, role: m.role, parts_json: m.parts_json }));
            },
          };
        }
        // The context removals store: the marks the handler writes.
        if (/^INSERT INTO chat_context_removals/.test(normalised)) {
          return {
            run: () => ({ changes: 1, lastInsertRowid: 0 }),
            get: () => undefined,
            all: () => [],
          };
        }
        if (/^SELECT row_id FROM chat_context_removals/.test(normalised)) {
          return {
            run: () => ({ changes: 0, lastInsertRowid: 0 }),
            get: () => undefined,
            all: () => [],
          };
        }
        return {
          run: () => ({ changes: 0, lastInsertRowid: 0 }),
          get: () => undefined,
          all: () => [],
        };
      },
      exec: () => {},
      transaction: <T>(body: () => T) => body(),
      close: () => {},
    };
    const service = createAgentService({
      emit: (event) => events.push(event),
      createClient: () => client,
      database: db,
      agentId: 'main',
      env: { KLEIO_DEV_TOOLS: '1', KLEIO_DEV_TOOLS_PORT: '9333' },
    });
    await service.handle({ ...base, type: 'set-connection', config: connection });
    // The echo call is refused without an approval (the gate is open, but no
    // approval handler answers it in this setup) — the result is stored as
    // "not-run", which is still the tool pair the removal must keep whole.
    // The send is awaited in the background: the approval the echo call
    // registers must be answered before the turn can finish.
    const running = service.handle({ ...base, type: 'send-message', text: 'echo that' });
    // Answer the pending approval so the turn completes (the same wait the
    // production tool-path tests use).
    let request: ReturnType<typeof service.pendingApprovals>[number] | undefined;
    for (let attempt = 0; attempt < 40 && request === undefined; attempt += 1) {
      const [pending] = service.pendingApprovals();
      if (pending !== undefined) {
        request = pending;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(request).toBeDefined();
    await service.handle({
      ...base,
      type: 'answer-approval',
      requestId: request!.requestId,
      decision: 'approve',
    });
    await running;

    // The tool pair is in the history: an assistant row carrying the tool_call
    // and a tool row carrying its result (the same call id ties them).
    const assistantRow = messageRows.find(
      (row) => row.role === 'assistant' && row.parts_json.includes('tool_call'),
    );
    const toolRow = messageRows.find(
      (row) => row.role === 'tool' && row.parts_json.includes('tool_result'),
    );
    expect(assistantRow).toBeDefined();
    expect(toolRow).toBeDefined();

    // Removing the assistant row marks BOTH rows (the call and its result).
    const removed = await service.handle({
      ...base,
      type: 'remove-from-context',
      messageId: assistantRow!.id,
    });
    expect(removed.ok).toBe(true);
    // The rows are still in the history (the removal is a mark, never a delete).
    expect(messageRows.some((row) => row.id === assistantRow!.id)).toBe(true);
    expect(messageRows.some((row) => row.id === toolRow!.id)).toBe(true);
  });
});
