import { describe, expect, it } from 'vitest';

import { getAllMarkdownToggles, getMarkdownToggle, setMarkdownToggle } from './chat-history.js';
import type { Database, SqlStatement, SqlValue } from './database.js';

/**
 * Stage 3b fix pass item 3: the markdown/raw toggle STORE layer, unit-tested
 * against a recording fake Database (the same shape as chat-history.test.ts —
 * the core cannot import `node:sqlite`, decisions 008/011). The real
 * end-to-end proof (persist across restarts, appear in the backup, ride the
 * stored history) lives in apps/desktop/src/core-host/, where the column is
 * read back with SQL from a real temp database.
 *
 * This suite pins the SQL contract of each store function: the statements
 * they issue, the rows they mutate, and the values they read back.
 */

interface StoredRow {
  id: string;
  chat_id: string;
  markdown_toggle: number | null;
}

/**
 * A fake Database that stores message rows in memory and implements exactly
 * the statements the markdown-toggle store functions issue. Anything else
 * throws, so a test can never pass by accident.
 */
class FakeStoreDatabase implements Database {
  readonly rows: StoredRow[] = [];
  /** Every statement issued, normalised — asserted on by tests. */
  readonly statements: string[] = [];

  prepare(sql: string): SqlStatement {
    const normalised = sql.trim().replace(/\s+/g, ' ');
    this.statements.push(normalised);

    if (
      normalised.startsWith('SELECT markdown_toggle FROM messages WHERE id = ? AND chat_id = ?')
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const [id, chatId] = params;
          const row = this.rows.find(
            (candidate) => candidate.id === id && candidate.chat_id === chatId,
          );
          return row === undefined ? undefined : { markdown_toggle: row.markdown_toggle };
        },
        all: () => [],
      };
    }

    if (
      normalised.startsWith('UPDATE messages SET markdown_toggle = ? WHERE id = ? AND chat_id = ?')
    ) {
      return {
        run: (...params: SqlValue[]) => {
          const [toggle, id, chatId] = params;
          let changes = 0;
          for (const row of this.rows) {
            if (row.id === id && row.chat_id === chatId) {
              row.markdown_toggle = typeof toggle === 'number' ? toggle : null;
              changes += 1;
            }
          }
          return { changes, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (
      normalised.startsWith(
        'SELECT id, markdown_toggle FROM messages WHERE chat_id = ? AND markdown_toggle IS NOT NULL',
      )
    ) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) => {
          const [chatId] = params;
          return this.rows
            .filter((row) => row.chat_id === chatId && row.markdown_toggle !== null)
            .map((row) => ({ id: row.id, markdown_toggle: row.markdown_toggle }));
        },
      };
    }

    throw new Error(`unexpected statement: ${normalised}`);
  }

  exec(): void {
    // The toggle functions issue no DDL.
  }

  transaction<T>(body: () => T): T {
    return body();
  }

  close(): void {
    // Nothing to close.
  }
}

describe('markdown toggle store layer (item 3, stage 3b fix pass)', () => {
  it('gets the toggle state for a message: null when never set', () => {
    const db = new FakeStoreDatabase();
    db.rows.push({ id: 'msg-1', chat_id: 'chat-1', markdown_toggle: null });

    expect(getMarkdownToggle(db, 'chat-1', 'msg-1')).toBeNull();
    expect(getMarkdownToggle(db, 'chat-1', 'missing')).toBeNull();
  });

  it('sets the toggle state: the column stores 1 for raw, 0 for markdown', () => {
    const db = new FakeStoreDatabase();
    db.rows.push({ id: 'msg-1', chat_id: 'chat-1', markdown_toggle: null });

    setMarkdownToggle(db, 'chat-1', 'msg-1', true);
    expect(db.rows[0]?.markdown_toggle).toBe(1);
    expect(getMarkdownToggle(db, 'chat-1', 'msg-1')).toBe(true);

    setMarkdownToggle(db, 'chat-1', 'msg-1', false);
    expect(db.rows[0]?.markdown_toggle).toBe(0);
    expect(getMarkdownToggle(db, 'chat-1', 'msg-1')).toBe(false);
  });

  it('lists every toggle state of a chat, never the unset rows', () => {
    const db = new FakeStoreDatabase();
    db.rows.push({ id: 'msg-1', chat_id: 'chat-1', markdown_toggle: null });
    db.rows.push({ id: 'msg-2', chat_id: 'chat-1', markdown_toggle: 1 });
    db.rows.push({ id: 'msg-3', chat_id: 'chat-1', markdown_toggle: 0 });
    db.rows.push({ id: 'msg-4', chat_id: 'other-chat', markdown_toggle: 1 });

    const toggles = getAllMarkdownToggles(db, 'chat-1');

    expect(toggles).toEqual({ 'msg-2': true, 'msg-3': false });
  });
});
