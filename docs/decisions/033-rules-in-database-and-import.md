# 033 — Rules live in the database; rules.json is imported once and retired

Stage 3a item 4. Implements STAGE-3.md item 4: the per-chat working folder
persists (done in item 3, decision 032 — `chats.working_folder`, read back on
restart), `rules.json` is imported once into the `rules` table and retired,
the rules store / rules UI / Always-Never flow keep working on the database,
and approval decisions are recorded for audit. `settings.json` and the keyring
stay as they are.

## Context

Before stage 3a the Always/Never rules lived in `<userData>/rules.json`, owned
by the main process (decision 023): the core kept an in-memory store, the main
process persisted every snapshot it received, and the core loaded the file once
at startup through `apply-rules`. Stage 3a moves the rules into the database's
`rules` table (decision 030's schema, created in item 1). The rules store, the
rules UI and the Always/Never flow must keep working on top of the database
without a protocol change — the UI sends the same commands and reads the same
results.

## Decision (a): a DB-backed RuleStore behind the SAME interface

`packages/core/src/store/db-rules.ts` implements the existing `RuleStore`
interface (`packages/core/src/approvals/rules.ts`) over the `rules` table:

- No in-memory cache. Every read is a query (`SELECT ... ORDER BY rowid`),
  every mutation a write followed by a read-back through a dedicated
  `WHERE id = ?` statement. A mutation and a later read therefore always agree
  — there is no copy to drift.
- Ids: file-imported rules keep their original string ids (the UI refers to
  rules by id); a rule created through the store gets a UUIDv7 (decision 030's
  id rule). The id generator's clock is the SAME injected clock as
  `created_at`, so a test's fixed clock cannot hand two rules the same id (a
  real bug the item-4 probe caught: two rules in the same millisecond collided
  on one id, and the second row silently replaced the first).
- `check` reuses the in-memory store's precedence logic (never beats always,
  every command in a compound line must match) by seeding a throwaway store
  with the queried rows — the parser stays in ONE place (`rules.ts`).
- `replace()` (the load/import path) runs `DELETE FROM rules` + INSERTs inside
  one transaction. A corrupt `words_json` row parses to an empty word list:
  the rule matches nothing, so the check asks — the safe direction (a corrupt
  row never blocks a command).
- The store is selected in `createAgentService`: an injected `rules` store
  wins; else when the host supplied a `database` the DB store; else the
  in-memory store with the `onChange` hook (the no-database fallback keeps the
  old file-persistence path intact).

## Decision (b): the import runs in the core host, BEFORE the service is created

`apps/desktop/src/core-host/rules-import.ts` reads and validates
`<userData>/rules.json` with the same zod schema the main process's `saveRules`
writes (kept in sync; a mismatch fails the import, never guesses), writes every
rule into the `rules` table keeping the file's ids inside one transaction (the
table starts empty for a fresh database, so this is a plain insert; a table
that somehow already holds rows is replaced — the file wins, once), then
RENAMEs the file to `rules.json.migrated`.

- The rename IS the marker: a second run finds no `rules.json` and does
  nothing. The migrated copy is kept for the user, never re-imported.
- A missing file is a no-op. A corrupt or schema-invalid file is left ALONE
  (not renamed, nothing imported) — the main process still reports the load
  problem through `apply-rules`, and the file survives for the user to see.
- The import runs in the core host (the utility process owns the database
  seam) before `createAgentService`, so the rules table holds the imported
  rules before any command can act on them.
- The legacy userData path is resolved in the host the same way the main
  process resolves it: `KLEIO_USER_DATA_DIR` override, else
  `$XDG_CONFIG_HOME`/`$HOME/.config` + `/kleio` (verified with the
  path probe against the real binary, decision 023).

## Decision (c): the main process stops reading and writing rules.json

`apps/desktop/src/main/index.ts` no longer imports the rules file helpers or
sends `apply-rules` at startup. The rules file's only remaining role is the
one-time import above; after that the database is the single source of truth
for rules. The `onRulesChange` hook (the main process persists snapshots) is
now used only by the no-database fallback store, so a host without a database
keeps the old behaviour.

## Decision (d): the working folder and the approvals audit ride the database

- The per-chat working folder (decision 018(g)) is stored in
  `chats.working_folder` (item 3) and read back when the chat state is
  created. `get-state` carries it as an optional `workingFolder` field
  (`stateResultSchema`), applied by the UI store ONLY when present — absent
  means the chat never set one and the store shows nothing (never a guessed
  default). The `working-folder-changed` event path is untouched.
- Approval decisions are recorded for audit in the `approvals` table (item 3's
  hook, completed here): a `request` inserts a `pending` row (request id = row
  id), a resolution updates it in place to the real decision, note, decider
  (`user`) and `decided_at`. A refused (Never-rule) line writes NO audit row —
  the registry never registers it. Tests read the stored rows, not events.

## Decision (e): settings.json and the keyring stay

The settings file and the keyring are untouched by this item: the database
holds only conversation state, rules and the approvals audit. No secret ever
enters the database or logs (stage safety rule).

## Rejected alternatives

- **Import inside a migration step**: the import needs Node fs (the file
  lives in userData, outside the data dir) and the migration runner's
  transaction already wraps schema changes; a file rename inside it would be
  half-atomic at best. The host runs it before the service instead.
- **Keep writing rules.json alongside the table**: two sources of truth that
  can drift; the stage says the file is imported ONCE and retired.
- **A second RuleStore implementation with its own parser**: the precedence
  logic would live in two places. The DB store seeds the in-memory store for
  `check` — one parser, one precedence.

## Consequences

- The rules UI, the Always/Never flow and the rule commands are unchanged on
  the wire; a host with a database now persists rules in the table.
- A user upgrading from a file-based install keeps their rules: the import
  runs once, the file is retired to `rules.json.migrated`, and a second run
  never re-imports.
- The `apply-rules` command stays in the protocol (the no-database fallback
  still uses it); the main process simply no longer sends it at startup.
