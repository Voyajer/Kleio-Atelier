import {
  connectionConfigSchema,
  migrateLegacyContextSize,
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
 *
 * A file written before stage 1.6 item 2 carries `contextSize`; that value is
 * MIGRATED to `contextSizeOverride` here (decision 005). Zod strips unknown
 * keys, so without this step an old file would load with no context size at all
 * and the user's saved value would silently vanish.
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

  // A hand-edited file must never smuggle a key in. Zod's default object
  // behaviour STRIPS unknown keys, so a stray `apiKey` would otherwise be
  // silently accepted and then dropped; detect it in the raw text instead.
  // This runs BEFORE migration so a file with both a key and a legacy context
  // size is still refused.
  if (containsApiKey(parsed)) {
    return {
      settingsProblem: {
        code: 'invalid',
        message: 'The settings file must not contain an API key',
      },
    };
  }

  const migrated = migrateLegacyContextSize(parsed);
  if (!migrated.ok) {
    return { settingsProblem: { code: 'invalid', message: migrated.reason } };
  }

  const result = persistedConfigSchema.safeParse(migrated.value);
  if (!result.success) {
    return {
      settingsProblem: {
        code: 'invalid',
        message: result.error.issues.map((issue) => issue.message).join('; ') || 'Invalid settings',
      },
    };
  }

  const persisted = result.data;
  return { settings: persistedSettingsCopy(persisted) };
}

/**
 * Stage 3D item 5 (and the standing rule of item 1): the persisted payload is
 * carried through field by field so a saved choice survives startup, and the
 * copy is derived from `persistedConfigSchema`'s own key list rather than a
 * hand-written one — a field added to that schema is carried automatically and
 * can never be forgotten here. Every field is `undefined`-checked, so an
 * absent setting stays absent (the core's default applies) instead of being
 * written as an explicit undefined. Nested objects are copied so a caller
 * mutating the payload it handed in cannot mutate the copy.
 */
function persistedSettingsCopy(persisted: PersistedConnectionConfig): PersistedConnectionConfig {
  const copy: Record<string, unknown> = {
    provider: { ...persisted.provider },
    model: persisted.model,
  };
  for (const key of Object.keys(persistedConfigSchema.shape)) {
    if (key === 'provider' || key === 'model') continue;
    const value = (persisted as Record<string, unknown>)[key];
    if (value === undefined) continue;
    copy[key] =
      value !== null && typeof value === 'object' && !Array.isArray(value)
        ? structuredClone(value)
        : value;
  }
  return copy as unknown as PersistedConnectionConfig;
}

/**
 * Item 1: build a live connection config from a persisted payload, carrying
 * EVERY field the schema declares.
 *
 * The config used to be rebuilt field by field in three places (this package's
 * `toConnectionConfig`, the desktop main process's `loadSettings` and its
 * `startupSettingsCommand`). Each hand-written list is a place a field can be
 * forgotten, and four were: `modelProfiles`, `utilityModel`, `visionModel` and
 * `terminalTheme` reached the core as absent on every startup even though the
 * file held them.
 *
 * The list is no longer written by hand: the payload is validated and rebuilt
 * through `connectionConfigSchema`, whose key set IS the source of truth. A
 * field added to that schema is carried automatically, and an unknown key in
 * the payload is dropped by Zod rather than smuggled into the live config.
 *
 * Zod builds a fresh object (nested objects included), so the result is a copy:
 * a caller mutating the payload it handed in cannot mutate the live config.
 */
