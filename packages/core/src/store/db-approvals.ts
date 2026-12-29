import type { QueuedApproval } from '@kleio/protocol';

import type { Database } from './database.js';
import { newUuidv7, type Uuidv7Options } from './ids.js';
import type { ApprovalSegment } from '../tools/tools.js';

/**
 * The away queue (stage 3e item 5). When the user is away, a tool call that
 * would ask for approval does not wait: the registry returns
 * "Not run: needs approval and the user is away; queued." immediately and
 * stores the request HERE — in the approvals table with status `queued`
 * (migration v7). The queue survives a restart: the row is the record.
 *
 * When the user returns, the UI lists the queue ("N waiting while you were
 * away"), can dismiss an entry (`dismissQueuedApproval`, the row goes) or
 * create an Always rule from it (`ruleSuggestion` / `segments` ride the row
 * so the dialog is rebuilt from the stored data). There is deliberately NO
 * approve path: the request is dead (the turn is gone) and approving resumes
 * nothing — the user tells the agent to try again, which makes a fresh
 * request.
 *
 * The `status` column separates queue rows (`queued`, the default 'queued'
 * for these inserts) from the audit rows the approval registry writes
 * (`pending` / `approve` / `deny` / `defer` / `dismiss` / `cancelled`). The
 * audit rows keep their old meaning; `decision` is a placeholder on a queued
 * row until the user dismisses it (then `dismissed`).
 */

/** Options for {@link createDbApprovalQueue}. */
export interface DbApprovalQueueOptions {
  /** Clock for `created_at` / `queued_at` stamps. Injected in tests. */
  now?: () => number;
  /** Id generator (UUIDv7) for the request ids. Injected in tests. */
  newId?: Uuidv7Options;
}

/** One queued approval as the store reads it (the wire shape). */
export type QueuedApprovalRow = QueuedApproval;

/** One queued approval's segments, as the tool's seam composed them. */
export type QueuedSegment = ApprovalSegment;

/**
 * The queue over the `approvals` table. `queueApproval` returns the new
 * request id; `listQueued` returns the chat's queue oldest first;
 * `dismissQueued` drops one entry (unknown id: false, nothing changes).
 */
export interface DbApprovalQueue {
  /** Store a queued request. Returns the request id. */
  queueApproval(input: {
    chatId: string;
    tool: string;
    summary: string;
    exactAction: string;
    justification?: string;
    callId?: string;
    ruleSuggestion?: { tool: string; words: string[] };
    segments?: QueuedSegment[];
  }): string;
  /** The chat's queue, oldest first. */
  listQueued(chatId: string): QueuedApprovalRow[];
  /** Drop one queued entry. True when a row went; false when nothing matched. */
  dismissQueued(requestId: string): boolean;
}

/** The `approvals` row shape as this module reads it. */
interface ApprovalRow {
  id: string;
  chat_id: string;
  tool: string;
  summary: string;
  exact_action: string;
  justification: string | null;
  decision: string;
  note: string | null;
  decided_by: string;
  created_at: number;
  decided_at: number;
  status: string;
  queued_at: number | null;
  call_id: string | null;
  rule_suggestion_json: string | null;
  segments_json: string | null;
}

function rowToQueued(row: ApprovalRow): QueuedApprovalRow {
  const ruleSuggestion =
    row.rule_suggestion_json === null
      ? undefined
      : (JSON.parse(row.rule_suggestion_json) as { tool: string; words: string[] });
  const segments =
    row.segments_json === null ? undefined : (JSON.parse(row.segments_json) as QueuedSegment[]);
  return {
    requestId: row.id,
    tool: row.tool,
    summary: row.summary,
    exactAction: row.exact_action,
    ...(row.justification !== null ? { justification: row.justification } : {}),
    ...(row.call_id !== null ? { callId: row.call_id } : {}),
    queuedAt: row.queued_at ?? row.created_at,
    ...(ruleSuggestion !== undefined ? { ruleSuggestion } : {}),
    ...(segments !== undefined ? { segments } : {}),
  };
}

/** The one place the queue's columns live (the v7 migration adds them). */
const QUEUE_COLUMNS =
  'id, chat_id, tool, summary, exact_action, justification, decision, note, decided_by, created_at, decided_at, status, queued_at, call_id, rule_suggestion_json, segments_json';

export function createDbApprovalQueue(
  db: Database,
  options: DbApprovalQueueOptions = {},
): DbApprovalQueue {
  const now = options.now ?? Date.now;
  const makeId = (): string => newUuidv7(options.newId ?? {});

  return {
    queueApproval(input) {
      const requestId = makeId();
      const stamp = now();
      db.prepare(
        `INSERT INTO approvals (id, chat_id, tool, summary, exact_action, justification, decision, note, decided_by, created_at, decided_at, status, queued_at, call_id, rule_suggestion_json, segments_json)
         VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL, 'user', ?, ?, 'queued', ?, ?, ?, ?)`,
      ).run(
        requestId,
        input.chatId,
        input.tool,
        input.summary,
        input.exactAction,
        input.justification ?? null,
        stamp,
        stamp,
        stamp,
        input.callId ?? null,
        input.ruleSuggestion === undefined ? null : JSON.stringify(input.ruleSuggestion),
        input.segments === undefined ? null : JSON.stringify(input.segments),
      );
      return requestId;
    },

    listQueued(chatId) {
      const rows = db
        .prepare(
          `SELECT ${QUEUE_COLUMNS} FROM approvals WHERE chat_id = ? AND status = 'queued' ORDER BY created_at ASC, id ASC`,
        )
        .all(chatId) as unknown as ApprovalRow[];
      return rows.map(rowToQueued);
    },

    dismissQueued(requestId) {
      const result = db
        .prepare(`DELETE FROM approvals WHERE id = ? AND status = 'queued'`)
        .run(requestId);
      return result.changes > 0;
    },
  };
}
