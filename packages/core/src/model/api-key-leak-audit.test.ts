/**
 * INDEPENDENT ADVERSARIAL AUDIT of the stage 1.5 item 2 claim (written by the
 * verification pass, not by the implementer): the API key must never appear in
 * the persisted config, the protocol's connection config, any command result,
 * any event, or any error message that reaches the UI.
 *
 * These tests try to BREAK the claim rather than restate it. Each uses a
 * distinctive sentinel key so a leak cannot be confused with unrelated text.
 */
import {
  commandSchema,
  connectionConfigSchema,
  persistedConfigSchema,
  type CommandResult,
  type ConnectionConfig,
  type CoreEvent,
  type PersistedConnectionConfig,
  type SettingsLoadProblem,
} from '@kleio/protocol';
import { describe, expect, it } from 'vitest';

import { createAgentService } from '../agent/agent-service.js';
import {
  serialiseSettings,
  toConnectionConfig,
  toPersistedConfig,
} from '../settings/settings-store.js';
import type { ModelClient, StreamChunk, StreamUsage } from './client.js';
import type { ModelError } from './client.js';
import { createOpenAiClient } from './openai-client.js';

/** A sentinel with a shape no real code or fixture would contain. */
const KEY = 'sk-AUDIT-SENTINEL-7f3a9c2e1b';
const BASE = 'http://x/v1';

/** The message a failure would surface to the user, as an empty string if none. */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function stubFetch(status: number, body: string): typeof fetch {
  return (async () => {
    return new Response(body, {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }) as unknown as typeof fetch;
}

/** A client that answers without touching the network. */
function fakeClient(models: string[] = ['m1'], contextSize?: number): ModelClient {
  return {
    listModels: async (): Promise<string[]> => models,
    detectContextSize: async (): Promise<number | undefined> => contextSize,
    stream() {
      return (async function* (): AsyncGenerator<StreamChunk, StreamUsage | undefined> {
        yield { kind: 'text', text: 'ok' };
        return undefined;
      })();
    },
  };
}

const CONFIG: ConnectionConfig = {
  provider: { id: 'unsloth', name: 'Unsloth Studio', type: 'openai-compatible', baseUrl: BASE },
  model: 'm1',
};

describe('AUDIT 1: the API key never leaks into an error message', () => {
  it('a 401 error carries no key, even with a response body snippet', async () => {
    const client = createOpenAiClient({
      baseUrl: BASE,
      apiKey: KEY,
      fetchImpl: stubFetch(401, '{"error":{"message":"invalid api key"}}'),
    });
    const error = await client
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect((error as ModelError).kind).toBe('unauthorized');
    expect(messageOf(error)).not.toContain(KEY);
  });

  it.each([
    [404, '{"error":"no such model"}'],
    [400, '{"error":"unknown field"}'],
    [500, '{"error":"boom"}'],
  ])('a %i error carries no key', async (status, body) => {
    const client = createOpenAiClient({
      baseUrl: BASE,
      apiKey: KEY,
      fetchImpl: stubFetch(status, body),
    });
    const error = await client
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect(messageOf(error)).not.toContain(KEY);
  });

  it('a fetch rejection that echoes the request carries no key', async () => {
    // The key travels in the Authorization header of this very request, so a
    // naive `String(error.message)` would carry it into the UI error banner.
    const impl = (async () => {
      throw new Error(`fetch failed for GET ${BASE}/models with authorization: Bearer ${KEY}`);
    }) as unknown as typeof fetch;
    const client = createOpenAiClient({ baseUrl: BASE, apiKey: KEY, fetchImpl: impl });
    const error = await client
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect((error as ModelError).kind).toBe('server-unreachable');
    expect(messageOf(error)).not.toContain(KEY);
  });
  it('a server that echoes the Authorization header back in its body is redacted', async () => {
    const client = createOpenAiClient({
      baseUrl: BASE,
      apiKey: KEY,
      fetchImpl: stubFetch(400, `{"error":"got Authorization: Bearer ${KEY}"}`),
    });
    const error = await client
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect(messageOf(error)).not.toContain(KEY);
  });

  it('a server that echoes only "Bearer <key>" is redacted too', async () => {
    const client = createOpenAiClient({
      baseUrl: BASE,
      apiKey: KEY,
      fetchImpl: stubFetch(500, `{"error":"saw Bearer ${KEY} in header"}`),
    });
    const error = await client
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect(messageOf(error)).not.toContain(KEY);
  });

  it('a server that echoes some unrelated Bearer token is redacted', async () => {
    // Defense in depth: a token the client never sent should still not be shown.
    const client = createOpenAiClient({
      baseUrl: BASE,
      apiKey: KEY,
      fetchImpl: stubFetch(400, '{"error":"saw Bearer sk-other-TOKEN in header"}'),
    });
    const error = await client
      .listModels(new AbortController().signal)
      .catch((cause: unknown) => cause);
    expect(messageOf(error)).not.toContain('sk-other-TOKEN');
  });
});

describe('AUDIT 2: the API key never reaches a command result or an event', () => {
  interface Harness {
    send: (command: Record<string, unknown>) => Promise<CommandResult>;
    hasApiKey: () => boolean;
    setApiKey: (value: string) => void;
    events: CoreEvent[];
  }

  function harness(): Harness {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event: CoreEvent): void => {
        events.push(event);
      },
      createClient: (): ModelClient => fakeClient(['m1'], 4096),
      apiKey: KEY,
    });
    return {
      send: (command: Record<string, unknown>): Promise<CommandResult> =>
        service.handle({ ...command, agentId: 'main', chatId: 'main' }),
      hasApiKey: () => service.hasApiKey(),
      setApiKey: (value: string): void => service.setApiKey(value),
      events,
    };
  }

  const COMMANDS: Array<[string, Record<string, unknown>]> = [
    ['get-connection', { type: 'get-connection' }],
    ['get-state', { type: 'get-state' }],
    ['test-connection', { type: 'test-connection' }],
    ['list-models', { type: 'list-models' }],
    ['set-connection', { type: 'set-connection', config: CONFIG }],
  ];

  it.each(COMMANDS)(
    'the %s result and every event it raises are key-free',
    async (_name, command) => {
      const service = harness();
      const result = await service.send(command);
      expect(JSON.stringify(result)).not.toContain(KEY);
      expect(JSON.stringify(service.events)).not.toContain(KEY);
    },
  );

  it('the set-api-key result is exactly {ok: true} and echoes nothing', async () => {
    const service = harness();
    const result = await service.send({ type: 'set-api-key', value: KEY });
    expect(result).toEqual({ ok: true });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(service.events)).not.toContain(KEY);
  });

  it('a full turn emits key-free events and results', async () => {
    const service = harness();
    const result = await service.send({ type: 'send-message', text: 'hello' });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(service.events)).not.toContain(KEY);
    expect(service.events.length).toBeGreaterThan(0);
  });

  it('hasApiKey() is a strict boolean', () => {
    const service = harness();
    expect(service.hasApiKey()).toBe(true);
    service.setApiKey('');
    expect(service.hasApiKey()).toBe(false);
    service.setApiKey('sk-new');
    expect(service.hasApiKey()).toBe(true);
  });
});

