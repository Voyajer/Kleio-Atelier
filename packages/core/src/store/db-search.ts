import type { Database } from './database.js';

/**
 * Stage 3a item 7: the search store over the FTS5 index.
 *
 * The index (`chat_search`, `message_search`) is kept in step with the tables
 * by database triggers (migration 3) — this module never writes to it. It only
 * READS: a query runs `MATCH` over the index and joins the hits back to the
 * `chats`/`messages` rows to produce snippets and jump targets.
 *
 * What is indexed (the stage's own rule):
 * - chat titles (always);
 * - message TEXT parts — user and assistant text;
 * - tool output is EXCLUDED by default (the `includeToolOutput` toggle adds it
 *   back as a separate query over the tool_result parts);
 * - reasoning is NEVER indexed (the trigger only indexes `kind = 'text'`).
 *
 * A query is sanitised before it reaches `MATCH`: FTS5 query syntax (`"`, `*`,
 * `NEAR`, column filters) is escaped so a user's search text is searched as
 * text, never as a query expression. An empty query matches nothing (the
 * honest "nothing to find").
 *
 * WHY SNIPPETS ARE BUILT HERE, NOT BY `snippet()` (decision 036): the bundled
 * SQLite (3.54.1) FTS5 in this build rejects `snippet()` on external-content
 * tables (`content='chats'` / `content='messages'`) with "SQL logic error",
 * and plain tables reject the 'delete' command entirely. External-content
 * tables are the only shape where MATCH, the delete command and the trigger
 * sync all work, so the index is used for MATCH only and the snippet is
 * built in TypeScript from the joined row's text — the same `[marker]`
 * contract the FTS5 snippet() would have produced.
 */

/** One search hit: where to jump and what to show. */
export interface SearchHit {
  /** The chat the hit lives in (the jump target). */
  chatId: string;
  /** The message row id, for a message hit; undefined for a title hit. */
  messageId: string | undefined;
  /** The chat's title at hit time (the panel shows the chat row too). */
  chatTitle: string;
  /** The snippet: the matched text with the query wrapped in markers. */
  snippet: string;
  /** Where the hit came from: the chat title, or a message. */
  kind: 'title' | 'message';
}

/** Options for one search. */
export interface SearchOptions {
  /** Include tool output (tool_result parts) in the message search. */
  includeToolOutput?: boolean;
  /** Include archived and trashed chats. */
  includeArchived?: boolean;
  /** How many hits to return at most. */
  limit?: number;
}

/** Escape a user query into a safe FTS5 MATCH expression. */
export function sanitiseQuery(query: string): string {
  // FTS5 special characters that would change the query's meaning. Wrapping in
  // double quotes makes the whole thing a single phrase; any embedded quote is
  // doubled (FTS5's escape for a literal quote inside a phrase).
  const trimmed = query.trim();
  if (trimmed.length === 0) return '';
  return `"${trimmed.replace(/"/g, '""')}"`;
}

/** The search store over a migrated database. */
export interface DbSearchStore {
  /** Search titles and message text. Empty results are honest, never errors. */
  search(query: string, options?: SearchOptions): SearchHit[];
}

/** A search hit row from the message scans (the columns both message queries share). */
interface MessageSearchRow {
  message_id: unknown;
  chat_id: unknown;
  title: unknown;
  parts_json: unknown;
  is_active: unknown;
}

/**
 * Title hits: join chat_search back to chats. The section filter is applied
 * here (the index has no section column; the row does).
 */
function collectTitleHits(
  db: Database,
  phrase: string,
  limit: number,
  options: SearchOptions,
  query: string,
): SearchHit[] {
  const titleRows = db
    .prepare(
      `SELECT c.id AS chat_id, c.title AS title
         FROM chat_search
         JOIN chats c ON c.rowid = chat_search.rowid
        WHERE chat_search MATCH ?
        LIMIT ?`,
    )
    .all(phrase, limit);
  const hits: SearchHit[] = [];
  for (const row of titleRows) {
    const chatId = row.chat_id;
    const title = row.title;
    if (typeof chatId !== 'string' || typeof title !== 'string') continue;
    if (!options.includeArchived && !isSectionActive(db, chatId)) continue;
    hits.push({
      chatId,
      messageId: undefined,
      chatTitle: title,
      snippet: markSnippet(title, query),
      kind: 'title',
    });
  }
  return hits;
}

/**
 * Message hits: text parts (always).
 *
 * Stage 3b fix pass (decision 042): a non-active swipe candidate is
 * NEVER a hit. The FTS5 index carries every text row regardless of
 * `is_active` (the trigger cannot see the column), so the filter is
 * applied here, at query time: the row's `is_active` is read and a
 * candidate that lost the swipe (is_active = 0) is skipped.
 */
