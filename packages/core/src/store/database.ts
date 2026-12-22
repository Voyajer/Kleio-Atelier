/**
 * The database seam (stage 3a item 1).
 *
 * `@kleio/core` compiles with no Node lib and no `@types/node` (decisions
 * 008/011), so the SQL and schema live HERE — in `packages/core/src/store/` —
 * behind this small injected interface. The real `node:sqlite` binding lives
 * in `apps/desktop/src/core-host/node-sqlite-host.ts` (Electron's ABI, same
 * shape as the PtyHost and FsHost seams). Tests use the REAL implementation
 * against temp files (`apps/desktop/src/core-host/node-sqlite-host.test.ts`).
 *
 * The interface is deliberately tiny: prepare / run / get / all / exec /
 * transaction, plus `close`. Nothing else may leak through it.
 */

/** One bound parameter value. SQLite stores text, integers, reals, nulls, blobs. */
export type SqlValue = string | number | bigint | null | Uint8Array;

/** One result row, keyed by column name. */
export type SqlRow = Record<string, SqlValue>;

/** What a `run` call reports. */
export interface SqlRunResult {
  /** Rows inserted, updated or deleted by the statement. */
  changes: number;
  /** The rowid of the last insert (0 when the statement inserted nothing). */
  lastInsertRowid: number;
}

/**
 * A prepared statement. Parameter binding is positional: `?` in the SQL text,
 * values in order.
 */
export interface SqlStatement {
  /** Execute; returns the write result. Use for INSERT/UPDATE/DELETE/DDL. */
  run(...params: SqlValue[]): SqlRunResult;
  /** Execute; returns the FIRST row, or undefined. */
  get(...params: SqlValue[]): SqlRow | undefined;
  /** Execute; returns ALL rows. */
  all(...params: SqlValue[]): SqlRow[];
}

/**
 * The injected database interface (stage 3a item 1). The core owns the SQL
 * and the schema; the host owns the connection.
 */
export interface Database {
  /** Prepare a statement for repeated execution. */
  prepare(sql: string): SqlStatement;
  /**
   * Run one statement, no result needed. For DDL and pragma statements
   * (`PRAGMA ...`, `CREATE TABLE ...`).
   */
  exec(sql: string): void;
  /**
   * Run `body` inside a transaction. A throw inside `body` ROLLS BACK and
   * rethrows; a normal return COMMITs. Nested calls join the outer
   * transaction (savepoint-free: the host tracks depth).
   */
  transaction<T>(body: () => T): T;
  /** Close the database. Idempotent. */
  close(): void;
}
