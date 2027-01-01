import { describe, expect, it } from 'vitest';

import {
  coveredRowIdsFor,
  discardSummary,
  discardSummaryIfCoveredGone,
  getSummary,
  getPins,
  saveSummary,
  setPins,
  type StoredSummary,
} from './chat-summaries.js';
import type { Database, SqlRow, SqlStatement, SqlValue } from './database.js';

/**
 * Stage 4b item 4: the chat summaries store and the context pins.
 *
 * A tiny in-memory fake Database with just enough SQL for the
 * `chat_summaries` table, the `chats.context_pinned_json` column and the
 * `messages` id/seq reads the discard check uses. The REAL `node:sqlite`
 * counterpart is exercised by the agent-service tests (the same pattern the
 * other store tests follow).
 */
class SummaryFakeDatabase implements Database {
  /** The chat_summaries rows (one per chat: chat_id -> row). */
  readonly summaries = new Map<string, SqlRow>();
  /** The messages rows (id, seq, chat_id) the covered reads see. */
  readonly messages: SqlRow[] = [];
  /** The chats row's stored pins JSON (null = no pins). */
  pinsJson: string | null = null;

  prepare(sql: string): SqlStatement {
    const normalised = sql.trim().replace(/\s+/g, ' ');
    if (/^SELECT chat_id, covered_seq, summary, created_at FROM chat_summaries/.test(normalised)) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const [chatId] = params;
          return this.summaries.get(String(chatId ?? ''));
        },
        all: () => [],
      };
    }
    if (/^INSERT INTO chat_summaries/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [chatId, coveredSeq, summary, createdAt] = params;
          const existing = this.summaries.get(String(chatId ?? ''));
          this.summaries.set(String(chatId ?? ''), {
            chat_id: chatId ?? '',
            covered_seq: coveredSeq ?? 0,
            summary: summary ?? '',
            created_at: createdAt ?? 0,
          });
          return { changes: existing === undefined ? 1 : 0, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^DELETE FROM chat_summaries/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [chatId] = params;
          const existed = this.summaries.delete(String(chatId ?? ''));
          return { changes: existed ? 1 : 0, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^SELECT id FROM messages WHERE chat_id = \? AND seq <= \?/.test(normalised)) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) => {
          const [chatId, coveredSeq] = params;
          return this.messages.filter(
            (row) =>
              row['chat_id'] === String(chatId ?? '') &&
              typeof row['seq'] === 'number' &&
              row['seq'] <= Number(coveredSeq ?? 0),
          );
        },
      };
    }
    if (/^SELECT id FROM messages WHERE chat_id = \?$/.test(normalised)) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) => {
          const [chatId] = params;
          return this.messages.filter((row) => row['chat_id'] === String(chatId ?? ''));
        },
      };
    }
    if (/^SELECT context_pinned_json FROM chats/.test(normalised)) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => ({ context_pinned_json: this.pinsJson }),
        all: () => [],
      };
    }
    if (/^UPDATE chats SET context_pinned_json = \?/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [value] = params;
          this.pinsJson = typeof value === 'string' ? value : null;
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    return {
      run: () => ({ changes: 0, lastInsertRowid: 0 }),
      get: () => undefined,
      all: () => [],
    };
  }

  exec(): void {
    // The fake carries no DDL of its own.
  }

  transaction<T>(body: () => T): T {
    return body();
  }

  close(): void {
    // Nothing to close.
  }
}

