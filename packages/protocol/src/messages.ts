import './zod-env.js';

import { z } from 'zod';

/**
 * Message roles. Only `system`, `user` and `assistant` are needed for stage 1;
 * `tool` is listed so later stages do not need a breaking change.
 * `local_note` is for slash command replies and other local-only messages
 * that should be shown in the UI but NEVER sent to the model.
 */
export const roleSchema = z.enum(['system', 'user', 'assistant', 'tool', 'local_note']);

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
 *
 * `reasoning` (stage 3a item 2): the model's thinking, stored in the DB
 * history ALWAYS (DESIGN.md storage addendum) and sent back ONLY when the
 * model's profile has "preserve reasoning in history" on (default off).
 * The field is optional and additive: it rides the wire only when the
 * service puts it there, so a server that has never seen it still gets the
 * exact shape it gets today. llama.cpp and other OpenAI-compatible servers
 * ignore unrecognised fields on a message, so an absent field is invisible
 * to them.
 */
export const chatMessageSchema = z.object({
  role: roleSchema,
  content: z.string(),
  tool_calls: z.array(chatToolCallSchema).optional(),
  tool_call_id: z.string().optional(),
  name: z.string().optional(),
  /** The model's thinking, when the service preserved it for this request. */
  reasoning: z.string().optional(),
});

export type Role = z.infer<typeof roleSchema>;
export type ChatMessage = z.infer<typeof chatMessageSchema>;
