import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { DbMemoriesStore, Memory } from '../index.js';

import { createMemoryTool, memoryAdvertisedSchema, memoryInputSchema } from './memory-tool.js';

/**
 * The memory tool's approvalText seam (stage 4a bug fixes 3 and 4).
 *
 * The approval box is BUILT from the tool's own approvalText, and building it
 * must never write: the update case used to call `memories.update(id, {})`,
 * which rewrote the row (a new `updated_at`) BEFORE the user answered — a
 * write the approval was supposed to gate. And the delete case showed only
 * the bare id, which is not a human-readable action. Both are proven here
 * over a store that RECORDS every call, so a write during approvalText is
 * caught by the test itself, not by a lucky assertion.
 */

interface RecordingStore {
  store: DbMemoriesStore;
  /** Every mutating call the tool made, in order. */
  writes: Array<'save' | 'update' | 'delete'>;
  /** Every read call the tool made, in order. */
  reads: Array<'get' | 'search'>;
  row: Memory;
}

function recordingStore(
  row: Memory = {
    id: 'mem-1',
    content: 'the user prefers dark mode',
    subject: 'preference',
    scope: 'agent',
    agent_id: 'main',
    core: false,
    source_chat_id: undefined,
    created_at: 1,
    updated_at: 1,
  },
): RecordingStore {
  const writes: Array<'save' | 'update' | 'delete'> = [];
  const reads: Array<'get' | 'search'> = [];
  const store: DbMemoriesStore = {
    search: () => {
      reads.push('search');
      return [];
    },
    save: (input) => {
      writes.push('save');
      return { ...row, ...input, id: 'saved-1' } as Memory;
    },
    update: (id) => {
      writes.push('update');
      void id;
      return row;
    },
    delete: () => {
      writes.push('delete');
      return true;
    },
    get: (id) => {
      reads.push('get');
      return id === row.id ? row : undefined;
    },
    listCore: () => [],
    list: () => [row],
  };
  return { store, writes, reads, row };
}

describe('the memory tool description (stage 4a bug fix 6)', () => {
  it('guides the model: save only lasting facts, search first, update instead of duplicating', () => {
    const { store } = recordingStore();
    const tool = createMemoryTool({ memories: store, agentId: 'main' });
    // The description is what the model reads before calling the tool: it
    // must say what to save (facts that matter in a later chat, never the
    // current task's details) and to search first and update an existing
    // memory instead of adding a near-duplicate.
    expect(tool.description).toContain('later chat');
    expect(tool.description).toContain('current task');
    expect(tool.description).toContain('search');
    expect(tool.description).toContain('near-duplicate');
  });
});

