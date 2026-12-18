import './zod-env.js';

import { z } from 'zod';

import {
  connectionConfigSchema,
  persistedConfigSchema,
  settingsLoadProblemSchema,
} from './connection.js';
import { agentIdSchema, chatIdSchema } from './ids.js';
import { chatMessageSchema } from './messages.js';

/**
 * Commands sent from the UI to the core. Every command carries the chat and agent
 * it belongs to, so the core stays stateless about "the current chat".
 */
export const commandBaseSchema = z.object({
  agentId: agentIdSchema,
  chatId: chatIdSchema,
});

export const sendMessageCommandSchema = commandBaseSchema.extend({
  type: z.literal('send-message'),
  text: z.string().min(1, 'Message must not be empty'),
});

export const stopCommandSchema = commandBaseSchema.extend({
  type: z.literal('stop'),
});

export const getSettingsCommandSchema = commandBaseSchema.extend({
  type: z.literal('get-connection'),
});

export const saveSettingsCommandSchema = commandBaseSchema.extend({
  type: z.literal('set-connection'),
  config: connectionConfigSchema,
});

export const listModelsCommandSchema = commandBaseSchema.extend({
  type: z.literal('list-models'),
});

export const getStateCommandSchema = commandBaseSchema.extend({
  type: z.literal('get-state'),
});

/** Test the connection without sending a message. */
export const testConnectionCommandSchema = commandBaseSchema.extend({
  type: z.literal('test-connection'),
});

/** Replace the in-memory history, e.g. when the user clears the chat. */
export const resetHistoryCommandSchema = commandBaseSchema.extend({
  type: z.literal('reset-history'),
  history: z.array(chatMessageSchema),
});

/**
 * Apply the persisted settings the main process read from the settings file at
 * startup. The core has no file access (DESIGN.md section 3 import boundaries),
 * so the main process owns the file and hands the result over exactly once,
 * before any UI command can act on the config:
 *
 * - `{settings: config}` — a valid file was read; use it as the connection config.
 * - `{settingsProblem: …}` — the file was corrupt or unreadable; keep the
 *   defaults and surface a notice (the core emits a `settings-load-failed`
 *   event so the UI banner can show it).
 *
 * It is NOT part of the command-result union: it is a core-to-main instruction,
 * not a query, so its result is always the plain `{ok: true}`.
 */
export const applySettingsCommandSchema = commandBaseSchema.extend({
  type: z.literal('apply-settings'),
  result: z.union([
    z.object({ settings: persistedConfigSchema }),
    z.object({ settingsProblem: settingsLoadProblemSchema }),
  ]),
});

/**
 * Out-of-band delivery of the API key from the main process to the core.
 * The key never travels in a command result, event or the persisted config
 * (DESIGN.md section 4; stage 1.5 item 2). The main process reads it from
 * the system keyring and posts this instruction at startup and whenever
 * the key changes. An empty value clears the key.
 *
 * It is NOT part of the command-result union: it is a core-to-main
 * instruction, not a query, so its result is always the plain `{ok: true}`.
 */
export const setApiKeyCommandSchema = commandBaseSchema.extend({
  type: z.literal('set-api-key'),
  /** The key value, or empty string to clear it. Never persisted or emitted. */
  value: z.string(),
});

export const commandSchema = z.discriminatedUnion('type', [
  sendMessageCommandSchema,
  stopCommandSchema,
  getSettingsCommandSchema,
  saveSettingsCommandSchema,
  listModelsCommandSchema,
  getStateCommandSchema,
  testConnectionCommandSchema,
  resetHistoryCommandSchema,
  applySettingsCommandSchema,
  setApiKeyCommandSchema,
]);

export type Command = z.infer<typeof commandSchema>;
export type SendMessageCommand = z.infer<typeof sendMessageCommandSchema>;
export type StopCommand = z.infer<typeof stopCommandSchema>;
export type GetSettingsCommand = z.infer<typeof getSettingsCommandSchema>;
export type SaveSettingsCommand = z.infer<typeof saveSettingsCommandSchema>;
export type ListModelsCommand = z.infer<typeof listModelsCommandSchema>;
export type GetStateCommand = z.infer<typeof getStateCommandSchema>;
export type TestConnectionCommand = z.infer<typeof testConnectionCommandSchema>;
export type ResetHistoryCommand = z.infer<typeof resetHistoryCommandSchema>;
export type ApplySettingsCommand = z.infer<typeof applySettingsCommandSchema>;
export type SetApiKeyCommand = z.infer<typeof setApiKeyCommandSchema>;
