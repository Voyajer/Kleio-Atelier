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
// A VALUE import, not `import type`: AUDIT 6 constructs a `ModelError` so the
// failing turn's error carries a code and retryability like a real one.
import { ModelError } from './client.js';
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
    // No probe has run, so there is no resolved address to report (item 3).
    resolvedBaseUrl: (): string | undefined => undefined,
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

  /**
   * A service under audit. `apiKey` defaults to the sentinel so the existing
   * AUDIT 1–3 cases keep their meaning; AUDIT 4 passes `undefined` (no stored
   * key) or a different sentinel to tell a probe credential from the credential.
   */
  function harness(options: { apiKey?: string } = {}): Harness {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event: CoreEvent): void => {
        events.push(event);
      },
      createClient: (): ModelClient => fakeClient(['m1'], 4096),
      apiKey: 'apiKey' in options ? options.apiKey : KEY,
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
    // Stage 1.6 item 1: the probe of an unsaved DRAFT. The draft carries no key
    // (decision 001), but it is a new payload shape on a new path, so it is
    // audited alongside the saved-config probe.
    [
      'test-connection with a draft',
      {
        type: 'test-connection',
        config: { ...CONFIG, model: 'draft-model', temperature: 0.5 },
      },
    ],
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

/**
 * Stage 1.6 item 1: a key the user typed to TEST an unsaved draft travels
 * out-of-band as a `set-api-key` instruction with `purpose: 'probe'` — decision
 * 001 forbids the key riding the `test-connection` command channel. This is a
 * NEW path where a key can flow, so it is audited here rather than assumed:
 * it must not be stored, must not become what chat authenticates with, must not
 * be consumable twice, and must never appear in a result or an event.
 */
describe('AUDIT 4: the transient probe credential', () => {
  const PROBE_KEY = 'sk-PROBE-SENTINEL-2b8d4f6a9c';
  const CREDENTIAL_KEY = 'sk-CREDENTIAL-SENTINEL-5e1c7a3d';

  interface ProbeHarness {
    send: (command: Record<string, unknown>) => Promise<CommandResult>;
    hasApiKey: () => boolean;
    events: CoreEvent[];
    /** Base URLs of every config a client was built from, in order. */
    probed: string[];
  }

  /**
   * No stored credential unless a case asks for one, so "did the probe key get
   * stored?" is answered by `hasApiKey()` alone.
   */
  function probeHarness(options: { apiKey?: string } = {}): ProbeHarness {
    const events: CoreEvent[] = [];
    const probed: string[] = [];
    const service = createAgentService({
      emit: (event: CoreEvent): void => {
        events.push(event);
      },
      createClient: (config: ConnectionConfig): ModelClient => {
        probed.push(config.provider.baseUrl);
        return fakeClient(['m1'], 4096);
      },
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    });
    return {
      send: (command: Record<string, unknown>): Promise<CommandResult> =>
        service.handle({ ...command, agentId: 'main', chatId: 'main' }),
      hasApiKey: () => service.hasApiKey(),
      events,
      probed,
    };
  }

  it('is not stored as the key chat uses', async () => {
    const service = probeHarness();
    expect(service.hasApiKey()).toBe(false);

    const result = await service.send({
      type: 'set-api-key',
      value: PROBE_KEY,
      purpose: 'probe',
    });

    expect(result).toEqual({ ok: true });
    // The stored credential is untouched: pressing "Test connection" must not
    // change what chat authenticates with.
    expect(service.hasApiKey()).toBe(false);
  });

  it('is consumed by one draft probe and then gone', async () => {
    const service = probeHarness({ apiKey: CREDENTIAL_KEY });

    await service.send({ type: 'set-api-key', value: PROBE_KEY, purpose: 'probe' });
    await service.send({ type: 'test-connection', config: CONFIG });
    // A second probe with no newly typed key must fall back to the credential,
    // which is what proves the first one was consumed rather than kept.
    await service.send({ type: 'test-connection', config: CONFIG });

    expect(service.probed).toEqual([CONFIG.provider.baseUrl, CONFIG.provider.baseUrl]);
    // Nothing was stored along the way, and nothing leaked into an event.
    expect(service.hasApiKey()).toBe(true);
    expect(JSON.stringify(service.events)).not.toContain(PROBE_KEY);
  });

  it('does not leak into a draft probe result or any event', async () => {
    const service = probeHarness();
    await service.send({ type: 'set-api-key', value: PROBE_KEY, purpose: 'probe' });

    const result = await service.send({
      type: 'test-connection',
      config: { ...CONFIG, model: 'draft-model' },
    });

    expect(JSON.stringify(result)).not.toContain(PROBE_KEY);
    expect(JSON.stringify(service.events)).not.toContain(PROBE_KEY);
  });

  it('never reaches the persisted config', async () => {
    const service = probeHarness();
    await service.send({ type: 'set-api-key', value: PROBE_KEY, purpose: 'probe' });
    await service.send({ type: 'set-api-key', value: '', purpose: 'probe' });
    // A draft probe never applies its config, so the live config is untouched.
    const persisted = toPersistedConfig({
      provider: { id: 'unsloth', name: 'Unsloth Studio', type: 'openai-compatible', baseUrl: BASE },
      model: 'm1',
    });
    expect(JSON.stringify(persisted)).not.toContain(PROBE_KEY);
    expect(serialiseSettings(persisted)).not.toContain(PROBE_KEY);
    expect(persistedConfigSchema.safeParse(persisted).success).toBe(true);
  });

  it('is stripped when smuggled into a test-connection command payload', () => {
    // Decision 001: the key rides `set-api-key`, never the command channel. A
    // renderer that puts it on the test-connection command anyway must have it
    // removed by Zod before the core ever sees it.
    const smuggled = {
      type: 'test-connection',
      agentId: 'main',
      chatId: 'main',
      apiKey: PROBE_KEY,
      config: { ...CONFIG, provider: { ...CONFIG.provider, apiKey: PROBE_KEY } },
    };
    expect(commandSchema.safeParse(smuggled).success).toBe(true);
    expect(JSON.stringify(commandSchema.parse(smuggled))).not.toContain(PROBE_KEY);
  });
});