export function connectionConfigFromPersisted(
  persisted: PersistedConnectionConfig,
): ConnectionConfig {
  return connectionConfigSchema.parse(persisted);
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
 *
 * A context size is written ONLY when the user set an override (stage 1.6
 * item 2). A detected size is a reading of one server, not a preference, so it
 * is never persisted here: doing that is what let a stale 16384 from the fake
 * server override the real server forever.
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
  if (config.contextSizeOverride !== undefined) {
    persisted.contextSizeOverride = config.contextSizeOverride;
  }
  if (config.idleTimeoutSeconds !== undefined) {
    persisted.idleTimeoutSeconds = config.idleTimeoutSeconds;
  }
  if (config.approvalTimeoutSeconds !== undefined) {
    persisted.approvalTimeoutSeconds = config.approvalTimeoutSeconds;
  }
  // Fix pass item 2: the global system prompt. Written only when the user set
  // one; the field is optional, so an unset prompt stays ABSENT (never-saved)
  // and an empty string stays an empty string (saved-empty, sends no layer).
  if (config.systemPrompt !== undefined) {
    persisted.systemPrompt = config.systemPrompt;
  }
  // Stage 2g item 2: the terminal theme. Written only when one is set.
  if (config.terminalTheme !== undefined) {
    persisted.terminalTheme = config.terminalTheme;
  }
  // Stage 3a item 6: the utility model. Written only when one is set; the
  // persisted shape carries the provider and model, never a key (the key stays
  // in the keyring, DESIGN.md §4).
  if (config.utilityModel !== undefined) {
    persisted.utilityModel = {
      provider: {
        id: config.utilityModel.provider.id,
        name: config.utilityModel.provider.name,
        type: config.utilityModel.provider.type,
        baseUrl: config.utilityModel.provider.baseUrl,
      },
      model: config.utilityModel.model,
    };
  }
  // Stage 3c item 6: the vision model. Written only when one is set; same
  // rule as the utility model — provider and model, never a key.
  if (config.visionModel !== undefined) {
    persisted.visionModel = {
      provider: {
        id: config.visionModel.provider.id,
        name: config.visionModel.provider.name,
        type: config.visionModel.provider.type,
        baseUrl: config.visionModel.provider.baseUrl,
      },
      model: config.visionModel.model,
    };
  }
  // Stage 3c item 3: the attachment cap. Written only when the user set one;
  // absent stays absent (the default: full resolution, no downscaling).
  if (config.attachmentMaxMb !== undefined) {
    persisted.attachmentMaxMb = config.attachmentMaxMb;
  }
  // Fix pass item 3: the per-model profiles. Written only when at least one
  // model has a profile; an empty map is the ABSENCE of one (the toggle's
  // default then applies), never written as `{}`.
  if (config.modelProfiles !== undefined && Object.keys(config.modelProfiles).length > 0) {
    persisted.modelProfiles = { ...config.modelProfiles };
  }
  // Stage 3D item 5: the loop detection settings. Written only when the user
  // set them; absent stays absent so the core's defaults apply and a settings
  // file never carries values Kleio wrote itself.
  if (config.loopDetectionEnabled !== undefined) {
    persisted.loopDetectionEnabled = config.loopDetectionEnabled;
  }
  if (config.maxReasoningLength !== undefined) {
    persisted.maxReasoningLength = config.maxReasoningLength;
  }
  if (config.maxOutputTokens !== undefined) {
    persisted.maxOutputTokens = config.maxOutputTokens;
  }
  if (config.looserReasoningThresholds !== undefined) {
    persisted.looserReasoningThresholds = config.looserReasoningThresholds;
  }
  if (config.samplerSettings !== undefined) {
    persisted.samplerSettings = { ...config.samplerSettings };
  }
  if (config.retryAfterTextLoop !== undefined) {
    persisted.retryAfterTextLoop = config.retryAfterTextLoop;
  }
  // Stage 4a item 2: the "Save memories without asking" toggle. Written only
  // when the user set it; absent stays absent (the default: a save asks).
  if (config.memorySaveWithoutAsking !== undefined) {
    persisted.memorySaveWithoutAsking = config.memorySaveWithoutAsking;
  }
  // Stage 4b item 2: "What should Kleio call you?". Written only when the user
  // set one; absent or empty stays absent (the default: no name, request body
  // and UI unchanged).
  if (config.userName !== undefined && config.userName.length > 0) {
    persisted.userName = config.userName;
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
