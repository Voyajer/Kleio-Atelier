# 038 — The doctor's stage 3a checks: sqlite+FTS5, data folder, backup age

Stage 3a item 9 (STAGE-3.md: "Add checks: `node:sqlite` and FTS5 work in the
Electron runtime, the data folder is writable, the last backup's age. Same
shared module for CLI and Settings, read-only.").

## Context

The doctor (stage 2d fix item 3) already runs seven read-only checks shared by
the CLI (`kleio doctor`) and the Settings page through one IPC handler
(`IPC.doctorRun` → [`runAllChecks`](apps/desktop/src/main/doctor.ts:377)).
Stage 3a adds the data-layer checks the database work depends on, and the
stage's own rule (item 1) demands the sqlite/FTS5 proof run in the runtime the
app USES — Electron — not plain Node.

## Decision (a): three new checks in the SAME shared module

[`doctor.ts`](apps/desktop/src/main/doctor.ts) gains:

- **`node:sqlite + FTS5`** — loads `node:sqlite` (lazy require, so a runtime
  without it reports a failure instead of failing to load), opens a TEMP file
  database under the system temp dir, creates an FTS5 table, inserts and
  MATCHES a probe row, then removes the file. The probe is the doctor's own;
  the user's database is never touched.
- **`Data folder writable`** — writes and removes a probe file under the data
  dir (`KLEIO_DATA_DIR` or `~/.local/share/kleio`, the same resolution the
  main process and core host use). A missing dir is created (the app creates
  it on first run); an unwritable parent is REPORTED, never papered over.
- **`Last database backup`** — reads `<dataDir>/backups` through the core's
  `lastBackupAgeDays` (decision 037): the newest `kleio-YYYY-MM-DD.db` name
  is the record. No backups is the honest "never backed up" failure; older
  than 7 days fails with a fix (the daily keeper keeps 7).

All three are read-only about the user's data, report a fix command on
failure, and run in `runAllChecks` after the existing seven — so the CLI and
the Settings page get them through the SAME module, exactly as the stage
requires. No new IPC channel, no new UI.

## Decision (b): the injected seams stay the test surface

`DoctorOptions` gains `dataDir` (temp dir in tests — never the real data
folder), `loadNodeSqlite` (a fake loader; production lazily requires
`node:sqlite`) and `now` (the backup-age clock). The checks are pure enough
to unit test without a real database, bus or fs beyond the temp probes.

## Decision (c): the Electron-runtime proof is a real probe, not an assumption

The stage's rule is verified with a probe run inside the ACTUAL Electron
binary (`env -u ELECTRON_RUN_AS_NODE pnpm exec electron <probe>`), which
printed `ELECTRON-RUNTIME-FTS5: [{"body":"probe ok"}]` on Electron 45.8.1 —
the same proof the doctor's own check performs at runtime. The doctor check
itself runs wherever the CLI runs (Electron's Node, per decision 025), so the
in-app answer and the CLI answer come from the same runtime the app uses.

## Tests

- `apps/desktop/src/main/doctor.test.ts` (14, was 7): the ten-check list with
  the new seams injected (temp data dir, fake sqlite loader, fake clock); the
  sqlite check's load-failure and no-match paths; the data-folder check's
  pass/create/ENOTDIR paths; the backup check's never-backed-up, fresh (2
  days, pass) and stale (8 days, fail+fix) paths; the data-dir default
  (KLEIO_DATA_DIR override, then the XDG default); and the spawned-CLI test
  now expects TEN check lines (the bundle is rebuilt first so it is never
  stale).

## Rejected alternatives

- **A new IPC channel for the data checks**: the stage says "same shared
  module for CLI and Settings" — one module, one handler, no new surface.
- **Checking the REAL database file for writability**: the doctor must never
  write to (or even open for write) the user's database; a probe file in the
  folder proves the same thing.
- **Reporting the backup age as a pass when none exists**: "never backed up"
  is a failure the user must see — the daily copy is the safety net.

## What this does NOT do

- Repair anything (the doctor is read-only; the fix strings are advice).
- Check the backups' CONTENT (only their names and age).
- Run the checks on a schedule (the doctor runs on demand, CLI or Settings).
