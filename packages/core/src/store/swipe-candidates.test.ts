import { describe, expect, it } from 'vitest';

import {
  addSwipeCandidate,
  cleanupSwipeCandidates,
  createSwipeGroup,
  getSwipeCandidates,
  getSwipeGroupId,
  switchSwipeCandidate,
} from './chat-history.js';
import type { Database, SqlRow, SqlStatement, SqlValue } from './database.js';

/**
 * Stage 3b fix pass item 2 (decision 042): the swipe candidates STORE layer,
 * unit-tested against a recording fake Database (the same shape as
 * chat-history.test.ts — the core cannot import `node:sqlite`, decisions
 * 008/011). The REAL end-to-end proof (regenerate, switch, cleanup on the
 * next message, restart, export, search) lives in
 * apps/desktop/src/core-host/swipe-candidates.test.ts, where the stored rows
 * are read back with SQL from a real temp database.
 *
 * This suite pins the SQL contract of each store function: the statements
 * they issue, the rows they mutate, and the values they read back.
 */

interface StoredRow {
  id: string;
  chat_id: string;
  seq: number;
  role: string;
  parts_json: string;
  parent_id: string | null;
  is_active: number | null;
  markdown_toggle: number | null;
}

/**
 * A fake Database that stores message rows in memory and implements exactly
 * the statements the swipe store functions issue. Anything else throws, so a
 * test can never pass by accident.
 */
class FakeStoreDatabase implements Database {
  readonly rows: StoredRow[] = [];
  /** Every statement issued, normalised — asserted on by tests. */
  readonly statements: string[] = [];
  private nextId = 0;

  prepare(sql: string): SqlStatement {
    const normalised = sql.trim().replace(/\s+/g, ' ');
    this.statements.push(normalised);

    if (normalised.startsWith('SELECT parent_id FROM messages WHERE id = ? AND chat_id = ?')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: (...params: SqlValue[]) => {
          const [id, chatId] = params;
          const row = this.rows.find(
            (candidate) => candidate.id === id && candidate.chat_id === chatId,
          );
          return row === undefined ? undefined : { parent_id: row.parent_id };
        },
        all: () => [],
      };
    }

