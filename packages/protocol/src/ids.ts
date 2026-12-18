import './zod-env.js';

import { z } from 'zod';

/** A provider has an ID and a type so more providers and types can be added later. */
export const providerIdSchema = z.string().min(1);
export const providerTypeSchema = z.literal('openai-compatible');

export const agentIdSchema = z.string().min(1);
export const chatIdSchema = z.string().min(1);
export const messageIdSchema = z.string().min(1);
export const connectionIdSchema = z.string().min(1);

export const providerId = providerIdSchema;
export const providerType = providerTypeSchema;
export const agentId = agentIdSchema;
export const chatId = chatIdSchema;
export const messageId = messageIdSchema;
export const connectionId = connectionIdSchema;

/** Non-empty string that survives structured clone over IPC. */
export const idSchema = z.string().min(1);
