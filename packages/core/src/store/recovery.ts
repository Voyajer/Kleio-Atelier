import type { Database, SqlValue } from './database.js';
import { newUuidv7, type Uuidv7Options } from './ids.js';
import { parseParts, serialiseParts, type MessagePart, type ToolResultPart } from './parts.js';

/**
 * Startup recovery (stage 3a item 3, decision 032).
 *
 * A hard kill leaves the database in a state a live turn never would: an
 * assistant tool_calls message whose calls have no results, an assistant
 * reply stored `incomplete` (the partial writer's row), and approval rows
 * stuck `pending`. Recovery repairs the conversation so the next request is
 * well-formed, and reports what it found so the UI can be honest about it.
 *
 * What recovery does:
 * - Every assistant `tool_call` part with no matching `tool_result` part
 *   anywhere in the chat gets a new `role: "tool"` row with
 *   `RESTART_NOT_RUN_TEXT` — the same invariant stage 2b fix 1 established
 *   for live stops: no orphaned call ids.
 * - `incomplete` assistant rows STAY `incomplete`: they are real content
 *   the user saw being written. The UI marks them through the state
 *   result's `incomplete` indices.
 * - `pending` approval rows become `cancelled` with the restart note: the
 *   turn waiting on them is gone, so they can never be answered.
 *
 * What recovery does NOT do: resume turns, re-run tools, replay approvals.
 * The chat comes back idle.
 *
 * The module is pure SQL over the injected `Database` (no Node types, same
 * seam as chat-history.ts), so the core tests drive it through a fake and
 * the real `node:sqlite` tests drive it against a temp file.
 */

/** The recovery text (decision 032). Exported for the tests and the UI mirror. */
export const RESTART_NOT_RUN_TEXT = 'Not run: Kleio restarted.';

/** The note recovery writes on a cancelled approval row. */
export const RESTART_CANCELLED_NOTE = 'Kleio restarted.';

/** What {@link recoverChat} found and did. */
export interface RecoveryResult {
  /** Tool call ids that were orphaned and got a restart result row. */
  orphanedCalls: string[];
  /** How many `incomplete` assistant rows the chat holds (kept as-is). */
  incompleteMessages: number;
  /** Approval request ids that were pending and got cancelled. */
  cancelledApprovals: string[];
  /**
   * The chat this result belongs to. Present on the results
   * {@link recoverAllChats} returns (it knows the ids it iterated); absent
   * on a single-chat {@link recoverChat} result, whose caller already knows
   * the chat.
   */
  chatId?: string;
}

/** Options for {@link recoverChat}. */
export interface RecoverChatOptions {
  /** Clock for the new rows' `created_at`. Injected in tests. */
  now?: () => number;
  /** Id generator for the new rows. Injected in tests. */
  newId?: Uuidv7Options;
  /** The author agent id stamped on the new rows. Defaults to 'main'. */
  agentId?: string;
}

interface OrphanCall {
  callId: string;
  name: string;
}

/** One tool_call part as the recovery sees it (from a stored assistant row). */
function toolCallPartsOf(parts: MessagePart[]): Array<{ callId: string; name: string }> {
  return parts
    .filter(
      (part): part is Extract<MessagePart, { kind: 'tool_call' }> => part.kind === 'tool_call',
    )
    .map((part) => ({ callId: part.callId, name: part.name }));
}

/** The call ids that have a `tool_result` part somewhere in the chat. */
function answeredCallIds(db: Database, chatId: string): Set<string> {
  const answered = new Set<string>();
  const rows = db
    .prepare(`SELECT parts_json FROM messages WHERE chat_id = ? AND role = 'tool' ORDER BY seq`)
    .all(chatId);
  for (const row of rows) {
    const json = row.parts_json;
    if (typeof json !== 'string') continue;
    const parts = parseParts(json);
    if (parts === undefined) continue;
    for (const part of parts) {
      if (part.kind === 'tool_result') answered.add(part.callId);
    }
  }
  return answered;
}

/** The assistant tool_calls a chat holds that have no result anywhere. */
function orphanedCalls(db: Database, chatId: string): OrphanCall[] {
  const answered = answeredCallIds(db, chatId);
  const orphans: OrphanCall[] = [];
  const seen = new Set<string>();
  const rows = db
    .prepare(
      `SELECT role, parts_json FROM messages WHERE chat_id = ? AND role = 'assistant' ORDER BY seq`,
    )
    .all(chatId);
  for (const row of rows) {
    const json = row.parts_json;
    if (typeof json !== 'string') continue;
    const parts = parseParts(json);
    if (parts === undefined) continue;
    for (const call of toolCallPartsOf(parts)) {
      if (answered.has(call.callId) || seen.has(call.callId)) continue;
      seen.add(call.callId);
      orphans.push(call);
    }
  }
  return orphans;
}