describe('store/chat-summaries (stage 4b item 4)', () => {
  it('getSummary returns undefined when there is no stored summary', () => {
    const db = new SummaryFakeDatabase();
    expect(getSummary(db, 'chat-1')).toBeUndefined();
  });

  it('saveSummary stores the row and getSummary reads it back', () => {
    const db = new SummaryFakeDatabase();
    saveSummary(db, 'chat-1', 7, 'the summary text', 1000);
    expect(getSummary(db, 'chat-1')).toEqual({
      chatId: 'chat-1',
      coveredSeq: 7,
      summary: 'the summary text',
      createdAt: 1000,
    });
  });

  it('a second save REPLACES the first (one row per chat)', () => {
    const db = new SummaryFakeDatabase();
    saveSummary(db, 'chat-1', 7, 'first', 1000);
    saveSummary(db, 'chat-1', 9, 'second', 2000);
    expect(getSummary(db, 'chat-1')).toEqual({
      chatId: 'chat-1',
      coveredSeq: 9,
      summary: 'second',
      createdAt: 2000,
    });
    // Still one row: the map holds exactly one entry for the chat.
    expect(db.summaries.size).toBe(1);
  });

  it('discardSummary removes the row and reports whether there was one', () => {
    const db = new SummaryFakeDatabase();
    expect(discardSummary(db, 'chat-1')).toBe(false);
    saveSummary(db, 'chat-1', 7, 'text', 1000);
    expect(discardSummary(db, 'chat-1')).toBe(true);
    expect(getSummary(db, 'chat-1')).toBeUndefined();
    expect(discardSummary(db, 'chat-1')).toBe(false);
  });

  it('coveredRowIdsFor lists the covered rows in seq order', () => {
    const db = new SummaryFakeDatabase();
    db.messages.push(
      { id: 'r1', seq: 0, chat_id: 'chat-1' },
      { id: 'r2', seq: 3, chat_id: 'chat-1' },
      { id: 'r3', seq: 5, chat_id: 'chat-1' },
      { id: 'r4', seq: 9, chat_id: 'chat-1' },
      { id: 'other', seq: 1, chat_id: 'chat-2' },
    );
    expect(coveredRowIdsFor(db, 'chat-1', 5)).toEqual(['r1', 'r2', 'r3']);
  });

  it('the discard check keeps a summary whose covered rows are all present', () => {
    const db = new SummaryFakeDatabase();
    db.messages.push(
      { id: 'r1', seq: 0, chat_id: 'chat-1' },
      { id: 'r2', seq: 3, chat_id: 'chat-1' },
    );
    saveSummary(db, 'chat-1', 3, 'text', 1000);
    const covered = coveredRowIdsFor(db, 'chat-1', 3);
    expect(discardSummaryIfCoveredGone(db, 'chat-1', covered)).toBe(false);
    expect(getSummary(db, 'chat-1')).toBeDefined();
  });

  it('the discard check DISCARDS a summary when a covered row is gone', () => {
    const db = new SummaryFakeDatabase();
    db.messages.push(
      { id: 'r1', seq: 0, chat_id: 'chat-1' },
      { id: 'r2', seq: 3, chat_id: 'chat-1' },
    );
    saveSummary(db, 'chat-1', 3, 'text', 1000);
    const covered = coveredRowIdsFor(db, 'chat-1', 3);
    // The covered row r1 was deleted (decision 044: delete-message removes it).
    const kept = db.messages.filter((row) => row['id'] !== 'r1');
    db.messages.length = 0;
    db.messages.push(...kept);
    expect(discardSummaryIfCoveredGone(db, 'chat-1', covered)).toBe(true);
    expect(getSummary(db, 'chat-1')).toBeUndefined();
  });

  it('the pins read as empty when the column is NULL', () => {
    const db = new SummaryFakeDatabase();
    expect(getPins(db, 'chat-1')).toEqual([]);
  });

  it('setPins writes and getPins reads the entries back', () => {
    const db = new SummaryFakeDatabase();
    setPins(db, 'chat-1', [{ rowId: 'r1' }, { callId: 'call-1' }, { attachmentName: 'photo.png' }]);
    expect(getPins(db, 'chat-1')).toEqual([
      { rowId: 'r1' },
      { callId: 'call-1' },
      { attachmentName: 'photo.png' },
    ]);
  });

  it('an empty pin list stores NULL (reads back as no pins)', () => {
    const db = new SummaryFakeDatabase();
    setPins(db, 'chat-1', [{ rowId: 'r1' }]);
    setPins(db, 'chat-1', []);
    expect(db.pinsJson).toBeNull();
    expect(getPins(db, 'chat-1')).toEqual([]);
  });

  it('a corrupt pins column reads as no pins, never throws', () => {
    const db = new SummaryFakeDatabase();
    db.pinsJson = '{not json';
    expect(getPins(db, 'chat-1')).toEqual([]);
    db.pinsJson = '{"rowId":"r1"}';
    expect(getPins(db, 'chat-1')).toEqual([]);
  });

  it('a pin entry with no recognised field is skipped', () => {
    const db = new SummaryFakeDatabase();
    db.pinsJson = JSON.stringify([{ rowId: 'r1' }, { nothing: true }, 'junk']);
    expect(getPins(db, 'chat-1')).toEqual([{ rowId: 'r1' }]);
  });

  it('the stored summary type carries the four fields the row holds', () => {
    // A compile-time assertion: the interface matches the table's columns.
    const stored: StoredSummary = {
      chatId: 'c',
      coveredSeq: 1,
      summary: 's',
      createdAt: 0,
    };
    expect(stored).toEqual({ chatId: 'c', coveredSeq: 1, summary: 's', createdAt: 0 });
  });
});