describe('AUDIT 3: the API key never reaches the persisted file', () => {
  it('an apiKey smuggled into a set-connection command is stripped', () => {
    const smuggled = {
      type: 'set-connection',
      agentId: 'main',
      chatId: 'main',
      config: {
        ...CONFIG,
        provider: { ...CONFIG.provider, apiKey: KEY },
      },
    };
    expect(commandSchema.safeParse(smuggled).success).toBe(true);
    expect(JSON.stringify(commandSchema.parse(smuggled))).not.toContain(KEY);
    const parsed = connectionConfigSchema.parse({
      ...CONFIG,
      provider: { ...CONFIG.provider, apiKey: KEY },
    });
    expect(JSON.stringify(parsed)).not.toContain(KEY);
    expect('apiKey' in parsed.provider).toBe(false);
  });

  it('toPersistedConfig drops an apiKey injected onto the live config', () => {
    const dirty: ConnectionConfig = {
      ...CONFIG,
      provider: { ...CONFIG.provider, apiKey: KEY } as unknown as ConnectionConfig['provider'],
    };
    const persisted = toPersistedConfig(dirty);
    expect(JSON.stringify(persisted)).not.toContain(KEY);
    expect(persistedConfigSchema.safeParse(persisted).success).toBe(true);
  });

  it('a hand-edited file carrying apiKey at any depth is rejected', () => {
    const files = [
      JSON.stringify({ provider: { ...CONFIG.provider, apiKey: KEY }, model: 'm1' }),
      JSON.stringify({
        provider: CONFIG.provider,
        model: 'm1',
        extra: { deep: [1, { apiKey: KEY }] },
      }),
      JSON.stringify({
        provider: CONFIG.provider,
        model: 'm1',
        list: [{ nested: { apiKey: KEY } }],
      }),
      JSON.stringify([{ apiKey: KEY }]),
    ];
    for (const raw of files) {
      const loaded = toConnectionConfig(raw);
      expect('settingsProblem' in loaded).toBe(true);
      const problem = (loaded as { settingsProblem: SettingsLoadProblem }).settingsProblem;
      expect(problem.message).not.toContain(KEY);
    }
  });

  it('a key stored under a differently-named field never enters the config', () => {
    for (const field of ['api_key', 'key', 'secret', 'token', 'api-key']) {
      const raw = JSON.stringify({ provider: { ...CONFIG.provider, [field]: KEY }, model: 'm1' });
      const loaded = toConnectionConfig(raw);
      expect('settings' in loaded).toBe(true);
      const settings = (loaded as { settings: PersistedConnectionConfig }).settings;
      expect(JSON.stringify(settings)).not.toContain(KEY);
      expect(serialiseSettings(settings)).not.toContain(KEY);
    }
  });

  it('KNOWN LIMITATION: a key pasted into a named field is persisted verbatim', () => {
    // The guard matches the KEY NAME `apiKey`, not values that look like keys.
    // A user who pastes a secret into Base URL or the provider name has typed it
    // into a plain-text field, and it is stored. Recorded so the report claims
    // no more than the implementation does.
    const dirty: ConnectionConfig = {
      provider: {
        ...CONFIG.provider,
        baseUrl: `https://api.example.com/v1?key=${KEY}`,
      },
      model: 'm1',
    };
    expect(serialiseSettings(toPersistedConfig(dirty))).toContain(KEY);
  });
});