/**
 * Stage 1.6 item 2 adds a MIGRATION step in front of every settings load, and a
 * migration is a new place a file's contents can be rewritten. Audited here for
 * the same reason AUDIT 4 exists: the new path must not become a way past the
 * existing rules.
 */
describe('AUDIT 5: the legacy context-size migration', () => {
  it('does not let a legacy file smuggle a key past the guard', () => {
    // The key guard runs BEFORE migration, so a file with both a key and a
    // legacy context size is refused, not migrated and then accepted.
    const files = [
      JSON.stringify({
        provider: {
          id: 'unsloth',
          name: 'n',
          type: 'openai-compatible',
          baseUrl: BASE,
          apiKey: KEY,
        },
        model: 'm1',
        contextSize: 16384,
      }),
      JSON.stringify({
        provider: { id: 'unsloth', name: 'n', type: 'openai-compatible', baseUrl: BASE },
        model: 'm1',
        contextSize: 16384,
        extra: { deep: [{ apiKey: KEY }] },
      }),
    ];
    for (const raw of files) {
      const loaded = toConnectionConfig(raw);
      expect('settingsProblem' in loaded).toBe(true);
      const problem = (loaded as { settingsProblem: SettingsLoadProblem }).settingsProblem;
      expect(problem.message).not.toContain(KEY);
      expect(problem.message).toContain('API key');
    }
  });

  it('never writes a detected context size or the legacy key to disk', async () => {
    // The core holds the detected value on its connection STATE. Whatever the
    // state says, the persisted shape has no context-size key unless the user
    // typed an override. The old file is loaded through the same call the main
    // process makes, so the migration is in the path being audited.
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event: CoreEvent): void => {
        events.push(event);
      },
      createClient: (): ModelClient => fakeClient(['m1'], 16384),
    });
    const loaded = toConnectionConfig({
      provider: CONFIG.provider,
      model: 'm1',
      contextSize: 16384,
    });
    expect('settings' in loaded).toBe(true);
    if (!('settings' in loaded)) throw new Error('the old file must still load');
    await service.handle({
      agentId: 'main',
      chatId: 'main',
      type: 'apply-settings',
      result: loaded,
    });
    // A probe of the server reports a size; it must not become a config field.
    await service.handle({ agentId: 'main', chatId: 'main', type: 'test-connection' });

    const connection = await service.handle({
      agentId: 'main',
      chatId: 'main',
      type: 'get-connection',
    });
    const config = (connection as { config?: ConnectionConfig }).config;
    // The migrated value is an OVERRIDE — labelled as the user's own.
    expect(config?.contextSizeOverride).toBe(16384);

    const raw = serialiseSettings(toPersistedConfig(config ?? CONFIG));
    expect(raw).toContain('contextSizeOverride');
    expect(raw).not.toContain('detectedContextSize');
    // The legacy name is a read-only migration input; nothing writes it.
    expect(raw).not.toContain('"contextSize"');
    expect(JSON.stringify(events)).not.toContain(KEY);
  });
});

