import { describe, expect, it } from 'vitest';

import {
  incompleteIndices,
  incompleteMarkers,
  recoverAllChats,
  recoverChat,
  recoveryNotice,
  RESTART_NOT_RUN_TEXT,
} from './recovery.js';
import type { Database, SqlRow, SqlStatement, SqlValue } from './database.js';
import { parseParts, serialiseParts, type MessagePart } from './parts.js';

/**
 * Stage 3a item 3 (decision 032): startup recovery. These tests drive the
 * pure SQL layer through a fake that keeps real message and approval rows
 * in memory, so the orphan detection, the restart result rows and the
 * approval cancellation are proven against stored data — not events. The
 * real `node:sqlite` end-to-end proof (a killed turn, a restarted service)
 * lives in apps/desktop/src/core-host/db-history.test.ts.
 */

interface Row extends SqlRow {
  id: string;
  chat_id: string;
  seq: number;
  role: string;
  turn_id: SqlValue;
  step: SqlValue;
  status: SqlValue;
  /** Migration 14's column (stage 4 item 4): the incomplete cause. */
  incomplete_cause: SqlValue;
  parts_json: string;
}

interface ApprovalRow extends SqlRow {
  id: string;
  chat_id: string;
  decision: string;
  note: SqlValue;
}

/** A fake Database with real rows: enough SQL for the recovery module. */
class RecoveryDatabase implements Database {
  readonly messages: Row[] = [];
  readonly approvals: ApprovalRow[] = [];
  private nextMessageId = 0;

  private chatIds(): string[] {
    return [...new Set(this.messages.map((row) => row.chat_id))];
  }

