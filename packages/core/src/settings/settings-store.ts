import {
  connectionConfigSchema,
  persistedConfigSchema,
  type ConnectionConfig,
  type PersistedConnectionConfig,
} from '@kleio/protocol';

/**
 * Pure settings logic: turning a persisted file payload into a live connection
 * config, and back into the shape that gets written to disk. Deliberately has
 * NO Node or Electron imports (DESIGN.md section 3 import boundaries): the file
 * itself is owned and touched by the Electron main process, which is the only
 * place that knows the user-data path. This module only decides what the core
 * does with the data it is handed.
 *
 * The persisted shape has NO `apiKey` field by design: DESIGN.md section 4
 * puts keys in the system keyring, never in a config file, and stage 1.5
 * item 2 moves the key there. Anything with an `apiKey` key in the file is
 * treated as corrupt (see {@link toConnectionConfig}).
 */

/** Why loading the persisted settings file failed. Mirrors the protocol schema. */
export interface SettingsLoadProblem {
  /** `unreadable`: the file could not be read at all. `invalid`: read but corrupt. */
  code: 'unreadable' | 'invalid';
  /** Human-readable detail, e.g. the JSON parse or schema error message. */
  message: string;
}

export type SettingsLoadResult =
  { settings: PersistedConnectionConfig } | { settingsProblem: SettingsLoadProblem };

/**
 * Turn the raw JSON text of the settings file into a live connection config.
 * Anything that fails validation — including a file that carries an `apiKey`
 * key — is treated as corrupt and reported as a problem, never thrown, so the
 * caller can start on the defaults and surface a notice.
 */
export function toConnectionConfig(raw: unknown): SettingsLoadResult {
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return {
        settingsProblem: {
          code: 'invalid',
          message: error instanceof Error ? error.message : String(error),
        },
      };
    }
  }

  const result = persistedConfigSchema.safeParse(parsed);
  if (!result.success) {
    return {
      settingsProblem: {
        code: 'invalid',
        message: result.error.issues.map((issue) => issue.message).join('; ') || 'Invalid settings',
      },
    };
  }

  // A hand-edited file must never smuggle a key in. Zod's default object
  // behaviour STRIPS unknown keys, so a stray `apiKey` would otherwise be
  // silently accepted and then dropped; detect it in the raw text instead.
  if (containsApiKey(parsed)) {
    return {
      settingsProblem: {
        code: 'invalid',
        message: 'The settings file must not contain an API key',
      },
    };
  }

  const persisted = result.data;
  return {
    settings: {
      provider: { ...persisted.provider },
      model: persisted.model,
      ...(persisted.temperature !== undefined ? { temperature: persisted.temperature } : {}),
      ...(persisted.contextSize !== undefined ? { contextSize: persisted.contextSize } : {}),
      ...(persisted.idleTimeoutSeconds !== undefined
        ? { idleTimeoutSeconds: persisted.idleTimeoutSeconds }
        : {}),
    },
  };
}

/** True when the parsed JSON holds an `apiKey` key anywhere (deep search). */
function containsApiKey(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(containsApiKey);
  }
  if (typeof value === 'object' && value !== null) {
    return Object.entries(value).some(([key, child]) => key === 'apiKey' || containsApiKey(child));
  }
  return false;
}

/**
 * The shape written to disk. Takes the live config the core holds and returns
 * only the persistable fields — never the API key.
 */
export function toPersistedConfig(config: ConnectionConfig): PersistedConnectionConfig {
  const persisted: PersistedConnectionConfig = {
    provider: {
      id: config.provider.id,
      name: config.provider.name,
      type: config.provider.type,
      baseUrl: config.provider.baseUrl,
    },
    model: config.model,
  };
  if (config.temperature !== undefined) persisted.temperature = config.temperature;
  if (config.contextSize !== undefined) persisted.contextSize = config.contextSize;
  if (config.idleTimeoutSeconds !== undefined) {
    persisted.idleTimeoutSeconds = config.idleTimeoutSeconds;
  }
  return persisted;
}

/** Serialise a persisted config for writing. The caller writes it atomically. */
export function serialiseSettings(config: PersistedConnectionConfig): string {
  return `${JSON.stringify(config, null, 2)}\n`;
}

/**
 * Validate a live connection config against the protocol schema. Used when the
 * main process hands a config back over after the user saves it, so a bad
 * config from anywhere (not just the file) is rejected the same way.
 */
export function validateConfig(raw: unknown): ConnectionConfig | undefined {
  const parsed = connectionConfigSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
