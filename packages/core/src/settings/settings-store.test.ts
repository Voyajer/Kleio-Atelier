import { describe, expect, it } from 'vitest';

import {
  connectionConfigFromPersisted,
  serialiseSettings,
  toConnectionConfig,
  toPersistedConfig,
} from './settings-store.js';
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
  contextSizeOverride: 8192,
  idleTimeoutSeconds: 300,
  // Stage 2a gap 4: the approval deadline is a user preference like any other,
  // so it is in the "every field set" fixture too. A field missing from one of
  // the explicit spreads is dropped silently, which is exactly what this guards.
  approvalTimeoutSeconds: 120,
  // Stage 2g item 3: the global system prompt. Carried through the round trip.
  systemPrompt: 'You are a test assistant.',
  // Stage 2g item 2: the terminal theme. Carried through the round trip.
  terminalTheme: {
    fontFamily: 'Monospace',
    fontSize: 12,
    colors: {
      background: '#000000',
      foreground: '#ffffff',
      cursor: '#ffffff',
      selection: '#0000ff',
      black: '#000000',
      red: '#ff0000',
      green: '#00ff00',
      yellow: '#ffff00',
      blue: '#0000ff',
      magenta: '#ff00ff',
      cyan: '#00ffff',
      white: '#ffffff',
      brightBlack: '#808080',
      brightRed: '#ff8080',
      brightGreen: '#80ff80',
      brightYellow: '#ffff80',
      brightBlue: '#8080ff',
      brightMagenta: '#ff80ff',
      brightCyan: '#80ffff',
      brightWhite: '#ffffff',
    },
  },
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
      contextSizeOverride: 8192,
      idleTimeoutSeconds: 300,
      approvalTimeoutSeconds: 120,
    });

    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.provider.baseUrl).toBe('http://localhost:8888/v1');
      expect(result.settings.model).toBe('qwen3');
      expect(result.settings.temperature).toBe(0.7);
      expect(result.settings.contextSizeOverride).toBe(8192);
      expect(result.settings.idleTimeoutSeconds).toBe(300);
      // Stage 2a gap 4: the deadline is carried through, not dropped.
      expect(result.settings.approvalTimeoutSeconds).toBe(120);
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
    expect(persisted.contextSizeOverride).toBe(8192);
    expect(persisted.idleTimeoutSeconds).toBe(300);
    expect(persisted.approvalTimeoutSeconds).toBe(120);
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
    expect(persisted.contextSizeOverride).toBeUndefined();
    expect(persisted.idleTimeoutSeconds).toBeUndefined();
    // Absent means "use the core's own default" (one hour, stage 2g item 10),
    // so nothing is written.
    expect(persisted.approvalTimeoutSeconds).toBeUndefined();
  });

  /**
   * Stage 2a gap 4: the deadline round-trips. A value the user typed must come
   * back out of the file unchanged, because the only way to observe the setting
   * is the deadline the core stamps on a request.
   */
  it('round-trips the approval deadline', () => {
    const persisted = toPersistedConfig(FULL_CONFIG);
    const loaded = toConnectionConfig(serialiseSettings(persisted));

    expect('settings' in loaded).toBe(true);
    if ('settings' in loaded) {
      expect(loaded.settings.approvalTimeoutSeconds).toBe(120);
    }
  });

  /**
   * The floor is a safety property, not a preference: a request that expires
   * before anyone can read it is worse than no deadline at all. A file carrying
   * a sub-floor value is refused, never clamped and never defaulted.
   */
  it('rejects an approval deadline below the 30 s floor', () => {
    for (const bad of [0, -5, 1.5, 29]) {
      const result = toConnectionConfig({
        provider: {
          id: 'unsloth',
          name: 'Unsloth Studio',
          type: 'openai-compatible',
          baseUrl: 'http://localhost:8888/v1',
        },
        model: 'qwen3',
        approvalTimeoutSeconds: bad,
      });
      expect('settingsProblem' in result).toBe(true);
    }
  });
});