  prepare(sql: string): SqlStatement {
    const normalised = sql.trim().replace(/\s+/g, ' ');
    if (
      normalised.startsWith(
        "SELECT parts_json FROM messages WHERE chat_id = ? AND role = 'tool' ORDER BY seq",
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) =>
          this.messages
            .filter((row) => row.chat_id === params[0] && row.role === 'tool')
            .map((row) => ({ parts_json: row.parts_json })),
      };
    }
    if (
      normalised.startsWith(
        "SELECT role, parts_json FROM messages WHERE chat_id = ? AND role = 'assistant' ORDER BY seq",
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) =>
          this.messages
            .filter((row) => row.chat_id === params[0] && row.role === 'assistant')
            .map((row) => ({ role: row.role, parts_json: row.parts_json })),
      };
    }
    if (
      normalised.startsWith(
        "SELECT id FROM approvals WHERE chat_id = ? AND decision = 'pending' ORDER BY rowid",
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) =>
          this.approvals
            .filter((row) => row.chat_id === params[0] && row.decision === 'pending')
            .map((row) => ({ id: row.id })),
      };
    }
    if (
      normalised.startsWith(
        "UPDATE approvals SET decision = 'cancelled', note = ?, decided_at = ? WHERE id = ?",
      )
    ) {
      return {
        run: (...params: SqlValue[]) => {
          const [note, decidedAt, id] = params;
          const row = this.approvals.find((candidate) => candidate.id === id);
          if (row !== undefined) {
            row.decision = 'cancelled';
            row.note = note ?? null;
            row.decided_at = decidedAt ?? null;
          }
          return { changes: row === undefined ? 0 : 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (normalised.startsWith('SELECT COUNT(*) AS count FROM messages')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => ({
          count: this.messages.filter(
            (row) =>
              row.chat_id === params[0] && row.role === 'assistant' && row.status === 'incomplete',
          ).length,
        }),
        all: () => [],
      };
    }
    if (
      normalised.startsWith(
        'SELECT status, incomplete_cause FROM messages WHERE chat_id = ? ORDER BY seq',
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) =>
          this.messages
            .filter((row) => row.chat_id === params[0])
            .sort((a, b) => a.seq - b.seq)
            .map((row) => ({ status: row.status, incomplete_cause: row.incomplete_cause })),
      };
    }
    if (normalised.startsWith('SELECT status FROM messages WHERE chat_id = ?')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) =>
          this.messages
            .filter((row) => row.chat_id === params[0])
            .sort((a, b) => a.seq - b.seq)
            .map((row) => ({ status: row.status })),
      };
    }
    if (normalised.startsWith('SELECT DISTINCT chat_id FROM messages')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: () => this.chatIds().map((chatId) => ({ chat_id: chatId })),
      };
    }
    if (normalised.startsWith('SELECT COALESCE(MAX(seq)')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => ({
          seq: Math.max(
            -1,
            ...this.messages.filter((row) => row.chat_id === params[0]).map((row) => row.seq),
          ),
        }),
        all: () => [],
      };
    }
    if (normalised.startsWith('INSERT INTO messages')) {
      return {
        run: (...params: SqlValue[]) => {
          // The recovery INSERT inlines turn_id/step/status as literals
          // (NULL, NULL, 'complete'), so the parameters are:
          // id, chat_id, seq, role, agent_id, parts_json, created_at.
          this.nextMessageId += 1;
          this.messages.push({
            id: `msg-${this.nextMessageId}`,
            chat_id: String(params[1]),
            seq: typeof params[2] === 'number' ? params[2] : 0,
            role: String(params[3]),
            turn_id: null,
            step: null,
            status: 'complete',
            incomplete_cause: null,
            parts_json: String(params[5]),
          });
          return { changes: 1, lastInsertRowid: this.nextMessageId };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    throw new Error(`unexpected statement: ${normalised}`);
  }

  exec(): void {
    // The recovery module issues no DDL.
  }

  transaction<T>(body: () => T): T {
    return body();
  }

  close(): void {
    // Nothing to close.
  }

  /** Seed one message row the way the DB history would write it. */
  seedMessage(
    chatId: string,
    role: string,
    parts: MessagePart[],
    options: { status?: string; turnId?: string; step?: number; incompleteCause?: string } = {},
  ): void {
    this.nextMessageId += 1;
    this.messages.push({
      id: `msg-${this.nextMessageId}`,
      chat_id: chatId,
      seq: this.messages.filter((row) => row.chat_id === chatId).length,
      role,
      turn_id: options.turnId ?? null,
      step: options.step ?? null,
      status: options.status ?? 'complete',
      incomplete_cause: options.incompleteCause ?? null,
      parts_json: serialiseParts(parts),
    });
  }

  seedApproval(chatId: string, id: string, decision: string): void {
    this.approvals.push({ id, chat_id: chatId, decision, note: null });
  }
}

describe('recoverChat (stage 3a item 3, decision 032)', () => {
  it('an orphaned tool call gets the restart result row', () => {
    const db = new RecoveryDatabase();
    db.seedMessage('chat-1', 'user', [{ kind: 'text', text: 'run echo' }]);
    db.seedMessage('chat-1', 'assistant', [
      { kind: 'text', text: '' },
      { kind: 'tool_call', callId: 'call-0-0', name: 'echo', arguments: '{}' },
    ]);

    const result = recoverChat(db, 'chat-1', { now: () => 1000 });

    expect(result.orphanedCalls).toEqual(['call-0-0']);
    expect(result.incompleteMessages).toBe(0);
    const toolRows = db.messages.filter((row) => row.role === 'tool');
    expect(toolRows).toHaveLength(1);
    const parts = parseParts(String(toolRows[0]?.parts_json));
    expect(parts).toEqual([
      {
        kind: 'tool_result',
        callId: 'call-0-0',
        status: 'not-run',
        output: RESTART_NOT_RUN_TEXT,
      },
    ]);
    // The row carries the honest metadata: complete, no turn, no step.
    expect(toolRows[0]?.status).toBe('complete');
    expect(toolRows[0]?.turn_id).toBeNull();
    expect(toolRows[0]?.step).toBeNull();
  });

  it('a tool call that HAS a result is left alone', () => {
    const db = new RecoveryDatabase();
    db.seedMessage('chat-1', 'assistant', [
      { kind: 'tool_call', callId: 'call-0-0', name: 'echo', arguments: '{}' },
    ]);
    db.seedMessage('chat-1', 'tool', [
      { kind: 'tool_result', callId: 'call-0-0', status: 'ok', output: 'done' },
    ]);

    const result = recoverChat(db, 'chat-1');
    expect(result.orphanedCalls).toEqual([]);
    expect(db.messages.filter((row) => row.role === 'tool')).toHaveLength(1);
  });

  it('an incomplete assistant row stays incomplete and is counted', () => {
    const db = new RecoveryDatabase();
    db.seedMessage('chat-1', 'assistant', [{ kind: 'text', text: 'partial reply' }], {
      status: 'incomplete',
    });

    const result = recoverChat(db, 'chat-1');
    expect(result.incompleteMessages).toBe(1);
    expect(result.orphanedCalls).toEqual([]);
    const row = db.messages.find((candidate) => candidate.role === 'assistant');
    expect(row?.status).toBe('incomplete');
  });

  it('pending approvals are cancelled with the restart note', () => {
    const db = new RecoveryDatabase();
    db.seedApproval('chat-1', 'approval-1', 'pending');
    db.seedApproval('chat-1', 'approval-2', 'approve');

    const result = recoverChat(db, 'chat-1', { now: () => 2000 });

    expect(result.cancelledApprovals).toEqual(['approval-1']);
    const cancelled = db.approvals.find((row) => row.id === 'approval-1');
    expect(cancelled?.decision).toBe('cancelled');
    expect(cancelled?.note).toBe('Kleio restarted.');
    // A resolved approval is untouched.
    expect(db.approvals.find((row) => row.id === 'approval-2')?.decision).toBe('approve');
  });

  it('recovery is idempotent: a second run finds nothing to repair', () => {
    const db = new RecoveryDatabase();
    db.seedMessage('chat-1', 'assistant', [
      { kind: 'tool_call', callId: 'call-0-0', name: 'echo', arguments: '{}' },
    ]);
    db.seedApproval('chat-1', 'approval-1', 'pending');

    const first = recoverChat(db, 'chat-1');
    expect(first.orphanedCalls).toEqual(['call-0-0']);
    expect(first.cancelledApprovals).toEqual(['approval-1']);

    const second = recoverChat(db, 'chat-1');
    expect(second.orphanedCalls).toEqual([]);
    expect(second.cancelledApprovals).toEqual([]);
    // Still exactly one tool row: the second run added nothing.
    expect(db.messages.filter((row) => row.role === 'tool')).toHaveLength(1);
  });

  it('a chat with nothing to repair changes nothing', () => {
    const db = new RecoveryDatabase();
    db.seedMessage('chat-1', 'user', [{ kind: 'text', text: 'hi' }]);
    db.seedMessage('chat-1', 'assistant', [{ kind: 'text', text: 'hello' }]);

    const result = recoverChat(db, 'chat-1');
    expect(result).toEqual({ orphanedCalls: [], incompleteMessages: 0, cancelledApprovals: [] });
    expect(db.messages).toHaveLength(2);
  });
});

describe('recoverAllChats (stage 3a item 3, decision 032)', () => {
  it('repairs every chat that holds messages and reports the chat id', () => {
    const db = new RecoveryDatabase();
    db.seedMessage('chat-1', 'assistant', [
      { kind: 'tool_call', callId: 'call-0-0', name: 'echo', arguments: '{}' },
    ]);
    db.seedMessage('chat-2', 'user', [{ kind: 'text', text: 'hi' }]);

    const results = recoverAllChats(db);
    expect(results).toHaveLength(2);
    expect(results.map((result) => result.chatId).sort()).toEqual(['chat-1', 'chat-2']);
    const chat1 = results.find((result) => result.chatId === 'chat-1');
    expect(chat1?.orphanedCalls).toEqual(['call-0-0']);
    const chat2 = results.find((result) => result.chatId === 'chat-2');
    expect(chat2?.orphanedCalls).toEqual([]);
  });
});

describe('incompleteMarkers and recoveryNotice (stage 3a item 3, decision 032)', () => {
  it('the markers carry the stored cause: stopped, loop, or none (item 4)', () => {
    const db = new RecoveryDatabase();
    db.seedMessage('chat-1', 'user', [{ kind: 'text', text: 'hi' }]);
    db.seedMessage('chat-1', 'assistant', [{ kind: 'text', text: 'a' }], {
      status: 'incomplete',
      incompleteCause: 'stopped',
    });
    db.seedMessage('chat-1', 'assistant', [{ kind: 'text', text: 'b' }], {
      status: 'incomplete',
      incompleteCause: 'loop',
    });
    db.seedMessage('chat-1', 'assistant', [{ kind: 'text', text: 'c' }], {
      status: 'incomplete',
    });

    expect(incompleteMarkers(db, 'chat-1')).toEqual([
      { index: 1, cause: 'stopped' },
      { index: 2, cause: 'loop' },
      { index: 3 },
    ]);
  });

  it('the indices come from the stored rows, in seq order', () => {
    const db = new RecoveryDatabase();
    db.seedMessage('chat-1', 'user', [{ kind: 'text', text: 'hi' }]);
    db.seedMessage('chat-1', 'assistant', [{ kind: 'text', text: 'partial' }], {
      status: 'incomplete',
    });
    db.seedMessage('chat-1', 'assistant', [{ kind: 'text', text: 'done' }]);

    expect(incompleteIndices(db, 'chat-1')).toEqual([1]);
  });

  it('the notice says what happened, in the user terms', () => {
    const notice = recoveryNotice({
      orphanedCalls: ['call-0-0'],
      incompleteMessages: 1,
      cancelledApprovals: [],
    });
    expect(notice).toContain('Kleio restarted');
    expect(notice).toContain('incomplete');
    expect(notice).toContain('not run');
    expect(notice).toContain('No turn was resumed.');
  });

  it('a chat with nothing to repair gets no notice', () => {
    expect(
      recoveryNotice({ orphanedCalls: [], incompleteMessages: 0, cancelledApprovals: [] }),
    ).toBeUndefined();
  });
});
