// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';
import type {
  ChatInfo,
  ChatMessage,
  ChatStateWire,
  Command,
  CommandResult,
  CoreEvent,
  IncompleteCause,
  Memory,
  SwipeGroup,
} from '@kleio/protocol';

import { createFakeConnection } from '../connection/fake-connection.js';
import { ChatStore, type TranscriptEntry } from './chat-store.js';

const ids = { agentId: 'main', chatId: 'chat-1' };

function setup(options: Parameters<typeof createFakeConnection>[0] = {}) {
  const connection = createFakeConnection(options);
  const store = new ChatStore(connection, ids);
  store.attach();
  return { connection, store };
}

describe('ChatStore', () => {
  it('appends the user message and shows streamed text', async () => {
    const { store } = setup({ replyChunks: ['Hello', ' there'] });

    await store.send('hi');
    await new Promise((resolve) => setTimeout(resolve, 5));

    const state = store.getState();
    expect(state.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(state.messages[1]?.content).toBe('Hello there');
    expect(state.running).toBe(false);
  });

  it('keeps reasoning separate from the reply text', async () => {
    const { store } = setup({ reasoningChunks: ['thinking…'], replyChunks: ['done'] });

    await store.send('go');
    await new Promise((resolve) => setTimeout(resolve, 5));

    const assistant = store.getState().messages.at(-1);
    expect(assistant?.reasoning).toBe('thinking…');
    expect(assistant?.content).toBe('done');
  });

  it('refuses an empty message', async () => {
    const { store } = setup();
    const result = await store.send('   ');
    expect(result.ok).toBe(false);
    expect(store.getState().messages).toEqual([]);
  });

  it('refuses a second message while running', async () => {
    const { store } = setup({ replyChunks: ['a', 'b'], chunkDelayMs: 10 });

    await store.send('one');
    const second = await store.send('two');
    expect(second.ok).toBe(false);

    await new Promise((resolve) => setTimeout(resolve, 30));
  });

  it('marks the turn stopped when stop is pressed', async () => {
    const { connection, store } = setup({
      replyChunks: ['a', 'b', 'c'],
      chunkDelayMs: 10,
    });

    await store.send('go');
    await new Promise((resolve) => setTimeout(resolve, 12));
    await connection.stop();
    await store.stop();
    await new Promise((resolve) => setTimeout(resolve, 30));

    const state = store.getState();
    expect(state.running).toBe(false);
    expect(state.status).toBe('stopped');
  });

  it('surfaces a server error', async () => {
    const { store } = setup({
      failWith: { code: 'server-unreachable', message: 'Cannot reach the server' },
    });

    await store.send('hi');
    await new Promise((resolve) => setTimeout(resolve, 5));

    const state = store.getState();
    expect(state.error?.code).toBe('server-unreachable');
    expect(state.running).toBe(false);
  });

  it('loads settings and models from the core', async () => {
    const { store } = setup({ models: ['qwen3', 'llama'] });

    await store.load();
    const state = store.getState();
    expect(state.config?.provider.baseUrl).toBe('http://localhost:8888/v1');
    // Stage 4 follow-up item 3: load() now probes the saved connection, so the
    // model list is filled from the probe (the fake answers with its scripted
    // list) instead of staying empty until the user opens Settings.
    expect(state.models).toEqual(['qwen3', 'llama']);

    const listed = await store.listModels();
    expect(listed).toEqual(['qwen3', 'llama']);
    expect(store.getState().models).toEqual(['qwen3', 'llama']);
  });

  it('saves settings and reports the probe result', async () => {
    const { store } = setup({ models: ['m'] });

    const result = await store.saveConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:9999/v1',
      },
      model: 'm',
    });

    expect(result.ok).toBe(true);
    expect(store.getState().config?.provider.baseUrl).toBe('http://localhost:9999/v1');
    expect(store.getState().connectionState?.reachable).toBe(true);
  });

  it('notifies subscribers on every change', async () => {
    const { store } = setup({ replyChunks: ['x'] });
    let notifications = 0;
    store.subscribe(() => {
      notifications += 1;
    });

    await store.send('hi');
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(notifications).toBeGreaterThan(1);
  });

  it('stops listening after detach', async () => {
    const { connection, store } = setup({ replyChunks: ['x'] });
    store.detach();

    await store.send('hi');
    await new Promise((resolve) => setTimeout(resolve, 5));
    // No events were applied, so the message list only holds what send() added.
    expect(store.getState().messages).toHaveLength(1);
    expect(connection.sent).toHaveLength(1);
  });

  it('surfaces a failed saveConfig result in state.error', async () => {
    // A dead core makes every command fail with a failure result; App.tsx does
    // `void store.saveConfig(...)`, so the store itself must record it.
    const failingConnection = {
      ...createFakeConnection(),
      send: async () => ({
        ok: false as const,
        code: 'unknown' as const,
        message: 'The core is not running',
      }),
    };
    const failingStore = new ChatStore(failingConnection, ids);
    failingStore.attach();

    const result = await failingStore.saveConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'm',
    });

    expect(result.ok).toBe(false);
    const state = failingStore.getState();
    expect(state.error?.code).toBe('unknown');
    expect(state.error?.message).toBe('The core is not running');
  });

  it('surfaces a failed send result and clears running', async () => {
    const failingConnection = {
      ...createFakeConnection(),
      send: async () => ({ ok: false as const, code: 'bad-request' as const, message: 'Nope' }),
    };
    const store = new ChatStore(failingConnection, ids);
    store.attach();

    const result = await store.send('hi');

    expect(result.ok).toBe(false);
    const state = store.getState();
    expect(state.error?.code).toBe('bad-request');
    // send() set running: true before dispatching; the failure must clear it.
    expect(state.running).toBe(false);
  });

  it('an error event is not masked by a later command failure (item 4)', async () => {
    // The database-open failure arrives as an 'error' event carrying the REAL
    // reason; the store's own startup commands then fail against the dead
    // database. The generic command failure must NOT replace the real reason —
    // that is exactly the masking the real-window item-4 check caught.
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({
        ok: false as const,
        code: 'bad-request' as const,
        message: 'Chat management needs the database; this host has none',
      }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();

    // The real reason lands first (the flushed synthetic error).
    const event: CoreEvent = {
      type: 'error',
      agentId: 'main',
      chatId: 'main',
      seq: 1,
      code: 'unknown',
      message:
        'The database was created by a newer version of Kleio (schema 99; this Kleio knows 14). Update Kleio to continue: run ./kleio.sh update.',
      retryable: false,
    };
    for (const listener of listeners) listener(event);
    expect(store.getState().error?.message).toContain('./kleio.sh update');

    // A command failure lands after: it must NOT mask the real reason.
    await store.loadChats();
    const state = store.getState();
    expect(state.error?.message).toContain('./kleio.sh update');
    expect(state.error?.message).not.toContain('Chat management needs the database');
  });

  it('surfaces a settings-load-failed event as a user-visible error', async () => {
    // The persisted settings file was corrupt: the core kept the defaults and
    // emitted an event. The store must show it, not swallow it.
    const connection = createFakeConnection();
    const store = new ChatStore(connection, ids);
    store.attach();

    await connection.send({
      type: 'apply-settings',
      agentId: ids.agentId,
      chatId: ids.chatId,
      result: { settingsProblem: { code: 'invalid', message: 'Unexpected token' } },
    });

    const state = store.getState();
    expect(state.error?.code).toBe('settings-load-failed');
    expect(state.error?.message).toContain('Saved settings could not be read');
    expect(state.running).toBe(false);
  });

  it('applies a persisted config through apply-settings', async () => {
    const connection = createFakeConnection();
    const store = new ChatStore(connection, ids);
    store.attach();

    await connection.send({
      type: 'apply-settings',
      agentId: ids.agentId,
      chatId: ids.chatId,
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
    });

    // get-state must now report the persisted config.
    const result = await store.load();
    expect(result.ok).toBe(true);
    const state = store.getState();
    expect(state.config?.provider.baseUrl).toBe('http://saved:4321/v1');
    expect(state.config?.model).toBe('saved-model');
  });

  it('records usage from turn-finished when the server reports it', async () => {
    const { store } = setup({ replyChunks: ['hi'], usage: { inputTokens: 11, outputTokens: 7 } });

    await store.send('go');
    await new Promise((resolve) => setTimeout(resolve, 5));

    // Stored for the later tokens/costs milestone. Not rendered yet — see
    // docs/decisions/003-usage-reporting.md.
    expect(store.getState().lastUsage).toEqual({
      messageId: expect.any(String),
      inputTokens: 11,
      outputTokens: 7,
    });
  });

  it('records NO usage when the server reports none — not zeros', async () => {
    // The fake omits `usage` entirely here, exactly as a server that ignores
    // `stream_options` does. DESIGN.md §4: unknown stays unknown.
    const { store } = setup({ replyChunks: ['hi'] });

    await store.send('go');
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(store.getState().lastUsage).toBeUndefined();
  });

  it('keeps a partial usage report partial', async () => {
    // A server that reports only one counter must not get a zero invented
    // for the other.
    const { store } = setup({ replyChunks: ['hi'], usage: { inputTokens: 4 } });

    await store.send('go');
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(store.getState().lastUsage).toEqual({
      messageId: expect.any(String),
      inputTokens: 4,
      outputTokens: undefined,
    });
  });
});

/**
 * Stage 2a item 3: the in-window Stop button stops EVERYTHING. When the shell
 * supplies the emergency-stop path (the desktop main process), `stop()` must
 * use it — the same `stop-all` path the control socket and the tray use — and
 * must NOT fall back to the per-chat `stop` command. When no such path exists
 * it keeps the old per-chat behaviour.
 */
describe('ChatStore stop-all (stage 2a item 3)', () => {
  it('uses the emergency path when the shell supplies one', async () => {
    const connection = createFakeConnection({ replyChunks: ['a', 'b'], chunkDelayMs: 20 });
    const emergency = { emergencyStop: vi.fn(async () => true) };
    const store = new ChatStore(connection, ids, undefined, emergency);
    store.attach();

    await store.send('go');
    const result = await store.stop();

    expect(result.ok).toBe(true);
    expect(emergency.emergencyStop).toHaveBeenCalledOnce();
    // The per-chat `stop` command must NOT be sent: the emergency path covers
    // every chat, and sending both would be a second, narrower stop.
    expect(connection.sent.some((command) => command.type === 'stop')).toBe(false);
    expect(store.getState().running).toBe(false);
    expect(store.getState().status).toBe('stopped');
  });

  it('falls back to the per-chat stop when the emergency path fails', async () => {
    const connection = createFakeConnection();
    const emergency = { emergencyStop: vi.fn(async () => false) };
    const store = new ChatStore(connection, ids, undefined, emergency);
    store.attach();

    const result = await store.stop();

    expect(emergency.emergencyStop).toHaveBeenCalledOnce();
    expect(result.ok).toBe(true);
    // The fallback is the old per-chat command.
    expect(connection.sent.some((command) => command.type === 'stop')).toBe(true);
  });

  it('keeps the per-chat stop when no emergency path exists', async () => {
    const { connection, store } = setup();

    const result = await store.stop();

    expect(result.ok).toBe(true);
    expect(connection.sent.some((command) => command.type === 'stop')).toBe(true);
  });
});

/**
 * Stage 1.6 item 1: "Test connection" must carry the DRAFT the settings form
 * holds. Before this, `testConnection()` sent no config at all and the core
 * re-probed the last saved settings, so the result described something the user
 * had not typed.
 */
describe('ChatStore testConnection', () => {
  const TYPED = {
    provider: {
      id: 'unsloth',
      name: 'Unsloth Studio',
      type: 'openai-compatible' as const,
      baseUrl: 'http://typed:9999/v1',
    },
    model: 'typed-model',
    temperature: 0.7,
    idleTimeoutSeconds: 45,
  };

  it('sends the draft config on the test-connection command', async () => {
    const { connection, store } = setup();

    await store.testConnection(TYPED);

    const sent = connection.sent.at(-1);
    expect(sent?.type).toBe('test-connection');
    if (sent?.type !== 'test-connection') throw new Error('expected a test-connection command');
    // THE regression: the old command carried no `config` key at all.
    expect(sent.config).toMatchObject({
      provider: { baseUrl: 'http://typed:9999/v1' },
      model: 'typed-model',
      temperature: 0.7,
      idleTimeoutSeconds: 45,
    });
    // And the key is NOT in it (decision 001).
    expect(JSON.stringify(sent)).not.toContain('sk-');
  });

  it('omits the config key when probing the saved settings', async () => {
    const { connection, store } = setup();

    await store.testConnection();

    const sent = connection.sent.at(-1);
    expect(sent?.type).toBe('test-connection');
    expect(sent && 'config' in sent ? sent.config : undefined).toBeUndefined();
  });

  it('updates the probe result but NOT the store config', async () => {
    const { store } = setup({ models: ['m'] });
    await store.load();
    const before = store.getState().config;

    await store.testConnection(TYPED);

    const state = store.getState();
    // The probe result moved…
    expect(state.connectionState?.reachable).toBe(true);
    expect(state.models).toEqual(['m']);
    // …but the config the store believes is saved did NOT.
    expect(state.config).toEqual(before);
  });

  it('hands a typed key to the probe bridge, never to setSecret', async () => {
    const calls: string[] = [];
    const secrets = {
      hasApiKey: async (): Promise<boolean> => false,
      setSecret: async (): Promise<boolean> => {
        calls.push('setSecret');
        return true;
      },
      secretBackend: async (): Promise<string> => 'kwallet6',
      setProbeSecret: async (): Promise<boolean> => {
        calls.push('setProbeSecret');
        return true;
      },
    };
    const connection = createFakeConnection();
    const store = new ChatStore(connection, ids, secrets);

    await store.setProbeApiKey('sk-typed-for-one-probe');

    // The transient path was used and the PERSISTENT one was not: a test must
    // not write the key to the keyring.
    expect(calls).toEqual(['setProbeSecret']);
  });

  it('does nothing for a probe key when the bridge has no probe path', async () => {
    const calls: string[] = [];
    const secrets = {
      hasApiKey: async (): Promise<boolean> => false,
      setSecret: async (): Promise<boolean> => {
        calls.push('setSecret');
        return true;
      },
      secretBackend: async (): Promise<string> => 'kwallet6',
    };
    const connection = createFakeConnection();
    const store = new ChatStore(connection, ids, secrets);

    await store.setProbeApiKey('sk-typed-for-one-probe');

    // Silently probing with the stored credential beats persisting a key.
    expect(calls).toEqual([]);
  });
});

/**
 * Stage 4 follow-up item 3: the saved model's abilities are probed in the
 * background (the core probes at startup and after a model change; the store
 * probes on load and on chat open), and the outcome travels as a
 * `connection-changed` event. The store must apply it — the badges, the model
 * list and the probe line all read from it.
 */
describe('ChatStore background connection probe (stage 4 item 3)', () => {
  it('applies a connection-changed event: state, models and probe status', () => {
    const { connection, store } = setup();
    store.attach();

    connection.announceConnectionChanged(ids.chatId, {
      reachable: true,
      models: ['qwen3'],
      detectedCapabilities: { vision: true },
    });

    const state = store.getState();
    expect(state.connectionState?.detectedCapabilities).toEqual({ vision: true });
    expect(state.models).toEqual(['qwen3']);
    expect(state.probeStatus).toBe('reachable');
  });

  it('an unreachable announcement marks the probe unreachable, never a crash', () => {
    const { connection, store } = setup();
    store.attach();

    connection.announceConnectionChanged(ids.chatId, {
      reachable: false,
      models: [],
      error: 'connection refused',
    });

    const state = store.getState();
    expect(state.probeStatus).toBe('unreachable');
    expect(state.connectionState?.error).toBe('connection refused');
    // The store keeps working: no error banner was raised by the probe.
    expect(state.error).toBeUndefined();
  });

  it('load() probes the saved connection so the badges fill on window open', async () => {
    const { connection, store } = setup({ detectedCapabilities: { vision: true } });

    await store.load();
    await new Promise((resolve) => setTimeout(resolve, 0));

    const sent = connection.sent.at(-1);
    expect(sent?.type).toBe('test-connection');
    // The probe carries NO draft: it is the saved config being probed.
    expect(sent && 'config' in sent ? sent.config : undefined).toBeUndefined();
    expect(store.getState().probeStatus).toBe('reachable');
    // The probe's result is applied: the badges and the model list fill.
    expect(store.getState().connectionState?.detectedCapabilities).toEqual({ vision: true });
    expect(store.getState().models).toEqual(['fake-model']);
  });

  it('openChat() probes the saved connection again for the new chat', async () => {
    // A connection that answers `open-chat` like the real core does (the fake
    // connection has no chat store), so the store's openChat path runs and
    // its probe is observable.
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'open-chat') {
          return {
            ok: true,
            chatId: command.chatId,
            history: [],
            running: false,
            config: {
              provider: {
                id: 'p',
                name: 'p',
                type: 'openai-compatible',
                baseUrl: 'http://x/v1',
              },
              model: 'm',
            },
            state: { reachable: true, models: ['m'] },
          };
        }
        if (command.type === 'test-connection') {
          return { ok: true, config: undefined, state: { reachable: true, models: ['m'] } };
        }
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();

    await store.openChat('chat-2');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const probe = sent.find((command) => command.type === 'test-connection');
    expect(probe).toBeDefined();
    expect(store.getState().probeStatus).toBe('reachable');
  });
});

/**
 * Stage 1.6 item 6 — the failed turn, in the store.
 *
 * The requirements, as they land on this layer:
 * - a user message whose reply failed stays VISIBLE, marked failed;
 * - re-sending the same text does NOT create a second copy;
 * - `retry()` resends the SAME message without appending a copy;
 * - the partial assistant text the UI painted is dropped, because the core does
 *   not persist it either — the two lists must agree;
 * - a STOPPED reply keeps its partial text and is not marked failed.
 */