/**
 * Stage 1.6 item 2. The bug this guards: one `contextSize` field on the config
 * meant a value saved from the fake server (16384) looked like a user choice and
 * beat the real server's 8192 forever. A context size is now persisted only as
 * an override the user typed, and a detection is never written.
 */
describe('context size: persisted as an override only', () => {
  const LEGACY_FILE = JSON.stringify({
    provider: {
      id: 'unsloth',
      name: 'Unsloth Studio',
      type: 'openai-compatible',
      baseUrl: 'http://localhost:8888/v1',
    },
    model: 'qwen3',
    contextSize: 16384,
  });

  it('migrates a file written before item 2, keeping its value as an override', () => {
    const result = toConnectionConfig(LEGACY_FILE);
    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      // Not silently dropped by Zod's unknown-key stripping, and not invented:
      // the number the user's file had is still there.
      expect(result.settings.contextSizeOverride).toBe(16384);
      expect('contextSize' in result.settings).toBe(false);
    }
  });

  it('never writes a detected context size into the file', () => {
    // A config the core holds has no override field for "detected"; the only
    // way a size reaches disk is a manual one.
    const persisted = toPersistedConfig({
      provider: FULL_CONFIG.provider,
      model: 'qwen3',
    });
    const raw = serialiseSettings(persisted);

    expect(raw).not.toContain('contextSize');
    expect(raw).not.toContain('detectedContextSize');
    expect(raw).not.toContain('16384');
    expect(raw).not.toContain('8192');
  });

  it('round-trips: no override typed means no context size in the file at all', () => {
    const text = serialiseSettings(
      toPersistedConfig({ provider: FULL_CONFIG.provider, model: 'qwen3', temperature: 0.7 }),
    );
    const reloaded = toConnectionConfig(text);

    expect('settings' in reloaded).toBe(true);
    if ('settings' in reloaded) {
      expect(reloaded.settings.contextSizeOverride).toBeUndefined();
    }
  });

  it('round-trips: a typed override survives, and stays an override', () => {
    const text = serialiseSettings(toPersistedConfig(FULL_CONFIG));
    const reloaded = toConnectionConfig(text);

    expect('settings' in reloaded).toBe(true);
    if ('settings' in reloaded) {
      expect(reloaded.settings.contextSizeOverride).toBe(8192);
      expect(text).toContain('contextSizeOverride');
    }
  });

  /**
   * Which key the user meant is not guessable, so a file with both is refused
   * rather than resolved by whichever Zod happens to strip.
   */
  it('refuses a file that carries both the legacy and the new key', () => {
    const result = toConnectionConfig(
      JSON.stringify({
        provider: FULL_CONFIG.provider,
        model: 'qwen3',
        contextSize: 16384,
        contextSizeOverride: 8192,
      }),
    );

    expect('settingsProblem' in result).toBe(true);
    if ('settingsProblem' in result) {
      expect(result.settingsProblem.code).toBe('invalid');
      expect(result.settingsProblem.message).toContain('both');
    }
  });

  it('still refuses a legacy file that also carries an API key', () => {
    // The migration must not become a way past the key guard.
    const result = toConnectionConfig(
      JSON.stringify({
        provider: { ...FULL_CONFIG.provider, apiKey: 'sk-leak' },
        model: 'qwen3',
        contextSize: 16384,
      }),
    );

    expect('settingsProblem' in result).toBe(true);
    if ('settingsProblem' in result) {
      expect(result.settingsProblem.message).toContain('API key');
    }
  });

  it('refuses a legacy context size that is not a positive whole number', () => {
    for (const bad of [0, -5, 1.5]) {
      const result = toConnectionConfig({
        provider: FULL_CONFIG.provider,
        model: 'qwen3',
        contextSize: bad,
      });
      expect('settingsProblem' in result).toBe(true);
    }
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

describe('systemPrompt round trip', () => {
  it('carries the global system prompt through toConnectionConfig', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      systemPrompt: 'You are Kleio, running locally.',
    });
    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.systemPrompt).toBe('You are Kleio, running locally.');
    }
  });

  it('writes the global system prompt to the persisted shape', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      systemPrompt: 'You are Kleio.',
    });
    expect(persisted.systemPrompt).toBe('You are Kleio.');
  });

  it('omits the system prompt when not set', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    });
    expect(persisted.systemPrompt).toBeUndefined();
  });

  /**
   * Fix pass item 2: the never-saved vs saved-empty distinction must survive
   * the store in BOTH directions, because the core reads it to decide what
   * goes on the wire (undefined → default, '' → no layer, non-empty →
   * verbatim). A store that collapsed '' into undefined (or vice versa) would
   * silently change what the model receives.
   */
  it('keeps saved-empty distinct from never-saved through the round trip', () => {
    // Never saved: the persisted shape has NO systemPrompt key at all.
    const neverSaved = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    });
    expect('systemPrompt' in neverSaved).toBe(false);
    const loadedNever = toConnectionConfig(neverSaved);
    expect('settings' in loadedNever).toBe(true);
    if ('settings' in loadedNever) {
      expect(loadedNever.settings.systemPrompt).toBeUndefined();
    }

    // Saved empty: the persisted shape carries an EMPTY STRING, and loading
    // it back yields '' — never undefined.
    const savedEmpty = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      systemPrompt: '',
    });
    expect(savedEmpty.systemPrompt).toBe('');
    const loadedEmpty = toConnectionConfig(savedEmpty);
    expect('settings' in loadedEmpty).toBe(true);
    if ('settings' in loadedEmpty) {
      expect(loadedEmpty.settings.systemPrompt).toBe('');
    }
  });
});

