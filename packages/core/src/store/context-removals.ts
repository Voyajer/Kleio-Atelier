/**
 * Stage 4b fix pass item 4: the context removals store.
 *
 * "Remove from context" (the context panel's action) takes a message OUT of
 * what the NEXT model request carries WITHOUT deleting it from the history:
 * the message stays in the chat, and the removal is a MARK the request
 * builder reads. A tool call is removed TOGETHER with its result (never
 * orphaned — the same rule decision 044 gives deletion). The removal is
 * UNDOABLE: undoing re-rides the message (the mark goes away).
 *
 * One row per removed message (`chat_context_removals`, migration 16),
 * keyed by (chat, row id). The core owns the SQL (decision 008); the
 * connection is the injected `Database` seam.
 */
import type { Database } from './database.js';
import { parseParts } from './parts.js';

/** One context removal as the service sees it. */
export interface ContextRemoval {
  /** The chat the removal belongs to. */
  chatId: string;
  /** The stored row id of the removed message. */
  rowId: string;
  /** When the removal was made (integer ms). */
  removedAt: number;
}

/** Mark one message as removed from the context. Idempotent per row. */
export function addContextRemoval(db: Database, chatId: string, rowId: string, now: number): void {
  db.prepare(
    `INSERT INTO chat_context_removals (chat_id, row_id, removed_at)
     VALUES (?, ?, ?)
     ON CONFLICT(chat_id, row_id) DO UPDATE SET removed_at = excluded.removed_at`,
  ).run(chatId, rowId, now);
}

/** Undo one removal: the message rides again. False when nothing was marked. */
export function removeContextRemoval(db: Database, chatId: string, rowId: string): boolean {
  return (
    db
      .prepare(`DELETE FROM chat_context_removals WHERE chat_id = ? AND row_id = ?`)
      .run(chatId, rowId).changes > 0
  );
}

/** The row ids the chat removed from the context (oldest first). */
export function contextRemovalsFor(db: Database, chatId: string): string[] {
  const rows = db
    .prepare(`SELECT row_id FROM chat_context_removals WHERE chat_id = ? ORDER BY removed_at`)
    .all(chatId);
  const ids: string[] = [];
  for (const row of rows) {
    const id = row.row_id;
    if (typeof id === 'string') ids.push(id);
  }
  return ids;
}

/** One row of a chat's history, as the pairing walk sees it. */
interface RemovalMessageRow {
  id: string;
  seq: number;
  role: string;
  parts_json: string;
}

/**
 * Read every row of a chat in transcript order (the pairing walk needs the
 * whole list — a tool result can sit anywhere after its call).
 */
function listMessageRows(db: Database, chatId: string): RemovalMessageRow[] {
  const rows = db
    .prepare(`SELECT id, seq, role, parts_json FROM messages WHERE chat_id = ? ORDER BY seq`)
    .all(chatId);
  const result: RemovalMessageRow[] = [];
  for (const row of rows) {
    const id = row.id;
    const seq = row.seq;
    const role = row.role;
    const partsJson = row.parts_json;
    if (
      typeof id !== 'string' ||
      typeof seq !== 'number' ||
      typeof role !== 'string' ||
      typeof partsJson !== 'string'
    ) {
      continue;
    }
    result.push({ id, seq, role, parts_json: partsJson });
  }
  return result;
}

/** The call ids a row's parts reference (tool_call / tool_result / approval_note). */
function rowCallIds(row: RemovalMessageRow): Set<string> {
  const parts = parseParts(row.parts_json);
  const ids = new Set<string>();
  if (parts === undefined) return ids;
  for (const part of parts) {
    if (part.kind === 'tool_call' || part.kind === 'tool_result') {
      ids.add(part.callId);
    }
    if (part.kind === 'approval_note' && part.callId !== undefined) {
      ids.add(part.callId);
    }
  }
  return ids;
}

/**
 * The fixpoint expansion of a removal set: any row referencing a removed call
 * id joins the set, so a tool call and its result (and their linked notes) go
 * TOGETHER — never orphaned. Mutates `removeIds`; returns when no row joins.
 */
function expandToToolGroups(rows: readonly RemovalMessageRow[], removeIds: Set<string>): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (removeIds.has(row.id)) continue;
      for (const callId of rowCallIds(row)) {
        if (removeIds.has(`call:${callId}`)) {
          removeIds.add(row.id);
          changed = true;
          break;
        }
      }
    }
  }
}

/**
 * Mark one message as removed from the context, TOGETHER with its tool group
 * (the call and its result, decision 044's rule). Returns the row ids marked,
 * or undefined when the id resolves to no row IN THIS CHAT (the caller reports
 * an honest bad-request and writes nothing).
 */
export function addContextRemovalForRow(
  db: Database,
  chatId: string,
  messageId: string,
  now: number,
): string[] | undefined {
  const rows = listMessageRows(db, chatId);
  const target = rows.find((row) => row.id === messageId);
  if (target === undefined) return undefined;
  const removeIds = new Set<string>([target.id]);
  for (const callId of rowCallIds(target)) removeIds.add(`call:${callId}`);
  expandToToolGroups(rows, removeIds);
  const removedRowIds = rows.filter((row) => removeIds.has(row.id)).map((row) => row.id);
  db.transaction(() => {
    for (const id of removedRowIds) {
      addContextRemoval(db, chatId, id, now);
    }
  });
  return removedRowIds;
}

/**
 * Undo one removal: the row AND every row its tool group pulled in ride again.
 * Returns the row ids un-marked (empty when nothing was marked for this row).
 */
export function removeContextRemovalForRow(
  db: Database,
  chatId: string,
  messageId: string,
): string[] {
  const rows = listMessageRows(db, chatId);
  const target = rows.find((row) => row.id === messageId);
  if (target === undefined) return [];
  const removeIds = new Set<string>([target.id]);
  for (const callId of rowCallIds(target)) removeIds.add(`call:${callId}`);
  expandToToolGroups(rows, removeIds);
  const unmarked = rows
    .filter((row) => removeIds.has(row.id))
    .map((row) => row.id)
    .filter((id) => removeContextRemoval(db, chatId, id));
  return unmarked;
}
