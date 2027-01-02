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
export const SCHEMA_VERSION = 17;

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
  {
    version: 3,
    up(db) {
      // Stage 3a item 7: the FTS5 index must stay IN STEP with the tables it
      // indexes — edits, deletes and the lazy chat row must keep it correct
      // without application code remembering to update it. Triggers do that.
      //
      // The message index covers the TEXT parts only (user and assistant text;
      // tool output is excluded by default, reasoning excluded — the stage's
      // own rule). parts_json is an array of typed parts, so the trigger
      // indexes a row only when it has a text part: role + the concatenated
      // text. A row with no text part indexes nothing (it stays out of the
      // index, which is correct — there is nothing to find in it).
      //
      // The title index covers the chats.title column (empty titles index as
      // the empty string, which FTS5 treats as no tokens — honest).
      db.exec(`
        CREATE TRIGGER chats_ai AFTER INSERT ON chats BEGIN
          INSERT INTO chat_search (rowid, title) VALUES (new.rowid, new.title);
        END;
        CREATE TRIGGER chats_ad AFTER DELETE ON chats BEGIN
          INSERT INTO chat_search (chat_search, rowid, title)
            VALUES ('delete', old.rowid, old.title);
        END;
        CREATE TRIGGER chats_au AFTER UPDATE OF title ON chats BEGIN
          INSERT INTO chat_search (chat_search, rowid, title)
            VALUES ('delete', old.rowid, old.title);
          INSERT INTO chat_search (rowid, title) VALUES (new.rowid, new.title);
        END;

        CREATE TRIGGER messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO message_search (rowid, body)
            SELECT new.rowid,
                   (SELECT group_concat(j1.value, ' ')
                      FROM json_each(new.parts_json) j1
                     WHERE json_extract(j1.value, '$.kind') = 'text')
            WHERE EXISTS (
              SELECT 1 FROM json_each(new.parts_json) j2
               WHERE json_extract(j2.value, '$.kind') = 'text'
            );
        END;
        CREATE TRIGGER messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO message_search (message_search, rowid, body)
            SELECT 'delete', old.rowid,
                   (SELECT group_concat(j1.value, ' ')
                     FROM json_each(old.parts_json) j1
                    WHERE json_extract(j1.value, '$.kind') = 'text')
             WHERE EXISTS (
               SELECT 1 FROM json_each(old.parts_json) j2
                WHERE json_extract(j2.value, '$.kind') = 'text'
             );
        END;
        CREATE TRIGGER messages_au AFTER UPDATE OF parts_json ON messages BEGIN
          INSERT INTO message_search (message_search, rowid, body)
            SELECT 'delete', old.rowid,
                   (SELECT group_concat(j1.value, ' ')
                     FROM json_each(old.parts_json) j1
                    WHERE json_extract(j1.value, '$.kind') = 'text')
             WHERE EXISTS (
               SELECT 1 FROM json_each(old.parts_json) j2
                WHERE json_extract(j2.value, '$.kind') = 'text'
             );
          INSERT INTO message_search (rowid, body)
            SELECT new.rowid,
                   (SELECT group_concat(j1.value, ' ')
                     FROM json_each(new.parts_json) j1
                    WHERE json_extract(j1.value, '$.kind') = 'text')
            WHERE EXISTS (
              SELECT 1 FROM json_each(new.parts_json) j2
               WHERE json_extract(j2.value, '$.kind') = 'text'
            );
        END;
      `);
      // Rebuild both indexes from the rows that already exist (the migration
      // runs on a database that may already hold chats and messages — the
      // import path and the tests both hit this).
      db.exec(`
        INSERT INTO chat_search (rowid, title)
          SELECT rowid, title FROM chats WHERE title <> '';
        INSERT INTO message_search (rowid, body)
          SELECT m.rowid,
                 (SELECT group_concat(j1.value, ' ')
                    FROM json_each(m.parts_json) j1
                   WHERE json_extract(j1.value, '$.kind') = 'text')
            FROM messages m
           WHERE EXISTS (
             SELECT 1 FROM json_each(m.parts_json) j2
              WHERE json_extract(j2.value, '$.kind') = 'text'
           );
      `);
    },
  },
  {
    version: 4,
    up(db) {
      // Stage 3b fix pass item 2 (decision 042): swipe candidates storage.
      // Add parent_id and is_active columns to support swipe groups.
      // - parent_id: the id of the "turn group" this message belongs to (NULL for normal messages)
      // - is_active: 1 for the active candidate, 0 for non-active, NULL for normal messages
      db.exec(`
        ALTER TABLE messages ADD COLUMN parent_id TEXT;
        ALTER TABLE messages ADD COLUMN is_active INTEGER;
        CREATE INDEX idx_messages_parent ON messages(parent_id);
      `);
    },
  },
  {
    version: 5,
    up(db) {
      // Stage 3b fix pass item 3: move markdown/raw toggle from localStorage to database.
      // Add a markdown_toggle column to the messages table to persist the per-message
      // "render as markdown / show raw" preference in the database.
      db.exec(`
        ALTER TABLE messages ADD COLUMN markdown_toggle INTEGER;
      `);
    },
  },
  {
    version: 6,
    up(db) {
      // Stage 3e item 1: the chat state columns. Each chat carries a small
      // state that TIGHTENS what the agent may do (read-only, careful,
      // away). The state only ever restricts or queues; it never grants
      // anything beyond the user's rules and the character's own permissions
      // (STAGE-3.md part 3e intro). `memory_off` is stored now and takes
      // effect when memory arrives in stage 4; it has no toggle yet.
      db.exec(`
        ALTER TABLE chats ADD COLUMN attendance TEXT NOT NULL DEFAULT 'present';
        ALTER TABLE chats ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE chats ADD COLUMN careful INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE chats ADD COLUMN memory_off INTEGER NOT NULL DEFAULT 0;
      `);
    },
  },
  {
    version: 7,
    up(db) {
      // Stage 3e item 5: the approvals queue for away chats. A call that would
      // ask for approval does not wait: it returns immediately and the request
      // is kept in a queue for that chat. The queue survives a restart (stored
      // here with status 'queued'). When the user returns, they can dismiss
      // queued requests or create Always rules from them; approving does not
      // resume anything (there is deliberately no Approve button).
      db.exec(`
        ALTER TABLE approvals ADD COLUMN status TEXT NOT NULL DEFAULT 'decided';
        ALTER TABLE approvals ADD COLUMN queued_at INTEGER;
        ALTER TABLE approvals ADD COLUMN call_id TEXT;
        ALTER TABLE approvals ADD COLUMN rule_suggestion_json TEXT;
        ALTER TABLE approvals ADD COLUMN segments_json TEXT;
      `);
    },
  },
  {
    version: 8,
    up(db) {
      // Stage 3e fix pass (item 3): when an `/away [duration]` ends. `/away 30m`
      // parses the duration and the spec says the away state "expires on its
      // own" — the end instant has to survive a restart, so it is stored WITH
      // the chat rather than kept only in a timer. NULL (the default) means no
      // expiry: away lasts until a user message or `/away` again, which is
      // exactly what a plain `/away` means.
      //
      // The column is nullable and NOT NULL-free by design: an absent expiry is
      // the honest "no end time", never a guessed instant.
      db.exec(`
        ALTER TABLE chats ADD COLUMN away_until INTEGER;
      `);
    },
  },
  {
    version: 9,
    up(db) {
      // Stage 4a item 1: the memories table and FTS5 search. Memories carry
      // content, subject, scope (global or agent), agent id, core flag (a small
      // set of core facts rides every request), source chat id, and created /
      // updated times. The FTS5 index over content stays in step with the table
      // through triggers (stage 3a item 7 pattern).
      db.exec(`
        CREATE TABLE memories (
          id TEXT PRIMARY KEY,
          content TEXT NOT NULL,
          subject TEXT NOT NULL,
          scope TEXT NOT NULL DEFAULT 'agent',
          agent_id TEXT,
          core INTEGER NOT NULL DEFAULT 0,
          source_chat_id TEXT REFERENCES chats(id) ON DELETE SET NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_memories_scope ON memories(scope);
        CREATE INDEX idx_memories_agent ON memories(agent_id);
        CREATE INDEX idx_memories_core ON memories(core);
        CREATE INDEX idx_memories_source_chat ON memories(source_chat_id);

        CREATE VIRTUAL TABLE memory_search USING fts5(
          content,
          content='memories',
          content_rowid='rowid'
        );

        CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memory_search (rowid, content) VALUES (new.rowid, new.content);
        END;
        CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memory_search (memory_search, rowid, content)
            VALUES ('delete', old.rowid, old.content);
        END;
        CREATE TRIGGER memories_au AFTER UPDATE OF content ON memories BEGIN
          INSERT INTO memory_search (memory_search, rowid, content)
            VALUES ('delete', old.rowid, old.content);
          INSERT INTO memory_search (rowid, content) VALUES (new.rowid, new.content);
        END;
      `);
    },
  },
  {
    version: 10,
    up(db) {
      // Stage 4a item 3: the core fact set is fixed at chat start
      // (prompt-cache stability — "new ones only in new chats"). The set must
      // survive a restart, so the chat's captured core fact IDS are stored on
      // the chat row as a JSON array. NULL means "not captured yet"; an
      // empty array ("[]") means "captured with no core facts" — the two are
      // distinct states (a chat that started with memory off keeps NULL).
      db.exec(`
        ALTER TABLE chats ADD COLUMN core_fact_ids TEXT;
      `);
    },
  },
  {
    version: 11,
    up(db) {
      // Stage 4a bug fix 1: an agent-scope memory MUST carry the agent id —
      // a row with scope 'agent' and no agent id is invisible to listCore
      // (global core + the agent's own core), so a memory saved through the
      // Memory page (which passed no agent id) never rode the next chat. The
      // store now defaults the agent id on save; this gives the EXISTING
      // rows the same id ("main" — the service's agent id in production).
      // Rows that already carry an id keep it; global rows stay NULL. The
      // UPDATE is idempotent, so a re-run is a no-op.
      db.exec(`
        UPDATE memories SET agent_id = 'main' WHERE scope = 'agent' AND agent_id IS NULL;
      `);
    },
  },
  {
    version: 12,
    up(db) {
      // Stage 4a bug fix 2: search matches words in any order and searches the
      // SUBJECT too. The index is rebuilt as a plain (non-external-content)
      // FTS5 table over content + subject, so a subject-only hit is findable;
      // the triggers are rebuilt to write both columns and to stay correct on
      // a subject edit. The old content-only external-content table is
      // dropped with its triggers.
      db.exec(`
        DROP TRIGGER IF EXISTS memories_ai;
        DROP TRIGGER IF EXISTS memories_ad;
        DROP TRIGGER IF EXISTS memories_au;
        DROP TRIGGER IF EXISTS memories_as;
        DROP TABLE IF EXISTS memory_search;
        CREATE VIRTUAL TABLE memory_search USING fts5(
          content,
          subject
        );
        CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN
          INSERT INTO memory_search (rowid, content, subject) VALUES (new.rowid, new.content, new.subject);
        END;
        CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
          INSERT INTO memory_search (memory_search, rowid, content, subject)
            VALUES ('delete', old.rowid, old.content, old.subject);
        END;
        CREATE TRIGGER memories_au AFTER UPDATE OF content, subject ON memories BEGIN
          INSERT INTO memory_search (memory_search, rowid, content, subject)
            VALUES ('delete', old.rowid, old.content, old.subject);
          INSERT INTO memory_search (rowid, content, subject) VALUES (new.rowid, new.content, new.subject);
        END;
      `);
      // Rebuild the index from the current rows (the store writes the index
      // through these triggers, never directly — same contract as migration 9).
      db.exec(`
        INSERT INTO memory_search (rowid, content, subject)
          SELECT rowid, content, subject FROM memories;
      `);
    },
  },
  {
    version: 13,
    up(db) {
      // Stage 4a bug fix 3: migration 12 created memory_search as a plain (non-external-content)
      // FTS5 table, but its delete and update triggers still used the INSERT ... VALUES ('delete', ...)
      // form, which only works for external-content or contentless tables. This migration replaces
      // those triggers with the correct plain-table form: DELETE FROM ... and INSERT INTO ... (rowid, ...).
      db.exec(`
        DROP TRIGGER IF EXISTS memories_ad;
        DROP TRIGGER IF EXISTS memories_au;
        CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN
          DELETE FROM memory_search WHERE rowid = old.rowid;
        END;
        CREATE TRIGGER memories_au AFTER UPDATE OF content, subject ON memories BEGIN
          DELETE FROM memory_search WHERE rowid = old.rowid;
          INSERT INTO memory_search (rowid, content, subject) VALUES (new.rowid, new.content, new.subject);
        END;
      `);
      // Rebuild the index from the memories table (the store writes the index
      // through these triggers, never directly — same contract as migration 12).
      db.exec(`
        DELETE FROM memory_search;
        INSERT INTO memory_search (rowid, content, subject)
          SELECT rowid, content, subject FROM memories;
      `);
    },
  },
  {
    version: 14,
    up(db) {
      // Stage 4 follow-up item 4: the honest incomplete-cause. An assistant
      // row stored `incomplete` used to say only "cut short" — the UI could
      // not tell a user stop from a loop stop from a restart, so every
      // marker claimed the restart. The column stores the cause for every
      // incomplete row written from now on: 'stopped' (the user pressed
      // Stop), 'loop' (loop detection cut it) or NULL for a cause the
      // writer could not know (a row left behind by a kill — the restart
      // case, which is also the honest default for rows this migration
      // already created). The marker text reads from it, and it survives a
      // restart because it lives ON the row.
      db.exec(`
        ALTER TABLE messages ADD COLUMN incomplete_cause TEXT;
      `);
    },
  },
  {
    version: 15,
    up(db) {
      // Stage 4b item 4: the summary compaction store and the context pins.
      //
      // `chat_summaries` holds the summary of the messages a chat compacted,
      // STORED BESIDE the history (DESIGN.md: "It changes only what is sent;
      // keep the full history and store the summary beside it"). The full
      // history never changes; the summary is a RECORD the next request sends
      // in place of the covered messages, after the system layers. One row per
      // chat (the latest summary), keyed by chat id.
      //
      // `chats.context_pinned_json` holds the pins the context panel (item 5)
      // stores: a JSON array of {rowId?, callId?, attachmentName?} entries —
      // items that survive pruning and summarising. NULL means no pins.
      db.exec(`
        CREATE TABLE chat_summaries (
          chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
          covered_seq INTEGER NOT NULL,
          summary TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        ALTER TABLE chats ADD COLUMN context_pinned_json TEXT;
      `);
    },
  },
  {
    version: 16,
    up(db) {
      // Stage 4b fix pass item 4: the context removals store.
      //
      // "Remove from context" takes a message OUT of what the NEXT request
      // carries WITHOUT deleting it from the history — the message stays in
      // the chat and the removal is a MARK the request builder reads. A tool
      // call is removed together with its result (never orphaned), and the
      // removal is undoable (undoing re-rides the message). One row per
      // removed message, keyed by (chat, row id).
      db.exec(`
        CREATE TABLE chat_context_removals (
          chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
          row_id TEXT NOT NULL,
          removed_at INTEGER NOT NULL,
          PRIMARY KEY (chat_id, row_id)
        );
      `);
    },
  },
  {
    version: 17,
    up(db) {
      // Fix item 2: the summary records the EXACT rows it covers.
      //
      // The old `covered_seq` is a RANGE: every row with seq <= coveredSeq is
      // "covered". But a summary is made from the covered slice with PINNED
      // rows EXCLUDED (a pin is never summarised), so the range can claim a
      // row the summary never included — and after unpinning, that row was
      // then in NEITHER the summary NOR the request (the request builder
      // skipped it as "covered", yet it was never summarised). The new
      // `covered_row_ids` column records the rows the summary ACTUALLY
      // covers, in order, as a JSON array. NULL means "recorded by an older
      // build" — the seq-range rule still applies to such a row (backward
      // compatibility).
      db.exec(`
        ALTER TABLE chat_summaries ADD COLUMN covered_row_ids TEXT;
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
    const value = row?.value;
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
