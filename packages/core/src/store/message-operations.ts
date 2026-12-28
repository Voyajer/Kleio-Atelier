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
  /**
   * Stage 3B fix pass item 4: the swipe-candidate columns and the markdown
   * toggle, so `branchChatFromMessageId` can copy only the visible rows and
   * preserve the toggle. Optional because `resolveRow` (which needs only the
   * addressing columns) does not read them; `listRows` always sets them.
   */
  is_active?: number | null;
  /** Decision 044: a swipe candidate's group id (`parent_id`), when it has one. */
  parent_id?: string | null;
  markdown_toggle?: number | null;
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
    .prepare(
      `SELECT id, seq, role, parts_json, is_active, parent_id, markdown_toggle FROM messages WHERE chat_id = ? ORDER BY seq`,
    )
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
    const isActive = typeof row['is_active'] === 'number' ? Number(row['is_active']) : null;
    const markdownToggle =
      typeof row['markdown_toggle'] === 'number' ? Number(row['markdown_toggle']) : null;
    const parentId = typeof row['parent_id'] === 'string' ? row['parent_id'] : null;
    result.push({
      id,
      seq,
      role,
      parts_json: partsJson,
      is_active: isActive,
      parent_id: parentId,
      markdown_toggle: markdownToggle,
    });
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
 * The call ids referenced by one row's parts (`tool_call` / `tool_result`
 * only — the group identity of a tool step). Undefined parts yield nothing.
 */
function rowToolCallIds(row: MessageRow): string[] {
  const parts = parseParts(row.parts_json);
  if (parts === undefined) return [];
  const ids: string[] = [];
  for (const part of parts) {
    if (part.kind === 'tool_call' || part.kind === 'tool_result') {
      ids.push(part.callId);
    }
  }
  return ids;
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
    for (const callId of rowToolCallIds(row)) keptCallIds.add(callId);
  }
  // Any row AFTER the cut that references a kept call id must also be kept,
  // or its counterpart would be deleted and orphaned. Walk forward to a fixpoint.
  let boundary = keepThroughSeq;
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (row.seq <= boundary) continue;
      if (rowToolCallIds(row).some((callId) => keptCallIds.has(callId))) {
        boundary = Math.max(boundary, row.seq);
        changed = true;
      }
    }
  }
  return boundary;
}

/**
 * The call ids a set of rows references (decision 044): every `tool_call`,
 * `tool_result` and `approval_note`-linked call id on the rows' parts. An
 * `approval_note` part carries `callId` when it belongs to a call, so a note
 * inside a deleted step is found through its own callId.
 */
function callIdsOfRows(rows: readonly MessageRow[]): Set<string> {
  const ids = new Set<string>();
  for (const row of rows) {
    const parts = parseParts(row.parts_json);
    if (parts === undefined) continue;
    for (const part of parts) {
      if (part.kind === 'tool_call' || part.kind === 'tool_result') {
        ids.add(part.callId);
      }
      if (part.kind === 'approval_note' && part.callId !== undefined) {
        ids.add(part.callId);
      }
    }
  }
  return ids;
}

/**
 * The attachment file names a set of rows references (stage 3c): every
 * `attachment_ref` and `tool_image_ref` part on the rows' parts. Both part
 * kinds name a stored file under the chat's attachments folder, so both are
 * candidates for removal when the row that referenced them goes away.
 */
function attachmentNamesOfRows(rows: readonly MessageRow[]): Set<string> {
  const names = new Set<string>();
  for (const row of rows) {
    const parts = parseParts(row.parts_json);
    if (parts === undefined) continue;
    for (const part of parts) {
      if (part.kind === 'attachment_ref' || part.kind === 'tool_image_ref') {
        names.add(part.name);
      }
    }
  }
  return names;
}

/**
 * The result of a single-message deletion (decision 044): which rows went and
 * whether any of them ran tools. `removedToolCalls` is what the confirmation
 * uses to say honestly that deleting does NOT undo anything on the computer.
 *
 * Stage 3c (decision 044's consequence, item 8's requirement):
 * `removedAttachmentNames` are the attachment files the deletion ORPHANED —
 * referenced by a removed row and by NO remaining row of the chat. The caller
 * removes those files (through the injected fs seam, decision 008) so an
 * image can never ride the context window again through a file nothing in the
 * history points at. A file another surviving message still references is
 * NOT listed and is NOT removed.
 */
