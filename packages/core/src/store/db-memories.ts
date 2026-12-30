import { newUuidv7 } from './ids.js';

/**
 * Stage 4a item 3: the total characters the CORE memories' content may add
 * up to. A save that would push the core set past this cap is refused with a
 * readable error (the spec: "2000-char total cap (a save beyond returns
 * error)"). Non-core saves are never capped — only the core set rides every
 * request, so only it is bounded.
 */
export const CORE_FACTS_CHAR_CAP = 2000;

/**
 * Stage 4a item 1: the memories store.
 *
 * Memories are the user's facts that persist across chats. Each one carries
 * content (what is remembered), subject (a label), scope (global or agent),
 * optional agent_id (when scope is agent), a core flag (a small set of core
 * facts rides every request), source_chat_id (where it came from), and
 * created/updated timestamps.
 *
 * The FTS5 index (`memory_search`) is kept in step with the `memories` table
 * by database triggers (migration 9) — this module never writes to it. It only
 * READS: a query runs MATCH over the index and joins the hits back to the
 * memories rows.
 */

import type { Database } from './database.js';

/** One memory row as stored. */
export interface Memory {
  id: string;
  content: string;
  subject: string;
  scope: 'global' | 'agent';
  agent_id: string | undefined;
  core: boolean;
  source_chat_id: string | undefined;
  created_at: number;
  updated_at: number;
}

/** Options for one memory search. */
export interface MemorySearchOptions {
  /** Filter by scope: 'global' shows global memories, 'agent' shows agent-scoped. */
  scope?: 'global' | 'agent';
  /** When scope is 'agent', filter to a specific agent. */
  agent_id?: string;
  /** Include core memories only. */
  core_only?: boolean;
  /** How many results to return at most. */
  limit?: number;
}

/** One search hit: the memory and its content. */
export interface MemoryHit {
  memory: Memory;
  /** The content with the query wrapped in markers. */
  snippet: string;
}

/**
 * Stage 4a bug fix 1: the agent id a save with the default (agent) scope gets
 * when the caller passes none. Every path that creates an agent-scope memory
 * must store the agent id — a row with the default scope and no agent id is
 * invisible to `listCore`, so a memory saved from the Memory page would never
 * ride the next chat. The fallback is the service's own agent id ("main" in
 * production); the backfill migration gives existing rows that one too.
 */
export const DEFAULT_AGENT_ID = 'main';

/** The memories store over a migrated database. */
export interface DbMemoriesStore {
  /** Search memories by content. Empty results are honest, never errors. */
  search(query: string, options?: MemorySearchOptions): MemoryHit[];
  /**
   * Save one memory. Returns the stored row.
   *
   * `agentId` is the STORE'S OWN agent id (the service's agent id, "main" in
   * production): an agent-scope save with no `agent_id` argument gets it, so a
   * default-scope memory never lands without an agent id (stage 4a bug fix 1).
   */
  save(input: {
    content: string;
    subject: string;
    scope?: 'global' | 'agent';
    agent_id?: string;
    core?: boolean;
    source_chat_id?: string;
    agentId?: string;
  }): Memory;
  /** Update one memory. Returns the updated row, or undefined if not found. */
  update(
    id: string,
    input: {
      content?: string;
      subject?: string;
      scope?: 'global' | 'agent';
      agent_id?: string | null;
      core?: boolean;
    },
  ): Memory | undefined;
  /** Delete one memory. Returns true if deleted, false if not found. */
  delete(id: string): boolean;
  /** One memory by id, or undefined when it is gone. */
  get(id: string): Memory | undefined;
  /** List core memories for an agent (global core + agent's own core). */
  listCore(agentId: string): Memory[];
  /** List all memories (for the Memory page). */
  list(): Memory[];
}

function rowToMemory(row: Record<string, unknown>): Memory {
  const id = row.id;
  const content = row.content;
  const subject = row.subject;
  const scope = row.scope;
  // SQL NULL becomes undefined before the wire shape is built (see below).
  let agent_id = row.agent_id;
  const core = row.core;
  // Same NULL → undefined normalisation as agent_id: the wire shape is
  // `string | undefined`, and a stored NULL would fail the protocol schema.
  let source_chat_id = row.source_chat_id;
  const created_at = row.created_at;
  const updated_at = row.updated_at;
  if (typeof id !== 'string') throw new Error('memory row missing id');
  if (typeof content !== 'string') throw new Error('memory row missing content');
  if (typeof subject !== 'string') throw new Error('memory row missing subject');
  if (scope !== 'global' && scope !== 'agent') throw new Error('memory row bad scope');
  // A stored row carries SQL NULL for an absent agent (the column is NOT
  // NULL-constrained and a global memory has none): the wire shape is
  // `string | undefined`, so NULL becomes undefined HERE — a null that
  // crossed the wire would fail the protocol schema and the whole list would
  // be dropped by the preload's response parse (found by the real-window
  // check 4a-memory-page: the page showed "No memories yet" while the row
  // was stored).
  if (typeof agent_id !== 'string' && agent_id !== null && agent_id !== undefined) {
    throw new Error('memory row bad agent_id');
  }
  if (agent_id === null) agent_id = undefined;
  if (typeof core !== 'number') throw new Error('memory row bad core');
  if (
    typeof source_chat_id !== 'string' &&
    source_chat_id !== null &&
    source_chat_id !== undefined
  ) {
    throw new Error('memory row bad source_chat_id');
  }
  if (source_chat_id === null) source_chat_id = undefined;
  if (typeof created_at !== 'number') throw new Error('memory row bad created_at');
  if (typeof updated_at !== 'number') throw new Error('memory row bad updated_at');
  return {
    id,
    content,
    subject,
    scope,
    agent_id: agent_id as string | undefined,
    core: core === 1,
    source_chat_id: source_chat_id as string | undefined,
    created_at,
    updated_at,
  };
}

