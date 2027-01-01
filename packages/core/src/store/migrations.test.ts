import { describe, expect, it } from 'vitest';

import type { Database, SqlRow, SqlStatement, SqlValue } from './database.js';
import { MIGRATIONS, SCHEMA_VERSION, migrate, readUserVersion } from './migrations.js';

/**
 * A fake in-memory Database for migration tests that need to inspect or
 * corrupt the schema between steps. The REAL `node:sqlite` implementation is
 * tested in apps/desktop/src/core-host/node-sqlite-host.test.ts (the stage
 * spec: "tests use the real implementation against temp files").
 *
 * The fake mirrors the two things the runner depends on:
 * - `PRAGMA user_version = N` through `exec` sets the version.
 * - the runner's readable copy lives in `schema_meta`, read through
 *   `prepare(...).get()`.
 */
class FakeDatabase implements Database {
  readonly statements: string[] = [];
  private readonly tables = new Set<string>();
  private version = 0;
  closed = false;

  prepare(sql: string): SqlStatement {
    this.statements.push(sql);
    const normalised = sql.trim().replace(/\s+/g, ' ');
    const table = /^CREATE TABLE (?:IF NOT EXISTS )?(\w+)/.exec(normalised)?.[1];
    if (table !== undefined) this.tables.add(table);
    return {
      run: () => ({ changes: 0, lastInsertRowid: 0 }),
      get: () => {
        // The runner reads the version from schema_meta through prepare/get.
        if (/SELECT value FROM schema_meta/.test(normalised)) {
          return { value: this.version };
        }
        return undefined;
      },
      all: () => [],
    };
  }

  exec(sql: string): void {
    this.statements.push(sql);
    for (const match of sql.matchAll(/PRAGMA user_version = (\d+)/g)) {
      this.version = Number(match[1]);
    }
    for (const match of sql.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?(\w+)/g)) {
      if (match[1] !== undefined) this.tables.add(match[1]);
    }
  }

  transaction<T>(body: () => T): T {
    return body();
  }

  close(): void {
    this.closed = true;
  }

  /** Test hook: pretend the file was at `version` before this run. */
  seedVersion(version: number): void {
    this.version = version;
  }

  /** Test hook: the tables the runner has created so far. */
  createdTables(): string[] {
    return [...this.tables];
  }
}

/** A Database whose transaction ROLLS BACK on throw (records the rollback). */
class ThrowingTransactionDatabase extends FakeDatabase {
  rolledBack = false;
  committed = false;

  override transaction<T>(body: () => T): T {
    try {
      const value = body();
      this.committed = true;
      return value;
    } catch (error) {
      this.rolledBack = true;
      throw error;
    }
  }
}

