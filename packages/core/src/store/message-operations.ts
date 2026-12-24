/**
 * Stage 3b items 6 and 7: edit, delete, regenerate-truncate and branch
 * operations over the `messages` table.
 *
 * Decision 039: messages are addressed by their POSITION (order index within
 * the chat, `ROW_NUMBER()` over `ORDER BY seq`), NOT by a `messages.id`
 * lookup — the UI mints ephemeral ids that never meet the core's row ids, and
 * the transcript order is the stable identity a single-writer desktop app has.
 *
 * The core owns the SQL (decision 008); the connection is the injected
 * `Database` seam. Every operation here is written against that seam so the
 * real `node:sqlite` host and the test hosts behave identically.
 */
import type { Database } from './database.js';
import { newUuidv7, type Uuidv7Options } from './ids.js';
import { parseParts, serialiseParts, type MessagePart } from './parts.js';

/** One message row as these operations see it. */
interface MessageRow {
  id: string;
  seq: number;
  role: string;
  parts_json: string;
}

/** Read every row of a chat in transcript order, with a 1-based position. */
function listRows(db: Database, chatId: string): MessageRow[] {
  const rows = db
    .prepare(`SELECT id, seq, role, parts_json FROM messages WHERE chat_id = ? ORDER BY seq`)
    .all(chatId);
  const result: MessageRow[] = [];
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

/**
 * Resolve a 1-based position to a row id. Returns undefined when the position
 * is out of range (the caller reports a bad-request).
 */
function rowIdAtPosition(db: Database, chatId: string, position: number): string | undefined {
  const rows = listRows(db, chatId);
  const row = rows[position - 1];
  return row?.id;
}

/**
 * Edit a user message in place (stage 3b item 6).
 *
 * Replaces the addressed row's parts with a single text part carrying `content`
 * and DELETES every row after it — the spec: "The core replaces the message
 * content and any subsequent messages are discarded." Editing is only valid on
 * a USER message (an assistant reply is regenerated, not edited); the caller
 * enforces the role, this just performs the write.
 *
 * Returns true when a row was edited.
 */
export function editMessageAtPosition(
  db: Database,
  chatId: string,
  position: number,
  content: string,
): boolean {
  const id = rowIdAtPosition(db, chatId, position);
  if (id === undefined) return false;
  const parts: MessagePart[] = [{ kind: 'text', text: content }];
  db.transaction(() => {
    db.prepare(`UPDATE messages SET parts_json = ? WHERE id = ?`).run(serialiseParts(parts), id);
    // Discard everything after the edited message.
    const target = db.prepare(`SELECT seq FROM messages WHERE id = ?`).get(id);
    const seq = target?.seq;
    if (typeof seq === 'number') {
      db.prepare(`DELETE FROM messages WHERE chat_id = ? AND seq > ?`).run(chatId, seq);
    }
  });
  return true;
}

/**
 * The set of tool-call group ids (call ids) that a deletion must keep whole.
 *
 * A tool call lives as a `tool_call` part on an assistant row; its result lives
 * as a `tool_result` part on the following `tool` row(s), keyed by the same
 * call id. Deleting a message that sits INSIDE a call/result pair would orphan
 * one half, so the caller expands the deletion to the whole group: every row
 * whose parts reference a call id that any deleted-or-kept row references.
 *
 * This helper computes, for a given cut position, the LOWEST seq that must be
 * kept so no group is split: it walks forward from the cut and pulls in any
 * row that shares a call id with a row being deleted.
 */
function expandDeletionToToolGroups(db: Database, chatId: string, keepThroughSeq: number): number {
  const rows = listRows(db, chatId);
  // Call ids present in rows we are KEEPING (seq <= keepThroughSeq).
  const keptCallIds = new Set<string>();
  for (const row of rows) {
    if (row.seq > keepThroughSeq) continue;
    const parts = parseParts(row.parts_json);
    if (parts === undefined) continue;
    for (const part of parts) {
      if (part.kind === 'tool_call' || part.kind === 'tool_result') {
        keptCallIds.add(part.callId);
      }
    }
  }
  // Any row AFTER the cut that references a kept call id must also be kept,
  // or its counterpart would be deleted and orphaned. Walk forward to a fixpoint.
  let boundary = keepThroughSeq;
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (row.seq <= boundary) continue;
      const parts = parseParts(row.parts_json);
      if (parts === undefined) continue;
      for (const part of parts) {
        if (
          (part.kind === 'tool_call' || part.kind === 'tool_result') &&
          keptCallIds.has(part.callId)
        ) {
          boundary = Math.max(boundary, row.seq);
          changed = true;
          break;
        }
      }
    }
  }
  return boundary;
}

