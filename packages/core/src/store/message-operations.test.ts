import { describe, expect, it } from 'vitest';

import {
  branchChatFromMessageId,
  deleteMessageById,
  editMessageById,
  truncateAfterMessageId,
} from './message-operations.js';
import type { Database, SqlStatement, SqlValue } from './database.js';
import { parseParts } from './parts.js';

/**
 * Decision 043 (fix pass item 1): the row-id-addressed message operations,
 * unit-tested against a fake Database (the same shape as swipe-candidates.test.ts
 * — the core cannot import `node:sqlite`, decisions 008/011). The REAL
 * end-to-end proof (stored rows read back with SQL from a temp database) lives
 * in apps/desktop/src/core-host/message-operations.test.ts.
 *
 * The property under test is the one decision 039's positional addressing could
 * not have: WHICH row an operation acts on is decided by its id alone, so the
 * row population around it — tool rows, local notes, inactive swipe candidates —
 * cannot move the target. And an unknown id changes NOTHING.
 */

interface StoredRow {
  id: string;
  chat_id: string;
  seq: number;
  role: string;
  parts_json: string;
  /**
   * Stage 3B fix pass item 4: the swipe-candidate and toggle columns. NULL for
   * a row that is not a swipe candidate / has no toggle preference. Optional in
   * the fixtures so existing tests do not have to spell it out.
   */
  is_active?: number | null;
  markdown_toggle?: number | null;
}

/**
 * A fake Database that stores message rows in memory and implements exactly the
 * statements the message operations issue. Anything else throws, so a test can
 * never pass by accident.
 */
class FakeStoreDatabase implements Database {
  readonly rows: StoredRow[] = [];
  /** Every statement issued, normalised — asserted on by tests. */
  readonly statements: string[] = [];
  /** How many transactions were opened — asserted on by the unknown-id tests. */
  transactions = 0;

  constructor(rows: Array<Omit<StoredRow, 'id'>> = []) {
    rows.forEach((row, index) => {
      this.rows.push({ ...row, id: `row-${index + 1}` });
    });
  }

  prepare(sql: string): SqlStatement {
    const normalised = sql.trim().replace(/\s+/g, ' ');
    this.statements.push(normalised);

    if (
      normalised.startsWith(
        'SELECT id, seq, role, parts_json FROM messages WHERE id = ? AND chat_id = ?',
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const [id, chatId] = params;
          const row = this.rows.find(
            (candidate) => candidate.id === id && candidate.chat_id === chatId,
          );
          return row === undefined
            ? undefined
            : { id: row.id, seq: row.seq, role: row.role, parts_json: row.parts_json };
        },
        all: () => [],
      };
    }