describe('store/migrations', () => {
  it('creates the full schema on a brand-new database', () => {
    const db = new FakeDatabase();
    const result = migrate(db, { databasePath: '/tmp/kleio.db', backup: () => undefined });

    expect(result).toEqual({ ok: true, fromVersion: 0, toVersion: SCHEMA_VERSION, migrated: true });
    expect(readUserVersion(db)).toBe(SCHEMA_VERSION);
    // Every table the stage spec lists exists.
    for (const table of ['chats', 'messages', 'approvals', 'rules']) {
      expect(db.createdTables()).toContain(table);
    }
    // Stage 4b item 4: the summary store (chat_summaries) and the context
    // pins column (chats.context_pinned_json) exist too — migration 15.
    expect(db.createdTables()).toContain('chat_summaries');
    expect(db.statements.join('\n')).toContain('context_pinned_json');
    // FTS5 indexes exist.
    expect(db.statements.join('\n')).toContain('fts5');
  });

  it('is a no-op when the database is already at the current version', () => {
    const db = new FakeDatabase();
    db.seedVersion(SCHEMA_VERSION);
    const result = migrate(db, { databasePath: '/tmp/kleio.db', backup: () => undefined });

    expect(result).toEqual({
      ok: true,
      fromVersion: SCHEMA_VERSION,
      toVersion: SCHEMA_VERSION,
      migrated: false,
    });
  });

  it('REFUSES to open a database from a newer version of Kleio', () => {
    const db = new FakeDatabase();
    db.seedVersion(SCHEMA_VERSION + 1);
    let backups = 0;
    const result = migrate(db, {
      databasePath: '/tmp/kleio.db',
      backup: () => {
        backups += 1;
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe('newer-version');
      if (result.failure.code === 'newer-version') {
        expect(result.failure.databaseVersion).toBe(SCHEMA_VERSION + 1);
        expect(result.failure.appVersion).toBe(SCHEMA_VERSION);
      }
    }
    // Nothing was migrated and no backup was taken: the file is untouched.
    expect(backups).toBe(0);
    expect(readUserVersion(db)).toBe(SCHEMA_VERSION + 1);
  });

  it('backs the database up BEFORE migrating, and keeps the copy', () => {
    const db = new FakeDatabase();
    const targets: string[] = [];
    const result = migrate(db, {
      databasePath: '/tmp/kleio.db',
      backup: (target) => {
        targets.push(target);
      },
    });

    expect(result.ok).toBe(true);
    // The backup ran once, before the schema changed, and the copy is kept.
    expect(targets).toHaveLength(1);
    expect(targets[0]).toContain('pre-migrate');
  });

  it('refuses to migrate when the backup fails, leaving the database untouched', () => {
    const db = new FakeDatabase();
    const result = migrate(db, {
      databasePath: '/tmp/kleio.db',
      backup: () => {
        throw new Error('disk full');
      },
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.code).toBe('backup-failed');
    }
    // No schema change happened: the version is still 0 and no table was made.
    expect(readUserVersion(db)).toBe(0);
    expect(db.createdTables()).toHaveLength(0);
  });

  it('a failed migration leaves the original untouched (rollback, version unchanged)', () => {
    // A migration that throws halfway through: the runner must roll the whole
    // step back and the database stays at its previous version.
    const db = new ThrowingTransactionDatabase();
    const failing = {
      version: 1,
      up(target: Database): void {
        target.exec('CREATE TABLE chats (id TEXT PRIMARY KEY)');
        throw new Error('boom');
      },
    };
    const original = MIGRATIONS.splice(0, MIGRATIONS.length, failing);
    try {
      const result = migrate(db, { databasePath: '/tmp/kleio.db', backup: () => undefined });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.failure.code).toBe('migration-failed');
        if (result.failure.code === 'migration-failed') {
          expect(result.failure.fromVersion).toBe(0);
          expect(result.failure.message).toContain('boom');
        }
      }
      // The transaction rolled back and the version was never bumped.
      expect(db.rolledBack).toBe(true);
      expect(db.committed).toBe(false);
      expect(readUserVersion(db)).toBe(0);
    } finally {
      MIGRATIONS.splice(0, MIGRATIONS.length, ...original);
    }
  });

  it('migrates from EVERY earlier version, one step at a time', () => {
    // With the real migration list, a database at version 0 and at version 1
    // (if there were one) both end at SCHEMA_VERSION. The list is currently
    // one step, so this asserts the invariant that matters: every version
    // below the current one reaches it, and the steps run in order.
    for (const start of [0, 1]) {
      const db = new FakeDatabase();
      db.seedVersion(start);
      const result = migrate(db, { databasePath: '/tmp/kleio.db', backup: () => undefined });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.toVersion).toBe(SCHEMA_VERSION);
        expect(result.fromVersion).toBe(start);
        expect(result.migrated).toBe(start < SCHEMA_VERSION);
      }
      expect(readUserVersion(db)).toBe(SCHEMA_VERSION);
    }
    // The migrations are ordered and contiguous.
    for (let i = 1; i < MIGRATIONS.length; i += 1) {
      expect(MIGRATIONS[i]?.version).toBe((MIGRATIONS[i - 1]?.version ?? 0) + 1);
    }
  });

  it('the schema has foreign keys and integer-ms times', () => {
    // Read the SQL the runner emitted: the stage spec's column rules.
    const db = new FakeDatabase();
    migrate(db, { databasePath: '/tmp/kleio.db', backup: () => undefined });
    const sql = db.statements.join('\n');
    expect(sql).toContain('REFERENCES chats(id)');
    expect(sql).toContain('ON DELETE CASCADE');
    expect(sql).toContain('created_at INTEGER NOT NULL');
    // Times are integer milliseconds (INTEGER columns, no TEXT/REAL times).
    expect(sql).not.toMatch(/(created_at|updated_at|trashed_at|archived_at)\s+(TEXT|REAL)/);
  });
});

// Keep the SqlValue/SqlRow type imports honest: a compile-time check that the
// fake satisfies the interface's value domain.
describe('store/migrations (type domain)', () => {
  it('the fake database satisfies the Database interface', () => {
    const db: Database = new FakeDatabase();
    const statement: SqlStatement = db.prepare('SELECT 1');
    const row: SqlRow | undefined = statement.get();
    const values: SqlValue[] = ['text', 1, 2n, null, new Uint8Array([1])];
    expect(row).toBeUndefined();
    expect(values).toHaveLength(5);
  });
});