export interface DeleteOneResult {
  /** The ids of the rows removed (the addressed row plus its step/group). */
  removedIds: string[];
  /** True when any removed row carried a tool call — the warning trigger. */
  removedToolCalls: boolean;
  /**
   * Attachment file names no surviving row references any more (sorted).
   * Empty when nothing was orphaned, or when a survivor still references the
   * file — the file stays for the survivor.
   */
  removedAttachmentNames: string[];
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
 * Delete ONE message (decision 044; Part A item A1 of the stage-3 follow-up).
 *
 * Removes the addressed row and NOTHING ELSE — every message before and after
 * it stays — with two expansions that keep the transcript consistent:
 *
 * 1. TOOL STEP: if the addressed row is part of a tool step (carries a
 *    `tool_call` / `tool_result` part, or an `approval_note` linked to a call
 *    in the chat), the WHOLE step goes: every row whose parts reference any
 *    call id present on the removed rows. A call or result is never orphaned,
 *    and no unrelated row is touched (decision 044).
 * 2. SWIPE GROUP: if the addressed row is a swipe candidate (`parent_id`
 *    set, decision 042), ALL candidates of that group go — deleting a swiped
 *    reply deletes the reply with all of its candidates.
 *
 * Deleting does NOT undo anything on the computer; when the removed rows ran
 * tools, the result says so (`removedToolCalls`) so the confirmation can warn.
 *
 * Decision 043 is unchanged: addressed by the stored row ID; an id that
 * resolves to no row IN THIS CHAT is an error — nothing is written and the
 * transaction is not opened.
 *
 * Returns undefined when the id resolves to no row in this chat; otherwise the
 * deleted rows and whether any of them ran tools.
 */
/**
 * The ids to remove for one addressed row (decision 044): the target's own
 * id, the call ids it links to, and (for a swipe candidate) every sibling of
 * its group. Extracted from `deleteMessageById` for cognitive complexity.
 */
function removalIdsForRow(rows: readonly MessageRow[], target: MessageRow): Set<string> {
  const removeIds = new Set<string>([target.id]);
  for (const callId of callIdsOfRows([target])) removeIds.add(`call:${callId}`);
  // A swipe candidate's group: every row sharing its parent_id goes too.
  if (target.parent_id !== undefined && target.parent_id !== null) {
    for (const row of rows) {
      if (row.parent_id === target.parent_id) removeIds.add(row.id);
    }
  }
  return removeIds;
}

/**
 * The fixpoint expansion of a removal set: any row referencing a removed call
 * id joins the removal, so a call, its results and its linked notes go
 * together. Mutates `removeIds`; returns when no row joins any more.
 */
function expandRemovalToToolGroups(rows: readonly MessageRow[], removeIds: Set<string>): void {
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (removeIds.has(row.id)) continue;
      if (rowToolCallIds(row).some((callId) => removeIds.has(`call:${callId}`))) {
        removeIds.add(row.id);
        changed = true;
      }
    }
  }
}

export function deleteMessageById(
  db: Database,
  chatId: string,
  messageId: string,
): DeleteOneResult | undefined {
  const target = resolveRow(db, chatId, messageId);
  if (target === undefined) return undefined;
  const rows = listRows(db, chatId);
  const targetRow = rows.find((row) => row.id === target.id);
  if (targetRow === undefined) return undefined;
  const removeIds = removalIdsForRow(rows, targetRow);
  expandRemovalToToolGroups(rows, removeIds);
  const removedRows = rows.filter((row) => removeIds.has(row.id));
  const keptRows = rows.filter((row) => !removeIds.has(row.id));
  const removedToolCalls = removedRows.some((row) => {
    const parts = parseParts(row.parts_json);
    return parts?.some((part) => part.kind === 'tool_call') === true;
  });
  // Stage 3c: the attachment files this deletion ORPHANS — referenced by a
  // removed row and by no surviving row. A file another kept message still
  // references stays (it must: the survivor's wire rebuild reads it).
  const removedAttachmentNames = new Set<string>(attachmentNamesOfRows(removedRows));
  const keptAttachmentNames = attachmentNamesOfRows(keptRows);
  for (const name of keptAttachmentNames) removedAttachmentNames.delete(name);
  const removedIds = removedRows.map((row) => row.id);
  db.transaction(() => {
    for (const id of removedIds) {
      db.prepare(`DELETE FROM messages WHERE id = ? AND chat_id = ?`).run(id, chatId);
    }
  });
  return {
    removedIds,
    removedToolCalls,
    removedAttachmentNames: [...removedAttachmentNames].sort(),
  };
}

/**
 * Delete the addressed message AND everything after it (decision 044's
 * `delete-from-here`; the behaviour `delete-message` had before it).
 *
 * Removes whole tool-call groups so no call or result is left orphaned: the
 * deletion cut is expanded forward over any row that shares a call id with a
 * kept row (see {@link expandDeletionToToolGroups}).
 *
 * Decision 043: addressed by the stored row ID. Returns false when the id
 * resolves to no row in this chat, and nothing is deleted in that case.
 */