/**
 * Split a query into its words (whitespace runs are the separators). Stage
 * 4a bug fix 2: the query is searched WORD BY WORD, in any order — the old
 * whole-phrase search matched nothing when the words were not consecutive.
 */
function queryWords(query: string): string[] {
  return query
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0);
}

/**
 * Build the FTS5 MATCH expression for one query: every word as a quoted
 * phrase token joined with OR (stage 4a bug fix 2). Quoting makes the tokens
 * safe: an FTS5 special character (`NEAR(`, `col:`, a stray `*`, an unclosed
 * quote) is searched as TEXT, never as a query expression, and can never
 * throw. Empty input is the empty expression (matches nothing).
 */
function buildWordQuery(query: string): string {
  const words = queryWords(query);
  return words.map((word) => `"${word.replace(/"/g, '""')}"`).join(' OR ');
}

/**
 * Mark the first occurrence of ANY query word in the content with `[` `]`
 * markers (stage 4a bug fix 2: the snippet marks the MATCHED WORD, not the
 * whole phrase — a word hit in a different order still shows where it is).
 */
function markSnippet(content: string, query: string): string {
  const words = queryWords(query);
  if (words.length === 0) return content;
  const lower = content.toLowerCase();
  let best = -1;
  let bestWord = '';
  for (const word of words) {
    const idx = lower.indexOf(word.toLowerCase());
    if (idx >= 0 && (best === -1 || idx < best)) {
      best = idx;
      bestWord = word;
    }
  }
  if (best === -1) return content;
  return `${content.slice(0, best)}[${content.slice(best, best + bestWord.length)}]${content.slice(best + bestWord.length)}`;
}

/** The error a save that would break the core cap throws (stage 4a item 3). */
export class MemoryCapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryCapError';
  }
}

/** The total content characters of the core memories (the cap's unit). */
function coreChars(db: Database): number {
  const rows = db.prepare(`SELECT content FROM memories WHERE core = 1`).all() as Array<{
    content: unknown;
  }>;
  let total = 0;
  for (const row of rows) {
    if (typeof row.content === 'string') total += row.content.length;
  }
  return total;
}

/**
 * Create the memories store.
 *
 * `defaultAgentId` (stage 4a bug fix 1) is the store's own agent id: an
 * agent-scope save with no agent id gets it, so every agent-scope memory
 * carries one. The service passes its agent id; the store's own default is
 * "main".
 */