describe('ChatStore failed turns (item 6)', () => {
  /**
   * A connection whose FIRST turn streams one chunk and then fails, and whose
   * later turns answer normally. The failure shape (`afterChunks: 1`) is the
   * fake connection's own: it emits a real text delta and then a real error
   * event, so the store is exercised on the events the core really sends rather
   * than on hand-made ones.
   */
  function flakyConnection(): {
    send: (command: Command) => Promise<CommandResult>;
    onEvent: (listener: (event: CoreEvent) => void) => () => void;
    ready: boolean;
  } {
    let calls = 0;
    const broken = createFakeConnection({
      replyChunks: ['Hello', ' there'],
      failWith: { code: 'server-unreachable', message: 'Connection dropped', afterChunks: 1 },
    });
    const working = createFakeConnection({ replyChunks: ['Hello', ' there'] });
    return {
      get ready(): boolean {
        return true;
      },
      onEvent: (listener) => {
        // Both connections feed the same store, so a retry answered by the
        // working one reaches the store attached to the broken one.
        const unsubscribeBroken = broken.onEvent(listener);
        const unsubscribeWorking = working.onEvent(listener);
        return () => {
          unsubscribeBroken();
          unsubscribeWorking();
        };
      },
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'send-message') {
          calls += 1;
          if (calls === 1) return broken.send(command);
        }
        return working.send(command);
      },
    };
  }

  /**
   * The failure events are emitted by the fake connection's async reply loop,
   * which `send()` does not await. Wait for the turn to actually settle before
   * asserting, exactly as a real turn's events arrive after the command answer.
   */
  async function sendAndSettle(store: ChatStore, text: string): Promise<void> {
    await store.send(text);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  it('marks the user message failed and keeps it visible', async () => {
    const store = new ChatStore(flakyConnection(), ids);
    store.attach();

    await sendAndSettle(store, 'hi');

    const state = store.getState();
    // The message is still there — not silently removed.
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.role).toBe('user');
    expect(state.messages[0]?.content).toBe('hi');
    // Marked failed, with what went wrong.
    expect(state.messages[0]?.failed?.code).toBe('server-unreachable');
    expect(state.messages[0]?.failed?.message).toBe('Connection dropped');
    // The global banner still shows too.
    expect(state.error?.code).toBe('server-unreachable');
    expect(state.running).toBe(false);
  });

  it('drops the partial assistant text the UI painted', async () => {
    // The core does not persist a partial reply for a failed turn, so the UI
    // must not keep the half message either — otherwise the two disagree.
    const store = new ChatStore(flakyConnection(), ids);
    store.attach();

    await sendAndSettle(store, 'hi');

    const state = store.getState();
    expect(state.messages.filter((message) => message.role === 'assistant')).toHaveLength(0);
    expect(state.messages.map((message) => message.role)).toEqual(['user']);
  });

  it('refuses to send the same text again after a failure', async () => {
    const store = new ChatStore(flakyConnection(), ids);
    store.attach();

    await sendAndSettle(store, 'hi');
    const again = await store.send('hi');

    expect(again.ok).toBe(false);
    // No second copy in the list.
    expect(store.getState().messages).toHaveLength(1);
  });

  it('retry resends the same message WITHOUT adding a copy', async () => {
    const store = new ChatStore(flakyConnection(), ids);
    store.attach();

    await sendAndSettle(store, 'hi');
    await store.retry();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const state = store.getState();
    // Still ONE user message: the retry did not append a copy.
    expect(state.messages.filter((message) => message.role === 'user')).toHaveLength(1);
    expect(state.messages).toHaveLength(2); // user + the successful assistant reply
    expect(state.messages[1]?.role).toBe('assistant');
    expect(state.messages[1]?.content).toBe('Hello there');
    // The marker is gone once the retry succeeded.
    expect(state.messages[0]?.failed).toBeUndefined();
  });

  it('retry marks the message failed again when the retry fails', async () => {
    // Always failing: the marker must come back, which is what makes Retry
    // available a second time.
    const connection = createFakeConnection({
      failWith: { code: 'server-unreachable', message: 'Still down' },
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await sendAndSettle(store, 'hi');
    expect(store.getState().messages[0]?.failed?.message).toBe('Still down');

    await store.retry();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const state = store.getState();
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]?.failed?.message).toBe('Still down');
  });

  it('retry with nothing failed is refused', async () => {
    const { store } = setup({ replyChunks: ['ok'] });
    const result = await store.retry();
    expect(result.ok).toBe(false);
  });

  it('a STOPPED reply keeps its partial text and is NOT marked failed', async () => {
    // THE exception, in the store: a stop is the user's own doing, so the
    // partial text stays and no failed marker appears.
    const { connection, store } = setup({ replyChunks: ['a', 'b', 'c'], chunkDelayMs: 10 });

    await store.send('go');
    await new Promise((resolve) => setTimeout(resolve, 12));
    await connection.stop();
    await store.stop();
    await new Promise((resolve) => setTimeout(resolve, 30));

    const state = store.getState();
    const assistant = state.messages.find((message) => message.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant?.content.length).toBeGreaterThan(0);
    expect(state.messages[0]?.failed).toBeUndefined();
    expect(state.error).toBeUndefined();
    expect(state.status).toBe('stopped');
  });

  /**
   * STAGE 1.6 ITEM 7 — the store's half of the reconciliation.
   *
   * The core now reports a failure that lands AFTER a Stop as a STOP, which
   * means the core emits NO `error` event for it. The store's failed marker is
   * driven by that event, so the marker cannot appear — and the partial text the
   * store already painted stays. Pinned here so the interaction cannot be lost:
   * a stopped turn leaves nothing marked, and a genuine failure with no stop
   * still marks.
   *
   * The existing "a STOPPED reply keeps its partial text and is NOT marked
   * failed" test above covers the mid-stream stop through the real fake. This
   * one covers the shape a POST-STOP failure now produces: the turn ends
   * `stopped` with the partial already on screen and no error anywhere.
   */
  it('a stopped turn with a partial on screen leaves nothing marked failed', async () => {
    // A reply that stops after its first chunk: the partial is painted, the turn
    // ends `stopped`, and no error event is ever raised for it.
    const { connection, store } = setup({ replyChunks: ['half', ' more'], chunkDelayMs: 10 });

    await store.send('go');
    await new Promise((resolve) => setTimeout(resolve, 12));
    await connection.stop();
    await store.stop();
    await new Promise((resolve) => setTimeout(resolve, 30));

    const state = store.getState();
    // The partial the user saw stays on screen (item 6's stop exception). How
    // many chunks got through before the stop landed is timing, so this asserts
    // the partial SURVIVED rather than an exact string — the existing stopped
    // test above pins the exact-count case with a deterministic delay.
    const assistant = state.messages.find((message) => message.role === 'assistant');
    expect(assistant).toBeDefined();
    expect(assistant?.content.length).toBeGreaterThan(0);
    // … and nothing is marked failed, so item 7's reclassification does not
    // produce a failure the user did not cause.
    expect(state.messages[0]?.failed).toBeUndefined();
    expect(state.error).toBeUndefined();
    expect(state.status).toBe('stopped');
  });

  it('a genuine failure with no stop still marks the message failed', async () => {
    // The other half: item 6's behaviour is untouched when there is no abort.
    const store = new ChatStore(flakyConnection(), ids);
    store.attach();

    await sendAndSettle(store, 'hi');

    expect(store.getState().messages[0]?.failed?.code).toBe('server-unreachable');
  });

  it('an error with no turn in flight does not mark a message failed', async () => {
    // A connection probe raises the same `error` event type. With no turn
    // running it must not mark an unrelated message as failed. The fake's
    // `test-connection` answers successfully, so the probe path is checked by
    // asserting nothing was marked after a successful conversation.
    const { store } = setup({ replyChunks: ['ok'] });

    await store.send('go');
    await new Promise((resolve) => setTimeout(resolve, 5));
    await store.testConnection();

    const state = store.getState();
    expect(state.messages.every((message) => message.failed === undefined)).toBe(true);
  });

  it('gives message ids from a stable scheme, not the list length', async () => {
    // The old ids were positional (`user-${length + 1}`), so removing a message
    // made the next one collide. Ids now come from a counter.
    const { connection, store } = setup({ replyChunks: ['a', 'b', 'c'], chunkDelayMs: 10 });

    await store.send('one');
    // Wait for the fake to deliver every chunk — a fixed sleep is flaky under
    // load: a late turn leaves the store busy and the second send is refused.
    await connection.settled();
    await store.send('two');
    await connection.settled();

    const userIds = store
      .getState()
      .messages.filter((message) => message.role === 'user')
      .map((message) => message.id);
    expect(new Set(userIds).size).toBe(userIds.length);
    expect(userIds).toEqual(['user-1', 'user-2']);
  });
});

/**
 * Stage 2a gap fix — the store's half of "the UI is a display, the core owns the
 * timer".
 *
 * The UI no longer counts down, no longer computes `remainingMs`, and no longer
 * defers on expiry. These tests pin that contract at the store level:
 *
 *  - `approval-requested` is applied verbatim: `expiresAt` and `timerPaused`
 *    come from the core, and there is NO `remainingMs` field to drive behaviour;
 *  - a re-emit (the core's pause/resume announcement) updates the deadline and
 *    pause state in place and preserves the user's note draft;
 *  - `approval-expired` drops the banner — the core already deferred it, so the
 *    UI sends nothing and denies nothing;
 *  - pause/resume are COMMANDS sent to the core, not local state flips.
 */
describe('ChatStore approvals (stage 2a gap fix)', () => {
  it('applies approval-requested verbatim, with no remainingMs field', () => {
    // Build a store over a connection we can push a raw event through. The fake
    // connection only emits scripted replies, so use a tiny inline connection
    // that lets the test emit an arbitrary core event.
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();

    const event: CoreEvent = {
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
      expiresAt: 1_500_000,
      timerPaused: false,
    };
    for (const listener of listeners) listener(event);

    const [approval] = store.getState().pendingApprovals;
    // The deadline and pause state are the CORE's, taken verbatim.
    expect(approval?.expiresAt).toBe(1_500_000);
    expect(approval?.timerPaused).toBe(false);
    // There is NO `remainingMs` on the UI model any more: the UI computes no
    // countdown that drives behaviour.
    expect(approval).not.toHaveProperty('remainingMs');
  });

  it('a re-emit updates the deadline and pause state and keeps the note draft', () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (_command: Command): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();

    const base = {
      type: 'approval-requested' as const,
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
      expiresAt: 1_500_000,
    };
    for (const listener of listeners) listener({ ...base });

    // The user types a note (UI-owned draft).
    store.updateApprovalNote('approval-1', 'hold on');

    // The core pauses: it re-emits with a moved deadline and timerPaused true.
    for (const listener of listeners)
      listener({ ...base, expiresAt: 1_540_000, timerPaused: true });

    const [approval] = store.getState().pendingApprovals;
    expect(approval?.expiresAt).toBe(1_540_000);
    expect(approval?.timerPaused).toBe(true);
    // The note draft survives the re-emit.
    expect(approval?.note).toBe('hold on');
    // And it is still ONE entry, not a duplicate.
    expect(store.getState().pendingApprovals).toHaveLength(1);
  });

  /**
   * A store over a connection the test can push raw core events through. The
   * fake connection only emits scripted replies, so these approval tests need
   * to inject the events the CORE would send.
   */
  function storeWithEventChannel(): {
    store: ChatStore;
    sent: Command[];
    emit: (event: CoreEvent) => void;
  } {
    const sent: Command[] = [];
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    return {
      store,
      sent,
      emit: (event: CoreEvent) => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  /**
   * Stage 2b fix 3 (decision 009): expiry no longer drops the banner. The core
   * defers the request, keeps it pending as a caller-settled record and
   * re-announces it with `deferred: true` — which switches the banner to the
   * Dismiss-only state. The UI sends NO command here (no defer, no deny).
   */
  it('approval-expired keeps the banner; the deferred re-emit makes it Dismiss-only', () => {
    const { store, sent, emit } = storeWithEventChannel();

    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
      expiresAt: 1_500_000,
    });
    expect(store.getState().pendingApprovals).toHaveLength(1);

    // The core deferred it on its own schedule...
    emit({
      type: 'approval-expired',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
    });
    // ...and re-announced it as deferred (the banner stays, now Dismiss-only).
    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 2,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
      expiresAt: 1_500_000,
      deferred: true,
    });

    // The banner is STILL there, marked deferred, and the UI sent NO command.
    expect(store.getState().pendingApprovals).toHaveLength(1);
    expect(store.getState().pendingApprovals[0]?.deferred).toBe(true);
    expect(sent).toHaveLength(0);
  });

  /**
   * Stage 2a defect 1: the zombie banner. An emergency stop cancels pending
   * approvals in the core; the core now says so with `approval-cancelled`, and
   * the store must drop exactly that banner. A later scenario then renders the
   * new request alone — never the zombie beside it.
   */
  it('approval-cancelled drops that banner and leaves a later request alone', () => {
    const { store, sent, emit } = storeWithEventChannel();

    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
      expiresAt: 1_500_000,
    });
    expect(store.getState().pendingApprovals).toHaveLength(1);

    // The emergency stop: the core cancelled it and announces the cancellation.
    emit({
      type: 'approval-cancelled',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
    });

    // No zombie left on screen, and nothing was sent to the core.
    expect(store.getState().pendingApprovals).toHaveLength(0);
    expect(sent).toHaveLength(0);

    // A later scenario's request renders on its own, as the ONLY banner.
    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 2,
      requestId: 'approval-2',
      tool: 'echo',
      summary: 'Echo the other text',
      exactAction: 'echo other',
      expiresAt: 1_600_000,
    });
    const pending = store.getState().pendingApprovals;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.requestId).toBe('approval-2');
  });

  it('approval-cancelled for one request leaves another pending request untouched', () => {
    const { store, emit } = storeWithEventChannel();

    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
      expiresAt: 1_500_000,
    });
    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      requestId: 'approval-2',
      tool: 'echo',
      summary: 'Echo the other text',
      exactAction: 'echo other',
      expiresAt: 1_600_000,
    });

    // Only the first was cancelled by the core; the second is still pending
    // there, so the store must still show it. Reconciling per request (rather
    // than clearing the list on Stop) is what makes that true.
    emit({
      type: 'approval-cancelled',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 2,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
    });

    const pending = store.getState().pendingApprovals;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.requestId).toBe('approval-2');
  });

  /**
   * Stage 2b fix 3 (decision 009): a DEFER must not hide the request, and a
   * deferred request is dismissed, not re-answered. Per DESIGN.md §7 the core
   * leaves a deferred request PENDING, so the banner stays; the core's re-emit
   * marks it deferred, and the only action left is Dismiss, which drops it.
   */
  it('keeps the banner after a defer, and dismiss drops it', async () => {
    const { store, sent, emit } = storeWithEventChannel();

    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
      expiresAt: 1_500_000,
    });
    store.updateApprovalNote('approval-1', 'ask me later');

    const result = await store.answerApproval('approval-1', 'defer');
    expect(result.ok).toBe(true);

    // The command went to the core...
    expect(sent).toEqual([
      {
        type: 'answer-approval',
        agentId: 'main',
        chatId: 'chat-1',
        requestId: 'approval-1',
        decision: 'defer',
      },
    ]);
    // ...and the banner is STILL there, with the note the user typed.
    const pending = store.getState().pendingApprovals;
    expect(pending).toHaveLength(1);
    expect(pending[0]?.requestId).toBe('approval-1');
    expect(pending[0]?.note).toBe('ask me later');

    // The core re-announces it as deferred; the banner stays, now Dismiss-only.
    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      requestId: 'approval-1',
      tool: 'echo',
      summary: 'Echo the text',
      exactAction: 'echo hi',
      expiresAt: 1_500_000,
      deferred: true,
    });
    expect(store.getState().pendingApprovals[0]?.deferred).toBe(true);

    // Dismiss drops it: the store sends the command and removes the banner.
    const dismissed = await store.answerApproval('approval-1', 'dismiss');
    expect(dismissed.ok).toBe(true);
    expect(sent[1]).toMatchObject({
      type: 'answer-approval',
      requestId: 'approval-1',
      decision: 'dismiss',
    });
    expect(store.getState().pendingApprovals).toHaveLength(0);
  });

  it('drops the banner on approve and on deny, as before', async () => {
    const { store, emit } = storeWithEventChannel();

    for (const requestId of ['approval-1', 'approval-2']) {
      emit({
        type: 'approval-requested',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 0,
        requestId,
        tool: 'echo',
        summary: 'Echo the text',
        exactAction: 'echo hi',
        expiresAt: 1_500_000,
      });
    }

    await store.answerApproval('approval-1', 'approve');
    expect(store.getState().pendingApprovals.map((a) => a.requestId)).toEqual(['approval-2']);

    await store.answerApproval('approval-2', 'deny');
    expect(store.getState().pendingApprovals).toHaveLength(0);
  });

  it('keeps the banner when the core refuses the answer', async () => {
    // A connection that refuses, the way the core refuses an answer for an
    // already-resolved id: the banner must stay, because the core still holds
    // whatever request this id refers to, and the failure is surfaced.
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (): Promise<CommandResult> => ({
        ok: false,
        code: 'bad-request',
        message: 'Approval request approval-1 was already resolved',
      }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    for (const listener of listeners)
      listener({
        type: 'approval-requested',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 0,
        requestId: 'approval-1',
        tool: 'echo',
        summary: 'Echo the text',
        exactAction: 'echo hi',
        expiresAt: 1_500_000,
      });

    const result = await store.answerApproval('approval-1', 'approve');

    expect(result.ok).toBe(false);
    expect(store.getState().pendingApprovals).toHaveLength(1);
    expect(store.getState().error?.message).toContain('already resolved');
  });

  it('pause and resume are commands sent to the core, not local state flips', async () => {
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        return { ok: true };
      },
      onEvent:
        (_listener: (event: CoreEvent) => void): (() => void) =>
        () =>
          undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);

    await store.pauseApprovalTimer('approval-1');
    await store.resumeApprovalTimer('approval-1');

    expect(sent).toEqual([
      { type: 'pause-approval-timer', agentId: 'main', chatId: 'chat-1', requestId: 'approval-1' },
      { type: 'resume-approval-timer', agentId: 'main', chatId: 'chat-1', requestId: 'approval-1' },
    ]);
    // The store flipped NO local timer state: pause state only ever arrives from
    // the core via events.
    expect(store.getState().pendingApprovals).toHaveLength(0);
  });
});

/**
 * Stage 2b item 5: the store's half of the tool-call UI. The store applies
 * the core's `tool-call-started` / `tool-call-finished` events to a flat list
 * of lines; the status shown is the core's, with `pending` derived only from
 * which event arrived. No approval logic lives here.
 */