describe('terminalTheme round trip', () => {
  it('carries the terminal theme through toConnectionConfig', () => {
    const theme = {
      fontFamily: 'Monospace',
      fontSize: 14,
      colors: {
        background: '#111111',
        foreground: '#eeeeee',
        cursor: '#eeeeee',
        selection: '#0000aa',
        black: '#000000',
        red: '#aa0000',
        green: '#00aa00',
        yellow: '#aaaa00',
        blue: '#0000aa',
        magenta: '#aa00aa',
        cyan: '#00aaaa',
        white: '#aaaaaa',
        brightBlack: '#888888',
        brightRed: '#ff8888',
        brightGreen: '#88ff88',
        brightYellow: '#ffff88',
        brightBlue: '#8888ff',
        brightMagenta: '#ff88ff',
        brightCyan: '#88ffff',
        brightWhite: '#ffffff',
      },
    };
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      terminalTheme: theme,
    });
    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.terminalTheme).toEqual(theme);
    }
  });

  it('writes the terminal theme to the persisted shape', () => {
    const theme = {
      fontFamily: 'Courier',
      fontSize: 10,
      colors: {
        background: '#222222',
        foreground: '#dddddd',
        cursor: '#dddddd',
        selection: '#0000bb',
        black: '#000000',
        red: '#bb0000',
        green: '#00bb00',
        yellow: '#bbbb00',
        blue: '#0000bb',
        magenta: '#bb00bb',
        cyan: '#00bbbb',
        white: '#bbbbbb',
        brightBlack: '#777777',
        brightRed: '#ff7777',
        brightGreen: '#77ff77',
        brightYellow: '#ffff77',
        brightBlue: '#7777ff',
        brightMagenta: '#ff77ff',
        brightCyan: '#77ffff',
        brightWhite: '#ffffff',
      },
    };
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      terminalTheme: theme,
    });
    expect(persisted.terminalTheme).toEqual(theme);
  });

  it('omits the terminal theme when not set', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    });
    expect(persisted.terminalTheme).toBeUndefined();
  });
});

