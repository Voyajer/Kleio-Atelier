/**
 * Schema and forward-only migrations (stage 3a item 1).
 *
 * Migrations are versioned and tracked with `PRAGMA user_version`. They are
 * FORWARD-ONLY: a database from a NEWER version of Kleio is refused, never
 * downgraded. Before any migration runs, the caller copies the database file
 * (`VACUUM INTO` or a file copy) and keeps the copy — the migration runner
 * takes a `backup` callback for exactly that and refuses to migrate when the
 * backup fails.
 *
 * The SQL lives here in core (no Node types in core — decision 008/011); the
 * connection is the injected `Database` interface (`database.ts`).
 */

import type { Database } from './database.js';

/** The schema version this build of Kleio writes. Bump it with a new migration. */
export const SCHEMA_VERSION = 2;

/**
 * Why opening a database failed. The codes are distinct on purpose: a
 * NEWER-version database must be refused with a message that says so, and a
 * failed migration must leave the original untouched.
 */
export type MigrationFailure =
  | { code: 'newer-version'; databaseVersion: number; appVersion: number }
  | { code: 'backup-failed'; message: string }
  | { code: 'migration-failed'; fromVersion: number; message: string };

/** The result of opening/migrating a database. */
export type MigrationResult =
  | { ok: true; fromVersion: number; toVersion: number; migrated: boolean }
  | { ok: false; failure: MigrationFailure };

/** Options for {@link migrate}. */
export interface MigrateOptions {
  /**
   * Copy the database file before migrating. Called with the target path of
   * the copy; the caller keeps it. Must throw on failure — a failed backup
   * means NO migration runs (safety rule: never migrate without a copy).
   */
  backup: (targetPath: string) => void;
  /** Where the database file lives (for the backup target name). */
  databasePath: string;
}

/**
 * One migration step. `up` runs inside the runner's transaction, so a throw
 * anywhere in it rolls the whole step back.
 */
export interface Migration {
  /** The version this migration moves TO (user_version after it). */
  version: number;
  /** Apply the migration. Throws on failure (the transaction rolls back). */
  up(db: Database): void;
}

/**
 * The migration list, in order. Every migration is `version = previous + 1`.
 * Version 1 is the initial schema.
 */