    if (
      normalised.startsWith(
        'SELECT id, seq, role, parts_json, is_active, markdown_toggle FROM messages WHERE chat_id = ? ORDER BY seq',
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) => {
          const [chatId] = params;
          return this.rows
            .filter((row) => row.chat_id === chatId)
            .sort((a, b) => a.seq - b.seq)
            .map((row) => ({
              id: row.id,
              seq: row.seq,
              role: row.role,
              parts_json: row.parts_json,
              is_active: row.is_active ?? null,
              markdown_toggle: row.markdown_toggle ?? null,
            }));
        },
      };
    }

    if (normalised.startsWith('UPDATE messages SET parts_json = ? WHERE id = ?')) {
      return {
        run: (...params: SqlValue[]) => {
          const [partsJson, id] = params;
          const row = this.rows.find((candidate) => candidate.id === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row.parts_json = typeof partsJson === 'string' ? partsJson : '';
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('DELETE FROM messages WHERE chat_id = ? AND seq > ?')) {
      return {
        run: (...params: SqlValue[]) => {
          const [chatId, seq] = params;
          const before = this.rows.length;
          for (let index = this.rows.length - 1; index >= 0; index -= 1) {
            const row = this.rows[index];
            if (
              row !== undefined &&
              row.chat_id === chatId &&
              typeof seq === 'number' &&
              row.seq > seq
            ) {
              this.rows.splice(index, 1);
            }
          }
          return { changes: before - this.rows.length, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('INSERT INTO messages')) {
      return {
        run: (...params: SqlValue[]) => {
          this.nextId += 1;
          // The branch INSERT carries 14 columns (id, chat_id, seq, role,
          // agent_id, turn_id, step, status, usage_json, parts_json,
          // parent_id, is_active, markdown_toggle, created_at); the other
          // insert paths carry 11. Read the columns by position, tolerating
          // both shapes.
          const isColumnCount14 = params.length >= 14;
          this.rows.push({
            id: `new-${this.nextId}`,
            chat_id: typeof params[1] === 'string' ? params[1] : '',
            seq: typeof params[2] === 'number' ? params[2] : 0,
            role: typeof params[3] === 'string' ? params[3] : '',
            parts_json: typeof params[9] === 'string' ? params[9] : '',
            is_active: isColumnCount14 && typeof params[11] === 'number' ? params[11] : null,
            markdown_toggle: isColumnCount14 && typeof params[12] === 'number' ? params[12] : null,
          });
          return { changes: 1, lastInsertRowid: this.rows.length };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('INSERT INTO chats')) {
      return {
        run: () => ({ changes: 1, lastInsertRowid: 0 }),
        get: () => undefined,
        all: () => [],
      };
    }

    throw new Error(`unexpected statement: ${normalised}`);
  }

  private nextId = 0;

  exec(): void {
    throw new Error('unexpected exec');
  }

  transaction<T>(body: () => T): T {
    this.transactions += 1;
    return body();
  }

  close(): void {
    // Nothing to close.
  }
}

const CHAT = 'chat-1';
const TEXT = (text: string): string => JSON.stringify([{ kind: 'text', text }]);
const toolCall = (callId: string): string =>
  JSON.stringify([
    { kind: 'text', text: 'calling' },
    { kind: 'tool_call', callId, name: 'terminal', arguments: '{}' },
  ]);
const toolResult = (callId: string): string =>
  JSON.stringify([{ kind: 'tool_result', callId, status: 'ok', output: 'done' }]);

describe('row-id addressed message operations (decision 043)', () => {
  it('edits the row the id names, ignoring every other row in the chat', () => {
    // The bug decision 039 allowed: a positional index resolved against a
    // different row population and edited the WRONG message. With an id there is
    // nothing to mis-resolve — the local note and the tool row between the
    // target and the start cannot shift what this acts on.
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'local_note', parts_json: TEXT('/help reply') },
      { chat_id: CHAT, seq: 2, role: 'assistant', parts_json: TEXT('answer') },
      { chat_id: CHAT, seq: 3, role: 'tool', parts_json: toolResult('call-1') },
      { chat_id: CHAT, seq: 4, role: 'user', parts_json: TEXT('second') },
    ]);
    const ok = editMessageById(db, CHAT, 'row-5', 'edited');
    expect(ok).toBe(true);
    // Row 5 is the LAST user message ("second"), not whatever sat at some index.
    const edited = db.rows.find((row) => row.id === 'row-5');
    expect(textOf(edited)).toBe('edited');
    // Everything after it is discarded (039's rule, unchanged).
    expect(db.rows.map((row) => row.id)).toEqual(['row-1', 'row-2', 'row-3', 'row-4', 'row-5']);
  });

  it('deletes the row the id names and everything after it', () => {
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'local_note', parts_json: TEXT('/help reply') },
      { chat_id: CHAT, seq: 2, role: 'user', parts_json: TEXT('second') },
      { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('answer') },
    ]);
    const ok = deleteMessageById(db, CHAT, 'row-3');
    expect(ok).toBe(true);
    // Row 3 is the SECOND user message. Deleting it removes it and the reply
    // after it, and leaves the local note that sits between them alone — the
    // "delete destroyed more than asked" bug, pinned.
    expect(db.rows.map((row) => row.id)).toEqual(['row-1', 'row-2']);
  });

  it('keeps a tool-call group whole when the addressed row sits inside it', () => {
    // 039's group semantics survive the addressing change: a tool row is never
    // orphaned from its call. Deleting the CALL row pulls the RESULT row along.
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('run it') },
      { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: toolCall('call-9') },
      { chat_id: CHAT, seq: 2, role: 'tool', parts_json: toolResult('call-9') },
    ]);
    const ok = deleteMessageById(db, CHAT, 'row-2');
    expect(ok).toBe(true);
    // Both halves of the group went; nothing orphaned, nothing extra.
    expect(db.rows.map((row) => row.id)).toEqual(['row-1']);
  });

  it('truncates after the row the id names, keeping that row', () => {
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('answer') },
      { chat_id: CHAT, seq: 2, role: 'user', parts_json: TEXT('second') },
      { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('answer 2') },
    ]);
    const removed = truncateAfterMessageId(db, CHAT, 'row-3');
    expect(removed).toBe(true);
    expect(db.rows.map((row) => row.id)).toEqual(['row-1', 'row-2', 'row-3']);
  });

  it('copies rows up to and including the row the id names when branching', () => {
    const db = new FakeStoreDatabase([
      { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      { chat_id: CHAT, seq: 1, role: 'local_note', parts_json: TEXT('note') },
      { chat_id: CHAT, seq: 2, role: 'user', parts_json: TEXT('second') },
      { chat_id: CHAT, seq: 3, role: 'assistant', parts_json: TEXT('answer') },
    ]);
    const copied = branchChatFromMessageId(db, CHAT, 'chat-2', 'row-3', () => 1_000);
    // The note row is included (it is a real stored row up to that point), plus
    // the "branched from" note: 3 copied + 1 note.
    expect(copied).toBe(4);
    const branch = db.rows.filter((row) => row.chat_id === 'chat-2');
    expect(branch).toHaveLength(4);
  });

  describe('an unknown id is an error and changes nothing', () => {
    it('edit: writes nothing and opens no transaction', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('answer') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(editMessageById(db, CHAT, 'no-such-row', 'edited')).toBe(false);
      expect(db.rows).toEqual(before);
      expect(db.transactions).toBe(0);
    });

    it('delete: deletes nothing and opens no transaction', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
        { chat_id: CHAT, seq: 1, role: 'assistant', parts_json: TEXT('answer') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(deleteMessageById(db, CHAT, 'no-such-row')).toBe(false);
      expect(db.rows).toEqual(before);
      expect(db.transactions).toBe(0);
    });

    it('truncate: removes nothing', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(truncateAfterMessageId(db, CHAT, 'no-such-row')).toBe(false);
      expect(db.rows).toEqual(before);
    });

    it('branch: creates no chat row and copies nothing', () => {
      const db = new FakeStoreDatabase([
        { chat_id: CHAT, seq: 0, role: 'user', parts_json: TEXT('first') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(branchChatFromMessageId(db, CHAT, 'chat-2', 'no-such-row', () => 1_000)).toBe(-1);
      expect(db.rows).toEqual(before);
      expect(db.rows.filter((row) => row.chat_id === 'chat-2')).toHaveLength(0);
    });

    it('a row in ANOTHER chat is unknown here, never a target', () => {
      // The command is scoped to the chatId on the request. An id that exists in
      // the table but belongs to a different chat must not be addressable — the
      // lookup is `WHERE id = ? AND chat_id = ?`, and this pins that scoping.
      const db = new FakeStoreDatabase([
        { chat_id: 'other-chat', seq: 0, role: 'user', parts_json: TEXT('theirs') },
      ]);
      const before = db.rows.map((row) => ({ ...row }));
      expect(deleteMessageById(db, CHAT, 'row-1')).toBe(false);
      expect(editMessageById(db, CHAT, 'row-1', 'mine')).toBe(false);
      expect(db.rows).toEqual(before);
    });
  });
});

/** The text part of a row, for the assertions above. */
function textOf(row: StoredRow | undefined): string {
  if (row === undefined) return '';
  const parts = parseParts(row.parts_json);
  const text = parts?.find((part) => part.kind === 'text');
  return text !== undefined && text.kind === 'text' ? text.text : '';
}