describe('utilityModel round trip (stage 3a item 6)', () => {
  const UTILITY = {
    provider: {
      id: 'utility',
      name: 'Utility provider',
      type: 'openai-compatible' as const,
      baseUrl: 'http://utility/v1',
    },
    model: 'utility-model',
  };

  it('carries the utility model through toConnectionConfig', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      utilityModel: UTILITY,
    });
    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.utilityModel).toEqual(UTILITY);
    }
  });

  it('writes the utility model to the persisted shape', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      utilityModel: UTILITY,
    });
    expect(persisted.utilityModel).toEqual(UTILITY);
  });

  it('omits the utility model when not set', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    });
    expect(persisted.utilityModel).toBeUndefined();
  });

  it('round-trips: a saved utility model survives startup', () => {
    const text = serialiseSettings(toPersistedConfig({ ...FULL_CONFIG, utilityModel: UTILITY }));
    const reloaded = toConnectionConfig(text);
    expect('settings' in reloaded).toBe(true);
    if ('settings' in reloaded) {
      expect(reloaded.settings.utilityModel).toEqual(UTILITY);
    }
  });
});

describe('visionModel round trip (stage 3c item 6)', () => {
  const VISION = {
    provider: {
      id: 'vision',
      name: 'Vision model',
      type: 'openai-compatible' as const,
      baseUrl: 'http://vision/v1',
    },
    model: 'vision-model',
  };

  it('carries the vision model through toConnectionConfig', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'p',
        name: 'p',
        type: 'openai-compatible',
        baseUrl: 'http://x/v1',
      },
      model: 'qwen3',
      visionModel: VISION,
    });
    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.visionModel).toEqual(VISION);
    }
  });

  it('writes the vision model to the persisted shape', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'p',
        name: 'p',
        type: 'openai-compatible',
        baseUrl: 'http://x/v1',
      },
      model: 'qwen3',
      visionModel: VISION,
    });
    expect(persisted.visionModel).toEqual(VISION);
  });

  it('omits the vision model when not set', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'p',
        name: 'p',
        type: 'openai-compatible',
        baseUrl: 'http://x/v1',
      },
      model: 'qwen3',
    });
    expect(persisted.visionModel).toBeUndefined();
  });

  it('round-trips: a saved vision model survives startup', () => {
    const text = serialiseSettings(toPersistedConfig({ ...FULL_CONFIG, visionModel: VISION }));
    const reloaded = toConnectionConfig(text);
    expect('settings' in reloaded).toBe(true);
    if ('settings' in reloaded) {
      expect(reloaded.settings.visionModel).toEqual(VISION);
    }
  });
});

describe('attachmentMaxMb round trip (stage 3c item 3)', () => {
  it('carries the attachment cap through toConnectionConfig', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      attachmentMaxMb: 5,
    });
    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.attachmentMaxMb).toBe(5);
    }
  });

  it('writes the attachment cap to the persisted shape', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      attachmentMaxMb: 5,
    });
    expect(persisted.attachmentMaxMb).toBe(5);
  });

  it('omits the attachment cap when not set (full resolution is the default)', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    });
    expect(persisted.attachmentMaxMb).toBeUndefined();
  });

  it('round-trips: a saved cap survives startup, and no cap stays absent', () => {
    const text = serialiseSettings(toPersistedConfig({ ...FULL_CONFIG, attachmentMaxMb: 3 }));
    const reloaded = toConnectionConfig(text);
    expect('settings' in reloaded).toBe(true);
    if ('settings' in reloaded) {
      expect(reloaded.settings.attachmentMaxMb).toBe(3);
    }

    const plain = serialiseSettings(toPersistedConfig(FULL_CONFIG));
    const reloadedPlain = toConnectionConfig(plain);
    expect('settings' in reloadedPlain).toBe(true);
    if ('settings' in reloadedPlain) {
      expect(reloadedPlain.settings.attachmentMaxMb).toBeUndefined();
    }
  });
});

