// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { createFakeConnection } from '../connection/fake-connection.js';
import { ChatStore } from './chat-store.js';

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
    // get-state reports the last probe, which has not run yet, so models start empty.
    expect(state.models).toEqual([]);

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
