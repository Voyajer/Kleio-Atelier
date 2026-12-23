# 037 — The 30-day trash purge and the daily database backups

Stage 3a item 8 (STAGE-3.md: "Trash is restorable and purged after 30 days at
startup (tested with a fake clock); delete forever removes messages, approvals
and (later) attachment files. A database copy once a day when Kleio runs,
keeping 7.").

## Context

Trash became restorable in item 5 (decision 034): `trash-chat` sets
`trashed_at`, `restore` clears it, and the messages stay. A restorable trash
that is never cleaned grows forever, and DESIGN.md §12 fixes the rule: "trash
purged after 30 days". The daily copy (DESIGN.md §12: "a daily copy keeping
seven") is the app's own safety net next to the migration backup that
decision 030 already mandates.

Two questions had to be decided: WHERE the purge and the copy run (startup
versus a timer), and WHO owns the file operations (the core has no Node fs —
decisions 008 and 017).

## Decision (a): the purge runs at startup, in the service's own startup block

The purge is one SQL statement
(`DELETE FROM chats WHERE trashed_at IS NOT NULL AND trashed_at <= ?`,
[`purgeTrashed`](packages/core/src/store/db-chats.ts:246)) and it runs ONCE at
service creation, right after the crash-recovery pass
([`agent-service.ts`](packages/core/src/agent/agent-service.ts:536)). Rationale:

- Startup is the only moment the app can be sure nothing else is reading or
  writing chat rows (no turn is in flight before the first command).
- No timer: a purge that fires while a turn is running would race the turn's
  own writes. The stage says "at startup", and that is what is built.
- The cutoff is `now - 30 days` with `now` injected
  (`AgentServiceOptions.now`), so the boundary is proven with a fake clock in
  tests — the stage's own rule ("tested with a fake clock").
- A chat RESTORED before the purge ran has `trashed_at = null` and is never
  touched (the restore wins, forever). The boundary is inclusive
  (`trashed_at <= cutoff`): exactly 30 days old is purged.
- The FK cascade (messages, approvals) and the FTS5 delete triggers (item 7)
  clean every dependent row — the same cascade delete-forever relies on.

## Decision (b): the copy is once a day, name-stamped, keep 7 — the host owns the fs, the core owns the bookkeeping

[`createBackupKeeper`](packages/core/src/store/backups.ts:60) is pure
bookkeeping over an injected file host (no Node imports, decision 008): it
decides WHEN to copy (today's `kleio-YYYY-MM-DD.db` — a UTC day stamp —
already exists → no second copy) and WHICH copies to prune (the newest 7 by
name, `BACKUP_KEEP`). The real file operations live in
[`database-backup.ts`](apps/desktop/src/core-host/database-backup.ts)
(`copyFileSync`, `mkdirSync`, `readdirSync`, `rmSync`), wired in
[`core-host/index.ts`](apps/desktop/src/core-host/index.ts:158) right after
the database opens, under `<dataDir>/backups`.

- The name stamp is the once-a-day rule's single source of truth: no separate
  "last backup" state to lose. A restart the same day copies nothing.
- Pruning runs even when today's copy already exists (older copies may have
  piled up while the app was off).
- A failed copy is logged and the app runs on: the daily copy is a safety
  net, not a startup gate. The MIGRATION backup (decision 030) is the one
  that must succeed before a schema change.
- The listing only recognises `kleio-YYYY-MM-DD.db` names, so a foreign file
  in the backups dir is never pruned.

## Decision (c): the doctor gets the backup age for free

[`lastBackupAgeDays`](packages/core/src/store/backups.ts:101) counts from the
newest backup name's stamp (UTC); no backups is the honest `undefined`
("never backed up"). Item 9 (the doctor) consumes it read-only — the same
shared module for CLI and Settings, as the stage requires.

## Tests

- `packages/core/src/store/backups.test.ts` (8): the once-a-day boundary with
  a fake clock, a new day copies again, keep-7 removes the two oldest of 9,
  pruning runs when today's copy exists, a copy failure throws, and the age
  tests (none → undefined, counts from newest, unparseable → undefined).
- `packages/core/src/store/db-chats.test.ts` (3, purgeTrashed): cutoff
  deletes old keeps fresh, a restored chat is never purged, nothing trashed
  is a no-op.
- `apps/desktop/src/core-host/db-history.test.ts` (5, REAL temp database):
  a chat trashed 31 days ago is purged at startup with the fake clock (row
  AND messages cascade; the fresh chat stays), exactly-30-days is purged at
  the boundary, 29 days survives, a restored chat never goes, and a database
  with nothing trashed is untouched.
- `apps/desktop/src/core-host/database-backup.test.ts` (5, REAL temp files):
  the copy is a real file with the source's content and the day-stamped name,
  a second call the same day copies nothing, a new day copies again, the
  prune keeps the newest 7, and a foreign file is left alone.

## Rejected alternatives

- **A timer that purges while running**: races an in-flight turn's writes and
  contradicts "at startup". Rejected.
- **A per-hour or per-launch copy**: the stage says once a day; a copy per
  launch would fill the keep-7 window in a week of restarts.
- **`VACUUM INTO` for the daily copy**: works, but a plain file copy after a
  WAL checkpoint is simpler and matches the migration backup
  (`backupDatabase`). Not needed here — the daily copy is a snapshot, not a
  migration precondition.
- **Storing `last_backup_at` in the database**: two sources of truth for a
  rule the file names already express. The name stamp IS the state.

## What this does NOT do

- Attachment-file cleanup on delete-forever (the stage says "later" — 3c).
- A backup ROTATION beyond 7 copies, or a backup of anything but the database.
- Purging mid-session (startup only) — a chat trashed today survives until
  the next start 30 days later, which is the honest reading of the spec.
