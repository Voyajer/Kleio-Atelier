# Decision 017: the file-tools boundary, read approval, and the fingerprint registry (stage 2c item 5)

## Context

STAGE-2.md Part 2c item 5 asks for `file_read` and `file_edit` tools: read
(path, optional line range, size cap with a "read more" hint), edit
(exact-match replace with a unique-match requirement and a diff shown in the
approval box, backup under `~/.local/share/kleio/backups/` before editing,
refuse to overwrite a file that changed on disk since the agent last read it).
DESIGN.md §10 (Files tab): "backup before edit for undo, never overwrite a
file the user changed". DESIGN.md §12: "File contents are marked as not
necessarily from the user". The addendum's "Default trust" line says:
"Everything asks at first: every command and every file edit. … Reads can
become auto later."

Decision 012(b) already fixed the rules file_edit must honour: the diff is
computed in core at request time and shown in the approval box; the edit
applies ONLY if the file is still byte-identical to what the diff was
computed from; the diff is plain text, capped with ONE honest "diff truncated"
line; when the diff is too large to show the edit is refused.

Two boundaries had to be chosen before code: where the fs operations live
(core has no Node lib, decision 008), and where the per-chat "last read"
fingerprint lives (the file tools share state).

## Decision (a): file_read asks for approval in 2d — reads can pull secrets into context (REVERSED from 2c; REVERSED AGAIN in stage 2g item 9; REVERTED BACK in stage 2h item 1 — reads ask again)

**Reversed in stage 2d item 1** (commit f4c5dc6). The original 2c reasoning was:

> The addendum's default-trust line is read literally: the things that ask at
> first are "every command and every file edit". A READ is neither a command nor
> an edit — it changes nothing on disk — and the same line says "Reads can
> become auto later", which only makes sense if reads are not already gated.

That reading missed the exfiltration path: **a read pulls file contents into
the model's context**. A secret in a file becomes part of the conversation and
can be sent to a remote model or logged. The addendum's "Reads can become auto
later" anticipated this — reads are not safe to auto-approve by default.

So `file_read` became `approval: 'always'`, same as `file_edit` and terminal.
The file path is the `exactAction` (shown in the approval box). The flag stays
explicit so the choice is visible in the definition a reviewer reads.

The addendum's "Everything asks at first: every command and every file edit"
is read as a MINIMUM, not a maximum: commands and edits are the things that
must ask; reads may also ask when they carry risk (secrets, credentials).

**Reversed AGAIN in stage 2g item 9** (per-action approval table). The 2d
reversal over-corrected: gating EVERY read made the approval box noise —
routine observations (the terminal's `list` and `read`, a file read the agent
needs to answer the user) each cost the user a click, and a user clicking
Approve on every read trains approval fatigue, which is the real risk. The
stage-2g trust table is now PER ACTION:

- **Asks (state changes):** terminal `open` / `run` / `send_input` /
  `interrupt` / `close`; `file_edit` (the diff is shown, decision 012(b)).
- **Does NOT ask (pure observations):** terminal `list` and `read`;
  `file_read`.

The exfiltration path from the 2d reasoning is real but it is NOT an
approval-gate problem: a read that pulls a secret into context does the same
damage with or without a banner the user has learned to auto-approve. What
actually bounds it is the read's own envelope (contents are marked as not
necessarily from the user, DESIGN.md §12), the size cap, and the audit trail
(the read is in the history like every tool result). An observation that
needs no permission cannot be approved into doing harm — there is no action
to approve beyond the read itself.

`file_read` is now `approval: 'never'` again, and the terminal tool expresses
the same table per action through the registry's new `approvalFor` seam
(`approval` stays tool-level; `approvalFor` answers per action, and absent
means the tool-level field decides — every existing tool is unchanged).

**REVERTED BACK in stage 2h item 1: the 2g reversal is undone — file_read
asks again.** The user never asked for the 2g change: "the default trust is
that everything that runs a command or touches a file asks, including
file_read (decision 017(a) as of stage 2d)." The approval-fatigue argument
in the 2g reasoning was the agent's, not the user's; the exfiltration path
the 2d reversal named (a read pulls file contents into the model's context,
and a secret in a file becomes part of the conversation) stands, and it is
exactly what the 2d reversal was about. So `file_read` is back to
`approval: 'always'`: the read goes through the REAL approvals registry, the
approval box names the exact path being read (the resolved path for a
relative one — the `approvalText` seam composes it), and the file is NOT
read until the user approves. The terminal tool's per-action `approvalFor`
seam (the 2g table for terminal `list`/`read`) is untouched — only
`file_read`'s gate is restored.