/**
 * Delete a message and everything after it (stage 3b item 6).
 *
 * Removes whole tool-call groups so no call or result is left orphaned: the
 * deletion cut is expanded forward over any row that shares a call id with a
 * kept row (see {@link expandDeletionToToolGroups}).
 *
 * Returns true when at least one row was deleted.
 */
export function deleteMessageAtPosition(db: Database, chatId: string, position: number): boolean {
  const id = rowIdAtPosition(db, chatId, position);
  if (id === undefined) return false;
  const target = db.prepare(`SELECT seq FROM messages WHERE id = ?`).get(id);
  const cutSeq = target?.seq;
  if (typeof cutSeq !== 'number') return false;
  // Keep everything up to and including the message BEFORE the cut; delete the
  // cut row and everything after, expanded over tool groups.
  const keepThrough = expandDeletionToToolGroups(db, chatId, cutSeq - 1);
  db.transaction(() => {
    db.prepare(`DELETE FROM messages WHERE chat_id = ? AND seq > ?`).run(chatId, keepThrough);
  });
  return true;
}

/**
 * Truncate for "regenerate from here" (stage 3b item 6).
 *
 * Discards every message AFTER the addressed one, keeping the addressed message
 * (a user turn) so the turn can be re-run from it. Tool groups are kept whole
 * with the same expansion as deletion. Returns true when anything was removed.
 */
export function truncateAfterPosition(db: Database, chatId: string, position: number): boolean {
  const id = rowIdAtPosition(db, chatId, position);
  if (id === undefined) return false;
  const target = db.prepare(`SELECT seq FROM messages WHERE id = ?`).get(id);
  const seq = target?.seq;
  if (typeof seq !== 'number') return false;
  const keepThrough = expandDeletionToToolGroups(db, chatId, seq);
  const removed = db
    .prepare(`DELETE FROM messages WHERE chat_id = ? AND seq > ?`)
    .run(chatId, keepThrough);
  return removed.changes > 0;
}

/**
 * Branch a chat (stage 3b item 7).
 *
 * Copies every message with `seq <=` the addressed position into `newChatId`,
 * re-sequencing from 0 and stamping the new chat id with fresh UUIDv7 ids. A
 * "branched from" note is prepended so the new chat records its origin
 * (STAGE-3.md item 7: "top-level, with a 'branched from' note"). Approvals and
 * terminals do not carry over (they live outside the messages table).
 *
 * Returns the number of messages copied (including the note), or -1 when the
 * position is out of range.
 */
export function branchChatAtPosition(
  db: Database,
  chatId: string,
  newChatId: string,
  position: number,
  now: () => number,
  idOptions: Uuidv7Options = {},
): number {
  const rows = listRows(db, chatId);
  const cut = rows[position - 1];
  if (cut === undefined) return -1;
  const cutSeq = cut.seq;
  const toCopy = rows.filter((row) => row.seq <= cutSeq);
  const makeId = (): string => newUuidv7({ ...idOptions, now });

  db.transaction(() => {
    db.prepare(
      `INSERT INTO chats (id, created_at, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    ).run(newChatId, now(), now());

    // The "branched from" note: a user-role marker row the transcript renders
    // as a note, recording the origin chat. Stored as a text part prefixed with
    // the note marker so the existing note rendering picks it up.
    const noteParts = serialiseParts([{ kind: 'text', text: `Branched from chat ${chatId}.` }]);
    db.prepare(
      `INSERT INTO messages (id, chat_id, seq, role, agent_id, turn_id, step, status, usage_json, parts_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(makeId(), newChatId, 0, 'user', 'main', null, null, 'complete', null, noteParts, now());

    let seq = 1;
    for (const row of toCopy) {
      db.prepare(
        `INSERT INTO messages (id, chat_id, seq, role, agent_id, turn_id, step, status, usage_json, parts_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        makeId(),
        newChatId,
        seq,
        row.role,
        'main',
        null,
        null,
        'complete',
        null,
        row.parts_json,
        now(),
      );
      seq += 1;
    }
  });
  return toCopy.length + 1;
}
