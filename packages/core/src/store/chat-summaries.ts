/**
 * Stage 4b item 4: the chat summaries store and the context pins.
 *
 * The summary of the messages a chat compacted is STORED BESIDE the history
 * (DESIGN.md: "It changes only what is sent; keep the full history and store
 * the summary beside it"). One row per chat (`chat_summaries`, migration 15),
 * keyed by chat id, holding:
 *
 * - `covered_seq`: the highest covered message seq (inclusive). Every message
 *   with `seq <= covered_seq` is covered by the summary; the messages after
 *   it ride as-is.
 * - `summary`: the summary text.
 * - `created_at`: when it was written (integer ms).
 *
 * The DISCARD rule: a summary whose covered rows are GONE is discarded —
 * editing or deleting a covered message invalidates the summary (the
 * messages it summarises are gone, so the summary is stale).
 * {@link discardSummaryIfCoveredGone} checks exactly that against the
 * covered row ids the caller read with {@link coveredRowIdsFor} BEFORE the
 * edit/delete happened.
 *
 * The pins (`chats.context_pinned_json`, also migration 15) hold the items
 * the context panel (item 5) pins: a JSON array of `{rowId?, callId?,
 * attachmentName?}` entries that survive pruning and summarising. NULL means
 * no pins. The accessors live here so item 5 reuses them.
 *
 * The core owns the SQL (decision 008); the connection is the injected
 * `Database` seam.
 */
import type { Database, SqlValue } from './database.js';

/** One stored summary row as the service sees it. */
export interface StoredSummary {
  /** The chat this summary belongs to. */
  chatId: string;
  /** The highest covered message seq (inclusive). */
  coveredSeq: number;
  /** The summary text. */
  summary: string;
  /** When the summary was created (integer ms). */
  createdAt: number;
}

/**
 * Fix item 2: parse the recorded covered row ids of a stored row. The column
 * is a JSON array of row ids (migration 17); anything else — NULL (a row
 * written by an older build), a corrupt value, a non-array — reads as
 * `undefined`, and the caller falls back to the seq-range rule.
 */
function parseCoveredRowIds(raw: SqlValue): string[] | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const ids: string[] = [];
    for (const entry of parsed) {
      if (typeof entry === 'string' && entry.length > 0) ids.push(entry);
    }
    return ids.length > 0 ? ids : undefined;
  } catch {
    // A corrupt column reads as "no record" — the seq-range fallback applies.
    return undefined;
  }
}

/** One context pin as stored (a JSON entry of `chats.context_pinned_json`). */
export interface StoredPin {
  /** The message row id this pin protects. */
  rowId?: string;
  /** A tool-call id this pin protects (its result rides with it). */
  callId?: string;
  /** An attachment file name this pin protects. */
  attachmentName?: string;
}

/** Read the stored summary of a chat, or undefined when there is none. */
export function getSummary(db: Database, chatId: string): StoredSummary | undefined {
  const row = db
    .prepare(
      `SELECT chat_id, covered_seq, summary, created_at, covered_row_ids FROM chat_summaries WHERE chat_id = ?`,
    )
    .get(chatId);
  const storedChatId = row?.chat_id;
  const coveredSeq = row?.covered_seq;
  const summary = row?.summary;
  const createdAt = row?.created_at;
  if (
    typeof storedChatId !== 'string' ||
    typeof coveredSeq !== 'number' ||
    typeof summary !== 'string' ||
    typeof createdAt !== 'number'
  ) {
    return undefined;
  }
  return { chatId: storedChatId, coveredSeq, summary, createdAt };
}

/**
 * Store (or replace) the summary of a chat. One row per chat: a second
 * compaction of the same chat REPLACES the first (the latest summary is the
 * only one that rides).
 *
 * Fix item 2: `coveredRowIds` records the EXACT rows the summary covers (the
 * covered slice minus the pinned rows that rode). It is stored as a JSON
 * array in `covered_row_ids` (migration 17). Absent means "no record" — the
 * seq-range rule still applies when reading such a row (backward compat).
 */
export function saveSummary(
  db: Database,
  chatId: string,
  coveredSeq: number,
  summary: string,
  createdAt: number,
  coveredRowIds?: readonly string[],
): void {
  const recorded =
    coveredRowIds !== undefined && coveredRowIds.length > 0 ? JSON.stringify(coveredRowIds) : null;
  db.prepare(
    `INSERT INTO chat_summaries (chat_id, covered_seq, summary, created_at, covered_row_ids)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET
       covered_seq = excluded.covered_seq,
       summary = excluded.summary,
       created_at = excluded.created_at,
       covered_row_ids = excluded.covered_row_ids`,
  ).run(chatId, coveredSeq, summary, createdAt, recorded);
}

