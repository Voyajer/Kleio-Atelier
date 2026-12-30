import { z } from 'zod';

/**
 * Stage 4a item 5: the memory types for the protocol.
 *
 * The UI imports these to render the Memory page and to send memory commands.
 * The core owns the actual storage; these are the wire shapes.
 */

/** One memory row as it travels the wire. */
export const memorySchema = z.object({
  id: z.string(),
  content: z.string(),
  subject: z.string(),
  scope: z.enum(['global', 'agent']),
  agent_id: z.string().optional(),
  core: z.boolean(),
  source_chat_id: z.string().optional(),
  created_at: z.number(),
  updated_at: z.number(),
});

export type Memory = z.infer<typeof memorySchema>;

/** Options for one memory search. */
export const memorySearchOptionsSchema = z.object({
  scope: z.enum(['global', 'agent']).optional(),
  agent_id: z.string().optional(),
  core_only: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export type MemorySearchOptions = z.infer<typeof memorySearchOptionsSchema>;

/** One search hit: the memory and its snippet. */
export const memoryHitSchema = z.object({
  memory: memorySchema,
  snippet: z.string(),
});

export type MemoryHit = z.infer<typeof memoryHitSchema>;
