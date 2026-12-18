import { describe, expect, it } from 'vitest';

import { serialiseSettings, toConnectionConfig, toPersistedConfig } from './settings-store.js';
import type { ConnectionConfig } from '@kleio/protocol';

/**
 * A config with every persistable field set. The live config schema carries
 * NO apiKey field (stage 1.5 item 2 moved the key to the keyring), so a "key
 * that must not survive" is simulated by a raw object with an extra key, and
 * the persisted output is checked for its absence.
 */
const FULL_CONFIG: ConnectionConfig = {
  provider: {
    id: 'unsloth',
    name: 'Unsloth Studio',
    type: 'openai-compatible',
    baseUrl: 'http://localhost:8888/v1',
  },
  model: 'qwen3',
  temperature: 0.7,
  contextSize: 8192,
  idleTimeoutSeconds: 300,
};

describe('toConnectionConfig', () => {
  it('loads a valid persisted config', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      temperature: 0.7,
      contextSize: 8192,
      idleTimeoutSeconds: 300,
    });

    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.provider.baseUrl).toBe('http://localhost:8888/v1');
      expect(result.settings.model).toBe('qwen3');
      expect(result.settings.temperature).toBe(0.7);
      expect(result.settings.contextSize).toBe(8192);
      expect(result.settings.idleTimeoutSeconds).toBe(300);
    }
  });

  it('rejects an idle timeout outside the allowed bounds', () => {
    // Zero or negative would mean "abort instantly"; a fractional or enormous
    // value is not a stall detector. All are refused rather than clamped, so
    // the user hears about a bad file instead of silently getting a default.
    for (const bad of [0, -5, 1.5, 999_999]) {
      const result = toConnectionConfig({
        provider: {
          id: 'unsloth',
          name: 'Unsloth Studio',
          type: 'openai-compatible',
          baseUrl: 'http://localhost:8888/v1',
        },
        model: 'qwen3',
        idleTimeoutSeconds: bad,
      });
      expect('settingsProblem' in result).toBe(true);
    }
  });

  it('accepts a JSON string (the raw file contents)', () => {
    const result = toConnectionConfig(
      JSON.stringify({
        provider: {
          id: 'unsloth',
          name: 'Unsloth Studio',
          type: 'openai-compatible',
          baseUrl: 'http://localhost:8888/v1',
        },
        model: 'qwen3',
      }),
    );

    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.model).toBe('qwen3');
    }
  });

  it('reports invalid JSON as a problem, not a throw', () => {
    const result = toConnectionConfig('{not json');

    expect('settingsProblem' in result).toBe(true);
    if ('settingsProblem' in result) {
      expect(result.settingsProblem.code).toBe('invalid');
      expect(result.settingsProblem.message.length).toBeGreaterThan(0);
    }
  });

  it('reports a schema-invalid object as a problem', () => {
    const result = toConnectionConfig({
      provider: { id: '', name: 'x', type: 'openai-compatible', baseUrl: 'http://x/v1' },
      model: 'm',
      temperature: 5,
    });

    expect('settingsProblem' in result).toBe(true);
    if ('settingsProblem' in result) {
      expect(result.settingsProblem.code).toBe('invalid');
    }
  });

  it('rejects a file that carries an API key', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
        apiKey: 'sk-secret-123',
      },
      model: 'qwen3',
    });

    // The persisted shape has no apiKey, so a file with one is corrupt.
    expect('settingsProblem' in result).toBe(true);
    if ('settingsProblem' in result) {
      expect(result.settingsProblem.code).toBe('invalid');
      expect(result.settingsProblem.message).toContain('API key');
    }
  });

  it('rejects a nested apiKey anywhere in the file', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      extra: { nested: { apiKey: 'leak' } },
    });

    expect('settingsProblem' in result).toBe(true);
  });
});

describe('toPersistedConfig', () => {
  it('drops the API key and keeps every other field', () => {
    const persisted = toPersistedConfig(FULL_CONFIG);

    expect(persisted.provider.id).toBe('unsloth');
    expect(persisted.provider.baseUrl).toBe('http://localhost:8888/v1');
    expect(persisted.model).toBe('qwen3');
    expect(persisted.temperature).toBe(0.7);
    expect(persisted.contextSize).toBe(8192);
    expect(persisted.idleTimeoutSeconds).toBe(300);
    // The whole point: no API key in the persisted shape.
    expect('apiKey' in persisted.provider).toBe(false);
  });

  it('omits optional fields that are not set', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: '',
    });

    expect(persisted.temperature).toBeUndefined();
    expect(persisted.contextSize).toBeUndefined();
    expect(persisted.idleTimeoutSeconds).toBeUndefined();
  });
});

describe('serialiseSettings', () => {
  it('produces valid JSON with a trailing newline', () => {
    const text = serialiseSettings(toPersistedConfig(FULL_CONFIG));

    expect(text.endsWith('\n')).toBe(true);
    expect(() => JSON.parse(text)).not.toThrow();
    // And it round-trips through toConnectionConfig.
    const result = toConnectionConfig(text);
    expect('settings' in result).toBe(true);
  });
});