describe('modelProfiles round trip (fix pass item 3)', () => {
  const PROFILES = { qwen3: { preserveReasoning: false } };

  it('carries the per-model profiles through toConnectionConfig', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      modelProfiles: PROFILES,
    });
    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.modelProfiles).toEqual(PROFILES);
    }
  });

  it('writes the per-model profiles to the persisted shape', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      modelProfiles: PROFILES,
    });
    expect(persisted.modelProfiles).toEqual(PROFILES);
  });

  it('omits the profiles when none is set, and never writes an empty map', () => {
    const persisted = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    });
    expect(persisted.modelProfiles).toBeUndefined();
    const empty = toPersistedConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      modelProfiles: {},
    });
    expect(empty.modelProfiles).toBeUndefined();
  });

  it('round-trips: a saved profile survives startup, and none stays absent', () => {
    const text = serialiseSettings(toPersistedConfig({ ...FULL_CONFIG, modelProfiles: PROFILES }));
    const reloaded = toConnectionConfig(text);
    expect('settings' in reloaded).toBe(true);
    if ('settings' in reloaded) {
      expect(reloaded.settings.modelProfiles).toEqual(PROFILES);
    }

    const plain = serialiseSettings(toPersistedConfig(FULL_CONFIG));
    const reloadedPlain = toConnectionConfig(plain);
    expect('settings' in reloadedPlain).toBe(true);
    if ('settings' in reloadedPlain) {
      expect(reloadedPlain.settings.modelProfiles).toBeUndefined();
    }
  });
});

/**
 * Stage 3D item 5: the loop detection settings round-trip. The persisted
 * fields ride the settings file, and `connectionConfigFromPersisted` carries
 * EVERY schema field automatically — a field added to the protocol schema must
 * never be forgotten here again.
 */
describe('loop detection settings round-trip (stage 3d item 5)', () => {
  const LOOP_SETTINGS = {
    loopDetectionEnabled: false,
    maxReasoningLength: 20_000,
    maxOutputTokens: 8192,
    looserReasoningThresholds: false,
    samplerSettings: { repeatPenalty: 1.1, dryMultiplier: 0.5 },
    retryAfterTextLoop: true,
  };

  it('carries the saved loop detection fields into the live config', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      ...LOOP_SETTINGS,
    });
    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.loopDetectionEnabled).toBe(false);
      expect(result.settings.maxReasoningLength).toBe(20_000);
      expect(result.settings.maxOutputTokens).toBe(8192);
      expect(result.settings.looserReasoningThresholds).toBe(false);
      expect(result.settings.samplerSettings).toEqual({ repeatPenalty: 1.1, dryMultiplier: 0.5 });
      expect(result.settings.retryAfterTextLoop).toBe(true);
    }
  });

  it('connectionConfigFromPersisted carries them into the live config too', () => {
    const config = connectionConfigFromPersisted({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      ...LOOP_SETTINGS,
    });
    expect(config.loopDetectionEnabled).toBe(false);
    expect(config.maxReasoningLength).toBe(20_000);
    expect(config.maxOutputTokens).toBe(8192);
    expect(config.looserReasoningThresholds).toBe(false);
    expect(config.samplerSettings).toEqual({ repeatPenalty: 1.1, dryMultiplier: 0.5 });
    expect(config.retryAfterTextLoop).toBe(true);
  });

  it('absent loop detection fields stay absent (the core defaults apply)', () => {
    const config = connectionConfigFromPersisted({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    });
    expect(config.loopDetectionEnabled).toBeUndefined();
    expect(config.maxReasoningLength).toBeUndefined();
    expect(config.maxOutputTokens).toBeUndefined();
    expect(config.looserReasoningThresholds).toBeUndefined();
    expect(config.samplerSettings).toBeUndefined();
    expect(config.retryAfterTextLoop).toBeUndefined();
  });

  it('round-trips through the persisted file: a saved choice survives startup', () => {
    const live: ConnectionConfig = {
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      ...LOOP_SETTINGS,
    };
    const text = serialiseSettings(toPersistedConfig(live));
    const reloaded = toConnectionConfig(text);
    expect('settings' in reloaded).toBe(true);
    if ('settings' in reloaded) {
      expect(reloaded.settings.loopDetectionEnabled).toBe(false);
      expect(reloaded.settings.maxReasoningLength).toBe(20_000);
      expect(reloaded.settings.maxOutputTokens).toBe(8192);
      expect(reloaded.settings.looserReasoningThresholds).toBe(false);
      expect(reloaded.settings.samplerSettings).toEqual({ repeatPenalty: 1.1, dryMultiplier: 0.5 });
      expect(reloaded.settings.retryAfterTextLoop).toBe(true);
    }

    // And a config that never set any of them writes NOTHING: the file stays
    // clean and the core's defaults apply on the next load.
    const plain = serialiseSettings(toPersistedConfig(FULL_CONFIG));
    const reloadedPlain = toConnectionConfig(plain);
    expect('settings' in reloadedPlain).toBe(true);
    if ('settings' in reloadedPlain) {
      expect(reloadedPlain.settings.loopDetectionEnabled).toBeUndefined();
      expect(reloadedPlain.settings.samplerSettings).toBeUndefined();
      expect(reloadedPlain.settings.retryAfterTextLoop).toBeUndefined();
    }
  });
});

