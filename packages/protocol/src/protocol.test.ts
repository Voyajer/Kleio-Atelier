import { describe, expect, it } from 'vitest';
import { z } from 'zod';

// Import through the package index on purpose: it is the module that sets
// zod's jitless config, and it is how the desktop app consumes the package.
import {
  commandSchema,
  connectionConfigSchema,
  coreEventSchema,
  persistedConfigSchema,
  rpcRequestSchema,
  rpcResponseSchema,
} from './index.js';

const base = { agentId: 'main', chatId: 'chat-1' };

describe('zod configuration', () => {
  it('runs jitless so schemas work under a no-eval CSP', () => {
    // The renderer CSP blocks `new Function`, which zod 4 uses to compile
    // object fast paths. The protocol package sets jitless at import time;
    // prove the flag is actually visible to zod (core.globalConfig) and that
    // parsing still works without code generation.
    expect(z.core.globalConfig.jitless).toBe(true);

    // Parsing a nested object schema must succeed without code generation.
    const parsed = commandSchema.parse({ agentId: 'main', chatId: 'main', type: 'stop' });
    expect(parsed.type).toBe('stop');
  });
});

describe('commands', () => {
  it('parses a send-message command', () => {
    const parsed = commandSchema.parse({ ...base, type: 'send-message', text: 'hello' });
    expect(parsed.type).toBe('send-message');
  });

  it('parses the out-of-band set-api-key command', () => {
    // The key rides this dedicated instruction, never the config channel.
    const parsed = commandSchema.parse({ ...base, type: 'set-api-key', value: 'sk-fake' });
    expect(parsed.type).toBe('set-api-key');
    if (parsed.type === 'set-api-key') expect(parsed.value).toBe('sk-fake');
  });

  it('rejects a set-api-key command without a value', () => {
    expect(() => commandSchema.parse({ ...base, type: 'set-api-key' })).toThrow();
  });

  it('parses stop, get-connection, set-connection, list-models and get-state', () => {
    expect(commandSchema.parse({ ...base, type: 'stop' }).type).toBe('stop');
    expect(commandSchema.parse({ ...base, type: 'get-connection' }).type).toBe('get-connection');
    expect(commandSchema.parse({ ...base, type: 'list-models' }).type).toBe('list-models');
    expect(commandSchema.parse({ ...base, type: 'get-state' }).type).toBe('get-state');
    expect(commandSchema.parse({ ...base, type: 'test-connection' }).type).toBe('test-connection');
  });

  it('rejects an unknown command type', () => {
    expect(() => commandSchema.parse({ ...base, type: 'launch-missiles' })).toThrow();
  });

  it('rejects a command missing its ids', () => {
    expect(() => commandSchema.parse({ type: 'stop' })).toThrow();
  });

  it('rejects an empty message', () => {
    expect(() => commandSchema.parse({ ...base, type: 'send-message', text: '' })).toThrow();
  });
});

describe('connection config', () => {
  it('keeps blank optional settings out of the object', () => {
    const config = connectionConfigSchema.parse({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    });
    expect(config.temperature).toBeUndefined();
    expect(config.contextSize).toBeUndefined();
    // The live config schema carries NO apiKey field either (stage 1.5 item 2):
    // the key lives in the keyring and reaches the core out-of-band.
    expect('apiKey' in config.provider).toBe(false);
  });

  it('strips an apiKey that a hand-sent command smuggles into the provider', () => {
    // Zod objects strip unknown keys, so a key riding the set-connection
    // command is dropped before it can reach the persisted config or a log.
    const config = connectionConfigSchema.parse({
      provider: {
        id: 'unsloth',
        name: 'Unsloth',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
        apiKey: 'sk-smuggled',
      },
      model: 'qwen3',
    });
    expect('apiKey' in config.provider).toBe(false);
  });

  it('accepts temperature and context size when set', () => {
    const config = connectionConfigSchema.parse({
      provider: {
        id: 'unsloth',
        name: 'Unsloth',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      temperature: 0.7,
      contextSize: 8192,
    });
    expect(config.temperature).toBe(0.7);
    expect(config.contextSize).toBe(8192);
  });

  it('rejects an out-of-range temperature', () => {
    expect(() =>
      connectionConfigSchema.parse({
        provider: {
          id: 'p',
          name: 'p',
          type: 'openai-compatible',
          baseUrl: 'http://x/v1',
        },
        model: 'm',
        temperature: 5,
      }),
    ).toThrow();
  });
});

describe('persisted config', () => {
  it('parses the persisted shape and has no apiKey field', () => {
    const parsed = persistedConfigSchema.parse({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      temperature: 0.7,
      contextSize: 8192,
    });

    expect(parsed.provider.baseUrl).toBe('http://localhost:8888/v1');
    expect(parsed.model).toBe('qwen3');
    // The persisted shape must never carry a key (DESIGN.md section 4).
    expect('apiKey' in parsed.provider).toBe(false);
  });

  it('strips an apiKey that a hand-edited file smuggles in', () => {
    const parsed = persistedConfigSchema.parse({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
        apiKey: 'sk-leak',
      },
      model: 'qwen3',
    });

    expect('apiKey' in parsed.provider).toBe(false);
  });
});

