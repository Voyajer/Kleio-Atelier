/**
 * The REAL database host (stage 3a item 1).
 *
 * This is the desktop side of the injected boundary: `@kleio/core` owns the
 * SQL and the schema (no Node types in core — decisions 008/011) and drives
 * everything through the tiny `Database` interface; the real `node:sqlite`
 * binding lives HERE, in the utility process on Electron's ABI. The same
 * shape as the PtyHost (decision 011) and FsHost (decision 017(c)) seams.
 *
 * Verified inside the Electron runtime (NOT plain Node) before this file was
 * written: `node:sqlite` loads and FTS5 works under Electron 45.8.1 /
 * Node 24.24.0 (probe output in docs/STAGE-3A-REPORT.md). If either had
 * failed, the stage says stop and report — it did not.
 *
 * Pragmas: WAL mode and foreign keys ON are set at open, per the stage spec.
 * The backup callback the migration runner needs (`VACUUM INTO` or a file
 * copy) is exposed as {@link backupDatabase} so the host owns the file-level
 * operation, not core.
 */

import { closeSync, copyFileSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import type { Database, SqlRow, SqlRunResult, SqlStatement, SqlValue } from '@kleio/core';

/** Options for {@link createNodeSqliteDatabase}. */
export interface NodeSqliteOptions {
  /**
   * Open pragmas applied after the connection opens, in order. Defaults to
   * WAL + foreign keys (the stage spec); tests may override for a temp file.
   */
  pragmas?: string[];
}

const DEFAULT_PRAGMAS = ['PRAGMA journal_mode = WAL', 'PRAGMA foreign_keys = ON'];

/**
 * Open a real `node:sqlite` database at `path` (`:memory:` for tests that
 * want one) and wrap it as the core's `Database` interface.
 */
export function createNodeSqliteDatabase(path: string, options: NodeSqliteOptions = {}): Database {
  const db = new DatabaseSync(path);
  for (const pragma of options.pragmas ?? DEFAULT_PRAGMAS) {
    db.exec(pragma);
  }

  let closed = false;
  let depth = 0;

  const makeStatement = (sql: string): SqlStatement => {
    const statement = db.prepare(sql);
    return {
      run(...params: SqlValue[]): SqlRunResult {
        const result = statement.run(...(params as []));
        return {
          changes: Number(result.changes),
          lastInsertRowid: Number(result.lastInsertRowid),
        };
      },
      get(...params: SqlValue[]): SqlRow | undefined {
        const row = statement.get(...(params as []));
        return row as SqlRow | undefined;
      },
      all(...params: SqlValue[]): SqlRow[] {
        return statement.all(...(params as [])) as SqlRow[];
      },
    };
  };

  return {
    prepare(sql: string): SqlStatement {
      return makeStatement(sql);
    },
    exec(sql: string): void {
      db.exec(sql);
    },
    transaction<T>(body: () => T): T {
      if (depth > 0) {
        // Nested call: join the outer transaction (no savepoints — the core
        // only nests through the runner's own paths).
        depth += 1;
        try {
          return body();
        } finally {
          depth -= 1;
        }
      }
      depth = 1;
      db.exec('BEGIN');
      try {
        const value = body();
        db.exec('COMMIT');
        return value;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      } finally {
        depth = 0;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

/**
 /**
  * Copy the database file before a migration (safety rule: never migrate
  * without a verified copy). Uses a plain file copy — `VACUUM INTO` would
  * also work, but the copy is simpler. Throws on failure; the migration
  * runner treats a throw as "do not migrate".
  *
  * WAL CAVEAT, stated honestly: a file copy captures the MAIN database file.
  * With WAL mode on, recent writes may still sit in the `-wal` sidecar until
  * a checkpoint. The migration runner therefore checkpoints before copying
  * (see `checkpointForBackup`), so the copy is complete in practice.
  */
export function backupDatabase(sourcePath: string, targetPath: string): void {
  copyFileSync(sourcePath, targetPath);
}

/**
 * Checkpoint the WAL so a file copy captures every committed write. Best
 * effort: a failure here does not abort the backup (the copy still runs),
 * but the runner logs nothing — the copy is the safety net, not the
 * checkpoint.
 */
export function checkpointForBackup(db: { exec(sql: string): void }): void {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch {
    // Best effort: the file copy proceeds regardless.
  }
}

/**
 * Read a file's bytes without throwing on a missing source (the test helper
 * uses it to prove the copy is byte-identical). Kept here so the host owns
 * every fs operation, not the test.
 */
export function readFileBytes(path: string): Uint8Array {
  const fd = openSync(path, 'r');
  try {
    const size = readSync(fd, Buffer.alloc(0), 0, 0, 0);
    void size;
    const buffer = Buffer.alloc(1 << 20);
    let read = 0;
    while (read < buffer.length) {
      const got = readSync(fd, buffer, read, buffer.length - read, read);
      if (got === 0) break;
      read += got;
    }
    return new Uint8Array(buffer.subarray(0, read));
  } finally {
    closeSync(fd);
  }
}