export function createDbMemoriesStore(
  db: Database,
  defaultAgentId: string = DEFAULT_AGENT_ID,
): DbMemoriesStore {
  function search(query: string, options?: MemorySearchOptions): MemoryHit[] {
    // Stage 4a bug fix 2: the query is matched word by word (any order, the
    // subject too — the index covers content + subject since migration 12),
    // and the BEST match is ranked first (bm25, which weights a row by how
    // often its indexed words occur). The expression is built from quoted
    // word tokens so FTS5 syntax can never turn a user's text into a query.
    const expression = buildWordQuery(query);
    if (expression.length === 0) return [];
    const limit = options?.limit ?? 20;
    let sql = `SELECT m.rowid AS rowid, m.id, m.content, m.subject, m.scope,
                      m.agent_id, m.core, m.source_chat_id, m.created_at, m.updated_at
                 FROM memory_search
                 JOIN memories m ON m.rowid = memory_search.rowid
                WHERE memory_search MATCH ?`;
    const params: unknown[] = [expression];
    if (options?.scope !== undefined) {
      sql += ` AND m.scope = ?`;
      params.push(options.scope);
    }
    if (options?.agent_id !== undefined) {
      sql += ` AND m.agent_id = ?`;
      params.push(options.agent_id);
    }
    if (options?.core_only === true) {
      sql += ` AND m.core = 1`;
    }
    sql += ` ORDER BY bm25(memory_search)`;
    sql += ` LIMIT ?`;
    params.push(limit);
    const rows = db.prepare(sql).all(...(params as (string | number | null)[]));
    const hits: MemoryHit[] = [];
    for (const row of rows) {
      const memory = rowToMemory(row);
      hits.push({
        memory,
        snippet: markSnippet(memory.content, query),
      });
    }
    return hits;
  }

  function save(input: {
    content: string;
    subject: string;
    scope?: 'global' | 'agent';
    agent_id?: string;
    core?: boolean;
    source_chat_id?: string;
    agentId?: string;
  }): Memory {
    // The cap (stage 4a item 3): a core save that would push the core set
    // past 2000 chars is refused BEFORE the row is written. The check reads
    // the current core content from the same store, so the cap is the
    // store's own rule, not a caller's.
    if (input.core === true) {
      const current = coreChars(db);
      if (current + input.content.length > CORE_FACTS_CHAR_CAP) {
        throw new MemoryCapError(
          `Core memories are capped at ${CORE_FACTS_CHAR_CAP} characters in total ` +
            `(currently ${current}); this one would exceed the cap.`,
        );
      }
    }
    const id = newUuidv7();
    const scope = input.scope ?? 'agent';
    const core = input.core ?? false;
    // Stage 4a bug fix 1: an agent-scope memory MUST carry the agent id —
    // listCore (global core + the agent's own core) can never return a row
    // whose scope is agent and whose agent_id is NULL. The agent_id argument
    // wins; otherwise the store's own default (the service's agent id) is
    // stored, so a default-scope save never lands without one.
    const agentId =
      input.agent_id ?? (scope === 'agent' ? (input.agentId ?? defaultAgentId) : undefined);
    const now = Date.now();
    db.prepare(
      `INSERT INTO memories (id, content, subject, scope, agent_id, core, source_chat_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      input.content,
      input.subject,
      scope,
      agentId ?? null,
      core ? 1 : 0,
      input.source_chat_id ?? null,
      now,
      now,
    );
    return {
      id,
      content: input.content,
      subject: input.subject,
      scope,
      agent_id: agentId,
      core,
      source_chat_id: input.source_chat_id,
      created_at: now,
      updated_at: now,
    };
  }

  function update(
    id: string,
    input: {
      content?: string;
      subject?: string;
      scope?: 'global' | 'agent';
      agent_id?: string | null;
      core?: boolean;
    },
  ): Memory | undefined {
    // The cap (stage 4a item 3) covers the core set as a whole: an edit that
    // would push the core content past 2000 chars is refused too (a core
    // edit, or a core save whose new content would overflow). The check reads
    // the CURRENT core content minus this row's own contribution.
    const existingRow = db
      .prepare(
        `SELECT id, content, subject, scope, agent_id, core, source_chat_id, created_at, updated_at
           FROM memories WHERE id = ?`,
      )
      .get(id);
    if (existingRow === undefined) return undefined;
    const current = rowToMemory(existingRow);
    // The cap check (stage 4a item 3): an edit that would make the row core
    // (or grow a core row's content) past the 2000-char total is refused.
    const becomesCore = input.core === true;
    const wasCore = current.core;
    if (becomesCore || (wasCore && input.content !== undefined)) {
      const others = coreChars(db) - (wasCore ? current.content.length : 0);
      const nextLength = input.content ?? current.content;
      if (others + nextLength.length > CORE_FACTS_CHAR_CAP) {
        throw new MemoryCapError(
          `Core memories are capped at ${CORE_FACTS_CHAR_CAP} characters in total ` +
            `(currently ${others}); this edit would exceed the cap.`,
        );
      }
    }
    const updated: Memory = {
      ...current,
      content: input.content ?? current.content,
      subject: input.subject ?? current.subject,
      scope: input.scope ?? current.scope,
      agent_id: input.agent_id === null ? undefined : (input.agent_id ?? current.agent_id),
      core: input.core ?? current.core,
      updated_at: Date.now(),
    };
    db.prepare(
      `UPDATE memories SET content = ?, subject = ?, scope = ?, agent_id = ?, core = ?, updated_at = ?
       WHERE id = ?`,
    ).run(
      updated.content,
      updated.subject,
      updated.scope,
      updated.agent_id ?? null,
      updated.core ? 1 : 0,
      updated.updated_at,
      id,
    );
    return updated;
  }

  function deleteMemory(id: string): boolean {
    const result = db.prepare(`DELETE FROM memories WHERE id = ?`).run(id);
    return result.changes > 0;
  }

  function get(id: string): Memory | undefined {
    const row = db
      .prepare(
        `SELECT id, content, subject, scope, agent_id, core, source_chat_id, created_at, updated_at
           FROM memories WHERE id = ?`,
      )
      .get(id);
    if (row === undefined) return undefined;
    return rowToMemory(row);
  }

  function listCore(agentId: string): Memory[] {
    const rows = db
      .prepare(
        `SELECT id, content, subject, scope, agent_id, core, source_chat_id, created_at, updated_at
           FROM memories
          WHERE core = 1 AND (scope = 'global' OR agent_id = ?)
          ORDER BY created_at ASC`,
      )
      .all(agentId);
    return rows.map(rowToMemory);
  }

  function list(): Memory[] {
    const rows = db
      .prepare(
        `SELECT id, content, subject, scope, agent_id, core, source_chat_id, created_at, updated_at
           FROM memories
          ORDER BY updated_at DESC`,
      )
      .all();
    return rows.map(rowToMemory);
  }

  return { search, save, update, delete: deleteMemory, get, listCore, list };
}
