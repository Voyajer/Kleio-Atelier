import { describe, expect, it } from 'vitest';

import { createDbChatStore } from './db-chats.js';
import type { Database, SqlRow, SqlStatement, SqlValue } from './database.js';

/**
 * The DB-backed chat store (stage 3a item 5, decision 034; item 6 adds
 * `setAutoTitle`).
 *
 * A tiny in-memory fake Database with just enough SQL for the `chats` table:
 * INSERT (lazy ensure) / UPDATE (rename, setAutoTitle, pin, archive, trash) /
 * SELECT (all + by id). The REAL `node:sqlite` counterpart — including the
 * title flow end to end — is tested in apps/desktop/src/core-host/
 * db-history.test.ts (the stage spec: tests use the real implementation
 * against temp files).
 */
class FakeDatabase implements Database {
  readonly rows: SqlRow[] = [];

  prepare(sql: string): SqlStatement {
    const normalised = sql.trim().replace(/\s+/g, ' ');
    if (/^INSERT INTO chats/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [id, parentId, title] = params;
          // ensureRow uses ON CONFLICT DO NOTHING: an existing row is untouched.
          const existing = this.rows.find((row) => row['id'] === id);
          if (existing !== undefined) return { changes: 0, lastInsertRowid: 0 };
          this.rows.push({
            id: id ?? '',
            parent_id: parentId ?? null,
            title: title ?? '',
            title_source: 'auto',
            updated_at: 0,
          });
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE chats SET title = \?, title_source = 'user'/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [title, , id] = params;
          const row = this.rows.find((candidate) => candidate['id'] === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row['title'] = title ?? '';
          row['title_source'] = 'user';
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (
      /^UPDATE chats SET title = \?, updated_at = \? WHERE id = \? AND title_source = 'auto'/.test(
        normalised,
      )
    ) {
      return {
        run: (...params: SqlValue[]) => {
          const [title, , id] = params;
          const row = this.rows.find((candidate) => candidate['id'] === id);
          // The guard IS the invariant: a typed title is never overwritten.
          if (row === undefined || row['title_source'] === 'user') {
            return { changes: 0, lastInsertRowid: 0 };
          }
          row['title'] = title ?? '';
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE chats SET pinned/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [pinned, , id] = params;
          const row = this.rows.find((candidate) => candidate['id'] === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row['pinned'] = pinned ?? 0;
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE chats SET archived_at/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [archivedAt, , id] = params;
          const row = this.rows.find((candidate) => candidate['id'] === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row['archived_at'] = archivedAt ?? null;
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^UPDATE chats SET trashed_at/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [trashedAt, , id] = params;
          const row = this.rows.find((candidate) => candidate['id'] === id);
          if (row === undefined) return { changes: 0, lastInsertRowid: 0 };
          row['trashed_at'] = trashedAt ?? null;
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (
      /^SELECT id, parent_id, title, title_source, pinned, archived_at, trashed_at,/.test(
        normalised,
      )
    ) {
      const whereId = /WHERE id = \?/.test(normalised);
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const [id] = params;
          return this.rows.find((row) => row['id'] === id);
        },
        all: () => (whereId ? [] : [...this.rows]),
      };
    }
    if (/^DELETE FROM chats WHERE id = \?/.test(normalised)) {
      return {
        run: (...params: SqlValue[]) => {
          const [id] = params;
          const index = this.rows.findIndex((row) => row['id'] === id);
          if (index === -1) return { changes: 0, lastInsertRowid: 0 };
          this.rows.splice(index, 1);
          return { changes: 1, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^SELECT COUNT\(\*\) AS n FROM messages/.test(normalised)) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => ({ n: 0 }),
        all: () => [],
      };
    }
    if (/^SELECT value FROM app_meta WHERE key = \?/.test(normalised)) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: () => [],
      };
    }
    if (/^INSERT INTO app_meta/.test(normalised)) {
      return {
        run: () => ({ changes: 1, lastInsertRowid: 0 }),
        get: () => undefined,
        all: () => [],
      };
    }
    throw new Error(`unexpected statement: ${sql}`);
  }

  exec(): void {
    // Nothing to exec in these tests.
  }

  transaction<T>(body: () => T): T {
    return body();
  }

  close(): void {
    // Nothing to close.
  }
}

function store(): { db: FakeDatabase; chats: ReturnType<typeof createDbChatStore> } {
  const db = new FakeDatabase();
  return { db, chats: createDbChatStore(db, { now: () => 100 }) };
}

describe('store/db-chats: setAutoTitle (stage 3a item 6)', () => {
  it('sets an auto title on an existing row and reports the change', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    expect(chats.setAutoTitle('chat-1', 'Shopping list')).toBe(true);
    expect(chats.get('chat-1')?.title).toBe('Shopping list');
    // An auto title stays an AUTO title: it never stamps 'user'.
    expect(chats.get('chat-1')?.titleSource).toBe('auto');
    db.close();
  });

  it('refuses to touch a TYPED title: the user title wins, always', () => {
    const { db, chats } = store();
    chats.ensureRow('chat-1');
    chats.rename('chat-1', 'My typed title');
    expect(chats.setAutoTitle('chat-1', 'New Title')).toBe(false);
    expect(chats.get('chat-1')?.title).toBe('My typed title');
    expect(chats.get('chat-1')?.titleSource).toBe('user');
    db.close();
  });

  it('a missing row: nothing to write, false', () => {
    const { db, chats } = store();
    expect(chats.setAutoTitle('nope', 'Title')).toBe(false);
    db.close();
  });

  it('a lazy chat (no row yet) has no title to set', () => {
    const { db, chats } = store();
    // create-chat allocates an id and writes NOTHING (decision 034): the row
    // appears on the first stored write, so setAutoTitle finds no row.
    expect(chats.get('chat-fresh')).toBeUndefined();
    expect(chats.setAutoTitle('chat-fresh', 'Title')).toBe(false);
    db.close();
  });
});