## Decision (b): the fingerprint registry lives in the file-tools factory, keyed per chat

`createFileTools()` returns `{ read, edit }` tool definitions sharing ONE
`FileState` created inside the factory: a `Map<chatId, Map<realpath, Fingerprint>>`.
The fingerprint is `{ hash, size, mtimeMs }` over the file's REAL (realpath-
resolved) content; `file_read` registers it after a successful read, and
`file_edit` verifies it at apply time (in ADDITION to the diff-integrity
check — they are related but distinct: the fingerprint compares "what the
agent saw when it read" against "what is on disk now"; the diff-integrity
check compares "what the diff was computed from" against "what is on disk
now", decision 012(b)(2)).

It lives in the factory (not in the registry, not in the service) because:
the tools are the only readers/writers of it; one factory instance is built
per service and its registries are per chat, so the map's chat key is the
only per-chat dimension; and a `FileState` object keeps the shared state
injectable and testable (the unit tests construct it directly). The registry
is keyed by REALPATH so a symlink and its target share one fingerprint —
the changed-on-disk check must not be bypassable by editing through a link.

## Decision (c): the fs-host interface — the SAME injection shape as PtyHost (decision 011)

Core cannot import `node:fs` (decision 008: no Node lib in core). The fs
operations (read, stat, realpath, write-temp, rename, chmod, backup, hash)
go through an injected `FsHost` interface in
`packages/core/src/tools/fs-host.ts`, implemented in
`apps/desktop/src/core-host/node-fs-host.ts` with real `node:fs` and injected
into `createAgentService({ fs })`. Core's access is NOT wider than the
interface: no pid, no env, no directory listing, no delete, no create. The
interface is deliberately tiny:

- `realpath(path)` — resolve symlinks before any check.
- `stat(path)` — `{ size, mtimeMs, mode }` or a not-found/other error.
- `readText(path, maxBytes)` — the file's utf8 text, refusing when the file
  is over `maxBytes` (the caller enforces the cap) or when it contains a NUL
  byte (binary refusal).
- `hashText(path)` — the whole file's sha256 hex (the diff-integrity and
  fingerprint fingerprint).
- `backupFile(path, backupsDir)` — copy the file under the backups dir and
  return the backup path (see (d)).
- `writeTempThenRename(path, content, mode)` — the ATOMIC edit write: a temp
  file in the SAME folder, written, chmod'd to the original mode, then
  renamed over the original. One operation, so the "temp + rename + mode
  preserved" rule is one auditable boundary, not three.

The real host is wired in `apps/desktop/src/core-host/index.ts` next to
`createNodePtyHost`. Without an `fs` host the file tools are simply not
advertised (the same fail-closed shape as the terminal tool's pty/dataDir
condition) — no refusal stub, no bypass.

## Decision (d): backup layout under the backups dir

`<backupsDir>/<realpath-flattened>/<timestamp>-<basename>` — the file's
absolute real path flattened to one folder name (every `/` replaced by `_`,
leading separators stripped), then a file named
`<epoch-ms>-<original basename>`. The flatten keeps one folder per source
file (easy to audit, no nested-tree surprises), the timestamp keeps backups
of the same file distinct, and the original basename keeps it recognisable.
The backups dir is injected (`backupsDir` option; production
`<dataDir>/backups`, tests a TEMP dir — never the real home in tests). The
backup is written BEFORE the edit, through the fs host, and the edit proceeds
only if the backup succeeded.

## Decision (e): the diff format — a small hand-rolled unified diff, no dependency