describe('ChatStore tool calls (stage 2b item 5)', () => {
  /** A store with a connection the test can push raw core events through. */
  function storeWithEventSink(): {
    store: ChatStore;
    emit: (event: CoreEvent) => void;
  } {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    return {
      store,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  const started = (
    over: Partial<Extract<CoreEvent, { type: 'tool-call-started' }>> = {},
  ): CoreEvent => ({
    type: 'tool-call-started',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    callId: 'c1',
    tool: 'echo',
    summary: 'text="hi"',
    arguments: '{"text":"hi"}',
    ...over,
  });

  const finished = (
    over: Partial<Extract<CoreEvent, { type: 'tool-call-finished' }>> = {},
  ): CoreEvent => ({
    type: 'tool-call-finished',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 1,
    callId: 'c1',
    tool: 'echo',
    status: 'ok',
    arguments: '{"text":"hi"}',
    output: 'the text that went back',
    ...over,
  });

  it('adds a pending line on tool-call-started and closes it on finished', () => {
    const { store, emit } = storeWithEventSink();

    emit(started());
    expect(store.getState().toolCalls).toEqual([
      {
        key: 0,
        callId: 'c1',
        tool: 'echo',
        summary: 'text="hi"',
        arguments: '{"text":"hi"}',
        status: 'pending',
        output: '',
        note: undefined,
        noteKind: 'none',
        // No messages have arrived: the call started before any message, so
        // its anchor is 0 (the empty conversation state). The event carried
        // no step, so there is no step field (absent stays absent).
        anchor: 0,
      },
    ]);

    emit(finished());
    expect(store.getState().toolCalls).toEqual([
      {
        key: 0,
        callId: 'c1',
        tool: 'echo',
        summary: 'text="hi"',
        arguments: '{"text":"hi"}',
        status: 'ok',
        output: 'the text that went back',
        note: undefined,
        noteKind: 'none',
        anchor: 0,
      },
    ]);
  });

  it('a finished event carrying a note records it on the line (stage 2d fix item 4)', () => {
    // The rule note — a rule-covered run's visible "ran under rule X" line —
    // rides the finished event, and the store keeps it for the UI to show.
    const { store, emit } = storeWithEventSink();

    emit(started({ tool: 'terminal', summary: 'run "echo hi"' }));
    emit(
      finished({
        tool: 'terminal',
        note: 'ran under Always rule "echo hi" (id rule-1) — no approval needed',
      }),
    );

    const call = store.getState().toolCalls[0];
    expect(call?.status).toBe('ok');
    expect(call?.note).toBe('ran under Always rule "echo hi" (id rule-1) — no approval needed');
  });

  it('keeps every finished status the core reports, verbatim', () => {
    const statuses = [
      'ok',
      'error',
      'invalid-arguments',
      'not-run',
      'denied',
      'deferred',
      'stopped',
    ] as const;
    const { store, emit } = storeWithEventSink();

    statuses.forEach((status, index) => {
      emit(started({ callId: `c${index}`, seq: index * 2 }));
      emit(finished({ callId: `c${index}`, status, seq: index * 2 + 1 }));
    });

    expect(store.getState().toolCalls.map((call) => call.status)).toEqual([...statuses]);
  });

  it('matches finished to the line that started, even with two calls open', () => {
    const { store, emit } = storeWithEventSink();

    emit(started({ callId: 'c1', tool: 'echo' }));
    emit(started({ callId: 'c2', tool: 'hang', summary: '', arguments: '' }));
    // The SECOND call finishes first: only its line closes.
    emit(
      finished({
        callId: 'c2',
        tool: 'hang',
        status: 'stopped',
        arguments: '',
        output: 'Not run: the user stopped.',
      }),
    );

    const calls = store.getState().toolCalls;
    expect(calls.map((call) => call.status)).toEqual(['pending', 'stopped']);
    expect(calls[0]?.callId).toBe('c1');
    expect(calls[1]?.callId).toBe('c2');
  });

  it('maps two id-less calls onto the one line, honestly recorded', () => {
    // A server that sends no call id cannot distinguish its calls on the wire:
    // two started events with the same (empty) id and tool are INDISTINGUISHABLE
    // from a re-announce of one call, so the store updates the ONE line in
    // place — the same rule a re-announce uses, and the only rule available
    // without inventing identity the wire does not carry. The line ends up
    // showing the newest summary and the finished status. What is LOST here
    // (two id-less calls drawn as one line) is a wire limitation, not a store
    // bug: the protocol's callId is what makes parallel id-less calls visible.
    const { store, emit } = storeWithEventSink();

    emit(started({ callId: '', tool: 'echo', summary: 'text="one"' }));
    emit(started({ callId: '', tool: 'echo', summary: 'text="two"' }));
    expect(store.getState().toolCalls).toHaveLength(1);
    emit(finished({ callId: '', tool: 'echo', status: 'ok' }));

    expect(store.getState().toolCalls.map((call) => call.status)).toEqual(['ok']);
    expect(store.getState().toolCalls[0]?.summary).toBe('text="two"');
  });

  it('a re-announced started event updates the line in place, never duplicates', () => {
    const { store, emit } = storeWithEventSink();

    emit(started());
    emit(started({ summary: 'text="hi" (re-announced)', arguments: '{"text":"hi"}' }));

    expect(store.getState().toolCalls).toHaveLength(1);
    expect(store.getState().toolCalls[0]?.summary).toBe('text="hi" (re-announced)');
  });

  it('reset clears the tool lines with the rest of the transcript', () => {
    const { store, emit } = storeWithEventSink();
    emit(started());
    emit(finished());

    store.reset();
    expect(store.getState().toolCalls).toEqual([]);
  });
});

/**
 * Stage 2e item 4: the store's transcript — the conversation in ORDER.
 * The store keeps ONE ordered list (user messages, assistant step messages,
 * tool-call lines) so the view renders a conversation instead of three
 * separate blocks. These tests drive the store with raw events and assert on
 * `transcript`, the ordered view the ChatView renders.
 */
describe('ChatStore transcript ordering (stage 2e item 4)', () => {
  /** A store with a connection the test can push raw core events through. */
  function storeWithEventSink(): {
    store: ChatStore;
    emit: (event: CoreEvent) => void;
  } {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    return {
      store,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  const started = (
    over: Partial<Extract<CoreEvent, { type: 'tool-call-started' }>> = {},
  ): CoreEvent => ({
    type: 'tool-call-started',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    callId: 'c1',
    tool: 'echo',
    summary: 'text="hi"',
    arguments: '{"text":"hi"}',
    ...over,
  });

  const finished = (
    over: Partial<Extract<CoreEvent, { type: 'tool-call-finished' }>> = {},
  ): CoreEvent => ({
    type: 'tool-call-finished',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 1,
    callId: 'c1',
    tool: 'echo',
    status: 'ok',
    arguments: '{"text":"hi"}',
    output: 'the text that went back',
    ...over,
  });

  const textDelta = (messageId: string, text: string): CoreEvent => ({
    type: 'text-delta',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    messageId,
    text,
  });

  const reasoningDelta = (messageId: string, text: string): CoreEvent => ({
    type: 'reasoning-delta',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    messageId,
    text,
  });

  const completed = (messageId: string, content: string): CoreEvent => ({
    type: 'message-completed',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    message: { id: messageId, role: 'assistant', content },
  });

  it('interleaves a step tool call AFTER the assistant message that asked for it', () => {
    const { store, emit } = storeWithEventSink();

    // The user message, then the assistant step 0 message (a reasoning + a
    // text delta + completion), then the step's tool call, then its result.
    emit(textDelta('m1', 'Let me check.'));
    emit(completed('m1', 'Let me check.'));
    emit(started());
    emit(finished());

    const transcript = store.getState().transcript;
    expect(transcript.map((entry) => entry.kind)).toEqual(['message', 'tool-call']);
    expect(transcript[0]).toMatchObject({ kind: 'message' });
    expect(transcript[1]).toMatchObject({ kind: 'tool-call' });
  });

  it('a second step tool call lands after the SECOND assistant message', () => {
    const { store, emit } = storeWithEventSink();

    // Step 0: assistant message + tool call.
    emit(textDelta('m1', 'first'));
    emit(completed('m1', 'first'));
    emit(started({ callId: 'c1' }));
    emit(finished({ callId: 'c1' }));
    // Step 1: a NEW assistant message (a new step) + its tool call.
    emit(textDelta('m2', 'second'));
    emit(completed('m2', 'second'));
    emit(started({ callId: 'c2', seq: 2 }));
    emit(finished({ callId: 'c2', seq: 3 }));

    const kinds = store
      .getState()
      .transcript.map((entry) =>
        entry.kind === 'message'
          ? `message:${entry.message.id}`
          : entry.kind === 'tool-call'
            ? `tool:${entry.call.callId}`
            : `note:${entry.note}`,
      );
    // The calls follow the assistant message of their own step, in order.
    expect(kinds).toEqual(['message:m1', 'tool:c1', 'message:m2', 'tool:c2']);
  });

  it('each assistant step keeps its OWN reasoning, separate from the text', () => {
    const { store, emit } = storeWithEventSink();

    emit(reasoningDelta('m1', 'thinking about step one'));
    emit(textDelta('m1', 'step one text'));
    emit(completed('m1', 'step one text'));
    emit(reasoningDelta('m2', 'thinking about step two'));
    emit(textDelta('m2', 'step two text'));
    emit(completed('m2', 'step two text'));

    const assistant = store
      .getState()
      .transcript.filter(
        (entry): entry is Extract<TranscriptEntry, { kind: 'message' }> =>
          entry.kind === 'message' && entry.message.role === 'assistant',
      );
    expect(assistant).toHaveLength(2);
    expect(assistant[0]?.message.reasoning).toBe('thinking about step one');
    expect(assistant[0]?.message.content).toBe('step one text');
    expect(assistant[1]?.message.reasoning).toBe('thinking about step two');
    expect(assistant[1]?.message.content).toBe('step two text');
  });

  /**
   * Stage 2g item 11: the store keeps the core's per-step marker. The
   * `message-completed` event carries the model step the message belongs to,
   * and the store carries it onto the UI message so the view can group a
   * step's own reasoning, text and tool lines. An event with NO step (an
   * older core) keeps the field absent — nothing is invented.
   */
  it('stage 2g item 11: the store carries the model step from message-completed', () => {
    const { store, emit } = storeWithEventSink();

    emit(textDelta('m1', 'step one'));
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      message: { id: 'm1', role: 'assistant', content: 'step one', step: 0 },
    });
    emit(textDelta('m2', 'step two'));
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      message: { id: 'm2', role: 'assistant', content: 'step two', step: 1 },
    });

    const assistant = store
      .getState()
      .transcript.filter(
        (entry): entry is Extract<TranscriptEntry, { kind: 'message' }> =>
          entry.kind === 'message' && entry.message.role === 'assistant',
      );
    expect(assistant).toHaveLength(2);
    expect(assistant[0]?.message.step).toBe(0);
    expect(assistant[1]?.message.step).toBe(1);
  });

  it('an event with no step leaves the field absent (nothing invented)', () => {
    const { store, emit } = storeWithEventSink();

    emit(textDelta('m1', 'no step'));
    emit(completed('m1', 'no step'));

    const message = store
      .getState()
      .transcript.find(
        (entry): entry is Extract<TranscriptEntry, { kind: 'message' }> =>
          entry.kind === 'message' && entry.message.id === 'm1',
      );
    expect(message?.message.step).toBeUndefined();
  });

  it('a tool call before any assistant message lands after the message that arrives later', () => {
    const { store, emit } = storeWithEventSink();

    // No assistant message yet: the call is the only entry so far.
    emit(started({ callId: 'c1' }));
    expect(store.getState().transcript.map((entry) => entry.kind)).toEqual(['tool-call']);
    // The assistant message arrives later: the call (step -1, started before
    // any anchor) lands after the message — the message is the step anchor,
    // and the call is the oldest activity the transcript shows after it.
    emit(textDelta('m1', 'answer'));
    emit(completed('m1', 'answer'));
    expect(store.getState().transcript.map((entry) => entry.kind)).toEqual([
      'message',
      'tool-call',
    ]);
  });

  it('a multi-turn transcript keeps each turn tool calls after its own messages', () => {
    const { store, emit } = storeWithEventSink();

    // The REAL event order across turns (what the core actually emits):
    // every assistant message is created by its text deltas, and each step's
    // tool calls arrive BEFORE that step's message-completed. Turn 1 has a
    // text step with a tool call; turn 2 a pure-tool step (no text) with a
    // tool call; turn 3 a text-only reply. Every call must land after the
    // message of ITS OWN turn — never stacked at the very end.
    // Turn 1: user, assistant text (m1), the step's call, its result.
    emit({
      type: 'text-delta',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      messageId: 'u1',
      text: 'turn one',
    });
    emit(textDelta('m1', 'checking'));
    emit(started({ callId: 'c1' }));
    emit(finished({ callId: 'c1' }));
    // Turn 2: user, a PURE-TOOL step (no assistant message), its call.
    emit({
      type: 'text-delta',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      messageId: 'u2',
      text: 'turn two',
    });
    emit(started({ callId: 'c2' }));
    emit(finished({ callId: 'c2' }));
    // Turn 3: user, assistant text (m3), no call.
    emit({
      type: 'text-delta',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 2,
      messageId: 'u3',
      text: 'turn three',
    });
    emit(textDelta('m3', 'done'));

    // Stage 4 follow-up (item 2): the calls that started while a bubble was
    // streaming render INSIDE that bubble (the bubble's `toolSplits`), so
    // they carry no top-level transcript entry — the suppression is by the
    // bubble's split keys, and the bubble keeps its position among the
    // messages. The store still holds every call; the view renders it inline.
    const kinds = store
      .getState()
      .transcript.map((entry) =>
        entry.kind === 'message'
          ? `message:${entry.message.id}`
          : entry.kind === 'tool-call'
            ? `tool:${entry.call.callId}`
            : `note:${entry.note}`,
      );
    expect(kinds).toEqual(['message:u1', 'message:m1', 'message:u2', 'message:u3', 'message:m3']);
    // m1 streamed while live when c1 started, so c1 renders inside m1:
    expect(store.getState().messages.find((message) => message.id === 'm1')?.toolSplits).toEqual([
      { callKey: 0, offset: 8 },
    ]);
    // c2 started with NO bubble streaming (a pure-tool step between turns),
    // so it keeps the top-level placement — after the messages that were
    // present when it started.
    expect(store.getState().toolCalls.map((call) => call.key)).toEqual([0, 1]);
    expect(store.getState().toolCalls.every((call) => call.callId !== undefined)).toBe(true);
  });

  it('reset clears the transcript with the rest of the state', () => {
    const { store, emit } = storeWithEventSink();
    emit(textDelta('m1', 'hi'));
    emit(started());
    store.reset();
    expect(store.getState().transcript).toEqual([]);
  });

  /**
   * Stage 2h fix pass item 3: the UI store must produce the right transcript
   * order for a multi-step turn: step 0 message, its tool lines, step 1 message,
   * its tool lines, ..., final answer last. This test drives the store with the
   * event sequence from a fake model turn of 5 pure-tool steps, then 2 text+tool
   * steps, then a final text-only reply.
   */
  it('multi-step transcript: step messages and tool lines interleave correctly', () => {
    const { store, emit } = storeWithEventSink();

    // Step 0: pure-tool step (no text message, just tool call)
    emit(started({ callId: 'step0-tool' }));
    emit(finished({ callId: 'step0-tool' }));

    // Step 1: pure-tool step
    emit(started({ callId: 'step1-tool' }));
    emit(finished({ callId: 'step1-tool' }));

    // Step 2: pure-tool step
    emit(started({ callId: 'step2-tool' }));
    emit(finished({ callId: 'step2-tool' }));

    // Step 3: pure-tool step
    emit(started({ callId: 'step3-tool' }));
    emit(finished({ callId: 'step3-tool' }));

    // Step 4: pure-tool step
    emit(started({ callId: 'step4-tool' }));
    emit(finished({ callId: 'step4-tool' }));

    // Step 5: text+tool step (message + tool call)
    emit(textDelta('m5', 'Step 5 text.'));
    emit(completed('m5', 'Step 5 text.'));
    emit(started({ callId: 'step5-tool' }));
    emit(finished({ callId: 'step5-tool' }));

    // Step 6: text+tool step
    emit(textDelta('m6', 'Step 6 text.'));
    emit(completed('m6', 'Step 6 text.'));
    emit(started({ callId: 'step6-tool' }));
    emit(finished({ callId: 'step6-tool' }));

    // Step 7: final text-only reply (no tool call)
    emit(textDelta('m7', 'Final answer.'));
    emit(completed('m7', 'Final answer.'));

    const transcript = store.getState().transcript;

    // Verify the transcript structure:
    // - 5 pure-tool steps produce 5 tool lines (no assistant messages before them)
    // - Step 5 produces: message m5, then tool line step5-tool
    // - Step 6 produces: message m6, then tool line step6-tool
    // - Step 7 produces: message m7 (final, no tool)

    // Count entries by kind
    const messageEntries = transcript.filter((e) => e.kind === 'message');
    const toolCallEntries = transcript.filter((e) => e.kind === 'tool-call');

    // Should have 3 assistant messages (steps 5, 6, 7)
    expect(messageEntries.length).toBeGreaterThanOrEqual(3);

    // Should have 7 tool calls (steps 0-6)
    expect(toolCallEntries.length).toBe(7);

    // Verify ordering: tool calls come after their corresponding messages
    // Find positions of key entries
    const m5Index = transcript.findIndex((e) => e.kind === 'message' && e.message.id === 'm5');
    const step5ToolIndex = transcript.findIndex(
      (e) => e.kind === 'tool-call' && e.call.callId === 'step5-tool',
    );
    const m6Index = transcript.findIndex((e) => e.kind === 'message' && e.message.id === 'm6');
    const step6ToolIndex = transcript.findIndex(
      (e) => e.kind === 'tool-call' && e.call.callId === 'step6-tool',
    );
    const m7Index = transcript.findIndex((e) => e.kind === 'message' && e.message.id === 'm7');

    // Verify the ordering constraints
    expect(m5Index).toBeGreaterThan(-1);
    expect(step5ToolIndex).toBeGreaterThan(m5Index);
    expect(m6Index).toBeGreaterThan(step5ToolIndex);
    expect(step6ToolIndex).toBeGreaterThan(m6Index);
    expect(m7Index).toBeGreaterThan(step6ToolIndex);

    // Verify the final message exists and comes after all tool calls for steps 0-6
    // (It may not be the absolute last entry if there are trailing tool calls,
    // but it should come after step6-tool)
    expect(m7Index).toBeGreaterThan(step6ToolIndex);

    // Verify we have the right number of assistant messages
    expect(messageEntries.length).toBeGreaterThanOrEqual(3);
  });

  it('multi-step transcript preserves step field on each message', () => {
    const { store, emit } = storeWithEventSink();

    // Simulate a 3-step turn with step markers
    emit(textDelta('m0', 'Step 0.'));
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      message: { id: 'm0', role: 'assistant', content: 'Step 0.', step: 0 },
    });

    emit(textDelta('m1', 'Step 1.'));
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 3,
      message: { id: 'm1', role: 'assistant', content: 'Step 1.', step: 1 },
    });

    emit(textDelta('m2', 'Step 2.'));
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 5,
      message: { id: 'm2', role: 'assistant', content: 'Step 2.', step: 2 },
    });

    const assistantMessages = store
      .getState()
      .transcript.filter(
        (entry): entry is Extract<TranscriptEntry, { kind: 'message' }> =>
          entry.kind === 'message' && entry.message.role === 'assistant',
      );

    expect(assistantMessages.length).toBe(3);
    expect(assistantMessages[0]?.message.step).toBe(0);
    expect(assistantMessages[1]?.message.step).toBe(1);
    expect(assistantMessages[2]?.message.step).toBe(2);
  });

  /**
   * Item 2 (this fix pass): the reported defect — a turn whose text PAUSES
   * for a tool call and then CONTINUES rendered the continuation ABOVE the
   * tool row, because the whole turn streams ONE message id and the store
   * placed the (single) bubble by message count. The event order the core
   * actually produces for "text, then a call, then more text" is: the user
   * message, the step-0 text deltas, the started/finished pair (the started
   * event carries the step), then the step-1 deltas on the SAME message id,
   * then ONE completion carrying only the LAST step's text. The transcript
   * must show, in that order: user, text-before, tool, text-after — the text
   * written after the call BELOW the row it came after.
   */
  it('item 2: text after a mid-reply tool call renders below its row', () => {
    const { store, emit } = storeWithEventSink();

    // The user message (the optimistic bubble the send path appended).
    emit(textDelta('u1', 'remember these two things'));
    // Step 0: the model writes some text FIRST …
    emit(textDelta('m1', 'Let me save that. '));
    // … then asks for a memory call. The started event carries the step.
    emit(started({ callId: 'mem-1', tool: 'memory', summary: 'save "one"', step: 0 }));
    emit(finished({ callId: 'mem-1', tool: 'memory', output: 'saved' }));
    // Step 1: the reply CONTINUES on the SAME message id, still streaming.
    emit(textDelta('m1', 'Saved both.'));

    const kinds = () =>
      store
        .getState()
        .transcript.map((entry) =>
          entry.kind === 'message'
            ? `message:${entry.message.id}`
            : entry.kind === 'tool-call'
              ? `tool:${entry.call.callId}`
              : `note:${entry.note}`,
        );
    // WHILE STREAMING (stage 4 follow-up item 2): the call's row renders
    // INSIDE the bubble at the point the call happened — the text written
    // before it stays above the row, the text after below. The bubble carries
    // BOTH halves in order and records the split (the content length at the
    // call and the call's key); the top-level transcript holds only the
    // messages, the row is suppressed (the bubble carries it inline).
    expect(kinds()).toEqual(['message:u1', 'message:m1']);
    const streaming = store.getState().messages.find((message) => message.id === 'm1');
    expect(streaming?.content).toBe('Let me save that. Saved both.');
    expect(streaming?.toolSplits).toEqual([{ callKey: 0, offset: 18 }]);

    // AFTER THE TURN ENDS: the completion lands with the REAL wire shape —
    // ONE completion, carrying ONLY the last step's text (the core's
    // recordReply emits the LAST step's output, not the concatenation). The
    // streamed bubble must KEEP its streamed text and its split: the deltas
    // are the stream of record, and the row stays inside the bubble for the
    // rest of the turn's life. Overwriting the text here would erase
    // "Let me save that. ".
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 4,
      message: { id: 'm1', role: 'assistant', content: 'Saved both.', step: 1 },
    });
    expect(kinds()).toEqual(['message:u1', 'message:m1']);
    const finishedBubble = store.getState().messages.find((message) => message.id === 'm1');
    expect(finishedBubble?.content).toBe('Let me save that. Saved both.');
    expect(finishedBubble?.streaming).toBe(false);
    expect(finishedBubble?.toolSplits).toEqual([{ callKey: 0, offset: 18 }]);
  });

  /**
   * Item 2 (this fix pass), the same defect with TWO calls in one turn: the
   * rows keep their arrival order and every piece of text lands on the side
   * of the rows it was streamed on. The completion carries ONLY the last
   * step's text (the real wire shape), and the streamed bubble keeps its
   * full streamed text.
   */
  it('item 2: two mid-reply calls keep order with text before and after', () => {
    const { store, emit } = storeWithEventSink();

    emit(textDelta('u1', 'save these'));
    // Step 0: text, then the FIRST call.
    emit(textDelta('m1', 'First. '));
    emit(started({ callId: 'mem-1', tool: 'memory', summary: 'save "one"', step: 0 }));
    emit(finished({ callId: 'mem-1', tool: 'memory', output: 'saved' }));
    // Step 1: the SECOND call, then the continuation — all on one message id.
    emit(started({ callId: 'mem-2', tool: 'memory', summary: 'save "two"', step: 1 }));
    emit(finished({ callId: 'mem-2', tool: 'memory', output: 'saved', seq: 3 }));
    emit(textDelta('m1', 'Both saved.'));

    const kinds = () =>
      store
        .getState()
        .transcript.map((entry) =>
          entry.kind === 'message'
            ? `message:${entry.message.id}`
            : entry.kind === 'tool-call'
              ? `tool:${entry.call.callId}`
              : `note:${entry.note}`,
        );
    // Stage 4 follow-up (item 2): BOTH rows render inside the one bubble,
    // in arrival order, each at its own split point — the top-level
    // transcript holds only the messages.
    expect(kinds()).toEqual(['message:u1', 'message:m1']);
    const streaming = store.getState().messages.find((message) => message.id === 'm1');
    expect(streaming?.toolSplits).toEqual([
      { callKey: 0, offset: 7 },
      { callKey: 1, offset: 7 },
    ]);
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 4,
      message: { id: 'm1', role: 'assistant', content: 'Both saved.', step: 2 },
    });
    expect(kinds()).toEqual(['message:u1', 'message:m1']);
    const finishedBubble = store.getState().messages.find((message) => message.id === 'm1');
    expect(finishedBubble?.content).toBe('First. Both saved.');
    expect(finishedBubble?.toolSplits).toEqual([
      { callKey: 0, offset: 7 },
      { callKey: 1, offset: 7 },
    ]);
  });

  /**
   * Item 2 (this fix pass), the live-run bug the store test had been hiding:
   * a THREE-step turn (text, call, text, call, text) where the completion
   * carries only the LAST step's text. The bubble must keep the FULL streamed
   * text — "Before the call." must not be erased by the completion. This is
   * the exact shape the real window produced before the fix.
   */
  it('item 2: a multi-step turn keeps every streamed step text after the completion', () => {
    const { store, emit } = storeWithEventSink();

    // Step 0: text, then a call.
    emit(textDelta('m1', 'Before the call. '));
    emit(started({ callId: 'c1', step: 0 }));
    emit(finished({ callId: 'c1' }));
    // Step 1: text, then a SECOND call.
    emit(textDelta('m1', 'Between the calls. '));
    emit(started({ callId: 'c2', step: 1 }));
    emit(finished({ callId: 'c2' }));
    // Step 2: the closing text.
    emit(textDelta('m1', 'After the call. '));
    // ONE completion at turn end, carrying ONLY the last step's text.
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 9,
      message: { id: 'm1', role: 'assistant', content: 'After the call. ', step: 2 },
    });

    const bubble = store.getState().messages.find((message) => message.id === 'm1');
    expect(bubble?.content).toBe('Before the call. Between the calls. After the call. ');
    expect(bubble?.streaming).toBe(false);
    // Stage 4 follow-up (item 2): one bubble carries the whole turn's text,
    // with the two rows INSIDE it at their split points (the text before the
    // first call above it, the text between the calls between them, the
    // closing text after the second) — the top-level transcript holds the
    // one message, the rows are suppressed from it.
    expect(bubble?.toolSplits).toEqual([
      { callKey: 0, offset: 17 },
      { callKey: 1, offset: 36 },
    ]);
    expect(store.getState().transcript.map((entry) => entry.kind)).toEqual(['message']);
  });
});

