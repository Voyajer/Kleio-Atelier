import './zod-env.js';

import { z } from 'zod';

/**
 * Message roles. Only `system`, `user` and `assistant` are needed for stage 1;
 * `tool` is listed so later stages do not need a breaking change.
 */
export const roleSchema = z.enum(['system', 'user', 'assistant', 'tool']);

/**
 * One tool call an assistant message asked for, in the OpenAI wire shape:
 * `{ id, type: 'function', function: { name, arguments } }`.
 *
 * `arguments` is the raw arguments TEXT exactly as the server streamed it
 * (decision 010 keeps it concatenated but unvalidated), so it round-trips
 * unchanged through history and back onto the wire.
 */
export const chatToolCallSchema = z.object({
  id: z.string(),
  type: z.literal('function'),
  function: z.object({
    name: z.string(),
    arguments: z.string(),
  }),
});

/**
 * The message shape on the wire. `content` stays a plain string for every
 * existing caller; the three optional fields are the OPENAI tool-call
 * additions (stage 2b fix): `tool_calls` on an assistant message, and
 * `tool_call_id` + `name` on the `role: "tool"` result messages that answer
 * them. ChatMessage IS the wire shape — the OpenAI client puts `messages`
 * straight into the POST body — so these fields serialize as-is.
 */
export const chatMessageSchema = z.object({
  role: roleSchema,
  content: z.string(),
  tool_calls: z.array(chatToolCallSchema).optional(),
  tool_call_id: z.string().optional(),
  name: z.string().optional(),
});

export type Role = z.infer<typeof roleSchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;