The diff is a hand-rolled UNIFIED diff (context lines, `-`/`+` hunks),
computed in core from the file's current bytes at approval-request time —
the model transmits the EDIT (oldText/newText), core renders the diff
(decision 012(b)(1)). The LCS-based hunk builder is ~80 lines of pure
TypeScript in `packages/core/src/tools/diff.ts`; no dependency was added
(a diff library would be a new runtime dependency for one tool, and the
hand-rolled version is fully testable against the repo's rules).

The diff is PLAIN TEXT (decision 012(b)(3)), CAPPED with ONE honest
"… diff truncated — N lines not shown …" line (decision 012(b)(4)), and when
the diff is too large to show the edit is REFUSED, not shown blindly
(decision 012(b)(5)): the cap constant (`FILE_DIFF_MAX_LINES`) is both the
truncate threshold and the refuse threshold — one number, so the rule in (4)
and (5) cannot drift apart.

## The diff-integrity and changed-on-disk checks (decision 012(b)(2) + item 5)

At apply time (after the user approved) `file_edit` verifies, in order:

1. the file still exists and is not binary/oversize (re-check: the file may
   have changed since the request);
2. the file's hash still equals the hash the diff was computed from
   (decision 012(b)(2) — a same-length edit elsewhere invalidates it, so the
   hash is over the WHOLE file);
3. the per-chat fingerprint (registered by `file_read`) still matches the
   file (item 5's changed-on-disk refusal — "refuse to overwrite a file that
   changed on disk since the agent last read it");
4. `oldText` still appears EXACTLY ONCE in the current file (the unique-match
   requirement, re-checked at apply: the file may have changed between the
   request and the answer).

Any failure refuses with a readable message telling the agent to re-read; the
edit is NEVER applied and never silently re-diffed (decision 012(b)(b)(3)
rejected that). The backup is written only after all checks pass, before the
atomic write.

## Why not the alternatives

1. **fs operations inside core behind a dynamic import** — rejected for the
   same reason as decision 011's node-pty: a dynamic import does not make
   core's build boundary Node-free, and it hides the dependency instead of
   naming it.
2. **A general file-service / VFS abstraction** — rejected: the interface
   carries exactly what the two tools need and nothing else. A wider surface
   is a wider audit surface (decision 011's "why the interface is this small"
   rule, applied here).
3. **The fingerprint registry in the service or the approvals registry** —
   rejected: neither is the reader/writer of it; the factory that builds the
   tools is, and a `FileState` object keeps it injectable.
4. **mtime+size instead of a hash for the diff-integrity check** — rejected:
   a same-length edit elsewhere (or a fast filesystem with coarse mtimes) can
   leave mtime+size unchanged while the bytes differ; decision 012(b)(2)
   demands the whole-file hash. mtime+size is kept ONLY as the cheap
   pre-check inside the fingerprint (fast path), never as the integrity proof.
5. **A diff library** — rejected: one tool, one diff shape; ~80 lines of pure
   TypeScript is fully testable and adds no runtime dependency.

## What this is NOT

- Not item 6 (the working folder): the tools take absolute paths; no cwd
  sandbox is built here.
- Not a file_create/file_delete tool: stage 2c edits EXISTING files only;
  `file_edit` on a non-existent path refuses, and there is no create/delete
  action anywhere in the interface.
- Not the Files tab UI (DESIGN.md §10's live diff / accept-reject is a later
  stage): the diff rendered here is the APPROVAL BOX's plain-text diff, not a
  workspace panel.
- Not a change to the approval protocol: the diff travels on the existing
  `exactAction` field through decision 012's seam.

## Consequences

- `@kleio/core` gains `packages/core/src/tools/fs-host.ts` (the interface),
  `diff.ts` (the hand-rolled unified diff), `file-state.ts` (the fingerprint
  registry) and `file-tools.ts` (the two tool definitions); the desktop app
  gains `apps/desktop/src/core-host/node-fs-host.ts` (the real host) with an
  integration test over real temp files.
- `createAgentService` gains an optional `fs: FsHost` + `backupsDir?: string`
  option; without both, the file tools are not advertised.
- `file_read` is `approval: 'always'` (explicit, documented; restored in
  stage 2h item 1 — the 2g reversal was reverted); `file_edit` is
  `approval: 'always'` with the diff in `exactAction` through the
  `approvalText` seam (decision 012).
- Tests: fake fs host for the unit tests (the diff-integrity and
  changed-on-disk tests mutate the fake's file between request and answer);
  the real fs host gets its own integration test (temp files, harmless
  operations, following node-pty-host.test.ts's pattern).