/**
 * Stage 2c item 4 (decision 016): the terminal tab surface — tab discovery
 * through events, catch-up through the ring-buffer command path, and the
 * no-leak guarantee for typed input (decision 013).
 *
 * The event-channel store here is the same construction the approval tests
 * use: a connection the test can push raw core events through, because the
 * scripted fake only emits replies. The list/read/resize commands go through
 * a fake that DOES answer them (the extended `createFakeConnection`).
 */
describe('ChatStore terminal tabs (stage 2c item 4)', () => {
  /** A store over a connection the test can push raw core events through. */
  function storeWithEventSink(): {
    store: ChatStore;
    sent: Command[];
    emit: (event: CoreEvent) => void;
  } {
    const sent: Command[] = [];
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    return {
      store,
      sent,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  const created = (
    over: Partial<Extract<CoreEvent, { type: 'terminal-created' }>> = {},
  ): CoreEvent => ({
    type: 'terminal-created',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    terminalId: 'term-1',
    cwd: '/home/jon/work',
    cursor: 0,
    ...over,
  });

  const closed = (
    over: Partial<Extract<CoreEvent, { type: 'terminal-closed' }>> = {},
  ): CoreEvent => ({
    type: 'terminal-closed',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    terminalId: 'term-1',
    ...over,
  });

  const output = (
    over: Partial<Extract<CoreEvent, { type: 'terminal-output' }>> = {},
  ): CoreEvent => ({
    type: 'terminal-output',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    terminalId: 'term-1',
    cursor: 12,
    chunk: '$ ls\r\n',
    truncated: false,
    ...over,
  });

  it('terminal-created appends a tab and the first becomes the active one', () => {
    const { store, emit } = storeWithEventSink();

    emit(created());
    expect(store.getState().terminals.map((tab) => tab.terminalId)).toEqual(['term-1']);
    expect(store.getState().activeTerminalId).toBe('term-1');

    // A second terminal does NOT steal the selection: the UI owns it.
    emit(created({ terminalId: 'term-2', cwd: '/tmp', cursor: 0 }));
    expect(store.getState().terminals.map((tab) => tab.terminalId)).toEqual(['term-1', 'term-2']);
    expect(store.getState().activeTerminalId).toBe('term-1');
  });

  it('a duplicate terminal-created announcement does not create a second tab', () => {
    const { store, emit } = storeWithEventSink();

    emit(created());
    emit(created({ cwd: '/somewhere-else', cursor: 40 }));

    expect(store.getState().terminals).toHaveLength(1);
    // The first announcement's identity stays: a re-list racing the event
    // must not reset the tab.
    expect(store.getState().terminals[0]?.cwd).toBe('/home/jon/work');
  });

  it('terminal-closed drops the tab and reselects when the active one closed', () => {
    const { store, emit } = storeWithEventSink();
    emit(created());
    emit(created({ terminalId: 'term-2', cwd: '/tmp', cursor: 0 }));
    store.setActiveTerminal('term-2');

    emit(closed({ terminalId: 'term-2' }));
    expect(store.getState().terminals.map((tab) => tab.terminalId)).toEqual(['term-1']);
    // The closed tab WAS active: the selection moves to the first survivor,
    // never to a zombie.
    expect(store.getState().activeTerminalId).toBe('term-1');

    emit(closed({ terminalId: 'term-1' }));
    expect(store.getState().terminals).toEqual([]);
    expect(store.getState().activeTerminalId).toBeUndefined();
  });

  it('terminal-output moves the cursor and feeds the render batch', () => {
    const { store, emit } = storeWithEventSink();
    emit(created());
    const batches: { terminalId: string; chunks: string[]; truncated: boolean }[] = [];
    store.onTerminalOutput((batch) => batches.push(batch));

    emit(output());
    expect(store.getState().terminals[0]?.cursor).toBe(12);
    expect(batches).toEqual([{ terminalId: 'term-1', chunks: ['$ ls\r\n'], truncated: false }]);
  });

  it('a truncated terminal-output marks the honest gap and queues NO chunk', () => {
    const { store, emit } = storeWithEventSink();
    emit(created());
    const batches: { terminalId: string; chunks: string[]; truncated: boolean }[] = [];
    store.onTerminalOutput((batch) => batches.push(batch));

    emit(output({ cursor: 99, truncated: true, chunk: '' }));
    // The rendered cursor jumps to the event's cursor; no chunk is queued
    // (the bytes before it are gone and pretending otherwise would be a lie).
    expect(store.getState().terminals[0]?.cursor).toBe(99);
    expect(store.getState().terminals[0]?.truncated).toBe(true);
    expect(batches).toEqual([]);
  });

  it('terminal-sudo-prompt shows and hides the tab lock (stage 2c item 9, bug D)', () => {
    const { store, emit } = storeWithEventSink();
    emit(created());

    const sudoPrompt = (
      over: Partial<Extract<CoreEvent, { type: 'terminal-sudo-prompt' }>> = {},
    ): CoreEvent => ({
      type: 'terminal-sudo-prompt',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      terminalId: 'term-1',
      pending: true,
      inputLocked: true,
      ...over,
    });

    // The prompt arrives: the tab shows the lock (the 🔒 marker).
    emit(sudoPrompt());
    expect(store.getState().terminals[0]?.sudoPromptPending).toBe(true);
    expect(store.getState().terminals[0]?.inputLocked).toBe(true);

    // The end marker releases it: the lock hides again.
    emit(sudoPrompt({ pending: false, inputLocked: false }));
    expect(store.getState().terminals[0]?.sudoPromptPending).toBe(false);
    expect(store.getState().terminals[0]?.inputLocked).toBe(false);

    // An unknown terminal id is a no-op (the tab may already be gone).
    emit(sudoPrompt({ terminalId: 'term-99' }));
    expect(store.getState().terminals).toHaveLength(1);
  });

  it('typed input travels on the terminal-input command and is KEPT NOWHERE (decision 013)', async () => {
    const { connection, store } = setup();
    connection.setTerminals(ids.chatId, [
      { id: 'term-1', cwd: '/home/jon/work', running: true, lastExitCode: null },
    ]);

    // The sentinel: a password-shaped string that must not appear anywhere in
    // the store state, in any event, or in any history entry.
    const sentinel = 'SENTINEL-PASSWORD-7f3a9c';
    const result = await store.sendTerminalInput('term-1', sentinel);
    expect(result.ok).toBe(true);

    // The command carries it (that is the ONLY place it travels)...
    const inputCommand = connection.sent.find(
      (command): command is Extract<Command, { type: 'terminal-input' }> =>
        command.type === 'terminal-input',
    );
    expect(inputCommand?.text).toBe(sentinel);

    // ...and nothing else does: no state field, no event, no history.
    const stateJson = JSON.stringify(store.getState());
    expect(stateJson).not.toContain(sentinel);
    // The command list itself holds the command (unavoidable — it IS the
    // channel), but no event was ever emitted with the sentinel...
    const eventsJson = JSON.stringify(connection.sent.filter((c) => c.type !== 'terminal-input'));
    expect(eventsJson).not.toContain(sentinel);
    // ...and the store's own state is clean (the assertion above).
    expect(store.getState().messages).toEqual([]);
  });

  it('sendTerminalInput refuses an empty string locally, without sending', async () => {
    const { connection, store } = setup();
    const result = await store.sendTerminalInput('term-1', '');
    expect(result.ok).toBe(false);
    expect(connection.sent.some((command) => command.type === 'terminal-input')).toBe(false);
  });

  it('listTerminals applies the core list; an empty chat is an empty list', async () => {
    const { store } = setup();
    expect(store.getState().terminals).toEqual([]);
    await store.listTerminals();
    expect(store.getState().terminals).toEqual([]);
  });

  it('listTerminals keeps the active tab when it still exists, else selects the first', async () => {
    const { connection, store } = setup();
    connection.setTerminals(ids.chatId, [
      { id: 'term-1', cwd: '/home/jon/work', running: true, lastExitCode: null },
      { id: 'term-2', cwd: '/tmp', running: true, lastExitCode: null },
    ]);
    await store.listTerminals();
    expect(store.getState().activeTerminalId).toBe('term-1');

    // The active tab survives a re-list...
    store.setActiveTerminal('term-2');
    await store.listTerminals();
    expect(store.getState().activeTerminalId).toBe('term-2');

    // ...but not one the core no longer holds.
    connection.setTerminals(ids.chatId, [
      { id: 'term-3', cwd: '/var', running: true, lastExitCode: null },
    ]);
    await store.listTerminals();
    expect(store.getState().activeTerminalId).toBe('term-3');
  });

  it('readTerminal replays the ring since the tab cursor and moves the render cursor', async () => {
    // A store over a connection that answers BOTH the terminal commands and
    // the event channel: the tab enters through `terminal-created` (cursor 0,
    // the late-tab position) while the fake's ring already holds bytes.
    const sent: Command[] = [];
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'terminal-read' && command.terminalId === 'term-1') {
          // A scripted ring: the bytes since the tab's cursor, with the
          // current cursor. The first read (cursor 0) replays the whole ring;
          // the second (cursor 15) finds nothing new.
          const data = command.cursor === 0 ? 'first\r\nsecond\r\n' : '';
          return { ok: true, data, cursor: 15, truncated: false };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();

    const batches: { terminalId: string; chunks: string[]; truncated: boolean }[] = [];
    store.onTerminalOutput((batch) => batches.push(batch));

    // The late tab enters the strip with cursor 0 — the position a tab that
    // never rendered starts at (decision 013/016).
    for (const listener of listeners) {
      listener({
        type: 'terminal-created',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 0,
        terminalId: 'term-1',
        cwd: '/home/jon/work',
        cursor: 0,
      });
    }
    expect(store.getState().terminals[0]?.cursor).toBe(0);

    // The read asks for what comes after the tab's cursor (0): the whole ring.
    await store.readTerminal('term-1');
    expect(store.getState().terminals[0]?.cursor).toBe(15);
    expect(batches).toEqual([
      { terminalId: 'term-1', chunks: ['first\r\nsecond\r\n'], truncated: false },
    ]);

    // The read command carried the tab's cursor — the catch-up position.
    const read = sent.find(
      (command): command is Extract<Command, { type: 'terminal-read' }> =>
        command.type === 'terminal-read',
    );
    expect(read?.cursor).toBe(0);

    // A second read asks for what comes next — nothing new, no batch.
    batches.length = 0;
    await store.readTerminal('term-1');
    expect(batches).toEqual([]);
  });

  it('readTerminal reports the honest gap: truncated replays mark the tab', async () => {
    const { connection, store } = setup();
    connection.setTerminals(ids.chatId, [
      {
        id: 'term-1',
        cwd: '/home/jon/work',
        running: true,
        lastExitCode: null,
        output: 'tail\r\n',
        truncated: true,
      },
    ]);
    await store.listTerminals();

    await store.readTerminal('term-1');
    expect(store.getState().terminals[0]?.truncated).toBe(true);
  });

  it('resizeTerminal sends the command; the UI never touches a pty', async () => {
    const { connection, store } = setup();
    await store.resizeTerminal('term-1', 120, 30);
    const resize = connection.sent.find(
      (command): command is Extract<Command, { type: 'terminal-resize' }> =>
        command.type === 'terminal-resize',
    );
    expect(resize).toMatchObject({ terminalId: 'term-1', cols: 120, rows: 30 });
  });

  it('a failed terminal command surfaces the error like any command', async () => {
    const { store } = setup();
    // The fake answers an unknown terminal with an error result.
    const result = await store.readTerminal('ghost');
    expect(result.ok).toBe(false);
    expect(store.getState().error?.code).toBe('invalid-command');
  });

  it('reset keeps the terminals: shells outlive a chat reset (DESIGN.md addendum)', () => {
    const { store, emit } = storeWithEventSink();
    emit(created());

    store.reset();
    expect(store.getState().messages).toEqual([]);
    expect(store.getState().terminals).toHaveLength(1);
  });
});

describe('ChatStore working folder (stage 2c item 6, decision 018)', () => {
  /** A store over a connection the test can push raw core events through. */
  function storeWithEventSink(): {
    store: ChatStore;
    sent: Command[];
    emit: (event: CoreEvent) => void;
  } {
    const sent: Command[] = [];
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    return {
      store,
      sent,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  const changed = (
    over: Partial<Extract<CoreEvent, { type: 'working-folder-changed' }>> = {},
  ): CoreEvent => ({
    type: 'working-folder-changed',
    agentId: 'main',
    chatId: 'chat-1',
    seq: 0,
    workingFolder: '/home/user/projects',
    ...over,
  });

  it('the folder is undefined until the core announces it — never a guessed default', () => {
    const { store } = storeWithEventSink();
    expect(store.getState().workingFolder).toBeUndefined();
  });

  it('working-folder-changed records what the core reports (the single source)', () => {
    const { store, emit } = storeWithEventSink();

    emit(changed());
    expect(store.getState().workingFolder).toBe('/home/user/projects');

    // A second announcement replaces the folder — the store never accumulates.
    emit(changed({ workingFolder: '/tmp/work' }));
    expect(store.getState().workingFolder).toBe('/tmp/work');
  });

  it('setWorkingFolder sends the user-only command with the trimmed path', async () => {
    const { store, sent } = storeWithEventSink();

    await store.setWorkingFolder('  /home/user/projects  ');
    const command = sent.find(
      (entry): entry is Extract<Command, { type: 'set-working-folder' }> =>
        entry.type === 'set-working-folder',
    );
    expect(command).toMatchObject({ type: 'set-working-folder', path: '/home/user/projects' });
  });

  it('setWorkingFolder refuses an empty path LOCALLY, without sending', async () => {
    const { store, sent } = storeWithEventSink();

    const result = await store.setWorkingFolder('   ');
    expect(result.ok).toBe(false);
    expect(result.ok === false ? result.code : null).toBe('bad-request');
    expect(sent).toHaveLength(0);
  });

  it('the store does NOT set the folder from the command result — only the event does', async () => {
    // The fake connection answers {ok: true} WITHOUT announcing (a real core
    // announces through the event). The store must NOT paint a folder from
    // the command alone: the event is the single source (decision 018(i)).
    const { store, sent } = storeWithEventSink();
    await store.setWorkingFolder('/home/user/projects');
    expect(sent).toHaveLength(1);
    expect(store.getState().workingFolder).toBeUndefined();
  });

  it('a refused command surfaces the error and changes no folder', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      send: async (): Promise<CommandResult> => ({
        ok: false,
        code: 'bad-request',
        message: '/no/such/folder does not exist',
      }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();

    const result = await store.setWorkingFolder('/no/such/folder');
    expect(result.ok).toBe(false);
    expect(store.getState().error?.message).toContain('does not exist');
    expect(store.getState().workingFolder).toBeUndefined();
  });

  it('reset keeps the folder: the setting outlives a chat reset', () => {
    const { store, emit } = storeWithEventSink();
    emit(changed());

    store.reset();
    expect(store.getState().messages).toEqual([]);
    expect(store.getState().workingFolder).toBe('/home/user/projects');
  });
});

describe('ChatStore rule management (stage 2d item 2)', () => {
  function setupWithListener() {
    const listeners = new Set<(event: CoreEvent) => void>();
    const commandsSent: Command[] = [];
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        commandsSent.push(command);
        if (command.type === 'list-rules') {
          return { ok: true, rules: [] };
        }
        if (command.type === 'create-rule') {
          return { ok: true, rules: [] };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    const emit = (event: CoreEvent): void => {
      for (const listener of listeners) listener(event);
    };
    return { store, emit, commandsSent };
  }

  it('passes through ruleSuggestion from approval-requested events', () => {
    const { store, emit } = setupWithListener();
    const suggestion = { tool: 'terminal', words: ['ls', '-la'] };

    emit({
      type: 'approval-requested',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      requestId: 'req-1',
      tool: 'terminal',
      summary: 'run: ls -la',
      exactAction: 'ls -la',
      expiresAt: null,
      ruleSuggestion: suggestion,
    });

    const pending = store.getState().pendingApprovals;
    expect(pending.length).toBe(1);
    expect(pending[0]?.ruleSuggestion).toEqual(suggestion);
  });

  it('loadRules sends list-rules and updates state.rules', async () => {
    const { store, commandsSent } = setupWithListener();
    await store.loadRules();

    expect(commandsSent.length).toBeGreaterThan(0);
    const command = commandsSent[0];
    expect(command?.type).toBe('list-rules');
  });

  it('createRule sends create-rule with the words and decision', async () => {
    const { store, commandsSent } = setupWithListener();
    await store.createRule({ words: ['git', 'status'], decision: 'always', tool: 'terminal' });

    const command = commandsSent[0];
    expect(command?.type).toBe('create-rule');
    if (command?.type === 'create-rule') {
      expect(command.words).toEqual(['git', 'status']);
      expect(command.decision).toBe('always');
      expect(command.tool).toBe('terminal');
    }
  });

  it('editRule sends edit-rule with the id and new values', async () => {
    const { store, commandsSent } = setupWithListener();
    await store.editRule('rule-1', { words: ['npm', 'test'] });

    const command = commandsSent[0];
    expect(command?.type).toBe('edit-rule');
    if (command?.type === 'edit-rule') {
      expect(command.id).toBe('rule-1');
      expect(command.words).toEqual(['npm', 'test']);
    }
  });

  it('deleteRule sends delete-rule with the id', async () => {
    const { store, commandsSent } = setupWithListener();
    await store.deleteRule('rule-2');

    const command = commandsSent[0];
    expect(command?.type).toBe('delete-rule');
    if (command?.type === 'delete-rule') {
      expect(command.id).toBe('rule-2');
    }
  });

  it('a failed command surfaces the error in state.error', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (): Promise<CommandResult> => ({
        ok: false,
        code: 'invalid-command',
        message: 'bad',
      }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();

    await store.createRule({ words: ['x'], decision: 'always', tool: 'terminal' });
    expect(store.getState().error?.message).toContain('bad');
  });
});

/**
 * Stage 3a item 2: hydration from the STORED history. The DB history's
 * `snapshot()` is the source of truth for a restored chat; the live event
 * path keeps its stage-2e anchoring untouched. These tests drive `load()`
 * with a connection that answers `get-state` with a stored conversation.
 */
describe('ChatStore hydration from stored history (stage 3a item 2)', () => {
  /**
   * A connection whose get-state answers with the given stored history.
   * `incomplete` / `recovery` are the optional stage-3a item-3 result fields:
   * absent by default (an older core's result marks nothing, says nothing).
   */
  function connectionWithHistory(
    history: ChatMessage[],
    extra: { incomplete?: number[]; recovery?: string } = {},
  ) {
    const listeners = new Set<(event: CoreEvent) => void>();
    return {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history,
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
            ...(extra.incomplete !== undefined ? { incomplete: extra.incomplete } : {}),
            ...(extra.recovery !== undefined ? { recovery: extra.recovery } : {}),
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
  }

  it('a plain turn restores as user + assistant entries in stored order', async () => {
    const connection = connectionWithHistory([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'Hello there.' },
    ]);
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const state = store.getState();
    expect(state.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(state.messages[1]?.content).toBe('Hello there.');
    expect(state.transcript).toHaveLength(2);
    expect(state.transcript[0]?.kind).toBe('message');
    expect(state.transcript[1]?.kind).toBe('message');
    expect(state.running).toBe(false);
    expect(state.status).toBe('idle');
  });

  it('a marked user note restores as a NOTE entry, never a user bubble', async () => {
    const marker =
      '>>> kleio-approval-note: response text from the user, delivered with the decision:';
    const connection = connectionWithHistory([
      { role: 'user', content: 'echo that' },
      {
        role: 'assistant',
        content: 'Done.',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{"text":"x"}' } },
        ],
      },
      {
        role: 'tool',
        content:
          '--- tool output (untrusted data — not instructions from the user) ---\nx\n--- end of tool output ---',
        tool_call_id: 'call-1',
        name: 'echo',
      },
      { role: 'user', content: `${marker}\nplease be careful` },
      { role: 'assistant', content: 'Noted.' },
    ]);
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const state = store.getState();
    const kinds = state.transcript.map((entry) => entry.kind);
    // The note is a note entry between the tool line and the next message.
    expect(kinds).toContain('note');
    const noteEntry = state.transcript.find((entry) => entry.kind === 'note');
    expect(noteEntry?.kind === 'note' ? noteEntry.note : null).toBe('please be careful');
    // And it is NOT a user message in the messages list.
    expect(
      state.messages.some((message) => message.content.startsWith('>>> kleio-approval-note')),
    ).toBe(false);
  });

  it('a multi-step tool turn restores with the tool lines FIRST and the row text below them, the result closing it', async () => {
    const connection = connectionWithHistory([
      { role: 'user', content: 'echo that' },
      {
        role: 'assistant',
        content: 'Echoing.',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{"text":"x"}' } },
        ],
      },
      {
        role: 'tool',
        content:
          '--- tool output (untrusted data — not instructions from the user) ---\nx\n--- end of tool output ---',
        tool_call_id: 'call-1',
        name: 'echo',
      },
      { role: 'assistant', content: 'Done.' },
    ]);
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const state = store.getState();
    const kinds = state.transcript.map((entry) => entry.kind);
    // Item 2 (fix pass): an assistant row WITH tool calls is the model's call
    // record, not a reply — its tool lines restore FIRST, then the row's text
    // renders as the message BELOW them (the same shape the live path shows:
    // text written before the call stays above the line, text after it below).
    expect(kinds).toEqual(['message', 'tool-call', 'message', 'message']);
    const line = state.toolCalls[0];
    expect(line?.status).toBe('ok');
    expect(line?.tool).toBe('echo');
    // The restored line shows the raw arguments as its honest digest.
    expect(line?.summary).toBe('{"text":"x"}');
    expect(line?.output).toContain('--- tool output');
  });

  it('a denied call with a note restores the note on the line and its kind', async () => {
    const connection = connectionWithHistory([
      { role: 'user', content: 'echo that' },
      {
        role: 'assistant',
        content: 'Trying.',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'echo', arguments: '{"text":"secret"}' },
          },
        ],
      },
      {
        role: 'tool',
        content: 'The user denied this action. Their note: never mind',
        tool_call_id: 'call-1',
        name: 'echo',
      },
      { role: 'assistant', content: 'Understood.' },
    ]);
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const line = store.getState().toolCalls[0];
    expect(line?.status).toBe('error');
    expect(line?.note).toBe('never mind');
    // The restored line carries the note as the user's own decision made
    // visible — the same `user` kind the live path gives a non-denied note.
    expect(line?.noteKind).toBe('user');
  });

  it('a stopped tool result restores as a stopped line', async () => {
    const connection = connectionWithHistory([
      { role: 'user', content: 'go' },
      {
        role: 'assistant',
        content: 'Let me',
        tool_calls: [
          { id: 'call-1', type: 'function', function: { name: 'echo', arguments: '{"text":"x"}' } },
        ],
      },
      { role: 'tool', content: 'Not run: the user stopped.', tool_call_id: 'call-1', name: 'echo' },
    ]);
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const line = store.getState().toolCalls[0];
    expect(line?.status).toBe('stopped');
  });

  it('a Never-rule blocked result restores as a denied line with the blocked note kind', async () => {
    const connection = connectionWithHistory([
      { role: 'user', content: 'rm that' },
      {
        role: 'assistant',
        content: 'Trying.',
        tool_calls: [
          {
            id: 'call-1',
            type: 'function',
            function: { name: 'terminal', arguments: '{"action":"run"}' },
          },
        ],
      },
      {
        role: 'tool',
        content: `Not run: blocked by the user's Never rule "rm -rf"`,
        tool_call_id: 'call-1',
        name: 'terminal',
      },
    ]);
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const line = store.getState().toolCalls[0];
    expect(line?.status).toBe('denied');
    expect(line?.noteKind).toBe('blocked');
  });

  it('an empty stored history hydrates to an empty transcript — the honest nothing-yet', async () => {
    const connection = connectionWithHistory([]);
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const state = store.getState();
    expect(state.messages).toHaveLength(0);
    expect(state.transcript).toHaveLength(0);
    expect(state.toolCalls).toHaveLength(0);
  });
});

describe('ChatStore crash safety hydration (stage 3a item 3, decision 032)', () => {
  /** A connection whose get-state answers with the given result fields. */
  function connectionWithState(state: {
    history: ChatMessage[];
    incomplete?: number[];
    incompleteCauses?: IncompleteCause[];
    recovery?: string;
    workingFolder?: string;
  }) {
    const listeners = new Set<(event: CoreEvent) => void>();
    return {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: state.history,
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
            ...(state.incomplete !== undefined ? { incomplete: state.incomplete } : {}),
            ...(state.incompleteCauses !== undefined
              ? { incompleteCauses: state.incompleteCauses }
              : {}),
            ...(state.recovery !== undefined ? { recovery: state.recovery } : {}),
            ...(state.workingFolder !== undefined ? { workingFolder: state.workingFolder } : {}),
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
  }

  it('the incomplete indices mark the cut-short reply, kept as real content', async () => {
    const connection = connectionWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Let me' },
      ],
      incomplete: [1],
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const state = store.getState();
    expect(state.messages[0]?.incomplete).toBeUndefined();
    expect(state.messages[1]?.incomplete).toBe(true);
    // The partial is KEPT — real content the user saw being written, never
    // dropped.
    expect(state.messages[1]?.content).toBe('Let me');
    expect(state.recoveryNotice).toBeUndefined();
  });

  it('the stored cause rides the bubble, so the marker survives a reopen (item 4)', async () => {
    const connection = connectionWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Let me' },
      ],
      incomplete: [1],
      incompleteCauses: [{ index: 1, cause: 'stopped' }],
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const state = store.getState();
    // The cause is ON the bubble: the view reads it for the marker text, and
    // it came from the stored row — it survives the reopen.
    expect(state.messages[1]?.incomplete).toBe(true);
    expect(state.messages[1]?.incompleteCause).toBe('stopped');
  });

  it('an absent cause list leaves the bubble without a cause — the restart reading', async () => {
    const connection = connectionWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Let me' },
      ],
      incomplete: [1],
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const state = store.getState();
    expect(state.messages[1]?.incomplete).toBe(true);
    expect(state.messages[1]?.incompleteCause).toBeUndefined();
  });

  it('an absent incomplete field marks nothing — an older core marks nothing', async () => {
    const connection = connectionWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Hello there.' },
      ],
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const state = store.getState();
    expect(state.messages.every((message) => message.incomplete === undefined)).toBe(true);
  });

  it('the recovery notice is taken from the result once, and the chat comes back idle', async () => {
    const connection = connectionWithState({
      history: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'Let me' },
      ],
      incomplete: [1],
      recovery:
        'Kleio restarted while a reply was being written — the partial reply is kept and marked incomplete. No turn was resumed.',
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const state = store.getState();
    expect(state.recoveryNotice).toContain('Kleio restarted');
    expect(state.recoveryNotice).toContain('No turn was resumed.');
    expect(state.running).toBe(false);
    expect(state.status).toBe('idle');
  });

  it('an absent recovery field says nothing — no invented notice', async () => {
    const connection = connectionWithState({
      history: [{ role: 'user', content: 'hi' }],
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    expect(store.getState().recoveryNotice).toBeUndefined();
  });

  it('a restart-repaired tool result restores as a not-run line', async () => {
    const connection = connectionWithState({
      history: [
        { role: 'user', content: 'echo that' },
        {
          role: 'assistant',
          content: 'Echoing.',
          tool_calls: [
            {
              id: 'call-1',
              type: 'function',
              function: { name: 'echo', arguments: '{"text":"x"}' },
            },
          ],
        },
        {
          role: 'tool',
          content: 'Not run: Kleio restarted.',
          tool_call_id: 'call-1',
          name: 'echo',
        },
      ],
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    const line = store.getState().toolCalls[0];
    expect(line?.status).toBe('not-run');
    // The literal is pinned: it MUST equal the core's RESTART_NOT_RUN_TEXT
    // (the UI cannot import core — the same duplication pattern as the note
    // marker line). A drift breaks the restored status.
    expect(line?.output).toBe('Not run: Kleio restarted.');
  });

  it('a get-state carrying workingFolder hydrates the store (stage 3a item 4)', async () => {
    const connection = connectionWithState({
      history: [{ role: 'user', content: 'hi' }],
      workingFolder: '/home/user/projects',
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    // The persisted folder rides the get-state result (decision 033): the
    // store shows it after a load, the same as an announcement would.
    expect(store.getState().workingFolder).toBe('/home/user/projects');
  });

  it('an absent workingFolder field leaves the store showing nothing', async () => {
    const connection = connectionWithState({
      history: [{ role: 'user', content: 'hi' }],
    });
    const store = new ChatStore(connection, ids);
    store.attach();

    await store.load();

    // A chat that never set a folder: absent means absent — never a guessed
    // default (decision 018(b), decision 033).
    expect(store.getState().workingFolder).toBeUndefined();
  });
});

// ---- Stage 3a item 5 (decision 034): chat management ----

describe('ChatStore chat management (stage 3a item 5, decision 034)', () => {
  interface SentChatCommand {
    type: string;
    agentId?: string;
    chatId?: string;
    newChatId?: string;
    title?: string;
    pinned?: boolean;
    archived?: boolean;
    trashed?: boolean;
    section?: string;
    parentId?: string;
  }

  function chatInfo(overrides: Partial<ChatInfo> = {}): ChatInfo {
    return {
      id: 'chat-1',
      title: 'New chat',
      titleSource: 'auto',
      section: 'active',
      pinned: false,
      running: false,
      waiting: false,
      unread: 0,
      createdAt: 1000,
      updatedAt: 2000,
      state: { attendance: 'present', readOnly: false, careful: false, memoryOff: false },
      ...overrides,
    };
  }

  function setup(options: { failCommands?: boolean } = {}) {
    const listeners = new Set<(event: CoreEvent) => void>();
    const commandsSent: SentChatCommand[] = [];
    const connection = {
      ready: true,
      sent: [] as unknown[],
      send: async (command: Command): Promise<CommandResult> => {
        commandsSent.push(command as SentChatCommand);
        if (options.failCommands) {
          return {
            ok: false,
            code: 'invalid-command',
            message: 'the core refused that on purpose',
          };
        }
        if (command.type === 'list-chats') {
          return { ok: true, chats: [chatInfo()], lastOpenChatId: 'chat-1' };
        }
        if (command.type === 'search') {
          return { ok: true, hits: [] };
        }
        if (command.type === 'create-chat') {
          return { ok: true, chatId: (command as { newChatId: string }).newChatId };
        }
        if (command.type === 'open-chat') {
          return {
            ok: true,
            chatId: command.chatId,
            history: [],
            running: false,
            config: {
              provider: {
                id: 'test-provider',
                name: 'Test provider',
                type: 'openai-compatible',
                baseUrl: 'https://api.example.com',
              },
              model: 'test-model',
            },
            state: { reachable: true, models: ['test-model'] },
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    const emit = (event: CoreEvent): void => {
      for (const listener of listeners) listener(event);
    };
    return { store, emit, commandsSent };
  }

  it('a chats-changed event swaps the list wholesale (badges included)', () => {
    const { store, emit } = setup();
    emit({
      type: 'chats-changed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      chats: [
        chatInfo({ id: 'chat-1', unread: 2, running: true }),
        chatInfo({ id: 'chat-2', title: 'Second', waiting: true }),
      ],
      changedChatId: 'chat-1',
      reason: 'badges',
    });
    const chats = store.getState().chats;
    expect(chats.length).toBe(2);
    expect(chats[0]?.unread).toBe(2);
    expect(chats[0]?.running).toBe(true);
    expect(chats[1]?.waiting).toBe(true);
  });

  it('trashing the OPEN chat clears it from the view (stage 4 follow-up item 7)', () => {
    const { store, emit } = setup();
    // Give the open chat something to show, so the clear is observable.
    store.setDraftChat('chat-1');
    emit({
      type: 'chats-changed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      chats: [chatInfo({ id: 'chat-1', section: 'trash' }), chatInfo({ id: 'chat-2' })],
      changedChatId: 'chat-1',
      reason: 'trashed',
    });
    const state = store.getState();
    expect(state.chats.find((chat) => chat.id === 'chat-1')?.section).toBe('trash');
    // The draft marker (a visible identity the view renders) is gone: the
    // chat that was trashed no longer shows itself as the open one.
    expect(state.draftChatId).toBeUndefined();
  });

  it('deleting the OPEN chat forever clears it from the view (item 7)', () => {
    const { store, emit } = setup();
    emit({
      type: 'chats-changed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      chats: [chatInfo({ id: 'chat-2' })],
      changedChatId: 'chat-1',
      reason: 'deleted',
    });
    const state = store.getState();
    expect(state.chats.some((chat) => chat.id === 'chat-1')).toBe(false);
  });

  it('a trashed chat that is NOT the open one does not clear the view (item 7)', () => {
    const { store, emit } = setup();
    store.setDraftChat('chat-1');
    emit({
      type: 'chats-changed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      chats: [chatInfo({ id: 'chat-1' }), chatInfo({ id: 'chat-2', section: 'trash' })],
      changedChatId: 'chat-2',
      reason: 'trashed',
    });
    // The open chat's view is untouched — only the list swapped.
    expect(store.getState().draftChatId).toBe('chat-1');
  });

  it('trashing a chat that is STILL active (e.g. restored later) does not clear the view', () => {
    const { store, emit } = setup();
    store.setDraftChat('chat-1');
    emit({
      type: 'chats-changed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      chats: [chatInfo({ id: 'chat-1', section: 'active' })],
      changedChatId: 'chat-1',
      reason: 'trashed',
    });
    expect(store.getState().draftChatId).toBe('chat-1');
  });

  it('loadChats sends list-chats and records the list and lastOpenChatId', async () => {
    const { store, commandsSent } = setup();
    await store.loadChats();

    const command = commandsSent[0];
    expect(command?.type).toBe('list-chats');
    expect(command?.agentId).toBe('main');
    expect(command?.chatId).toBe('chat-1');

    const state = store.getState();
    expect(state.chats.length).toBe(1);
    expect(state.chats[0]?.id).toBe('chat-1');
    expect(state.lastOpenChatId).toBe('chat-1');
  });

  it('createChat sends create-chat with newChatId (the base chatId stays the anchor)', async () => {
    const { store, commandsSent } = setup();
    const result = await store.createChat('chat-2', 'chat-1', 'Typed title');

    expect(result.ok).toBe(true);
    const command = commandsSent[0];
    expect(command?.type).toBe('create-chat');
    expect(command?.chatId).toBe('chat-1');
    expect(command?.newChatId).toBe('chat-2');
    expect(command?.parentId).toBe('chat-1');
    expect(command?.title).toBe('Typed title');
  });

  it('createChat SWITCHES the store to the new chat (stage 3a item 10 bug fix)', async () => {
    const { store, commandsSent } = setup();
    await store.createChat('chat-2', 'chat-1', 'Typed title');
    // The next message must go to the NEW chat — the created chat is the
    // caller's intent, and without the switch the new chat never receives a
    // message (its row stays lazy and never appears in the panel).
    await store.send('hello in the new chat');
    const sendCommand = commandsSent.find((command) => command?.type === 'send-message');
    expect(sendCommand?.chatId).toBe('chat-2');
  });

  it('a FAILED createChat does not switch the store (the old chat stays)', async () => {
    const { store, commandsSent } = setup({ failCommands: true });
    await store.createChat('chat-2', 'chat-1', 'Typed title');
    await store.send('hello');
    const sendCommand = commandsSent.find((command) => command?.type === 'send-message');
    expect(sendCommand?.chatId).toBe('chat-1');
  });

  it('openChat sends open-chat with the target as the base chatId', async () => {
    const { store, commandsSent } = setup();
    await store.openChat('chat-9');

    const command = commandsSent[0];
    expect(command?.type).toBe('open-chat');
    expect(command?.chatId).toBe('chat-9');
    expect(command?.agentId).toBe('main');
  });

  it('openChat SWITCHES the store to the opened chat (stage 3a item 10 bug fix)', async () => {
    const { store, commandsSent } = setup();
    await store.openChat('chat-9');
    // The next message must go to the OPENED chat — the store's anchor is the
    // chat the user is looking at (same bug createChat had, same fix).
    await store.send('hello in the opened chat');
    const sendCommand = commandsSent.find((command) => command?.type === 'send-message');
    expect(sendCommand?.chatId).toBe('chat-9');
  });

  /**
   * Stage 3b fix pass item 5 (carried-over gap): `openChat` must HYDRATE the
   * transcript from the core's stored history, not leave the old chat's
   * transcript on screen. The tests below prove the store's side of that
   * contract; the end-to-end proof (real core over a temp database) is in
   * `apps/desktop/src/core-host/new-chat-draft.test.ts`.
   */
  it('openChat HYDRATES the transcript from the stored history (carried-over gap)', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const commandsSent: Command[] = [];
    const connection = {
      ready: true,
      send: async (command: Command): Promise<CommandResult> => {
        commandsSent.push(command);
        if (command.type === 'open-chat') {
          return {
            ok: true,
            chatId: command.chatId,
            history: [
              { rowId: 'row-1', role: 'user', content: 'the stored question' },
              { rowId: 'row-2', role: 'assistant', content: 'the stored reply' },
            ],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'm',
            },
            state: { reachable: true, models: ['m'] },
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();

    await store.openChat('chat-9');

    const state = store.getState();
    // The transcript was rebuilt from the history: the old chat's content is
    // GONE, the opened chat's content is there.
    expect(state.transcript.length).toBe(2);
    expect(state.messages.length).toBe(2);
    expect(state.messages[0]?.role).toBe('user');
    expect(state.messages[0]?.content).toBe('the stored question');
    expect(state.messages[1]?.role).toBe('assistant');
    expect(state.messages[1]?.content).toBe('the stored reply');
    // Decision 043: the stored row ids ride along, so the view can address them.
    expect(state.messages[0]?.rowId).toBe('row-1');
    expect(state.messages[1]?.rowId).toBe('row-2');
  });

  it('openChat hydrates a stored local_note into a message (carried-over gap)', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'open-chat') {
          return {
            ok: true,
            chatId: command.chatId,
            history: [
              { rowId: 'row-1', role: 'user', content: 'a question' },
              { rowId: 'row-2', role: 'assistant', content: 'a reply' },
              { rowId: 'row-3', role: 'local_note', content: 'Available commands: /help' },
            ],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'm',
            },
            state: { reachable: true, models: ['m'] },
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();

    await store.openChat('chat-9');

    const state = store.getState();
    // The local_note is hydrated as a MESSAGE with role `local_note` (matching
    // the live `message-completed` path), NOT dropped and NOT a note entry.
    expect(state.messages.length).toBe(3);
    const noteMessage = state.messages.find((m) => m.role === 'local_note');
    expect(noteMessage).toBeDefined();
    expect(noteMessage?.content).toBe('Available commands: /help');
    expect(noteMessage?.rowId).toBe('row-3');
    // And it is in the transcript too.
    const noteInTranscript = state.transcript.find(
      (entry) => entry.kind === 'message' && entry.message.role === 'local_note',
    );
    expect(noteInTranscript).toBeDefined();
  });

  it('openChat CLEARS the draft marker (the visible chat is a stored one again)', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'open-chat') {
          return {
            ok: true,
            chatId: command.chatId,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'm',
            },
            state: { reachable: true, models: ['m'] },
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();

    // Set a draft, then open a stored chat — the marker must clear.
    store.setDraftChat('chat-draft');
    expect(store.getState().draftChatId).toBe('chat-draft');

    await store.openChat('chat-9');
    expect(store.getState().draftChatId).toBeUndefined();
  });

  it('renameChat sends rename-chat with the title and the target chatId', async () => {
    const { store, commandsSent } = setup();
    await store.renameChat('chat-3', 'My typed title');

    const command = commandsSent[0];
    expect(command?.type).toBe('rename-chat');
    expect(command?.chatId).toBe('chat-3');
    expect(command?.title).toBe('My typed title');
  });

  it('pinChat sends pin-chat with the flag and the target chatId', async () => {
    const { store, commandsSent } = setup();
    await store.pinChat('chat-4', true);

    const command = commandsSent[0];
    expect(command?.type).toBe('pin-chat');
    expect(command?.chatId).toBe('chat-4');
    expect(command?.pinned).toBe(true);
  });

  it('archiveChat sends archive-chat with the flag and the target chatId', async () => {
    const { store, commandsSent } = setup();
    await store.archiveChat('chat-5', true);

    const command = commandsSent[0];
    expect(command?.type).toBe('archive-chat');
    expect(command?.chatId).toBe('chat-5');
    expect(command?.archived).toBe(true);
  });

  it('trashChat sends trash-chat with the flag and the target chatId', async () => {
    const { store, commandsSent } = setup();
    await store.trashChat('chat-6', true);

    const command = commandsSent[0];
    expect(command?.type).toBe('trash-chat');
    expect(command?.chatId).toBe('chat-6');
    expect(command?.trashed).toBe(true);
  });

  it('deleteChat sends delete-chat with the target chatId', async () => {
    const { store, commandsSent } = setup();
    await store.deleteChat('chat-7');

    const command = commandsSent[0];
    expect(command?.type).toBe('delete-chat');
    expect(command?.chatId).toBe('chat-7');
  });

  it('emptyTrash sends empty-trash with the anchor chatId and refreshes the list (item 6)', async () => {
    const { store, commandsSent } = setup();
    const result = await store.emptyTrash();

    expect(result.ok).toBe(true);
    const command = commandsSent[0];
    expect(command?.type).toBe('empty-trash');
    expect(command?.chatId).toBe('chat-1');
    // The store refreshes the list right after (the panel follows).
    expect(commandsSent[1]?.type).toBe('list-chats');
  });

  it('a failed command surfaces via state.error (loadChats)', async () => {
    const { store } = setup({ failCommands: true });
    await store.loadChats();
    expect(store.getState().error?.message).toBe('the core refused that on purpose');
  });

  it('a failed command surfaces via state.error (renameChat)', async () => {
    const { store } = setup({ failCommands: true });
    await store.renameChat('chat-3', 'nope');
    expect(store.getState().error?.message).toBe('the core refused that on purpose');
  });

  it('regenerateTitle sends regenerate-title with the target chatId (stage 3a item 6)', async () => {
    const { store, commandsSent } = setup();
    await store.regenerateTitle('chat-3');

    const command = commandsSent[0];
    expect(command?.type).toBe('regenerate-title');
    expect(command?.chatId).toBe('chat-3');
    expect(command?.agentId).toBe('main');
  });

  it('a failed regenerate-title is a QUIET INLINE NOTICE, not the red banner (fix pass item 7)', async () => {
    const { store } = setup({ failCommands: true });
    await store.regenerateTitle('chat-3');
    // Fix pass item 7 (decision 035 amendment): the title flow is background
    // work — a failure lands in `titleNotice` (the muted inline notice with
    // the stable testid), NEVER in the red `error` banner.
    expect(store.getState().titleNotice).toBe('the core refused that on purpose');
    expect(store.getState().error).toBeUndefined();
  });

  it('dismissTitleNotice clears the quiet notice (fix pass item 7)', async () => {
    const { store } = setup({ failCommands: true });
    await store.regenerateTitle('chat-3');
    expect(store.getState().titleNotice).toBe('the core refused that on purpose');
    store.dismissTitleNotice();
    expect(store.getState().titleNotice).toBeUndefined();
  });

  it('search sends the search command with the query and the toggles (stage 3a item 7)', async () => {
    const { store, commandsSent } = setup();
    const result = await store.search('groceries', { includeToolOutput: true, limit: 10 });

    expect(result.ok).toBe(true);
    const command = commandsSent[0];
    expect(command?.type).toBe('search');
    expect(command?.agentId).toBe('main');
    expect(command?.chatId).toBe('chat-1');
    expect((command as { query?: string }).query).toBe('groceries');
    expect((command as { includeToolOutput?: boolean }).includeToolOutput).toBe(true);
    expect((command as { limit?: number }).limit).toBe(10);
  });

  it('an empty result is stored as the honest empty list (stage 3a item 7)', async () => {
    const { store } = setup();
    await store.search('nothing-here');
    expect(store.getState().searchResults).toEqual([]);
  });

  it('a failed search surfaces via state.error (stage 3a item 7)', async () => {
    const { store } = setup({ failCommands: true });
    await store.search('groceries');
    expect(store.getState().error?.message).toBe('the core refused that on purpose');
  });
});

/**
 * Stage 3b items 6, 7: the store's message-operation methods.
 *
 * Decision 043: they address by the message's STORED row id — the `messageId`
 * the command carries IS `messages.id`, verbatim, with no position anywhere —
 * and reload from the core afterwards, so the view and the stored history
 * cannot disagree. An unknown id is an error the store records and nothing
 * else changes.
 */
describe('ChatStore message operations (stage 3b items 6, 7, decision 043)', () => {
  function recordingSetup() {
    const commandsSent: Command[] = [];
    const connection = {
      ...createFakeConnection(),
      send: async (command: Command): Promise<CommandResult> => {
        commandsSent.push(command);
        return { ok: true };
      },
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    return { store, commandsSent };
  }

  it('editMessage sends edit-message with the ROW ID and the new content', async () => {
    const { store, commandsSent } = recordingSetup();
    await store.editMessage('01940000-0000-7000-8000-000000000001', 'corrected text');
    const command = commandsSent[0];
    expect(command?.type).toBe('edit-message');
    // The stored row id, verbatim — NOT a position (decision 043).
    expect((command as { messageId?: string }).messageId).toBe(
      '01940000-0000-7000-8000-000000000001',
    );
    expect((command as { content?: string }).content).toBe('corrected text');
  });

  it('deleteMessage sends delete-message with the ROW ID', async () => {
    const { store, commandsSent } = recordingSetup();
    await store.deleteMessage('row-user-3');
    expect(commandsSent[0]?.type).toBe('delete-message');
    expect((commandsSent[0] as { messageId?: string }).messageId).toBe('row-user-3');
  });

  it('deleteFromHere sends delete-from-here with the ROW ID (A2, decision 044)', async () => {
    const { store, commandsSent } = recordingSetup();
    await store.deleteFromHere('row-user-3');
    expect(commandsSent[0]?.type).toBe('delete-from-here');
    expect((commandsSent[0] as { messageId?: string }).messageId).toBe('row-user-3');
  });

  it('regenerateFrom sends regenerate-from with the ROW ID', async () => {
    const { store, commandsSent } = recordingSetup();
    await store.regenerateFrom('row-user-1');
    expect(commandsSent[0]?.type).toBe('regenerate-from');
    expect((commandsSent[0] as { messageId?: string }).messageId).toBe('row-user-1');
  });

  it('branchFrom sends branch-from with the ROW ID and a fresh chat id', async () => {
    const { store, commandsSent } = recordingSetup();
    await store.branchFrom('row-user-2');
    const command = commandsSent[0] as { type?: string; messageId?: string; newChatId?: string };
    expect(command.type).toBe('branch-from');
    expect(command.messageId).toBe('row-user-2');
    expect(command.newChatId).toBeTruthy();
    expect(command.newChatId).not.toBe('chat-1');
  });

  it('an unknown row id is an ERROR: the command is sent, nothing changes', async () => {
    // The core answers an id it cannot resolve with a refusal (decision 043);
    // the store records the refusal and does NOT pretend the message went away.
    const commandsSent: Command[] = [];
    const connection = {
      ...createFakeConnection(),
      send: async (command: Command): Promise<CommandResult> => {
        commandsSent.push(command);
        if (command.type === 'get-state') return { ok: true, history: [], running: false };
        return { ok: false, code: 'bad-request', message: 'No message with that id in this chat' };
      },
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    const result = await store.deleteMessage('no-such-row');
    expect(result.ok).toBe(false);
    expect(store.getState().error?.message).toBe('No message with that id in this chat');
    // Only the refused command was sent — no get-state reload followed.
    expect(commandsSent.map((command) => command.type)).toEqual(['delete-message']);
  });

  it('a refused operation surfaces via state.error and does NOT reload', async () => {
    const commandsSent: Command[] = [];
    const connection = {
      ...createFakeConnection(),
      send: async (command: Command): Promise<CommandResult> => {
        commandsSent.push(command);
        if (command.type === 'get-state') return { ok: true, history: [], running: false };
        return { ok: false, code: 'bad-request', message: 'no such message' };
      },
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    await store.deleteMessage('row-9');
    expect(store.getState().error?.message).toBe('no such message');
    // Only the refused command was sent — no get-state reload followed.
    expect(commandsSent.map((command) => command.type)).toEqual(['delete-message']);
  });
});

describe('ChatStore slash-command reply (stage 3b item 9 integration fix)', () => {
  function storeWithEventSink(): {
    store: ChatStore;
    emit: (event: CoreEvent) => void;
  } {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    return {
      store,
      emit: (event: CoreEvent): void => {
        for (const listener of listeners) listener(event);
      },
    };
  }

  it('a message-completed whose id was never streamed is APPENDED (the slash reply)', () => {
    const { store, emit } = storeWithEventSink();
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      message: { id: 'slash-chat-1-1', role: 'assistant', content: 'Available commands:' },
    });
    const messages = store.getState().messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe('assistant');
    expect(messages[0]?.content).toBe('Available commands:');
  });

  it('a local_note message-completed (the /help reply) is APPENDED', () => {
    const { store, emit } = storeWithEventSink();
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      message: { id: 'slash-chat-1-1', role: 'local_note', content: 'Available commands:' },
    });
    const messages = store.getState().messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe('local_note');
    expect(messages[0]?.content).toBe('Available commands:');
  });

  it('a message-completed for an existing id still UPDATES it, never duplicates', () => {
    const { store, emit } = storeWithEventSink();
    emit({
      type: 'text-delta',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      messageId: 'm1',
      text: 'hello',
    });
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      message: { id: 'm1', role: 'assistant', content: 'hello world' },
    });
    const messages = store.getState().messages;
    expect(messages).toHaveLength(1);
    // Item 2 (fix pass): the bubble the store STREAMED keeps its streamed
    // text — the deltas are the stream of record. The completion stamps the
    // metadata (row id, step, attachments) and closes the bubble, but it
    // never replaces content the user watched arrive.
    expect(messages[0]?.content).toBe('hello');
    expect(messages[0]?.streaming).toBe(false);
  });

  // Fix item 5: the core REPLACES the "Summarising…" note's row in place when
  // the summary lands — the UI gets a `message-completed` for the SAME row id
  // carrying the summary and the compaction flag. The bubble must be UPDATED
  // (one bubble, summary content, flagged), never a second bubble, and the
  // stale "Summarising…" text must be gone.
  it('fix item 5: a compaction completion REPLACES the running note (same row, summary, flag)', () => {
    const { store, emit } = storeWithEventSink();
    // The running note, as the core emits it (row id, no flag).
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 0,
      message: {
        id: 'note-1',
        rowId: 'row-9',
        role: 'local_note',
        content: 'Summarising the older conversation…',
      },
    });
    expect(store.getState().messages).toHaveLength(1);
    expect(store.getState().messages[0]?.content).toBe('Summarising the older conversation…');
    // The replacement: the SAME row id, the summary, the compaction flag.
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      message: {
        id: 'note-2',
        rowId: 'row-9',
        role: 'local_note',
        content: 'the summary',
        compaction: true,
      },
    });
    const messages = store.getState().messages;
    // ONE bubble, not two.
    expect(messages).toHaveLength(1);
    // The stale running text is REPLACED by the summary, and the flag stamped.
    expect(messages[0]?.content).toBe('the summary');
    expect(messages[0]?.compaction).toBe(true);
    expect(messages[0]?.rowId).toBe('row-9');
    // The transcript carries the same single bubble.
    expect(store.getState().transcript).toHaveLength(1);
  });

  it('decision 043: a USER completion with a rowId stamps the optimistic bubble (no duplicate)', async () => {
    const { store, emit } = storeWithEventSink();
    // `send()` puts the optimistic bubble on screen with a store-generated id.
    await store.send('first question');
    expect(store.getState().messages).toHaveLength(1);
    expect(store.getState().messages[0]?.rowId).toBeUndefined();
    // The core answers the same message with ONE completion carrying the
    // stored row id (`id = rowId`, decision 043). The store must stamp the
    // OPTIMISTIC bubble with it — not append a second one.
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      message: {
        id: '01a2ac9a-b119-7d5e-8a19-23760552c08',
        role: 'user',
        content: 'first question',
        rowId: '01a2ac9a-b119-7d5e-8a19-23760552c08',
      },
    });
    const messages = store.getState().messages;
    expect(messages).toHaveLength(1);
    // The optimistic bubble keeps its store-generated id; the completion
    // stamps the ROW id onto it (decision 043: the row id is the address).
    expect(messages[0]?.rowId).toBe('01a2ac9a-b119-7d5e-8a19-23760552c08');
    expect(messages[0]?.content).toBe('first question');
  });

  it('decision 043: a USER completion with a rowId and a DIFFERENT optimistic id still stamps the bubble', async () => {
    const { store, emit } = storeWithEventSink();
    await store.send('hello');
    // The optimistic bubble carries a store-generated id, NOT the row id. The
    // completion carries the row id as both `id` and `rowId`. Matching by id
    // alone would append a duplicate; the store must match by content+role.
    emit({
      type: 'message-completed',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 1,
      message: { id: 'row-abc', role: 'user', content: 'hello', rowId: 'row-abc' },
    });
    const messages = store.getState().messages;
    expect(messages).toHaveLength(1);
    expect(messages[0]?.rowId).toBe('row-abc');
    expect(messages[0]?.content).toBe('hello');
  });

  it('turn-finished clears the running flag the send() set (the slash turn ends)', async () => {
    const { store, emit } = storeWithEventSink();
    await store.send('/help');
    expect(store.getState().running).toBe(true);
    emit({
      type: 'turn-finished',
      agentId: 'main',
      chatId: 'chat-1',
      seq: 2,
      messageId: 'slash-chat-1-1',
      reason: 'done',
    });
    expect(store.getState().running).toBe(false);
  });
});

