import './zod-env.js';

import { z } from 'zod';

import { providerIdSchema, providerTypeSchema } from './ids.js';

/**
 * Provider settings. The API key is NOT here: it lives in the system keyring
 * (DESIGN.md section 4) and is delivered to the core out-of-band by the main
 * process. The persisted shape (below) also has no key field.
 */
export const providerSettingsSchema = z.object({
  id: providerIdSchema,
  name: z.string(),
  type: providerTypeSchema,
  baseUrl: z.string(),
});

export const connectionConfigSchema = z.object({
  provider: providerSettingsSchema,
  /** Model identifier sent to the server. Empty until the user picks one. */
  model: z.string(),
  /** Omitted when blank so the server default applies. */
  temperature: z.number().min(0).max(2).optional(),
  /** Context window in tokens. Detected where possible, otherwise typed by hand. */
  contextSize: z.number().int().positive().optional(),
});

/**
 * The subset of a connection config that is persisted to the settings file.
 * Deliberately NO `apiKey` field: DESIGN.md section 4 puts keys in the system
 * keyring, never in a config file. Stage 1.5 item 2 moves the key there, so the
 * persisted shape must not carry one from the start.
 */
export const persistedProviderSchema = z.object({
  id: providerIdSchema,
  name: z.string(),
  type: providerTypeSchema,
  baseUrl: z.string(),
});

export const persistedConfigSchema = z.object({
  provider: persistedProviderSchema,
  model: z.string(),
  temperature: z.number().min(0).max(2).optional(),
  contextSize: z.number().int().positive().optional(),
});

export const connectionStateSchema = z.object({
  /** True when the last probe reached the server. */
  reachable: z.boolean(),
  /** Models the server listed, if the probe succeeded. */
  models: z.array(z.string()),
  /** Context size reported by the server, if any. */
  detectedContextSize: z.number().int().positive().optional(),
  /**
   * True when the probe reached the server but it reported no usable context
   * size (llama.cpp's /props may not be passed through, DESIGN.md section 4).
   * The UI shows "couldn't detect — enter it manually" when this is set and
   * `detectedContextSize` is absent. Set even when `error` is set.
   */
  contextSizeDetectionFailed: z.boolean().optional(),
  /** Set when the probe failed. */
  error: z.string().optional(),
});

/**
 * Why loading the persisted settings file failed. The core never crashes on a
 * bad file: it starts with the defaults and reports this so the UI can tell
 * the user the saved settings could not be read.
 */
export const settingsLoadProblemSchema = z.object({
  /** The file could not be read at all (missing permissions, I/O error). */
  code: z.enum(['unreadable', 'invalid']),
  /** Human-readable detail, e.g. the JSON parse or schema error message. */
  message: z.string(),
});

/** One settings load result: either a config or the reason it could not be read. */
export const settingsResultPayloadSchema = z.union([
  z.object({ settings: persistedConfigSchema }),
  z.object({ settingsProblem: settingsLoadProblemSchema }),
]);

export type PersistedProviderSettings = z.infer<typeof persistedProviderSchema>;
export type PersistedConnectionConfig = z.infer<typeof persistedConfigSchema>;
export type ProviderSettings = z.infer<typeof providerSettingsSchema>;
export type ConnectionConfig = z.infer<typeof connectionConfigSchema>;
export type ConnectionState = z.infer<typeof connectionStateSchema>;
export type SettingsLoadProblem = z.infer<typeof settingsLoadProblemSchema>;
export type SettingsResultPayload = z.infer<typeof settingsResultPayloadSchema>;
