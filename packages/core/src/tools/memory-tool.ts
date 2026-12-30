import { z } from 'zod';

import { MemoryCapError, type DbMemoriesStore } from '../store/db-memories.js';
import { defineTool, type ToolDefinition, type ToolRunResult } from './tools.js';

/**
 * Stage 4a item 2: the memory tool.
 *
 * The tool lets the agent search, save, update and delete memories. Search
 * runs without asking; save, update and delete ask by default (the approval
 * box shows the exact text — old and new for an update). A Settings option
 * "Save memories without asking" (off by default) lets saves skip the ask.
 * Careful mode asks regardless. Read-only refuses the writes. Away queues
 * them like other calls that would ask.
 *
 * The tool description says to save only what the user said or confirmed,
 * and never passwords or keys.
 */

export interface MemoryToolOptions {
  /** The memories store (injected, so tests can use a fake). */
  memories: DbMemoriesStore;
  /** The chat's agent id (for scope filtering). */
  agentId: string;
  /**
   * Whether to skip approval for saves (the "Save memories without asking"
   * setting). A GETTER: the live value is read at call time, so a saved
   * settings change applies without a restart (the agent service reads the
   * persisted config here).
   */
  skipApprovalForSave?: () => boolean;
  /**
   * Stage 4a item 4: true when the chat's memory is off AT CALL TIME. The
   * tool refuses every action then (the refusal is the honest "memory off"
   * message, never a write) — a mid-turn `/nomemory` applies from the next
   * call, and an in-flight call that already started is refused too.
   */
  memoryOff?: () => boolean;
}