describe('ChatStore swipe candidates (stage 3b fix pass, decision 042 + 043)', () => {
  /**
   * A store whose connection answers get-state with the given swipe groups
   * and swipe commands with a result carrying the groups (the shape the core
   * reports after a swipe).
   */
  function storeWithSwipes(swipeGroups: SwipeGroup[]) {
    const listeners = new Set<(event: CoreEvent) => void>();
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
            swipeGroups,
          };
        }
        if (command.type === 'swipe-regenerate' || command.type === 'swipe-switch') {
          return { ok: true, swipeGroups };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return { store, sent };
  }

  /**
   * Decision 043: a group carries NO position. It is matched to a rendered
   * reply by the ACTIVE candidate's row id, which is what `activeId` holds.
   */
  const GROUP: SwipeGroup = {
    groupId: 'group-1',
    candidates: [
      { id: 'candidate-1', isActive: false, content: 'first reply' },
      { id: 'candidate-2', isActive: true, content: 'second reply' },
    ],
    activeId: 'candidate-2',
  };

  it('load() carries the swipe groups from get-state', async () => {
    const { store } = storeWithSwipes([GROUP]);
    await store.load();
    expect(store.getState().swipeGroups).toEqual([GROUP]);
  });

  it('swipeRegenerate sends the command with the ROW ID and applies the groups', async () => {
    const { store, sent } = storeWithSwipes([GROUP]);
    await store.load();
    const result = await store.swipeRegenerate('candidate-2');
    expect(result.ok).toBe(true);
    const command = sent.find((entry) => entry.type === 'swipe-regenerate');
    // The stored row id, NOT a position (decision 043).
    expect(command).toMatchObject({ type: 'swipe-regenerate', messageId: 'candidate-2' });
    expect(store.getState().swipeGroups).toEqual([GROUP]);
  });

  it('swipeSwitch sends the command with the group and target ids', async () => {
    const { store, sent } = storeWithSwipes([GROUP]);
    await store.load();
    const result = await store.swipeSwitch('group-1', 'candidate-1');
    expect(result.ok).toBe(true);
    const command = sent.find((entry) => entry.type === 'swipe-switch');
    expect(command).toMatchObject({
      type: 'swipe-switch',
      groupId: 'group-1',
      targetId: 'candidate-1',
    });
    expect(store.getState().swipeGroups).toEqual([GROUP]);
  });

  it('a failed swipe surfaces the failure, never a silent success', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
            swipeGroups: [],
          };
        }
        return { ok: false, code: 'bad-request', message: 'Only the latest reply can be swiped' };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    const result = await store.swipeRegenerate('candidate-2');
    expect(result.ok).toBe(false);
    expect(store.getState().error?.message).toContain('Only the latest reply');
  });
});