/** Discard the stored summary of a chat. False when there was none. */
export function discardSummary(db: Database, chatId: string): boolean {
  return db.prepare(`DELETE FROM chat_summaries WHERE chat_id = ?`).run(chatId).changes > 0;
}

/**
 /**
  * The row ids of the messages a stored summary covers.
  *
  * Fix item 2: when the row RECORDS the exact covered rows (`covered_row_ids`,
  * migration 17), those are the answer — the summary was made from exactly
  * those rows (the covered slice minus the pinned rows that rode), so the
  * recorded list is the truth and the seq range is NOT widened. Rows that are
  * no longer part of the chat (deleted) are dropped.
  *
  * A row written by an OLDER build (no record — NULL) keeps the seq-range
  * rule: every row of the chat with `seq <= coveredSeq`. The caller (the agent
  * service) reads these to check whether the summary is still usable — a
  * covered row that is GONE (edited away, deleted) means the summary is stale
  * and must be discarded.
  */
export function coveredRowIdsFor(db: Database, chatId: string, coveredSeq: number): string[] {
  const summaryRow = db
    .prepare(`SELECT covered_row_ids FROM chat_summaries WHERE chat_id = ?`)
    .get(chatId);
  const recorded = parseCoveredRowIds(summaryRow?.covered_row_ids ?? null);
  if (recorded !== undefined) {
    // The recorded ids are the covered set — keep only the rows that still
    // exist (a delete during the chat must not leave a ghost id behind).
    const present = new Set(
      db
        .prepare(`SELECT id FROM messages WHERE chat_id = ?`)
        .all(chatId)
        .map((row) => row.id)
        .filter((id): id is string => typeof id === 'string'),
    );
    return recorded.filter((id) => present.has(id));
  }
  const rows = db
    .prepare(`SELECT id FROM messages WHERE chat_id = ? AND seq <= ? ORDER BY seq`)
    .all(chatId, coveredSeq);
  const ids: string[] = [];
  for (const row of rows) {
    const id = row.id;
    if (typeof id === 'string') ids.push(id);
  }
  return ids;
}
/**
 * Discard the stored summary when one of its covered rows is GONE. The
 * caller passes the covered row ids it read BEFORE the edit/delete happened;
 * when any of them is no longer a row of the chat, the summary is discarded
 * (stale) and true is returned.
 *
 * Returns false when the summary is still usable (every covered row is
 * still present).
 */
export function discardSummaryIfCoveredGone(
  db: Database,
  chatId: string,
  coveredRowIds: readonly string[],
): boolean {
  const present = new Set(
    db
      .prepare(`SELECT id FROM messages WHERE chat_id = ?`)
      .all(chatId)
      .map((row) => row.id)
      .filter((id): id is string => typeof id === 'string'),
  );
  for (const id of coveredRowIds) {
    if (present.has(id)) continue;
    return discardSummary(db, chatId);
  }
  return false;
}

/** Read the stored pins of a chat. NULL / unreadable means no pins. */
export function getPins(db: Database, chatId: string): StoredPin[] {
  const row = db.prepare(`SELECT context_pinned_json FROM chats WHERE id = ?`).get(chatId);
  const raw = row?.context_pinned_json;
  if (typeof raw !== 'string' || raw.length === 0) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const pins: StoredPin[] = [];
    for (const entry of parsed) {
      if (typeof entry !== 'object' || entry === null) continue;
      const record = entry as Record<string, unknown>;
      const pin: StoredPin = {};
      if (typeof record.rowId === 'string') pin.rowId = record.rowId;
      if (typeof record.callId === 'string') pin.callId = record.callId;
      if (typeof record.attachmentName === 'string') pin.attachmentName = record.attachmentName;
      if (pin.rowId !== undefined || pin.callId !== undefined || pin.attachmentName !== undefined) {
        pins.push(pin);
      }
    }
    return pins;
  } catch {
    // A corrupt column reads as no pins — the honest "nothing to protect".
    return [];
  }
}

/**
 * Write the pins of a chat. An empty list stores NULL (no pins), so the
 * column reads back as absent rather than an empty array.
 */
export function setPins(db: Database, chatId: string, pins: readonly StoredPin[]): void {
  const value: SqlValue = pins.length === 0 ? null : JSON.stringify(pins);
  db.prepare(`UPDATE chats SET context_pinned_json = ? WHERE id = ?`).run(value, chatId);
}