/** How many `incomplete` assistant rows the chat holds. */
function incompleteCount(db: Database, chatId: string): number {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count FROM messages WHERE chat_id = ? AND role = 'assistant' AND status = 'incomplete'`,
    )
    .get(chatId);
  const count = row?.count;
  return typeof count === 'number' ? count : 0;
}

/** The approval request ids still stored `pending` for a chat. */
function pendingApprovals(db: Database, chatId: string): string[] {
  const rows = db
    .prepare(`SELECT id FROM approvals WHERE chat_id = ? AND decision = 'pending' ORDER BY rowid`)
    .all(chatId);
  return rows.map((row) => row.id).filter((id): id is string => typeof id === 'string');
}

/**
 * Repair one chat's stored state after a restart. Idempotent: a second call
 * finds nothing to repair (the orphan rows now have results, the pending
 * approvals are cancelled). Returns what it found and did.
 */
export function recoverChat(
  db: Database,
  chatId: string,
  options: RecoverChatOptions = {},
): RecoveryResult {
  const now = options.now ?? Date.now;
  const makeId = (): string => newUuidv7(options.newId ?? {});
  const agentId = options.agentId ?? 'main';

  const orphans = orphanedCalls(db, chatId);
  const seqRow = db
    .prepare(`SELECT COALESCE(MAX(seq), -1) AS seq FROM messages WHERE chat_id = ?`)
    .get(chatId);
  let nextSeq = typeof seqRow?.seq === 'number' ? (seqRow.seq as number) + 1 : 0;

  for (const orphan of orphans) {
    const part: ToolResultPart = {
      kind: 'tool_result',
      callId: orphan.callId,
      status: 'not-run',
      output: RESTART_NOT_RUN_TEXT,
    };
    db.prepare(
      `INSERT INTO messages (id, chat_id, seq, role, agent_id, turn_id, step, status, usage_json, parts_json, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, NULL, 'complete', NULL, ?, ?)`,
    ).run(makeId(), chatId, nextSeq, 'tool', agentId, serialiseParts([part]), now());
    nextSeq += 1;
  }

  const pending = pendingApprovals(db, chatId);
  for (const requestId of pending) {
    db.prepare(
      `UPDATE approvals SET decision = 'cancelled', note = ?, decided_at = ? WHERE id = ?`,
    ).run(RESTART_CANCELLED_NOTE, now(), requestId);
  }

  const incomplete = incompleteCount(db, chatId);
  return {
    orphanedCalls: orphans.map((orphan) => orphan.callId),
    incompleteMessages: incomplete,
    cancelledApprovals: pending,
  };
}

/** The chat ids that hold any messages (the chats a restart can repair). */
function chatsWithMessages(db: Database): string[] {
  const rows = db.prepare(`SELECT DISTINCT chat_id FROM messages ORDER BY chat_id`).all();
  return rows.map((row) => row.chat_id).filter((id): id is string => typeof id === 'string');
}

/**
 * Run recovery over every chat that holds messages. Called once at service
 * creation when a database is present: a chat whose turn was killed is
 * repaired before the UI can open it, so the first `get-state` already sees
 * the repaired conversation.
 */
export function recoverAllChats(db: Database, options: RecoverChatOptions = {}): RecoveryResult[] {
  const results: RecoveryResult[] = [];
  for (const chatId of chatsWithMessages(db)) {
    const result = recoverChat(db, chatId, options);
    results.push({ chatId, ...result });
  }
  return results;
}

/**
 * Stage 4 follow-up item 4: WHY an incomplete row is incomplete, as stored
 * by migration 14's `incomplete_cause` column. `'stopped'` (the user pressed
 * Stop), `'loop'` (loop detection cut it short) or undefined — a row the
 * writer never got to stamp (the restart case) and every row written before
 * the column existed. The column is OPTIONAL in the read: a database that
 * has not migrated yet (an older core) answers the plain query, and every
 * cause stays undefined — the honest "unknown".
 */
export interface IncompleteMarker {
  index: number;
  cause?: 'stopped' | 'loop';
}

/**
 * The indices into a snapshot's history of the messages whose stored row is
 * `incomplete` (stage 3a item 3, decision 032). Read straight from the
 * messages table — the stored truth, not events — so the UI's `incomplete`
 * markers come from the same rows the model request is built from.
 */
export function incompleteIndices(db: Database, chatId: string): number[] {
  return incompleteMarkers(db, chatId).map((marker) => marker.index);
}

/**
 * The same read WITH the stored cause (stage 4 follow-up item 4). The query
 * falls back to the status-only shape when the cause column is not there
 * yet: an un-migrated database must still answer, with every cause absent.
 */
export function incompleteMarkers(db: Database, chatId: string): IncompleteMarker[] {
  let rows: Array<Record<string, SqlValue>>;
  try {
    rows = db
      .prepare(`SELECT status, incomplete_cause FROM messages WHERE chat_id = ? ORDER BY seq`)
      .all(chatId) as Array<Record<string, SqlValue>>;
  } catch {
    // The column is not there (an older database): the status-only read.
    rows = db
      .prepare(`SELECT status FROM messages WHERE chat_id = ? ORDER BY seq`)
      .all(chatId) as Array<Record<string, SqlValue>>;
  }
  const markers: IncompleteMarker[] = [];
  rows.forEach((row, index) => {
    if (row.status !== 'incomplete') return;
    const cause = row.incomplete_cause;
    if (cause === 'stopped' || cause === 'loop') markers.push({ index, cause });
    else markers.push({ index });
  });
  return markers;
}

/**
 * A visible notice for a chat that was recovered (decision 032). The text
 * says what happened in the user's terms: the reply was cut short by a
 * restart, the turn is not resumed, and the conversation is intact.
 */
export function recoveryNotice(result: RecoveryResult): string | undefined {
  if (result.orphanedCalls.length === 0 && result.incompleteMessages === 0) return undefined;
  const parts: string[] = [];
  if (result.incompleteMessages > 0) {
    parts.push(
      `Kleio restarted while a reply was being written — the partial reply is kept and marked incomplete.`,
    );
  }
  if (result.orphanedCalls.length > 0) {
    parts.push(
      `The tool call${result.orphanedCalls.length === 1 ? '' : 's'} interrupted by the restart ${result.orphanedCalls.length === 1 ? 'was' : 'were'} marked not run.`,
    );
  }
  parts.push('No turn was resumed.');
  return parts.join(' ');
}