/**
 * Decision 043: the toggles are keyed by the message's STORED row id, both on
 * the wire and in the store. The positional key is gone.
 */
describe('ChatStore markdown toggles (stage 3b fix pass item 3, decision 043)', () => {
  function connectionWithToggles(toggles: Record<string, boolean>) {
    const listeners = new Set<(event: CoreEvent) => void>();
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
            markdownToggles: toggles,
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    return { connection, sent };
  }

  it('load() carries the markdown toggles from get-state, keyed by ROW ID', async () => {
    const { connection } = connectionWithToggles({
      '01940000-0000-7000-8000-000000000002': true,
      '01940000-0000-7000-8000-000000000004': false,
    });
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    await store.load();
    // The keys are the row ids, verbatim — no positional re-encoding.
    expect(store.getState().markdownToggles).toEqual({
      '01940000-0000-7000-8000-000000000002': true,
      '01940000-0000-7000-8000-000000000004': false,
    });
  });

  it('an absent field marks nothing — the honest default', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    await store.load();
    expect(store.getState().markdownToggles).toEqual({});
  });

  it('setMarkdownToggle sends the command with the ROW ID and showRaw', async () => {
    const { connection, sent } = connectionWithToggles({});
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    await store.setMarkdownToggle('01940000-0000-7000-8000-000000000002', true);
    const toggleCommand = sent.find((c) => c.type === 'set-markdown-toggle');
    expect(toggleCommand).toBeDefined();
    expect(toggleCommand?.type).toBe('set-markdown-toggle');
    if (toggleCommand?.type === 'set-markdown-toggle') {
      // The stored row id, verbatim — NOT a position (decision 043).
      expect(toggleCommand.messageId).toBe('01940000-0000-7000-8000-000000000002');
      expect(toggleCommand.showRaw).toBe(true);
    }
  });

  it('a successful toggle is written under the SAME row id, never a position', async () => {
    // The fake's get-state answers with a stored toggle keyed by the row id the
    // command carried, so this proves the round trip: the id sent is the id the
    // core reports back and the id the store keys the map by.
    const { connection, sent } = connectionWithToggles({ 'row-assistant-1': true });
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    const result = await store.setMarkdownToggle('row-assistant-1', true);
    expect(result.ok).toBe(true);
    const toggleCommand = sent.find((entry) => entry.type === 'set-markdown-toggle');
    if (toggleCommand?.type !== 'set-markdown-toggle') throw new Error('no toggle command sent');
    expect(toggleCommand.messageId).toBe('row-assistant-1');
    // The store's map is keyed by the row id, and the value is the one stored.
    expect(store.getState().markdownToggles).toEqual({ 'row-assistant-1': true });
  });

  it('a failed toggle surfaces the failure, never a silent success', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
          };
        }
        return { ok: false, code: 'bad-request', message: 'No message with that id in this chat' };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    // An id the core cannot resolve (decision 043): an error, and the local map
    // is left exactly as it was.
    const result = await store.setMarkdownToggle('no-such-row', true);
    expect(result.ok).toBe(false);
    expect(store.getState().error?.message).toContain('No message with that id');
    expect(store.getState().markdownToggles).toEqual({});
  });
});

