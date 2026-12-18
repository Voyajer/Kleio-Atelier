import './zod-env.js';

import { z } from 'zod';

import { connectionConfigSchema } from './connection.js';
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

export const commandSchema = z.discriminatedUnion('type', [
  sendMessageCommandSchema,
  stopCommandSchema,
  getSettingsCommandSchema,
  saveSettingsCommandSchema,
  listModelsCommandSchema,
  getStateCommandSchema,
  testConnectionCommandSchema,
  resetHistoryCommandSchema,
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