    if (
      normalised.startsWith(
        'UPDATE messages SET parent_id = ?, is_active = 0 WHERE id = ? AND chat_id = ?',
      )
    ) {
      return {
        run: (...params: SqlValue[]) => {
          const [groupId, id, chatId] = params;
          let changes = 0;
          for (const row of this.rows) {
            if (row.id === id && row.chat_id === chatId) {
              row.parent_id = typeof groupId === 'string' ? groupId : null;
              row.is_active = 0;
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
        'UPDATE messages SET is_active = 0 WHERE parent_id = ? AND chat_id = ?',
      )
    ) {
      return {
        run: (...params: SqlValue[]) => {
          const [groupId, chatId] = params;
          let changes = 0;
          for (const row of this.rows) {
            if (row.parent_id === groupId && row.chat_id === chatId) {
              row.is_active = 0;
              changes += 1;
            }
          }
          return { changes, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('SELECT COALESCE(MAX(seq)')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => ({ seq: this.rows.length - 1 }),
        all: () => [],
      };
    }

    if (normalised.startsWith('INSERT INTO messages (')) {
      return {
        run: (...params: SqlValue[]) => {
          this.nextId += 1;
          this.rows.push({
            id: `row-${this.nextId}`,
            chat_id: String(params[1] ?? ''),
            seq: typeof params[2] === 'number' ? params[2] : 0,
            role: String(params[3] ?? ''),
            parts_json: String(params[9] ?? ''),
            parent_id: typeof params[11] === 'string' ? params[11] : null,
            is_active: typeof params[12] === 'number' ? params[12] : null,
            markdown_toggle: null,
          });
          return { changes: 1, lastInsertRowid: this.rows.length };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('UPDATE chats SET updated_at')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: () => [],
      };
    }

    if (
      normalised.startsWith(
        'UPDATE messages SET is_active = 1 WHERE id = ? AND chat_id = ?',
      )
    ) {
      return {
        run: (...params: SqlValue[]) => {
          const [id, chatId] = params;
          let changes = 0;
          for (const row of this.rows) {
            if (row.id === id && row.chat_id === chatId) {
              row.is_active = 1;
              changes += 1;
            }
          }
          return { changes, lastInsertRowid: 0 };
        },
        get: () => undefined,
        all: () => [],
      };
    }

    if (normalised.startsWith('SELECT id, is_active, parts_json FROM messages')) {
      return {
        run: () => ({ changes: 0, lastInsertRowid: 0 }),
        get: () => undefined,
        all: (...params: SqlValue[]) => {
          const [groupId, chatId] = params;
          return this.rows
            .filter((row) => row.parent_id === groupId && row.chat_id === chatId)
            .sort((a, b) => a.seq - b.seq)
            .map((row) => ({ id: row.id, is_active: row.is_active, parts_json: row.parts_json }));
        },
      };
    }

    if (normalised.startsWith('DELETE FROM messages WHERE parent_id IS NOT NULL AND is_active = 0')) {
      return {
        run: (...params: SqlValue[]) => {
          const [chatId] = params;
          const before = this.rows.length;
          for (let index = this.rows.length - 1; index >= 0; index -= 1) {
            const row = this.rows[index];
            if (
              row !== undefined &&
              row.chat_id === chatId &&
              row.parent_id !== null &&
              row.is_active === 0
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

    throw new Error(`unexpected statement: ${normalised}`);
  }

  exec(): void {
    // The swipe functions issue no DDL.
  }

  transaction<T>(body: () => T): T {
    return body();
  }

  close(): void {
    // Nothing to close.
  }
}

/** Seed one stored assistant row (the shape the swipe functions read). */
function seedReply(db: FakeStoreDatabase, id: string, text: string, seq: number): void {
  db.rows.push({
    id,
    chat_id: 'chat-1',
    seq,
    role: 'assistant',
    parts_json: JSON.stringify([{ kind: 'text', text }]),
    parent_id: null,
    is_active: null,
    markdown_toggle: null,
  });
}

describe('swipe candidates store layer (decision 042, stage 3b fix pass)', () => {
  it('creates a swipe group: the reply becomes candidate 1, inactive', () => {
    const db = new FakeStoreDatabase();
    seedReply(db, 'reply-1', 'first reply', 0);

    const groupId = createSwipeGroup(db, 'chat-1', 'reply-1');

    expect(groupId).toBeTruthy();
    expect(db.rows[0]?.parent_id).toBe(groupId);
    expect(db.rows[0]?.is_active).toBe(0);
    // The statement is the pinned shape: parent_id + is_active = 0.
    expect(
      db.statements.some((statement) =>
        statement.startsWith('UPDATE messages SET parent_id = ?, is_active = 0 WHERE id = ?'),
      ),
    ).toBe(true);
  });

  it('creating a group twice is idempotent: the SAME group comes back', () => {
    const db = new FakeStoreDatabase();
    seedReply(db, 'reply-1', 'first reply', 0);

    const first = createSwipeGroup(db, 'chat-1', 'reply-1');
    const second = createSwipeGroup(db, 'chat-1', 'reply-1');

    expect(second).toBe(first);
    // Only ONE group was written: the second call found the existing parent.
    const groupWrites = db.statements.filter((statement) =>
      statement.startsWith('UPDATE messages SET parent_id = ?, is_active = 0 WHERE id = ?'),
    );
    expect(groupWrites).toHaveLength(1);
  });

  it('adds a new candidate: the group deactivates, the new row is active', () => {
    const db = new FakeStoreDatabase();
    seedReply(db, 'reply-1', 'first reply', 0);
    const groupId = createSwipeGroup(db, 'chat-1', 'reply-1');

    const newId = addSwipeCandidate(
      db,
      'chat-1',
      groupId,
      { role: 'assistant', content: 'second reply' },
      { turnId: 'turn-1', step: 0 },
    );

    expect(newId).toBeTruthy();
    expect(db.rows).toHaveLength(2);
    expect(db.rows[0]?.is_active).toBe(0);
    expect(db.rows[1]?.parent_id).toBe(groupId);
    expect(db.rows[1]?.is_active).toBe(1);
    expect(db.rows[1]?.role).toBe('assistant');
  });

  it('switches the active candidate: the target goes active, the others inactive', () => {
    const db = new FakeStoreDatabase();
    seedReply(db, 'reply-1', 'first reply', 0);
    const groupId = createSwipeGroup(db, 'chat-1', 'reply-1');
    addSwipeCandidate(
      db,
      'chat-1',
      groupId,
      { role: 'assistant', content: 'second reply' },
      { turnId: 'turn-1', step: 0 },
    );

    switchSwipeCandidate(db, 'chat-1', groupId, 'reply-1');

    expect(db.rows[0]?.is_active).toBe(1);
    expect(db.rows[1]?.is_active).toBe(0);
  });

  it('cleans up: the non-active candidates die, the active one stays', () => {
    const db = new FakeStoreDatabase();
    seedReply(db, 'reply-1', 'first reply', 0);
    const groupId = createSwipeGroup(db, 'chat-1', 'reply-1');
    addSwipeCandidate(
      db,
      'chat-1',
      groupId,
      { role: 'assistant', content: 'second reply' },
      { turnId: 'turn-1', step: 0 },
    );

    cleanupSwipeCandidates(db, 'chat-1');

    // The non-active candidate dies; the active one (the newest insert) stays.
    expect(db.rows).toHaveLength(1);
    expect(db.rows[0]?.is_active).toBe(1);
    expect(db.rows[0]?.parent_id).toBe(groupId);
  });

  it('reads the group id back for a candidate, and nothing for a plain row', () => {
    const db = new FakeStoreDatabase();
    seedReply(db, 'reply-1', 'first reply', 0);
    const groupId = createSwipeGroup(db, 'chat-1', 'reply-1');

    expect(getSwipeGroupId(db, 'chat-1', 'reply-1')).toBe(groupId);
    expect(getSwipeGroupId(db, 'chat-1', 'unknown')).toBeUndefined();
  });

  it('lists the candidates of a group with their active state and text', () => {
    const db = new FakeStoreDatabase();
    seedReply(db, 'reply-1', 'first reply', 0);
    const groupId = createSwipeGroup(db, 'chat-1', 'reply-1');
    addSwipeCandidate(
      db,
      'chat-1',
      groupId,
      { role: 'assistant', content: 'second reply' },
      { turnId: 'turn-1', step: 0 },
    );

    const candidates = getSwipeCandidates(db, 'chat-1', groupId);

    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toEqual({ id: 'reply-1', isActive: false, content: 'first reply' });
    expect(candidates[1]).toEqual({
      id: candidates[1]?.id,
      isActive: true,
      content: 'second reply',
    });
  });
});