function collectMessageHits(
  db: Database,
  phrase: string,
  limit: number,
  options: SearchOptions,
  query: string,
): SearchHit[] {
  const messageRows = db
    .prepare(
      `SELECT m.id AS message_id, m.chat_id AS chat_id, c.title AS title,
              m.parts_json AS parts_json, m.is_active AS is_active
         FROM message_search
         JOIN messages m ON m.rowid = message_search.rowid
         JOIN chats c ON c.id = m.chat_id
        WHERE message_search MATCH ?
        LIMIT ?`,
    )
    .all(phrase, limit) as unknown as MessageSearchRow[];
  const hits: SearchHit[] = [];
  for (const row of messageRows) {
    const messageId = row.message_id;
    const chatId = row.chat_id;
    const partsJson = row.parts_json;
    if (typeof messageId !== 'string' || typeof chatId !== 'string') continue;
    // A non-active swipe candidate is not searchable (decision 042).
    if (row.is_active === 0) continue;
    if (!options.includeArchived && !isSectionActive(db, chatId)) continue;
    if (typeof partsJson !== 'string') continue;
    const snippet = textSnippet(partsJson, query);
    if (snippet === undefined) continue;
    hits.push({
      chatId,
      messageId,
      chatTitle: typeof row.title === 'string' ? row.title : '',
      snippet,
      kind: 'message',
    });
  }
  return hits;
}

/**
 * Tool output: a second pass over the tool_result parts when toggled. The
 * index does not carry tool output (the trigger indexes text parts only),
 * so this scans the stored parts_json directly — the honest fallback for a
 * toggle that is off by default and used rarely.
 */
function collectToolOutputHits(
  db: Database,
  limit: number,
  options: SearchOptions,
  query: string,
): SearchHit[] {
  const toolRows = db
    .prepare(
      `SELECT m.id AS message_id, m.chat_id AS chat_id, c.title AS title,
              m.parts_json AS parts_json, m.is_active AS is_active
         FROM messages m
         JOIN chats c ON c.id = m.chat_id
        WHERE m.parts_json LIKE '%"tool_result"%'
        LIMIT ?`,
    )
    .all(limit) as unknown as MessageSearchRow[];
  const hits: SearchHit[] = [];
  for (const row of toolRows) {
    const messageId = row.message_id;
    const chatId = row.chat_id;
    const partsJson = row.parts_json;
    if (typeof messageId !== 'string' || typeof chatId !== 'string') continue;
    // A non-active swipe candidate is not searchable (decision 042).
    if (row.is_active === 0) continue;
    if (typeof partsJson !== 'string') continue;
    if (!options.includeArchived && !isSectionActive(db, chatId)) continue;
    const snippet = toolResultSnippet(partsJson, query);
    if (snippet === undefined) continue;
    hits.push({
      chatId,
      messageId,
      chatTitle: typeof row.title === 'string' ? row.title : '',
      snippet,
      kind: 'message',
    });
  }
  return hits;
}

/**
 * Create the search store. `db` must already be migrated (the FTS5 tables and
 * their triggers exist from migration 1/3).
 */
export function createDbSearchStore(db: Database): DbSearchStore {
  const search = (query: string, options: SearchOptions = {}): SearchHit[] => {
    const phrase = sanitiseQuery(query);
    if (phrase.length === 0) return [];
    const limit = options.limit ?? 50;
    const hits = [
      ...collectTitleHits(db, phrase, limit, options, query),
      ...collectMessageHits(db, phrase, limit, options, query),
    ];
    if (options.includeToolOutput === true) {
      hits.push(...collectToolOutputHits(db, limit, options, query));
    }
    return hits.slice(0, limit);
  };

  return { search };
}

/** Is the chat in the active section (not archived, not trashed)? */
function isSectionActive(db: Database, chatId: string): boolean {
  const row = db.prepare(`SELECT archived_at, trashed_at FROM chats WHERE id = ?`).get(chatId);
  if (row === undefined) return false;
  return row.archived_at === null && row.trashed_at === null;
}

/**
 * A snippet of the first text part that contains the query, with the query
 * wrapped in `[` `]` markers (the FTS5 snippet() contract). Undefined when no
 * text part contains it (the row is dropped — the index matched, but the text
 * is gone or the phrase spans parts).
 */
function textSnippet(partsJson: string, query: string): string | undefined {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(partsJson);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (record.kind !== 'text') continue;
    const text = record.text;
    if (typeof text !== 'string') continue;
    const index = text.toLowerCase().indexOf(needle);
    if (index < 0) continue;
    return markRange(text, index, query.trim().length);
  }
  return undefined;
}

/**
 * A snippet of the first tool_result part that contains the query, with the
 * query wrapped in markers. Undefined when no part contains it (the hit is
 * dropped — the caller asked for tool output, this row has none).
 */
function toolResultSnippet(partsJson: string, query: string): string | undefined {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(partsJson);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed)) return undefined;
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (record.kind !== 'tool_result') continue;
    const output = record.output;
    if (typeof output !== 'string') continue;
    const index = output.toLowerCase().indexOf(needle);
    if (index < 0) continue;
    return markRange(output, index, query.trim().length);
  }
  return undefined;
}

/**
 * Wrap `length` characters starting at `index` in `[` `]` markers, with an
 * ellipsis on each side when text was cut. The FTS5 snippet() contract:
 * `[match]` marks the hit, `…` marks the cut.
 */
function markRange(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 30);
  const end = Math.min(text.length, index + length + 30);
  const before = text.slice(start, index);
  const match = text.slice(index, index + length);
  const after = text.slice(index + length, end);
  return `${start > 0 ? '…' : ''}${before}[${match}]${after}${end < text.length ? '…' : ''}`;
}

/** A title snippet: the whole title with the query marked (titles are short). */
function markSnippet(title: string, query: string): string {
  const needle = query.trim().toLowerCase();
  const index = title.toLowerCase().indexOf(needle);
  if (index < 0) return title;
  return markRange(title, index, query.trim().length);
}