describe('events', () => {
  it('parses each event type', () => {
    expect(
      coreEventSchema.parse({ ...base, seq: 0, type: 'text-delta', messageId: 'm', text: 'a' })
        .type,
    ).toBe('text-delta');
    expect(
      coreEventSchema.parse({
        ...base,
        seq: 1,
        type: 'reasoning-delta',
        messageId: 'm',
        text: 'thinking',
      }).type,
    ).toBe('reasoning-delta');
    expect(
      coreEventSchema.parse({
        ...base,
        seq: 2,
        type: 'turn-finished',
        messageId: 'm',
        reason: 'done',
      }).type,
    ).toBe('turn-finished');
    expect(
      coreEventSchema.parse({
        ...base,
        seq: 3,
        type: 'error',
        code: 'server-unreachable',
        message: 'down',
        retryable: true,
      }).type,
    ).toBe('error');
    expect(
      coreEventSchema.parse({ ...base, seq: 4, type: 'status', status: 'streaming' }).type,
    ).toBe('status');
  });

  it('rejects an event without an agentId', () => {
    expect(() => coreEventSchema.parse({ seq: 0, type: 'status', status: 'idle' })).toThrow();
  });
});

describe('rpc envelope', () => {
  it('round-trips a request and a response', () => {
    const request = rpcRequestSchema.parse({ id: 1, command: { ...base, type: 'stop' } });
    expect(request.id).toBe(1);

    const response = rpcResponseSchema.parse({
      id: 1,
      result: { ok: true },
    });
    expect(response.result.ok).toBe(true);
  });

  it('rejects a response whose id does not match a number', () => {
    expect(() => rpcResponseSchema.parse({ id: 'one', result: { ok: true } })).toThrow();
  });

  it('keeps every payload field through the result union (no left-to-right stripping)', () => {
    // Regression: zod unions try branches in order and strip unmatched keys,
    // so `{ok: true, config, state}` used to be squeezed into the bare
    // `{ok: true}` branch and the UI received an empty result. Each result
    // shape must survive rpcResponseSchema intact.
    const config = {
      provider: {
        id: 'unsloth',
        name: 'Unsloth',
        type: 'openai-compatible',
        baseUrl: 'http://x/v1',
      },
      model: 'm',
    };
    const state = { reachable: true, models: ['a', 'b'] };

    const settings = rpcResponseSchema.parse({ id: 1, result: { ok: true, config, state } });
    expect(settings.result).toEqual({ ok: true, config, state });

    const models = rpcResponseSchema.parse({ id: 2, result: { ok: true, models: ['a'] } });
    expect(models.result).toEqual({ ok: true, models: ['a'] });

    const full = rpcResponseSchema.parse({
      id: 3,
      result: { ok: true, history: [], running: false, config, state },
    });
    expect(full.result).toEqual({ ok: true, history: [], running: false, config, state });

    const failure = rpcResponseSchema.parse({
      id: 4,
      result: { ok: false, code: 'server-unreachable', message: 'down' },
    });
    expect(failure.result).toEqual({ ok: false, code: 'server-unreachable', message: 'down' });

    const bare = rpcResponseSchema.parse({ id: 5, result: { ok: true } });
    expect(bare.result).toEqual({ ok: true });
  });
});