export function deleteFromHereById(db: Database, chatId: string, messageId: string): boolean {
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
 * Copies every VISIBLE message with `seq <=` the addressed row into
 * `newChatId`, re-sequencing from 0 and stamping the new chat id with fresh
 * UUIDv7 ids. A "branched from" note is prepended so the new chat records its
 * origin (STAGE-3.md item 7: "top-level, with a 'branched from' note").
 * Approvals and terminals do not carry over (they live outside the messages
 * table).
 *
 * Stage 3B fix pass item 4 — "branch copies only what is visible":
 *
 * 1. INACTIVE swipe candidates are NOT copied. An `is_active = 0` row is not
 *    what the transcript renders (decision 042: only the active candidate is
 *    visible), so it must not appear in the new chat. The ACTIVE candidate of
 *    a swipe group IS copied, but it becomes a NORMAL row in the new chat:
 *    `parent_id = NULL` and `is_active = NULL`. It has no siblings in the new
 *    chat (the inactive candidates were not copied), so carrying the group's
 *    `parent_id` would point at a group that does not exist there, and
 *    `is_active = 1` would mark it as "the active candidate of a group" when
 *    there is no group. NULL/NULL is the honest shape for a row with no
 *    siblings.
 *
 * 2. The `markdown_toggle` column IS preserved on the copied row. The toggle
 *    is a user preference about how a message is rendered (decision 039 as
 *    amended / fix pass item 3 of the 3B pass); branching copies the message,
 *    so it copies the preference with it.
 *
 * Fix pass item 4 — the branch must be able to READ its images:
 *
 * 3. The attachment FILES referenced by the copied rows (user `attachment_ref`
 *    and tool `tool_image_ref` parts) are copied into the new chat's folder
 *    through the injected `copyAttachmentFile` callback (decision 008: the
 *    core never touches Node fs — the desktop host implements the copy with
 *    the real fs). A file that cannot be read is skipped, never fatal: the
 *    branch still succeeds and the wire builder drops the unreadable image
 *    fail-closed (the text still rides). `copyAttachmentFile` returns
 *    `true` when the copy happened, `false` when the source file is missing —
 *    either way the branch continues.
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
  copyAttachmentFile?: (fromChatId: string, toChatId: string, fileName: string) => boolean,
): number {
  const target = resolveRow(db, chatId, messageId);
  if (target === undefined) return -1;
  const rows = listRows(db, chatId);
  // Copy only the VISIBLE rows: skip inactive swipe candidates (item 4).
  const toCopy = rows.filter((row) => row.seq <= target.seq && row.is_active !== 0);
  const makeId = (): string => newUuidv7({ ...idOptions, now });
  // Fix pass item 4: the attachment FILES the copied rows reference must be
  // readable from the NEW chat's folder, so they are copied through the
  // injected callback BEFORE the rows are written. A missing file is skipped
  // (the callback returns false), never fatal — the branch succeeds and the
  // wire builder drops the unreadable image fail-closed.
  const attachmentNames = attachmentNamesOfRows(toCopy);
  if (copyAttachmentFile !== undefined) {
    for (const fileName of attachmentNames) {
      try {
        copyAttachmentFile(chatId, newChatId, fileName);
      } catch {
        // A copy that throws is the same as a missing file: skip it.
      }
    }
  }

  db.transaction(() => {
    // Fix pass item 5d: the branch chat is titled after its origin —
    // "<origin title> (branch)" — so the chats list shows where it came from.
    // An origin with no title yet gets the bare "(branch)"; a title the user
    // typed keeps it verbatim inside the suffix.
    const origin = db.prepare(`SELECT title FROM chats WHERE id = ?`).get(chatId);
    const originTitle = typeof origin?.['title'] === 'string' ? origin['title'] : '';
    const branchTitle = originTitle.length > 0 ? `${originTitle} (branch)` : '(branch)';
    db.prepare(
      `INSERT INTO chats (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(id) DO NOTHING`,
    ).run(newChatId, branchTitle, now(), now());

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
      // Item 4: preserve the markdown toggle on the copied row. The active
      // candidate of a swipe group becomes a normal row (parent_id NULL,
      // is_active NULL — it has no siblings in the new chat).
      db.prepare(
        `INSERT INTO messages (id, chat_id, seq, role, agent_id, turn_id, step, status, usage_json, parts_json, parent_id, is_active, markdown_toggle, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
        null, // parent_id: the copied row has no group in the new chat
        null, // is_active: the copied row is not a candidate of a group
        row.markdown_toggle ?? null,
        now(),
      );
      seq += 1;
    }
  });
  return toCopy.length + 1;
}