const memorySearchInputSchema = z.object({
  action: z.literal('search'),
  query: z.string().min(1, 'A search query is required'),
  scope: z.enum(['global', 'agent']).optional(),
  core_only: z.boolean().optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

const memorySaveInputSchema = z.object({
  action: z.literal('save'),
  content: z.string().min(1, 'Content is required'),
  subject: z.string().min(1, 'Subject is required'),
  scope: z.enum(['global', 'agent']).optional(),
  agent_id: z.string().optional(),
  core: z.boolean().optional(),
});

const memoryUpdateInputSchema = z.object({
  action: z.literal('update'),
  id: z.string().min(1, 'Memory id is required'),
  content: z.string().optional(),
  subject: z.string().optional(),
  scope: z.enum(['global', 'agent']).optional(),
  agent_id: z.string().nullable().optional(),
  core: z.boolean().optional(),
});

const memoryDeleteInputSchema = z.object({
  action: z.literal('delete'),
  id: z.string().min(1, 'Memory id is required'),
});

export const memoryInputSchema = z.discriminatedUnion('action', [
  memorySearchInputSchema,
  memorySaveInputSchema,
  memoryUpdateInputSchema,
  memoryDeleteInputSchema,
]);

export type MemoryInput = z.infer<typeof memoryInputSchema>;

export function createMemoryTool(options: MemoryToolOptions): ToolDefinition {
  const { memories, agentId } = options;

  return defineTool({
    name: 'memory',
    description:
      'Search, save, update and delete memories. Search runs without asking. Save, update and delete ask for approval by default. ' +
      'The agent sees global memories and its own. Save only what the user said or confirmed, and never passwords or keys. ' +
      'Save only facts that will still matter in a later chat, never details of the current task; ' +
      'search first and update an existing memory instead of adding a near-duplicate.',
    input: memoryInputSchema,
    advertisedSchema: memoryInputSchema,
    actionUsage: [
      {
        action: 'search',
        requiredFields: ['query'],
        example: '{"action":"search","query":"user name"}',
      },
      {
        action: 'save',
        requiredFields: ['content', 'subject'],
        example: '{"action":"save","content":"...","subject":"..."}',
      },
      {
        action: 'update',
        requiredFields: ['id'],
        example: '{"action":"update","id":"...","content":"..."}',
      },
      { action: 'delete', requiredFields: ['id'], example: '{"action":"delete","id":"..."}' },
    ],
    approval: 'always',
    approvalFor(input: MemoryInput): boolean {
      // Search never asks. Save asks unless the setting says otherwise.
      // Update and delete always ask.
      if (input.action === 'search') return false;
      if (input.action === 'save') return options.skipApprovalForSave?.() !== true;
      return true;
    },
    approvalText(input: MemoryInput) {
      switch (input.action) {
        case 'search':
          return { summary: 'memory: search', exactAction: input.query };
        case 'save':
          return {
            summary: 'memory: save',
            exactAction: `${input.subject}: ${input.content}`,
          };
        case 'update': {
          // Stage 4a bug fix 3: the approval box is BUILT from a READ only —
          // the old code called update(id, {}), which rewrote the row (a new
          // updated_at) BEFORE the user answered. get() is the read; update
          // only ever runs from run(), after the approval.
          const existing = memories.get(input.id);
          const oldText =
            existing !== undefined ? `${existing.subject}: ${existing.content}` : '(unknown)';
          const newText = `${input.subject ?? existing?.subject ?? ''}: ${input.content ?? existing?.content ?? ''}`;
          return {
            summary: 'memory: update',
            exactAction: `Old: ${oldText}\nNew: ${newText}`,
          };
        }
        case 'delete': {
          // Stage 4a bug fix 4: the box shows WHAT is deleted — the subject
          // and the content — not the bare id. An unknown id falls back to
          // the id itself (the honest "not found" the run reports).
          const existing = memories.get(input.id);
          const exactAction =
            existing !== undefined ? `${existing.subject}: ${existing.content}` : input.id;
          return { summary: 'memory: delete', exactAction };
        }
        default:
          return { summary: 'memory: unknown', exactAction: '' };
      }
    },
    async run(input: MemoryInput, ctx): Promise<ToolRunResult> {
      // Stage 4a item 4: memory-off refuses every action at call time (the
      // refusal is the honest "memory off" message, never a write).
      if (options.memoryOff?.() === true) {
        return JSON.stringify({ error: 'Memory is off for this chat.' });
      }
      switch (input.action) {
        case 'search': {
          const hits = memories.search(input.query, {
            scope: input.scope,
            agent_id: input.scope === 'agent' ? agentId : undefined,
            core_only: input.core_only,
            limit: input.limit,
          });
          if (hits.length === 0) {
            return JSON.stringify({ results: [], message: 'No memories found.' });
          }
          return JSON.stringify({
            results: hits.map((h) => ({
              id: h.memory.id,
              subject: h.memory.subject,
              content: h.memory.content,
              scope: h.memory.scope,
              core: h.memory.core,
            })),
          });
        }
        case 'save': {
          try {
            const saved = memories.save({
              content: input.content,
              subject: input.subject,
              scope: input.scope ?? 'agent',
              agent_id: input.scope === 'agent' ? agentId : undefined,
              core: input.core,
              source_chat_id: ctx.chatId,
              // Stage 4a bug fix 1: the store needs the agent id for any
              // agent-scope save that did not carry one.
              agentId,
            });
            return JSON.stringify({
              id: saved.id,
              message: 'Memory saved.',
            });
          } catch (error) {
            // The core cap (stage 4a item 3): a save that would push the core
            // set past 2000 chars is refused with a readable error — the tool
            // result carries it like any other refusal.
            if (error instanceof MemoryCapError) {
              return JSON.stringify({ error: error.message });
            }
            throw error;
          }
        }
        case 'update': {
          const updated = memories.update(input.id, {
            content: input.content,
            subject: input.subject,
            scope: input.scope,
            agent_id: input.agent_id,
            core: input.core,
          });
          if (updated === undefined) {
            return JSON.stringify({ error: `Memory "${input.id}" not found.` });
          }
          return JSON.stringify({ id: updated.id, message: 'Memory updated.' });
        }
        case 'delete': {
          const deleted = memories.delete(input.id);
          if (!deleted) {
            return JSON.stringify({ error: `Memory "${input.id}" not found.` });
          }
          return JSON.stringify({ id: input.id, message: 'Memory deleted.' });
        }
        default:
          return JSON.stringify({ error: 'Unknown action' });
      }
    },
  });
}