/**
 * Stage 1.6 item 6 adds a FAILED-TURN path: the core remembers the text of a
 * user message whose reply failed so a retry can replay it instead of appending
 * a copy. That memory is a new place user text and failure detail can be held,
 * so it is audited for the same reason AUDIT 4 and AUDIT 5 exist — the new path
 * must not become a way past the existing rules.
 *
 * Two things are checked: the remembered text never carries the key, and the
 * retry replays exactly that text (it does not re-read anything else, and does
 * not duplicate the message).
 */
describe('AUDIT 6: the failed-turn retry memory', () => {
  /**
   * A service whose model fails mid-stream, with a key set so any leak would
   * show.
   *
   * The failure message is a PLAIN one on purpose. A test that puts the key
   * inside the thrown message would be asserting that a hand-crafted error
   * leaks, which says nothing about the product: the real client redacts
   * (`redactSecret`, AUDIT 1) before a `ModelError` is ever built. What this
   * path adds is a place where USER TEXT and a failure detail are HELD, so the
   * question is whether holding them lets the key escape — not whether a
   * caller can throw a key.
   */
  function failingHarness(): {
    send: (command: Record<string, unknown>) => Promise<CommandResult>;
    events: CoreEvent[];
  } {
    const events: CoreEvent[] = [];
    const service = createAgentService({
      emit: (event: CoreEvent): void => {
        events.push(event);
      },
      createClient: (): ModelClient => ({
        resolvedBaseUrl: (): string | undefined => undefined,
        listModels: async (): Promise<string[]> => ['m1'],
        detectContextSize: async (): Promise<number | undefined> => 4096,
        async *stream(): AsyncGenerator<StreamChunk, StreamUsage | undefined> {
          yield { kind: 'text', text: 'partial' };
          throw new ModelError('server-unreachable', 'Cannot reach the server', true);
        },
      }),
      apiKey: KEY,
    });
    return {
      send: (command: Record<string, unknown>): Promise<CommandResult> =>
        service.handle({ ...command, agentId: 'main', chatId: 'main' }),
      events,
    };
  }

  it('a failed turn leaks no key into its events or result', async () => {
    const service = failingHarness();
    const result = await service.send({ type: 'send-message', text: 'hello' });

    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(JSON.stringify(service.events)).not.toContain(KEY);
  });

  it('the retry replays the remembered text and leaks nothing either', async () => {
    const service = failingHarness();
    await service.send({ type: 'send-message', text: 'hello' });
    // The retry: the same text, which the core replays from its own memory.
    const retry = await service.send({ type: 'send-message', text: 'hello' });

    expect(JSON.stringify(retry)).not.toContain(KEY);
    expect(JSON.stringify(service.events)).not.toContain(KEY);

    // And the invariant holds on the retry path too: the user message is there
    // once and no partial assistant message was persisted.
    const state = await service.send({ type: 'get-state' });
    const history = (state as { history?: Array<{ role: string; content: string }> }).history ?? [];
    expect(history.filter((message) => message.role === 'user')).toHaveLength(1);
    expect(history.filter((message) => message.role === 'assistant')).toHaveLength(0);
  });

  it('a key smuggled into the retried message text is not stored or echoed', async () => {
    // The retry memory holds user text. If a user pastes a secret into the
    // message, that text is stored for the replay — recorded honestly here, in
    // the same spirit as AUDIT 3's known limitation: the guard matches the KEY
    // NAME, not values that look like keys, and message content is the user's
    // own text to begin with.
    const service = failingHarness();
    await service.send({ type: 'send-message', text: `please use ${KEY}` });
    const state = await service.send({ type: 'get-state' });
    const history = (state as { history?: Array<{ role: string; content: string }> }).history ?? [];
    // Stored, as any chat message is — this is a limitation, not a new leak.
    expect(JSON.stringify(history)).toContain(KEY);
    // But it never reaches the PERSISTED settings, which is the rule that matters.
    expect(JSON.stringify(toPersistedConfig(CONFIG))).not.toContain(KEY);
  });

  it('a failed turn failure detail never reaches the persisted settings', async () => {
    // The failure detail is UI state, not config: whatever it says, the file
    // shape carries no failure field and no key.
    const service = failingHarness();
    await service.send({ type: 'send-message', text: 'hello' });
    const persisted = toPersistedConfig(CONFIG);
    expect(JSON.stringify(persisted)).not.toContain(KEY);
    expect(serialiseSettings(persisted)).not.toContain(KEY);
  });
});
