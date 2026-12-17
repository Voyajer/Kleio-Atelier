import { describe, expect, it } from 'vitest';

import { commandSchema } from './commands.js';
import { connectionConfigSchema } from './connection.js';
import { coreEventSchema } from './events.js';
import { rpcRequestSchema, rpcResponseSchema } from './rpc.js';

const base = { agentId: 'main', chatId: 'chat-1' };

describe('commands', () => {
  it('parses a send-message command', () => {
    const parsed = commandSchema.parse({ ...base, type: 'send-message', text: 'hello' });
    expect(parsed.type).toBe('send-message');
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
    expect(config.provider.apiKey).toBeUndefined();
  });

  it('accepts temperature and context size when set', () => {
    const config = connectionConfigSchema.parse({
      provider: {
        id: 'unsloth',
        name: 'Unsloth',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
        apiKey: 'k',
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
});