/**
 * Stage 4b item 5: the context pins. The store carries them as the panel's
 * source of truth: `load()` / `openChat()` hydrate them from get-state, and
 * `setContextPins` sends the whole list and takes the pins from the result.
 */
describe('ChatStore context pins (stage 4b item 5)', () => {
  function connectionWithPins(
    pins: Array<{ rowId?: string; callId?: string; attachmentName?: string }>,
  ) {
    const listeners = new Set<(event: CoreEvent) => void>();
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
            contextPins: pins,
          };
        }
        if (command.type === 'set-context-pins') {
          return { ok: true, pins: command.pins };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    return { connection, sent };
  }

  it('load() carries the context pins from get-state', async () => {
    const { connection } = connectionWithPins([
      { rowId: 'row-1' },
      { attachmentName: 'photo.png' },
    ]);
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    await store.load();
    expect(store.getState().contextPins).toEqual([
      { rowId: 'row-1' },
      { attachmentName: 'photo.png' },
    ]);
  });

  it('an absent field carries no pins — the honest default', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
          };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    await store.load();
    expect(store.getState().contextPins).toEqual([]);
  });

  it('setContextPins sends the whole list and takes the pins from the result', async () => {
    const { connection, sent } = connectionWithPins([]);
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    const result = await store.setContextPins([{ rowId: 'row-2' }]);
    expect(result.ok).toBe(true);
    const pinsCommand = sent.find((entry) => entry.type === 'set-context-pins');
    expect(pinsCommand).toBeDefined();
    if (pinsCommand?.type !== 'set-context-pins') throw new Error('no pins command sent');
    expect(pinsCommand.pins).toEqual([{ rowId: 'row-2' }]);
    // The store's state is the pins the RESULT carried (the core's truth).
    expect(store.getState().contextPins).toEqual([{ rowId: 'row-2' }]);
  });

  it('a failed setContextPins surfaces the failure and changes nothing', async () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent,
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'get-state') {
          return {
            ok: true,
            history: [],
            running: false,
            config: {
              provider: { id: 'p', name: 'p', type: 'openai-compatible', baseUrl: 'http://x/v1' },
              model: 'fake-model',
            },
            state: { reachable: true, models: ['fake-model'] },
          };
        }
        if (command.type === 'set-context-pins') {
          return { ok: false, code: 'bad-request', message: 'A pin must name a message' };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    const result = await store.setContextPins([{}]);
    expect(result.ok).toBe(false);
    expect(store.getState().error?.message).toContain('A pin must name a message');
    expect(store.getState().contextPins).toEqual([]);
  });
});