/**
 * Stage 4a item 2: the "Save memories without asking" toggle round-trips the
 * same way every other persisted field does — saved through the file, carried
 * into the live config, absent stays absent (the default: a save asks).
 */
describe('memory save-without-asking round-trip (stage 4a item 2)', () => {
  it('carries the saved setting into the live config', () => {
    const result = toConnectionConfig({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      memorySaveWithoutAsking: true,
    });
    expect('settings' in result).toBe(true);
    if ('settings' in result) {
      expect(result.settings.memorySaveWithoutAsking).toBe(true);
    }
  });

  it('connectionConfigFromPersisted carries it into the live config too', () => {
    const config = connectionConfigFromPersisted({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      memorySaveWithoutAsking: true,
    });
    expect(config.memorySaveWithoutAsking).toBe(true);
  });

  it('absent stays absent (the default: a save asks)', () => {
    const config = connectionConfigFromPersisted({
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
    });
    expect(config.memorySaveWithoutAsking).toBeUndefined();
  });

  it('round-trips through the persisted file: a saved choice survives startup', () => {
    const live: ConnectionConfig = {
      provider: {
        id: 'unsloth',
        name: 'Unsloth Studio',
        type: 'openai-compatible',
        baseUrl: 'http://localhost:8888/v1',
      },
      model: 'qwen3',
      memorySaveWithoutAsking: true,
    };
    const text = serialiseSettings(toPersistedConfig(live));
    const reloaded = toConnectionConfig(text);
    expect('settings' in reloaded).toBe(true);
    if ('settings' in reloaded) {
      expect(reloaded.settings.memorySaveWithoutAsking).toBe(true);
    }
  });

  it('a config that never set it writes nothing', () => {
    const plain = serialiseSettings(toPersistedConfig(FULL_CONFIG));
    expect(plain).not.toContain('memorySaveWithoutAsking');
  });
});

/**
 * Stage 4b item 2: "What should Kleio call you?" round-trips like every other
 * persisted field — saved through the file, carried into the live config,
 * absent or empty stays absent (the default: no name, request body and UI
 * unchanged). NOT a memory: a setting, so it travels with the config itself.
 */
describe('user-name round-trip (stage 4b item 2)', () => {
  const provider = {
    id: 'unsloth',
    name: 'Unsloth Studio',
    type: 'openai-compatible' as const,
    baseUrl: 'http://localhost:8888/v1',
  };

  it('carries the saved name into the live config', () => {
    const config = connectionConfigFromPersisted({
      provider,
      model: 'qwen3',
      userName: 'Jon',
    });
    expect(config.userName).toBe('Jon');
  });

  it('absent stays absent (the default: no name)', () => {
    const config = connectionConfigFromPersisted({ provider, model: 'qwen3' });
    expect(config.userName).toBeUndefined();
  });

  it('round-trips through the persisted file: a saved name survives startup', () => {
    const live: ConnectionConfig = { provider, model: 'qwen3', userName: 'Jon' };
    const text = serialiseSettings(toPersistedConfig(live));
    const reloaded = toConnectionConfig(text);
    expect('settings' in reloaded).toBe(true);
    if ('settings' in reloaded) {
      expect(reloaded.settings.userName).toBe('Jon');
    }
  });

  it('a blank name writes nothing (the request body stays unchanged)', () => {
    const live: ConnectionConfig = { provider, model: 'qwen3', userName: '' };
    const plain = serialiseSettings(toPersistedConfig(live));
    expect(plain).not.toContain('userName');
  });
});
