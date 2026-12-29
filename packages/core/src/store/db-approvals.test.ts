import { describe, expect, it } from 'vitest';

import { createDbApprovalQueue } from './db-approvals.js';
import type { Database, SqlStatement, SqlValue } from './database.js';

/**
 * The away queue store (stage 3e item 5).
 *
 * A tiny in-memory fake Database with just enough SQL for the `approvals`
 * table's queue rows: INSERT (queueApproval) / SELECT ... status='queued'
 * (listQueued) / DELETE ... status='queued' (dismissQueued). The REAL
 * `node:sqlite` counterpart — including the restart-persistence proof — is
 * tested in apps/desktop/src/core-host/db-history.test.ts (the stage spec:
 * tests use the real implementation against temp files).
 */
class FakeQueueDatabase implements Database {
  readonly rows: Array<Record<string, SqlValue>> = [];

  prepare(sql: string): SqlStatement {
    const normalised = sql.trim().replace(/\s+/g, ' ');
    if (/^INSERT INTO approvals/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          // The INSERT binds 13 params: the SQL has three literals
          // (decision 'queued', note NULL, decided_by 'user').
          const [
            id,
            chatId,
            tool,
            summary,
            exactAction,
            justification,
            createdAt,
            decidedAt,
            queuedAt,
            callId,
            ruleSuggestionJson,
            segmentsJson,
          ] = params;
          this.rows.push({
            id: id ?? '',
            chat_id: chatId ?? '',
            tool: tool ?? '',
            summary: summary ?? '',
            exact_action: exactAction ?? '',
            justification: justification ?? null,
            decision: 'queued',
            note: null,
            decided_by: 'user',
            created_at: createdAt ?? 0,
            decided_at: decidedAt ?? 0,
            status: 'queued',
            queued_at: queuedAt ?? null,
            call_id: callId ?? null,
            rule_suggestion_json: ruleSuggestionJson ?? null,
            segments_json: segmentsJson ?? null,
          });
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^SELECT .* FROM approvals WHERE chat_id = \? AND status = 'queued'/.test(normalised)) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) => {
          const chatId = params[0];
          return this.rows.filter((row) => row['chat_id'] === chatId && row['status'] === 'queued');
        },
      };
    }
    if (/^DELETE FROM approvals WHERE id = \? AND status = 'queued'/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const id = params[0];
          const before = this.rows.length;
          const kept = this.rows.filter((row) => !(row['id'] === id && row['status'] === 'queued'));
          this.rows.length = 0;
          this.rows.push(...kept);
          return { changes: before - this.rows.length, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    throw new Error(`unexpected SQL: ${normalised}`);
  }

  exec(): void {
    /* not used */
  }

  transaction<T>(body: () => T): T {
    return body();
  }

  close(): void {
    /* not used */
  }
}

function store(): { db: FakeQueueDatabase; queue: ReturnType<typeof createDbApprovalQueue> } {
  const db = new FakeQueueDatabase();
  let idCounter = 0;
  const queue = createDbApprovalQueue(db, {
    now: () => 1_000,
    newId: { now: () => 1_000, random: () => ++idCounter / 100 },
  });
  return { db, queue };
}

describe('store/db-approvals: the away queue (stage 3e item 5)', () => {
  it('queueApproval stores a row with status queued and returns its id', () => {
    const { db, queue } = store();
    const id = queue.queueApproval({
      chatId: 'chat-1',
      tool: 'terminal',
      summary: 'Run rm x',
      exactAction: 'rm x',
      justification: 'because',
      callId: 'call-9',
      ruleSuggestion: { tool: 'terminal', words: ['rm', 'x'] },
      segments: [
        {
          text: 'rm x',
          words: ['rm', 'x'],
          defaultRulePrefixLength: 2,
          coveringRule: undefined,
          isBroadPrefix: false,
          unparseableReason: undefined,
        },
      ],
    });
    expect(id.length).toBeGreaterThan(0);
    const [row] = db.rows;
    expect(row).toBeDefined();
    expect(row?.['status']).toBe('queued');
    expect(row?.['chat_id']).toBe('chat-1');
    expect(row?.['tool']).toBe('terminal');
    expect(row?.['summary']).toBe('Run rm x');
    expect(row?.['exact_action']).toBe('rm x');
    expect(row?.['justification']).toBe('because');
    expect(row?.['call_id']).toBe('call-9');
    expect(row?.['queued_at']).toBe(1_000);
    expect(row?.['created_at']).toBe(1_000);
    expect(row?.['decided_at']).toBe(1_000);
  });

  it('listQueued returns the chat queue oldest first, with the suggestion and segments', () => {
    const { queue } = store();
    queue.queueApproval({ chatId: 'chat-1', tool: 'terminal', summary: 'first', exactAction: 'a' });
    queue.queueApproval({
      chatId: 'chat-1',
      tool: 'terminal',
      summary: 'second',
      exactAction: 'b',
      ruleSuggestion: { tool: 'terminal', words: ['b'] },
      segments: [
        {
          text: 'b',
          words: ['b'],
          defaultRulePrefixLength: 1,
          coveringRule: undefined,
          isBroadPrefix: true,
          unparseableReason: undefined,
        },
      ],
    });
    queue.queueApproval({
      chatId: 'chat-2',
      tool: 'terminal',
      summary: 'other chat',
      exactAction: 'c',
    });
    const listed = queue.listQueued('chat-1');
    expect(listed).toHaveLength(2);
    expect(listed[0]?.summary).toBe('first');
    expect(listed[1]?.summary).toBe('second');
    expect(listed[1]?.ruleSuggestion).toEqual({ tool: 'terminal', words: ['b'] });
    expect(listed[1]?.segments).toEqual([
      {
        text: 'b',
        words: ['b'],
        defaultRulePrefixLength: 1,
        coveringRule: undefined,
        isBroadPrefix: true,
        unparseableReason: undefined,
      },
    ]);
    expect(listed[0]?.justification).toBeUndefined();
    expect(listed[0]?.callId).toBeUndefined();
  });

  it('listQueued of a chat with nothing queued is an empty list', () => {
    const { queue } = store();
    expect(queue.listQueued('chat-1')).toEqual([]);
  });

  it('dismissQueued drops exactly the queued row and reports true', () => {
    const { db, queue } = store();
    const id = queue.queueApproval({
      chatId: 'chat-1',
      tool: 'terminal',
      summary: 's',
      exactAction: 'a',
    });
    expect(queue.dismissQueued(id)).toBe(true);
    expect(db.rows).toHaveLength(0);
    expect(queue.listQueued('chat-1')).toEqual([]);
  });

  it('dismissQueued of an unknown id changes nothing and reports false', () => {
    const { db, queue } = store();
    queue.queueApproval({ chatId: 'chat-1', tool: 'terminal', summary: 's', exactAction: 'a' });
    expect(queue.dismissQueued('nope')).toBe(false);
    expect(db.rows).toHaveLength(1);
  });

  it('dismissQueued never touches a non-queued row (audit rows keep their meaning)', () => {
    const { db, queue } = store();
    db.rows.push({
      id: 'audit-1',
      chat_id: 'chat-1',
      tool: 'terminal',
      summary: 's',
      exact_action: 'a',
      justification: null,
      decision: 'approve',
      note: null,
      decided_by: 'user',
      created_at: 999,
      decided_at: 999,
      status: 'approve',
      queued_at: null,
      call_id: null,
      rule_suggestion_json: null,
      segments_json: null,
    });
    expect(queue.dismissQueued('audit-1')).toBe(false);
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]?.['status']).toBe('approve');
  });
});