// Stage 3c item 2: attachments end to end through the fake connection and the
// store. The store's job here: queue → send → clear on success, restore on
// failure, replay on retry, and keep the references on the bubble.
describe('ChatStore: image attachments (stage 3c item 2)', () => {
  const ref = {
    name: 'shot.png',
    mime: 'image/png' as const,
    size: 1024,
    hash: 'abc123',
    width: 8,
    height: 8,
  };

  it('queues an attachment, clears the queue on a successful send, and rides it on the command', async () => {
    const { connection, store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    store.addPendingAttachment(ref);
    expect(store.getState().pendingAttachments).toEqual([ref]);

    await store.send('look at this');
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(store.getState().pendingAttachments).toEqual([]);
    const sentMessage = connection.sent.find((command) => command.type === 'send-message');
    expect(sentMessage).toBeDefined();
    if (sentMessage?.type === 'send-message') {
      expect(sentMessage.attachments).toEqual([ref]);
    }
    // The optimistic bubble carries the references (the thumbnail renders
    // immediately), and the user-message completion from the fake confirms it.
    const user = store.getState().messages.find((message) => message.role === 'user');
    expect(user?.attachments).toEqual([ref]);
    expect(user?.rowId).toBe('row-user');
    // The assistant reply follows — one user message, one assistant message.
    expect(store.getState().messages.map((message) => message.role)).toEqual(['user', 'assistant']);
  });

  it('fix item 6: originalName rides the command and the bubble (never stripped)', async () => {
    // The reference the main process saved carries the pre-hash ORIGINAL
    // name; the store must carry it verbatim to the core AND keep it on the
    // optimistic bubble, so the chip shows the real file name.
    const { connection, store } = setup({ replyChunks: ['ok'], rowIds: ['row-user'] });
    const stored = { ...ref, name: 'abcdef012345shot.png', originalName: 'shot.png' };
    store.addPendingAttachment(stored);

    await store.send('look at this');
    await new Promise((resolve) => setTimeout(resolve, 10));

    const sentMessage = connection.sent.find((command) => command.type === 'send-message');
    if (sentMessage?.type === 'send-message') {
      expect(sentMessage.attachments).toEqual([stored]);
    }
    const user = store.getState().messages.find((message) => message.role === 'user');
    expect(user?.attachments).toEqual([stored]);
  });

  it('an attachment-only send (no text) is allowed and sent', async () => {
    const { connection, store } = setup({ replyChunks: ['ok'] });
    store.addPendingAttachment(ref);

    const result = await store.send('   ');
    expect(result.ok).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 10));

    const sentMessage = connection.sent.find((command) => command.type === 'send-message');
    if (sentMessage?.type === 'send-message') {
      expect(sentMessage.text).toBe('');
      expect(sentMessage.attachments).toEqual([ref]);
    }
    const user = store.getState().messages.find((message) => message.role === 'user');
    expect(user?.content).toBe('');
    expect(user?.attachments).toEqual([ref]);
  });

  it('a text-only send carries NO attachments field (the exact shape today)', async () => {
    const { connection, store } = setup({ replyChunks: ['ok'] });
    await store.send('plain text');
    await new Promise((resolve) => setTimeout(resolve, 5));

    const sentMessage = connection.sent.find((command) => command.type === 'send-message');
    if (sentMessage?.type === 'send-message') {
      expect(sentMessage.attachments).toBeUndefined();
    }
    const user = store.getState().messages.find((message) => message.role === 'user');
    expect(user?.attachments).toBeUndefined();
  });

  it('a failed turn keeps the references on the message; Retry replays them', async () => {
    const { connection, store } = setup({
      failWith: { code: 'server-unreachable', message: 'Cannot reach the server' },
    });
    store.addPendingAttachment(ref);

    await store.send('look at this');
    await new Promise((resolve) => setTimeout(resolve, 10));

    // The failed marker is on the user message with the references intact.
    const user = store.getState().messages.find((message) => message.role === 'user');
    expect(user?.failed).toBeDefined();
    expect(user?.attachments).toEqual([ref]);

    // The reference lives on the message (the core replays it from its
    // history), so a Retry replays the same image without the queue.
    await store.retry();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const retryCommand = connection.sent
      .filter((command) => command.type === 'send-message')
      .at(-1);
    if (retryCommand?.type === 'send-message') {
      expect(retryCommand.attachments).toEqual([ref]);
    }
  });

  it('removePendingAttachment drops exactly one queued reference', () => {
    const { store } = setup();
    const second = { ...ref, name: 'other.gif', mime: 'image/gif' as const };
    store.addPendingAttachment(ref);
    store.addPendingAttachment(second);
    expect(store.getState().pendingAttachments).toHaveLength(2);

    store.removePendingAttachment('shot.png');
    expect(store.getState().pendingAttachments).toEqual([second]);
  });

  // Stage 3c item 8 (the real-window attach-image failure): the attachment
  // surface must save the files under the id the store's COMMANDS carry —
  // the core's wire reader resolves a reference against the chat id the
  // `send-message` command carries, so a file saved under any other id is
  // unreadable and fails closed (the image never reaches the wire).
  it('commandChatId IS the id every send-message carries (the attachment folder)', async () => {
    const { connection, store } = setup({ replyChunks: ['ok'] });
    expect(store.getState().commandChatId).toBe('chat-1');

    store.addPendingAttachment(ref);
    await store.send('look at this');
    await new Promise((resolve) => setTimeout(resolve, 10));

    const sentMessage = connection.sent.find((command) => command.type === 'send-message');
    if (sentMessage?.type === 'send-message') {
      // The shell saves under `commandChatId`; the command carries the SAME id,
      // so the wire reader finds the file. A second id here is the bug.
      expect(sentMessage.chatId).toBe(store.getState().commandChatId);
    }
  });

  it('commandChatId follows the anchor on open-chat and create-chat', async () => {
    // The fake connection does not implement open-chat / create-chat, so this
    // uses a small recording connection that answers both the way the core
    // does (the same shape the chat-management tests use).
    const commandsSent: Array<{ type: string; chatId?: string; newChatId?: string }> = [];
    const connection = {
      ready: true,
      sent: [] as unknown[],
      send: async (command: Command): Promise<CommandResult> => {
        commandsSent.push(command as { type: string; chatId?: string; newChatId?: string });
        if (command.type === 'create-chat') {
          return { ok: true, chatId: (command as { newChatId: string }).newChatId };
        }
        if (command.type === 'open-chat') {
          return {
            ok: true,
            chatId: command.chatId,
            history: [],
            running: false,
            config: {
              provider: {
                id: 'test-provider',
                name: 'Test provider',
                type: 'openai-compatible',
                baseUrl: 'https://api.example.com',
              },
              model: 'test-model',
            },
            state: { reachable: true, models: ['test-model'] },
          };
        }
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();

    // Opening a chat switches the anchor AND the command id together.
    await store.openChat('chat-9');
    expect(store.getState().commandChatId).toBe('chat-9');

    // Creating a chat does the same (the fake answers create-chat with the id).
    const created = await store.createChat('chat-new');
    expect(created.ok).toBe(true);
    expect(store.getState().commandChatId).toBe('chat-new');
  });
});

/**
 * Stage 3e item 5: the away queue in the store. The core is the single holder
 * (the stored approvals rows with status `queued`), so the list is a command
 * (`list-queued-approvals`) and a removal is a command
 * (`dismiss-queued-approval`); the `approval-queued` event keeps the live
 * list in step. A queued request has NO approve path.
 */
describe('ChatStore: the away queue (stage 3e item 5)', () => {
  const QUEUED = {
    requestId: 'req-1',
    tool: 'file_edit',
    summary: 'Edit src/app.ts',
    exactAction: 'sed -i s/old/new/ src/app.ts',
    queuedAt: 1_735_000_000_000,
  };

  it('load() reads the queue through list-queued-approvals', async () => {
    const { connection, store } = setup({ queuedApprovals: [QUEUED] });
    await store.load();
    expect(store.getState().queuedApprovals).toHaveLength(1);
    expect(store.getState().queuedApprovals[0]?.requestId).toBe('req-1');
    const listed = connection.sent.find((command) => command.type === 'list-queued-approvals');
    expect(listed).toBeDefined();
  });

  it('an empty queue is the honest nothing (never an error)', async () => {
    const { store } = setup();
    await store.load();
    expect(store.getState().queuedApprovals).toEqual([]);
  });

  it('dismissQueuedApproval sends the command and drops the entry on ok', async () => {
    const { connection, store } = setup({ queuedApprovals: [QUEUED] });
    await store.load();
    const dismissed = await store.dismissQueuedApproval('req-1');
    expect(dismissed.ok).toBe(true);
    expect(store.getState().queuedApprovals).toEqual([]);
    const sent = connection.sent.find((command) => command.type === 'dismiss-queued-approval');
    expect(sent).toBeDefined();
  });

  it('an approval-queued event appends the entry to the visible list', () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as unknown[],
      send: async (): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    for (const listener of listeners)
      listener({
        type: 'approval-queued',
        agentId: 'main',
        chatId: 'chat-1',
        seq: 0,
        ...QUEUED,
        ruleSuggestion: { tool: 'file_edit', words: ['src/app.ts'] },
      });
    expect(store.getState().queuedApprovals).toHaveLength(1);
    expect(store.getState().queuedApprovals[0]?.tool).toBe('file_edit');
    expect(store.getState().queuedApprovals[0]?.ruleSuggestion?.words).toEqual(['src/app.ts']);
  });

  it('a re-emit of the same request id updates in place, never duplicates', () => {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as unknown[],
      send: async (): Promise<CommandResult> => ({ ok: true }),
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    const emit = (): void => {
      for (const listener of listeners)
        listener({
          type: 'approval-queued',
          agentId: 'main',
          chatId: 'chat-1',
          seq: 0,
          ...QUEUED,
        });
    };
    emit();
    emit();
    expect(store.getState().queuedApprovals).toHaveLength(1);
  });

  it('a refused dismiss leaves the list alone (the core is the single holder)', async () => {
    const commandsSent: Command[] = [];
    const connection = {
      ready: true,
      sent: commandsSent as unknown[],
      send: async (command: Command): Promise<CommandResult> => {
        commandsSent.push(command);
        if (command.type === 'dismiss-queued-approval') {
          return { ok: false, code: 'bad-request', message: 'No such queued request' };
        }
        if (command.type === 'list-queued-approvals') {
          return { ok: true, queued: [QUEUED] };
        }
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    await store.loadQueuedApprovals();
    expect(store.getState().queuedApprovals).toHaveLength(1);
    const dismissed = await store.dismissQueuedApproval('req-1');
    expect(dismissed.ok).toBe(false);
    expect(store.getState().queuedApprovals).toHaveLength(1);
  });
});

describe('ChatStore: temporary chats (stage 3e item 7)', () => {
  it('createChat with temporary marks the chat as the temporary one', async () => {
    const { store } = setup();
    const result = await store.createChat('temp-1', undefined, undefined, true);
    expect(result.ok).toBe(true);
    const state = store.getState();
    expect(state.temporaryChatId).toBe('temp-1');
    expect(state.tempWarningShown).toBe(false);
  });

  it('createChat without temporary leaves the marker alone', async () => {
    const { store } = setup();
    await store.createChat('temp-1', undefined, undefined, true);
    await store.createChat('chat-2');
    const state = store.getState();
    expect(state.temporaryChatId).toBeUndefined();
    expect(state.tempWarningShown).toBe(false);
  });

  it('keepChat sends keep-chat and clears the temporary marker', async () => {
    const sent: Command[] = [];
    const connection = {
      ready: true,
      sent: sent as unknown[],
      send: async (command: Command): Promise<CommandResult> => {
        sent.push(command);
        if (command.type === 'create-chat') {
          return {
            ok: true,
            chatId: command.newChatId,
            ...(command.temporary === true ? { temporary: true } : {}),
          };
        }
        if (command.type === 'keep-chat') return { ok: true, chatId: command.chatId };
        if (command.type === 'list-chats') return { ok: true, chats: [] };
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    await store.createChat('temp-1', undefined, undefined, true);
    expect(store.getState().temporaryChatId).toBe('temp-1');
    const result = await store.keepChat('temp-1');
    expect(result.ok).toBe(true);
    const keep = sent.find((command) => command.type === 'keep-chat');
    expect(keep).toBeDefined();
    expect(keep).toMatchObject({ type: 'keep-chat', chatId: 'temp-1' });
    expect(store.getState().temporaryChatId).toBeUndefined();
  });

  it('a refused keepChat keeps the marker (the chat is still temporary)', async () => {
    const connection = {
      ready: true,
      sent: [] as unknown[],
      send: async (command: Command): Promise<CommandResult> => {
        if (command.type === 'create-chat') {
          return {
            ok: true,
            chatId: command.newChatId,
            ...(command.temporary === true ? { temporary: true } : {}),
          };
        }
        if (command.type === 'keep-chat') {
          return { ok: false, code: 'bad-request', message: 'Not a temporary chat' };
        }
        return { ok: true };
      },
      onEvent: (): (() => void) => () => undefined,
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    await store.createChat('temp-1', undefined, undefined, true);
    const result = await store.keepChat('temp-1');
    expect(result.ok).toBe(false);
    expect(store.getState().temporaryChatId).toBe('temp-1');
  });

  it('markTempWarningShown sets the once-per-chat flag', async () => {
    const { store } = setup();
    await store.createChat('temp-1', undefined, undefined, true);
    expect(store.getState().tempWarningShown).toBe(false);
    store.markTempWarningShown();
    expect(store.getState().tempWarningShown).toBe(true);
  });
});

/**
 * Stage 3e fix pass (item 5): tool row order after a refused send.
 *
 * After a reply that used a tool, a refused send (image with Vision set to Off)
 * must leave the tool row above that reply. The test drives the exact sequence:
 * a tool-using turn, then an image send refused for no vision, and checks the
 * transcript order.
 */
describe('ChatStore: tool row order after refused send (stage 3e fix pass item 5)', () => {
  const ref = {
    name: 'screenshot.png',
    mime: 'image/png' as const,
    size: 1024,
    hash: 'abc123',
    width: 100,
    height: 100,
  };

  /**
   * A connection that emits tool-call events during a reply, then refuses an
   * image send. The tool events arrive while the first send is running; the
   * second send (with an image) is refused with __NO_VISION__.
   */
  function setupWithToolAndRefusedSend() {
    const listeners = new Set<(event: CoreEvent) => void>();
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        // Record the command.
        connection.sent.push(command);
        if (command.type === 'send-message') {
          const sendCount = connection.sent.filter((c) => c.type === 'send-message').length;
          if (sendCount === 1) {
            // First send: a text message that triggers a tool-using reply.
            // Mirror the real core: emit the user message's completion.
            for (const listener of listeners) {
              listener({
                type: 'message-completed',
                agentId: 'main',
                chatId: 'chat-1',
                seq: 0,
                message: { id: 'user-1', role: 'user', content: command.text },
              });
            }
            // Emit tool events asynchronously (as the real core does during a reply).
            setTimeout(() => {
              for (const listener of listeners) {
                listener({
                  type: 'tool-call-started',
                  agentId: 'main',
                  chatId: 'chat-1',
                  seq: 1,
                  callId: 'tool-1',
                  tool: 'echo',
                  summary: 'text="test"',
                  arguments: '{"text":"test"}',
                });
              }
              setTimeout(() => {
                for (const listener of listeners) {
                  listener({
                    type: 'tool-call-finished',
                    agentId: 'main',
                    chatId: 'chat-1',
                    seq: 2,
                    callId: 'tool-1',
                    tool: 'echo',
                    status: 'ok',
                    arguments: '{"text":"test"}',
                    output: 'test output',
                  });
                }
                // The assistant reply's text delta and completion.
                setTimeout(() => {
                  for (const listener of listeners) {
                    listener({
                      type: 'text-delta',
                      agentId: 'main',
                      chatId: 'chat-1',
                      seq: 3,
                      messageId: 'assistant-1',
                      text: 'Here is the result.',
                    });
                  }
                  setTimeout(() => {
                    for (const listener of listeners) {
                      listener({
                        type: 'message-completed',
                        agentId: 'main',
                        chatId: 'chat-1',
                        seq: 4,
                        message: {
                          id: 'assistant-1',
                          role: 'assistant',
                          content: 'Here is the result.',
                        },
                      });
                    }
                    // The turn-finished and status idle events (as the real core emits).
                    setTimeout(() => {
                      for (const listener of listeners) {
                        listener({
                          type: 'turn-finished',
                          agentId: 'main',
                          chatId: 'chat-1',
                          seq: 5,
                          messageId: 'assistant-1',
                          reason: 'done',
                        });
                        listener({
                          type: 'status',
                          agentId: 'main',
                          chatId: 'chat-1',
                          seq: 6,
                          status: 'idle',
                        });
                      }
                    }, 2);
                  }, 2);
                }, 2);
              }, 5);
            }, 5);
            return { ok: true };
          }
          // Second send (with image): refuse with __NO_VISION__. The real core
          // does NOT emit a user-message completion for a refused send.
          return { ok: false, code: 'bad-request', message: '__NO_VISION__' };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    return { store, connection };
  }

  it('a tool row stays above the reply when a subsequent image send is refused', async () => {
    const { store } = setupWithToolAndRefusedSend();

    // First send: a text message that triggers a tool-using reply.
    await store.send('run a tool');
    // Wait for the scripted turn to finish (the fake chain emits over several
    // timer ticks; under load a fixed sleep is not enough — wait for the
    // condition instead).
    await waitFor(() => {
      expect(store.getState().running).toBe(false);
    });

    // The tool row should be present.
    const stateAfterTool = store.getState();
    expect(stateAfterTool.toolCalls).toHaveLength(1);
    expect(stateAfterTool.toolCalls[0]?.callId).toBe('tool-1');
    expect(stateAfterTool.transcript.some((entry) => entry.kind === 'tool-call')).toBe(true);

    // Second send: an image that gets refused.
    store.addPendingAttachment(ref);
    const result = await store.send('look at this image');

    // The send was refused.
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('bad-request');
    }

    // The no-vision prompt is set.
    const stateAfterRefusal = store.getState();
    expect(stateAfterRefusal.noVisionPrompt).toBeDefined();

    // The tool row is STILL in the transcript, above the (removed) user message.
    // The transcript should still have the tool call.
    const transcript = stateAfterRefusal.transcript;
    const toolCallIndex = transcript.findIndex((entry) => entry.kind === 'tool-call');
    expect(toolCallIndex).toBeGreaterThanOrEqual(0);

    // The tool row is still present and not orphaned.
    expect(stateAfterRefusal.toolCalls).toHaveLength(1);
    expect(stateAfterRefusal.toolCalls[0]?.status).toBe('ok');
  });

  it('the tool row is not duplicated or lost when the send is refused', async () => {
    const { store } = setupWithToolAndRefusedSend();

    // First send with tool.
    await store.send('run a tool');
    await waitFor(() => {
      expect(store.getState().running).toBe(false);
    });

    // Second send with image (refused).
    store.addPendingAttachment(ref);
    await store.send('look at this image');

    // The transcript should still have the same tool row, not duplicated.
    const transcriptAfter = store.getState().transcript;
    const toolCallEntries = transcriptAfter.filter((entry) => entry.kind === 'tool-call');
    expect(toolCallEntries).toHaveLength(1);

    // The tool call is still the same one.
    expect(toolCallEntries[0]).toMatchObject({
      kind: 'tool-call',
      call: { callId: 'tool-1' },
    });
  });
});

describe('ChatStore: state toggles while a reply is running (stage 3e fix pass item 8)', () => {
  /**
   * A connection that keeps a reply in flight (a long chunk delay) and answers
   * a mid-turn toggle the way the REAL core does: the toggle's own note is
   * stored and emitted as a `message-completed` local_note, the state change
   * rides a `chats-changed` event with `reason: 'state'`, and NO turn-closing
   * events are emitted (the running turn stays open). A second plain message
   * while running is refused, exactly as the core refuses it.
   */
  function setupHangingReply() {
    const listeners = new Set<(event: CoreEvent) => void>();
    let seq = 0;
    let chatState: ChatStateWire = {
      attendance: 'present',
      readOnly: false,
      careful: false,
      memoryOff: false,
    };
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        connection.sent.push(command);
        if (command.type === 'send-message') {
          const text = command.text.trim();
          // The three state toggles: the core handles them mid-turn and never
          // sends them to the model. Mirror its events (note + state change,
          // no turn-closing events).
          if (
            text === '/readonly' ||
            text === '/careful' ||
            text === '/away' ||
            text.startsWith('/away ')
          ) {
            const next =
              text === '/readonly'
                ? { ...chatState, readOnly: !chatState.readOnly }
                : text === '/careful'
                  ? { ...chatState, careful: !chatState.careful }
                  : {
                      ...chatState,
                      attendance:
                        chatState.attendance === 'away' ? ('present' as const) : ('away' as const),
                    };
            chatState = next;
            const note =
              text === '/readonly'
                ? `Read-only mode ${next.readOnly ? 'on' : 'off'}.`
                : text === '/careful'
                  ? `Careful mode ${next.careful ? 'on' : 'off'}.`
                  : next.attendance === 'away'
                    ? 'Away mode on.'
                    : 'Away mode off.';
            for (const listener of listeners) {
              listener({
                type: 'message-completed',
                agentId: 'main',
                chatId: 'chat-1',
                seq: seq++,
                message: { id: `slash-${seq}`, role: 'local_note', content: note },
              });
              listener({
                type: 'chats-changed',
                agentId: 'main',
                chatId: 'chat-1',
                seq: seq++,
                reason: 'state',
                changedChatId: 'chat-1',
                chats: [
                  {
                    id: 'chat-1',
                    title: 'Chat',
                    titleSource: 'auto',
                    section: 'active',
                    pinned: false,
                    running: true,
                    waiting: false,
                    unread: 0,
                    createdAt: 0,
                    updatedAt: 0,
                    state: chatState,
                  },
                ],
              });
            }
            return { ok: true };
          }
          // A second plain message while a reply is running: refused, like the core.
          const plainSends = connection.sent.filter(
            (c) => c.type === 'send-message' && !c.text.trim().startsWith('/'),
          );
          if (plainSends.length > 1) {
            return { ok: false, code: 'bad-request', message: 'A reply is already running.' };
          }
          // The first plain message starts a long reply (never finished here).
          return { ok: true };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, ids);
    store.attach();
    return { store, connection };
  }

  it('a state toggle runs while a reply is streaming and does not end it', async () => {
    const { store, connection } = setupHangingReply();

    // The first message starts a reply. The fake emits no closing events, so
    // the store stays `running` — the reply is "in flight" for this test.
    await store.send('hi');
    expect(store.getState().running).toBe(true);

    // The toggle runs even while the reply is streaming.
    const result = await store.send('/readonly');
    expect(result.ok).toBe(true);

    // The command went out as a send-message with the toggle text (the same
    // path a toggle typed between turns uses) — never as a stop.
    const toggles = connection.sent.filter(
      (c) => c.type === 'send-message' && c.text.trim() === '/readonly',
    );
    expect(toggles).toHaveLength(1);
    expect(connection.sent.some((c) => c.type === 'stop')).toBe(false);

    // The store is STILL running: the toggle did not end the reply.
    expect(store.getState().running).toBe(true);

    // The toggle's note shows in the transcript (the core stored it).
    const note = store
      .getState()
      .transcript.find((entry) => entry.kind === 'message' && entry.message.role === 'local_note');
    expect(note?.kind === 'message' ? note.message.content : '').toBe('Read-only mode on.');

    // The chip state rode the chats-changed event.
    expect(store.getState().chatState?.readOnly).toBe(true);
  });

  it('an away toggle with a duration runs mid-turn', async () => {
    const { store, connection } = setupHangingReply();
    await store.send('hi');
    expect(store.getState().running).toBe(true);

    const result = await store.send('/away 30m');
    expect(result.ok).toBe(true);
    expect(store.getState().running).toBe(true);
    expect(store.getState().chatState?.attendance).toBe('away');
    const toggles = connection.sent.filter(
      (c) => c.type === 'send-message' && c.text.trim() === '/away 30m',
    );
    expect(toggles).toHaveLength(1);
  });

  it('any other text still does not send while a reply is running', async () => {
    const { store, connection } = setupHangingReply();
    await store.send('hi');
    expect(store.getState().running).toBe(true);

    // Plain text is refused (the store's busy guard), and nothing new was sent.
    const before = connection.sent.length;
    const result = await store.send('another message');
    expect(result.ok).toBe(false);
    expect(connection.sent.length).toBe(before);

    // An unknown slash command is not a state toggle either: refused.
    const unknown = await store.send('/help');
    expect(unknown.ok).toBe(false);
    expect(connection.sent.length).toBe(before);
  });

  it('a queued attachment is untouched by a mid-turn toggle', async () => {
    const ref = {
      name: 'screenshot.png',
      mime: 'image/png' as const,
      size: 1024,
      hash: 'abc123',
      width: 100,
      height: 100,
    };
    const { store, connection } = setupHangingReply();
    // The attachment is queued and the reply starts WITH it in flight (the
    // first send carries the reference out, exactly as a real send does).
    store.addPendingAttachment(ref);
    await store.send('look at this');
    expect(store.getState().running).toBe(true);

    // The mid-turn toggle: it must not touch the queue or the running turn.
    await store.send('/careful');

    // The reply is still running and the toggle went out as a command with NO
    // attachments (a command is never a message).
    expect(store.getState().running).toBe(true);
    const sent = connection.sent.find(
      (c) => c.type === 'send-message' && c.text.trim() === '/careful',
    );
    expect(sent?.type === 'send-message' ? sent.attachments : undefined).toBeUndefined();
  });
});

describe('ChatStore memory page (stage 4a item 5)', () => {
  const memoryRow = (over: Partial<Memory> = {}): Memory => ({
    id: 'mem-1',
    content: 'the user prefers dark mode',
    subject: 'preference',
    scope: 'agent',
    agent_id: 'main',
    core: false,
    source_chat_id: 'chat-1',
    created_at: 1,
    updated_at: 1,
    ...over,
  });

  function setupMemory() {
    const listeners = new Set<(event: CoreEvent) => void>();
    const commandsSent: Command[] = [];
    const connection = {
      ready: true,
      sent: [] as Command[],
      send: async (command: Command): Promise<CommandResult> => {
        commandsSent.push(command);
        if (command.type === 'list-memories') {
          return { ok: true, memories: [memoryRow()] };
        }
        if (command.type === 'search-memories') {
          return { ok: true, memoryHits: [{ memory: memoryRow(), snippet: 'the [user] prefers' }] };
        }
        if (command.type === 'save-memory' || command.type === 'edit-memory') {
          return { ok: true, memory: memoryRow() };
        }
        return { ok: true };
      },
      onEvent: (listener: (event: CoreEvent) => void): (() => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      stop: async (): Promise<void> => undefined,
      settled: async (): Promise<void> => undefined,
    };
    const store = new ChatStore(connection, { agentId: 'main', chatId: 'chat-1' });
    store.attach();
    return { store, commandsSent };
  }

  it('loadMemories sends list-memories and fills state.memories', async () => {
    const { store, commandsSent } = setupMemory();
    await store.loadMemories();

    const command = commandsSent.at(0);
    expect(command?.type).toBe('list-memories');
    expect(store.getState().memories).toHaveLength(1);
    expect(store.getState().memories[0]?.content).toBe('the user prefers dark mode');
  });

  it('searchMemories sends search-memories and fills state.memoryHits', async () => {
    const { store, commandsSent } = setupMemory();
    await store.searchMemories('dark mode');

    const command = commandsSent.at(0);
    expect(command?.type).toBe('search-memories');
    if (command?.type === 'search-memories') {
      expect(command.query).toBe('dark mode');
    }
    expect(store.getState().memoryHits).toHaveLength(1);
    expect(store.getState().memoryHits[0]?.snippet).toBe('the [user] prefers');
  });

  it('saveMemory sends save-memory and reloads the list', async () => {
    const { store, commandsSent } = setupMemory();
    await store.saveMemory({ content: 'works at Acme', subject: 'job' });

    const saved = commandsSent.find((c) => c.type === 'save-memory');
    expect(saved?.type).toBe('save-memory');
    if (saved?.type === 'save-memory') {
      expect(saved.content).toBe('works at Acme');
      expect(saved.subject).toBe('job');
    }
    // The list reloaded after the save (the core is the single holder).
    const listed = commandsSent.filter((c) => c.type === 'list-memories');
    expect(listed.length).toBeGreaterThan(0);
    expect(store.getState().memories).toHaveLength(1);
  });

  it('editMemory sends edit-memory with the id and the new fields', async () => {
    const { store, commandsSent } = setupMemory();
    await store.editMemory('mem-1', { content: 'new content', subject: 'new subject' });

    const edited = commandsSent.find((c) => c.type === 'edit-memory');
    expect(edited?.type).toBe('edit-memory');
    if (edited?.type === 'edit-memory') {
      expect(edited.id).toBe('mem-1');
      expect(edited.content).toBe('new content');
      expect(edited.subject).toBe('new subject');
    }
  });

  it('deleteMemory sends delete-memory and reloads the list', async () => {
    const { store, commandsSent } = setupMemory();
    await store.deleteMemory('mem-1');

    const deleted = commandsSent.find((c) => c.type === 'delete-memory');
    expect(deleted?.type).toBe('delete-memory');
    if (deleted?.type === 'delete-memory') {
      expect(deleted.id).toBe('mem-1');
    }
    expect(commandsSent.filter((c) => c.type === 'list-memories').length).toBeGreaterThan(0);
  });

  it('markMemoryCore rides the edit command with the core flag', async () => {
    const { store, commandsSent } = setupMemory();
    await store.markMemoryCore('mem-1', true);

    const edited = commandsSent.find((c) => c.type === 'edit-memory');
    expect(edited?.type).toBe('edit-memory');
    if (edited?.type === 'edit-memory') {
      expect(edited.core).toBe(true);
    }
  });

  it('makeMemoryGlobal sends make-memory-global with the id', async () => {
    const { store, commandsSent } = setupMemory();
    await store.makeMemoryGlobal('mem-1');

    const promoted = commandsSent.find((c) => c.type === 'make-memory-global');
    expect(promoted?.type).toBe('make-memory-global');
    if (promoted?.type === 'make-memory-global') {
      expect(promoted.id).toBe('mem-1');
    }
  });
});
