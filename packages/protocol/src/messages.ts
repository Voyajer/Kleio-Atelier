import './zod-env.js';

import { z } from 'zod';

/**
 * Message roles. Only `system`, `user` and `assistant` are needed for stage 1;
 * `tool` is listed so later stages do not need a breaking change.
 */
export const roleSchema = z.enum(['system', 'user', 'assistant', 'tool']);

export const chatMessageSchema = z.object({
  role: roleSchema,
  content: z.string(),
});

export type Role = z.infer<typeof roleSchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;