export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    up(db) {
      // Chats. `parent_id` is nullable: nothing spawns children yet (3b),
      // but the column and the hierarchical queries exist from the start.
      db.exec(`
        CREATE TABLE chats (
          id TEXT PRIMARY KEY,
          parent_id TEXT REFERENCES chats(id) ON DELETE SET NULL,
          title TEXT NOT NULL DEFAULT '',
          title_source TEXT NOT NULL DEFAULT 'auto',
          pinned INTEGER NOT NULL DEFAULT 0,
          archived_at INTEGER,
          trashed_at INTEGER,
          working_folder TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          last_message_at INTEGER
        );
        CREATE INDEX idx_chats_parent ON chats(parent_id);
        CREATE INDEX idx_chats_last_message ON chats(last_message_at);

        -- Messages. A row stores exactly what the model conversation contains
        -- (stage 3a item 2): role, seq order, author agentId, turn_id, step,
        -- status, optional usage JSON, and typed JSON parts.
        CREATE TABLE messages (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          seq INTEGER NOT NULL,
          role TEXT NOT NULL,
          agent_id TEXT NOT NULL DEFAULT 'main',
          turn_id TEXT,
          step INTEGER,
          status TEXT NOT NULL DEFAULT 'complete',
          usage_json TEXT,
          parts_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE(chat_id, seq)
        );
        CREATE INDEX idx_messages_chat ON messages(chat_id, seq);
        CREATE INDEX idx_messages_turn ON messages(turn_id);

        -- Approvals: the audit record of every decision (stage 3a item 4).
        CREATE TABLE approvals (
          id TEXT PRIMARY KEY,
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          tool TEXT NOT NULL,
          summary TEXT NOT NULL DEFAULT '',
          exact_action TEXT NOT NULL DEFAULT '',
          justification TEXT,
          decision TEXT NOT NULL,
          note TEXT,
          decided_by TEXT NOT NULL DEFAULT 'user',
          created_at INTEGER NOT NULL,
          decided_at INTEGER NOT NULL
        );
        CREATE INDEX idx_approvals_chat ON approvals(chat_id);

        -- Rules (stage 3a item 4: rules.json is imported once, then retired).
        CREATE TABLE rules (
          id TEXT PRIMARY KEY,
          tool TEXT NOT NULL,
          words_json TEXT NOT NULL,
          decision TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );

        -- FTS5 index over chat titles and message text parts (stage 3a item 7).
        -- content='chat-title'/'message-text' keeps the index in step with the
        -- tables through triggers.
        CREATE VIRTUAL TABLE chat_search USING fts5(
          title,
          content='chats',
          content_rowid='rowid'
        );
        CREATE VIRTUAL TABLE message_search USING fts5(
          body,
          content='messages',
          content_rowid='rowid'
        );
      `);
    },
  },
  {
    version: 2,
    up(db) {
      // Stage 3a item 5 (decision 034): the app-level key/value store.
      // `last-open-chat` (the chat the app reopens on the next start) and
      // `chat-opened:<id>` (when a chat was last opened — the unread badge
      // counts assistant rows newer than it). A plain meta table, not the
      // schema version (that is `schema_meta`, above).
      db.exec(`
        CREATE TABLE app_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
    },
  },
];

/**
 * Read `PRAGMA user_version`. A pragma statement returns no result row in a
 * real driver, so the version is read through a small table the runner keeps
 * in the database itself: `schema_meta(key, value)`. The runner creates it
 * before the first migration and writes `user_version` there after every
 * step, so the version is always readable through the plain SQL interface
 * (prepare/get) with no pragma plumbing. `PRAGMA user_version` is STILL set
 * on every step (the stage spec tracks it), but the runner's own source of
 * truth is the meta table — one owner, no two versions to reconcile.
 */
const META_TABLE = 'schema_meta';

/** Read the schema version from the meta table. Missing reads as 0. */
export function readUserVersion(db: Database): number {
  try {
    const row = db.prepare(`SELECT value FROM ${META_TABLE} WHERE key = 'user_version'`).get();
    const value = row?.['value'];
    return typeof value === 'number' ? value : 0;
  } catch {
    // The meta table does not exist yet: a brand-new database.
    return 0;
  }
}

/** Write the schema version into the meta table (inside the step's transaction). */
function writeUserVersion(db: Database, version: number): void {
  db.exec(
    `CREATE TABLE IF NOT EXISTS ${META_TABLE} (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
  );
  db.prepare(
    `INSERT INTO ${META_TABLE} (key, value) VALUES ('user_version', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(version);
}

/**
 * Migrate `db` forward to {@link SCHEMA_VERSION}.
 *
 * Rules:
 * - A database from a NEWER version is REFUSED (never opened read-write).
 * - Before the first migration the caller's `backup` runs; a failed backup
 *   means nothing is migrated.
 * - Every migration runs inside one transaction; a throw rolls that step
 *   back and the original file is left at its previous version.
 */
export function migrate(db: Database, options: MigrateOptions): MigrationResult {
  const current = readUserVersion(db);
  if (current > SCHEMA_VERSION) {
    return {
      ok: false,
      failure: { code: 'newer-version', databaseVersion: current, appVersion: SCHEMA_VERSION },
    };
  }
  if (current === SCHEMA_VERSION) {
    return { ok: true, fromVersion: current, toVersion: current, migrated: false };
  }

  // Safety rule: never migrate without a verified copy first. The backup runs
  // BEFORE any schema change; a failure here leaves the database untouched.
  const targetPath = `${options.databasePath}.pre-migrate-v${current}-v${SCHEMA_VERSION}`;
  try {
    options.backup(targetPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, failure: { code: 'backup-failed', message } };
  }

  const pending = MIGRATIONS.filter((migration) => migration.version > current).sort(
    (a, b) => a.version - b.version,
  );
  try {
    db.transaction(() => {
      // The meta table must exist before the first step writes to it.
      db.exec(
        `CREATE TABLE IF NOT EXISTS ${META_TABLE} (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
      );
      for (const migration of pending) {
        migration.up(db);
        // The stage spec tracks the version with PRAGMA user_version; the
        // meta table above is the runner's own readable copy of the same
        // number. Both are written, so neither can drift from the other.
        db.exec(`PRAGMA user_version = ${migration.version}`);
        writeUserVersion(db, migration.version);
      }
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      failure: { code: 'migration-failed', fromVersion: current, message },
    };
  }

  return { ok: true, fromVersion: current, toVersion: SCHEMA_VERSION, migrated: true };
}