describe('the memory tool flat advertised schema (stage 4 follow-up, decision 026a)', () => {
  it('advertises one flat object: action enum, optional fields, no agent_id, no top-level oneOf', () => {
    const json = z.toJSONSchema(memoryAdvertisedSchema, { io: 'input' }) as Record<string, unknown>;
    // The shape the model's grammar can enumerate (decision 026a): flat
    // object, properties, required — never a top-level oneOf.
    expect(json.type).toBe('object');
    expect(json.oneOf).toBeUndefined();
    expect(json.anyOf).toBeUndefined();
    expect(typeof json.properties).toBe('object');
    expect(json.required).toEqual(['action']);
    const props = json.properties as Record<string, { enum?: string[]; description?: string }>;
    expect(props.action?.enum).toEqual(['search', 'save', 'update', 'delete']);
    // agent_id is never advertised: the model must not learn about it.
    expect(props.agent_id).toBeUndefined();
    // Every non-action field carries a description (decision 026(b)).
    for (const [name, spec] of Object.entries(props)) {
      expect({ field: name, hasDescription: typeof spec.description }).toEqual({
        field: name,
        hasDescription: 'string',
      });
    }
  });

  it('the validation union still REFUSES a missing required field per action', () => {
    // The flat schema advertises everything optional; the strict union is
    // what enforces the per-action required fields (decision 026(a)).
    expect(memoryInputSchema.safeParse({ action: 'save' }).success).toBe(false);
    expect(memoryInputSchema.safeParse({ action: 'search' }).success).toBe(false);
    expect(memoryInputSchema.safeParse({ action: 'update' }).success).toBe(false);
    expect(memoryInputSchema.safeParse({ action: 'delete' }).success).toBe(false);
    expect(
      memoryInputSchema.safeParse({ action: 'save', content: 'x', subject: 'y' }).success,
    ).toBe(true);
  });

  it('a save that carries agent_id is IGNORED, never scoped by the model', async () => {
    // The model never supplies an agent id; if one arrives anyway (a stale
    // prompt, a copied example) zod strips the unknown key and the save
    // scopes with the INJECTED agent id — the model cannot place a memory
    // in another agent's space by guessing.
    const saves: Array<Record<string, unknown>> = [];
    const store: DbMemoriesStore = {
      search: () => [],
      save: (input) => {
        saves.push(input as Record<string, unknown>);
        return {
          id: 'saved-1',
          content: input.content,
          subject: input.subject,
          scope: input.scope ?? 'agent',
          agent_id: input.agentId ?? 'main',
          core: input.core ?? false,
          source_chat_id: input.source_chat_id,
          created_at: 1,
          updated_at: 1,
        };
      },
      update: () => undefined,
      delete: () => false,
      get: () => undefined,
      listCore: () => [],
      list: () => [],
    };
    const tool = createMemoryTool({ memories: store, agentId: 'injected-agent' });
    // A model-supplied agent_id on a save: stripped by the union, and the
    // store receives the injected id, not the model's.
    const parsed = memoryInputSchema.safeParse({
      action: 'save',
      content: 'likes coffee',
      subject: 'preference',
      agent_id: 'some-other-agent',
    });
    expect(parsed.success).toBe(true);
    const input = parsed.data as { action: string };
    expect(input).not.toHaveProperty('agent_id');
    await tool.run(
      { action: 'save', content: 'likes coffee', subject: 'preference' },
      {
        chatId: 'chat-1',
        agentId: 'injected-agent',
        callId: 'call-1',
        approvals: undefined as never,
        wait: (promise) => promise,
      },
    );
    expect(saves).toHaveLength(1);
    expect(saves[0]?.agent_id).toBeUndefined();
    expect(saves[0]?.agentId).toBe('injected-agent');
  });
});

describe('the memory tool approvalText (stage 4a bug fixes 3 and 4)', () => {
  it('the update approvalText NEVER writes: the box is built from reads only', () => {
    // Bug fix 3: composing the approval text used to call update(id, {}),
    // which wrote the row (a new updated_at) before the user answered.
    const { store, writes } = recordingStore();
    const tool = createMemoryTool({ memories: store, agentId: 'main' });
    const text = tool.approvalText?.({ action: 'update', id: 'mem-1', content: 'light mode' });
    expect(writes).toEqual([]);
    expect(text?.summary).toBe('memory: update');
    // The box shows the old and the new text, not a raw id.
    expect(text?.exactAction).toContain('preference');
    expect(text?.exactAction).toContain('the user prefers dark mode');
    expect(text?.exactAction).toContain('light mode');
    expect(text?.exactAction).not.toBe('mem-1');
  });

  it('the delete approvalText shows the subject and the content (bug fix 4)', () => {
    const { store, writes } = recordingStore();
    const tool = createMemoryTool({ memories: store, agentId: 'main' });
    const text = tool.approvalText?.({ action: 'delete', id: 'mem-1' });
    expect(writes).toEqual([]);
    expect(text?.summary).toBe('memory: delete');
    expect(text?.exactAction).toContain('preference');
    expect(text?.exactAction).toContain('the user prefers dark mode');
    expect(text?.exactAction).not.toBe('mem-1');
  });

  it('the save approvalText never writes and shows subject: content', () => {
    const { store, writes } = recordingStore();
    const tool = createMemoryTool({ memories: store, agentId: 'main' });
    const text = tool.approvalText?.({
      action: 'save',
      content: 'works at Acme',
      subject: 'job',
    });
    expect(writes).toEqual([]);
    expect(text?.exactAction).toBe('job: works at Acme');
  });

  it('the search approvalText never writes', () => {
    const { store, writes } = recordingStore();
    const tool = createMemoryTool({ memories: store, agentId: 'main' });
    const text = tool.approvalText?.({ action: 'search', query: 'dark mode' });
    expect(writes).toEqual([]);
    expect(text?.summary).toBe('memory: search');
    expect(text?.exactAction).toBe('dark mode');
  });
});
