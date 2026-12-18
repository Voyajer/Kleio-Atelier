import './zod-env.js';

import { z } from 'zod';

import { providerIdSchema, providerTypeSchema } from './ids.js';

/**
 * Provider settings. `apiKey` is optional and may be empty; blank values are
 * never sent to the server (see DESIGN.md section 4 and STAGE-1.md "Blank settings
 * are not sent").
 */
export const providerSettingsSchema = z.object({
  id: providerIdSchema,
  name: z.string(),
  type: providerTypeSchema,
  baseUrl: z.string(),
  /** Present only when the user has set one. Never an empty string. */
  apiKey: z.string().optional(),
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

export const connectionStateSchema = z.object({
  /** True when the last probe reached the server. */
  reachable: z.boolean(),
  /** Models the server listed, if the probe succeeded. */
  models: z.array(z.string()),
  /** Context size reported by the server, if any. */
  detectedContextSize: z.number().int().positive().optional(),
  /** Set when the probe failed. */
  error: z.string().optional(),
});

export type ProviderSettings = z.infer<typeof providerSettingsSchema>;
export type ConnectionConfig = z.infer<typeof connectionConfigSchema>;
export type ConnectionState = z.infer<typeof connectionStateSchema>;
