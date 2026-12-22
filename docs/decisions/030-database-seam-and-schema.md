# Decision 030: the database seam, schema and migrations (stage 3a item 1)

## Context

Stage 3a item 1 requires SQLite via `node:sqlite` with FTS5. The core has no
Node types (decisions 008 and 011), so the SQL and schema cannot live in
`packages/core` behind a Node import. The stage spec says the SQL and schema
live in `packages/core/src/store/` behind a small injected database interface
(prepare / run / get / all / exec / transaction) that
`apps/desktop/src/core-host/` implements with `node:sqlite`; tests use the
real implementation against temp files.

Before writing any of it, the stage requires verifying — inside the Electron
runtime the app uses, not plain Node — that `node:sqlite` loads and FTS5
works. If either fails, stop and report.

## Verification (done before the code)

Probe run with the installed Electron binary under `ELECTRON_RUN_AS_NODE=1`
(the same Node runtime a `utilityProcess` uses — Electron 45.8.1, Node
24.24.0, sqlite 3.54.1):

```text
node:sqlite require: OK
FTS5 match: [{"body":"fts5 probe OK"}]
WAL pragma on :memory: -> {"journal_mode":"memory"}
```

`node:sqlite` loads, FTS5 works (a real `MATCH` query returned a row), and
the WAL pragma is accepted (a file database reports `wal`; `:memory:` reports
`memory`, which is correct SQLite behaviour). Plain Node 26 was also probed
and agrees. Neither check failed, so the stage proceeds — no library switch.

## Decision

1. **The seam is `packages/core/src/store/database.ts`**: a `Database`
   interface with `prepare` / `exec` / `transaction` / `close`, and a
   `SqlStatement` with `run` / `get` / `all`. Values are `string | number |
   bigint | null | Uint8Array` — the SQLite value domain, nothing more. The
   real binding is `apps/desktop/src/core-host/node-sqlite-host.ts`
   (`DatabaseSync`), the same injected shape as PtyHost (decision 011) and
   FsHost (decision 017(c)).
2. **The schema lives in `packages/core/src/store/migrations.ts`** as a list
   of forward-only `Migration` steps. Version 1 creates `chats`, `messages`,
   `approvals`, `rules` and the two FTS5 tables (`chat_search`,
   `message_search`). `SCHEMA_VERSION` is the version this build writes.
3. **The version is tracked with `PRAGMA user_version` (the stage spec) AND a
   `schema_meta` table.** Reason: a pragma statement returns no result row
   through a plain SQL interface, so the runner cannot read the version back
   through `prepare().get()`. The runner writes BOTH on every step — the
   pragma (the spec's tracking mechanism, readable by any SQLite tool) and
   the meta table (the runner's own readable copy). One owner each, no drift:
   the pragma is written from the same loop iteration that writes the meta
   row, inside the same transaction.
4. **A database from a newer version is REFUSED** (`newer-version`), never
   opened read-write and never downgraded. The refusal happens before any
   backup or schema change.
5. **A backup is taken before every migration and kept.** The runner calls
   the injected `backup(targetPath)` callback before the first schema change;
   a failed backup means NOTHING is migrated (`backup-failed`). The host's
   implementation is a plain file copy (`backupDatabase`), preceded by a WAL
   checkpoint (`checkpointForBackup`) so the copy captures committed writes —
   the WAL caveat is stated in the host's comment rather than hidden.
6. **A failed migration rolls back and leaves the original untouched.** Each
   step runs inside the host's `transaction`; a throw rolls the step back and
   the version stays where it was. The test for this uses a migration that
   throws halfway and asserts the rollback and the unchanged version.
7. **WAL mode and foreign keys ON are set at open** by the host
   (`DEFAULT_PRAGMAS`), per the stage spec. Tests may override the pragmas
   for a temp file.
8. **IDs are UUIDv7** (`packages/core/src/store/ids.ts`), time-ordered so ids
   sort by creation and B-tree inserts stay append-only. Pure JS with an
   injected clock and random source (no Node types in core); `isUuidv7`
   validates ids read back from storage.
9. **Times are integer milliseconds** everywhere (INTEGER columns; the schema
   test asserts no TEXT/REAL time columns).

## Rejected alternatives

- **`better-sqlite3` or another library**: the stage spec names `node:sqlite`
  and forbids a silent switch. Not considered further.
- **Reading the version only from `PRAGMA user_version`**: not readable
  through the plain SQL interface (a pragma returns no row), which is why the
  meta table exists. The pragma is still written because the spec names it.
- **`VACUUM INTO` for the backup**: works, but a file copy plus a WAL
  checkpoint is simpler and equally complete; the comment in the host says
  which one is used so the next reader is not surprised.
- **Savepoints for nested transactions**: the core only nests through the
  runner's own paths, so a nested call joins the outer transaction by depth
  counting. Savepoints would add machinery no caller needs yet.

## Consequences

- The core still compiles with no Node lib and no `@types/node`; the desktop
  host owns the connection.
- Migrations are forward-only and every earlier version migrates up; a future
  version bump adds one `Migration` entry and bumps `SCHEMA_VERSION`.
- The `schema_meta` table is part of the schema from version 1; dropping it
  is a corruption, not a migration.
