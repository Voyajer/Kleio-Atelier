/**
 * Stage 3b items 6 and 7: edit, delete, regenerate-truncate and branch
 * operations over the `messages` table.
 *
 * Decision 043 (fix pass item 1): messages are addressed by their STORED ROW
 * ID (`messages.id`, the UUIDv7 the core mints on insert), NOT by a position.
 * This REVERSES decision 039, which addressed them by `ROW_NUMBER()` over
 * `ORDER BY seq`. Three position-counting schemes disagreed over which rows to
 * count (the UI's transcript count, this module's unfiltered row list, and the
 * swipe helper's snapshot-visible list), so an operation could resolve to the
 * WRONG row — and `delete-message`, which removes the target and everything
 * after it, would destroy more than the user asked for. Resolving by id makes
 * the row-population filter irrelevant to correctness: there is nothing left
 * to disagree about.
 *
 * The GROUP semantics decided in 039 still hold (only the addressing changed):
 * edit/delete/regenerate act on whole tool-call groups so no call or result is
 * orphaned, branch copies rows up to and including the addressed one, and
 * delete removes the addressed message and everything after it.
 *
 * UNKNOWN ID IS AN ERROR AND CHANGES NOTHING: every function here returns
 * false (or -1 for branch) when the id does not resolve to a row IN THIS CHAT.
 * Nothing is written, no transaction is opened, and the caller reports a
 * readable bad-request. A partial application would be a bug.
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

/**
 * Read every row of a chat in transcript order.
 *
 * Used for the GROUP walk (a tool call's counterpart can sit anywhere in the
 * chat, so the walk needs the whole list) and for branch. It is NOT an
 * addressing mechanism: the target is always resolved by id, so which rows
 * this returns can never change what an operation acts on.
 */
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
 * Decision 043: does this id resolve to a row OF THIS CHAT?
 *
 * The one addressing primitive. Scoped to `chatId` on purpose: an id that
 * belongs to a row in a DIFFERENT chat is unknown here, never a target. The
 * row's `seq` comes back with it because every operation below needs it for
 * the group walk.
 */
function resolveRow(db: Database, chatId: string, messageId: string): MessageRow | undefined {
  const row = db
    .prepare(`SELECT id, seq, role, parts_json FROM messages WHERE id = ? AND chat_id = ?`)
    .get(messageId, chatId);
  if (row === undefined) return undefined;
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
    return undefined;
  }
  return { id, seq, role, parts_json: partsJson };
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
 * This helper computes, for a given cut seq, the LOWEST seq that must be kept
 * so no group is split: it walks forward from the cut and pulls in any row that
 * shares a call id with a row being deleted. Unchanged from 039 — only the way
 * the cut is FOUND changed (by id, not by position).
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
 * Edit a user message in place (stage 3b item 6).
 *
 * Replaces the addressed row's parts with a single text part carrying `content`
 * and DELETES every row after it — the spec: "The core replaces the message
 * content and any subsequent messages are discarded." Editing is only valid on
 * a USER message (an assistant reply is regenerated, not edited); the caller
 * enforces the role, this just performs the write.
 *
 * Decision 043: addressed by the stored row ID. Returns false when the id
 * resolves to no row in this chat — and in that case NOTHING is written, not
 * even the transaction is opened.
 */
export function editMessageById(
  db: Database,
  chatId: string,
  messageId: string,
  content: string,
): boolean {
  const target = resolveRow(db, chatId, messageId);
  if (target === undefined) return false;
  const parts: MessagePart[] = [{ kind: 'text', text: content }];
  db.transaction(() => {
    db.prepare(`UPDATE messages SET parts_json = ? WHERE id = ?`).run(
      serialiseParts(parts),
      target.id,
    );
    // Discard everything after the edited message.
    db.prepare(`DELETE FROM messages WHERE chat_id = ? AND seq > ?`).run(chatId, target.seq);
  });
  return true;
}

/**
 * Delete a message and everything after it (stage 3b item 6).
 *
 * Removes whole tool-call groups so no call or result is left orphaned: the
 * deletion cut is expanded forward over any row that shares a call id with a
 * kept row (see {@link expandDeletionToToolGroups}).
 *
 * Decision 043: addressed by the stored row ID. Returns false when the id
 * resolves to no row in this chat, and nothing is deleted in that case — this
 * is the "delete destroyed more than asked" bug this decision exists to remove.
 */
export function deleteMessageById(db: Database, chatId: string, messageId: string): boolean {
  const target = resolveRow(db, chatId, messageId);
  if (target === undefined) return false;
  // Keep everything up to and including the message BEFORE the cut; delete the
  // cut row and everything after, expanded over tool groups.
  const keepThrough = expandDeletionToToolGroups(db, chatId, target.seq - 1);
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
 * with the same expansion as deletion.
 *
 * Decision 043: addressed by the stored row ID. Returns true only when
 * something was actually removed; false when the id resolves to no row in this
 * chat (nothing changed) or there was nothing after it to remove.
 */
export function truncateAfterMessageId(db: Database, chatId: string, messageId: string): boolean {
  const target = resolveRow(db, chatId, messageId);
  if (target === undefined) return false;
  const keepThrough = expandDeletionToToolGroups(db, chatId, target.seq);
  const removed = db
    .prepare(`DELETE FROM messages WHERE chat_id = ? AND seq > ?`)
    .run(chatId, keepThrough);
  return removed.changes > 0;
}

/**
 * Branch a chat (stage 3b item 7).
 *
 * Copies every message with `seq <=` the addressed row into `newChatId`,
 * re-sequencing from 0 and stamping the new chat id with fresh UUIDv7 ids. A
 * "branched from" note is prepended so the new chat records its origin
 * (STAGE-3.md item 7: "top-level, with a 'branched from' note"). Approvals and
 * terminals do not carry over (they live outside the messages table).
 *
 * Decision 043: addressed by the stored row ID. Returns the number of messages
 * copied (including the note), or -1 when the id resolves to no row in this
 * chat — in which case the new chat row is NOT created and nothing is copied.
 */
export function branchChatFromMessageId(
  db: Database,
  chatId: string,
  newChatId: string,
  messageId: string,
  now: () => number,
  idOptions: Uuidv7Options = {},
): number {
  const target = resolveRow(db, chatId, messageId);
  if (target === undefined) return -1;
  const rows = listRows(db, chatId);
  const toCopy = rows.filter((row) => row.seq <= target.seq);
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
