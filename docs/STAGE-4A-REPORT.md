# Stage 4A Report: Basic Memory

**Date:** 2026-12-30
**Commit range:** `5b25c27` → the bug-fix-3 commits (`c507d4f` and the driver/docs commits after
it) plus this docs commit
**Status:** All 7 items of part 4A are implemented, tested and committed, and the real-window
verification passed **5/5** against the built app with the fake model server and temp HOME/data
folders. Item 6's run found and fixed one product bug (the Memory page showed "No memories yet"
because SQL `NULL` columns failed the protocol `memory` schema — commit `730716e`). The
bug-fix-3 pass (migration 13, `c507d4f`) fixed the FTS5 triggers and added the fifth check
(`4a-memory-edit-delete`). `pnpm check` green at the bug-fix-3 head: typecheck clean, lint 0
errors (146 warnings / 292 infos, the pre-existing baseline), **2482 tests / 98 files pass**.

## What was built, per item

### Item 0 — `/away abc` mistype fix (commit `5b25c27`)

- A mistyped `/away` argument (e.g. `/away abc`) is now refused mid-turn: it is not the toggle
  command, so the usage-hint path shows and the running reply is left alone — `submit` in
  `ChatView.tsx` returns early and the draft stays in the box. The `isStateToggleCommand` guard
  in `packages/ui/src/features/chat/slash-commands.ts` now rejects any `/away` with a bad
  argument, not just a stray word after `/readonly` or `/careful`.
- Proof: `chat-view.test.tsx` adds the check that `/away abc` mid-turn is refused and the reply
  keeps running (the item-0 test; found while building the memory-off work on top of 3e).

### Item 1 — Memories table + FTS5 search store (commit `a310062`)

- Migration 9 adds the `memories` table (id, content, subject, scope `global`|`agent`, agent_id,
  core flag, source_chat_id with `ON DELETE SET NULL`, created_at, updated_at) with four indexes,
  plus the `memory_search` FTS5 virtual table over `content` kept in step by the three triggers
  (stage 3a item 7 pattern). Migration 10 (`f25fcd5`) adds `chats.core_fact_ids` for the item-3
  persistence.
- `packages/core/src/store/db-memories.ts`: the memories store — `search` (FTS5 MATCH over
  content with the 3a sanitised-phrase rule, filters by scope/agent/core), `save`, `update`,
  `delete`, `listCore` (global core + the agent's own core) and `list` (all, for the Memory
  page). Rows are validated (`rowToMemory` throws on a bad row, never guesses).
- Proof: the migration is covered by the migrations suite's "creates the full schema" +
  "migrates from EVERY earlier version" tests (the FTS5 index exists on a fresh database); the
  store is exercised end to end by the item-5 service tests (list/save/edit/delete/promote over a
  database-shaped fake), the save-without-asking tests and the real-window run (a memory is
  saved through the tool, listed on the Memory page and read back from the sqlite file — a REAL
  FTS5-capable database).

### Item 2 — The memory tool (commits `6b382ae`, `2b18b92`; finish `073c26c`)

- `packages/core/src/tools/memory-tool.ts`: the `memory` tool with `search`, `save`, `update`
  and `delete` actions. Search runs without asking; save asks by default; update and delete
  ALWAYS ask. The approval box shows the exact text (old and new for an update). The tool
  description says to save only what the user said or confirmed, and never passwords or keys.
- Wiring (`2b18b92`): the store is built when a database is present (fail-closed — without a
  database the memory tool is simply not advertised); `AgentServiceOptions` gains
  `memorySettings` (`saveWithoutAsking`, off by default).
- Finish (`073c26c`): the `memorySaveWithoutAsking` field rides the protocol connection schema
  and the persisted settings file; the tool's `skipApprovalForSave` is a GETTER reading the LIVE
  config (the persisted field wins, the injected option is the fallback), so a saved settings
  change applies without a restart; the settings store round-trips the field (absent stays
  absent: a save asks); the UI gains a Memory section in the settings nav with the toggle (off by
  default).
- Proof: `agent-service.test.ts` "the save-without-asking setting (stage 4a item 2)" (3: a save
  asks by default, a save runs without asking when the setting is on, the persisted config field
  is the live value) + `settings-store.test.ts` "memory save-without-asking round-trip (stage 4a
  item 2)" (2: carries the saved setting into the live config, absent stays absent) +
  `settings.test.tsx` (the Memory-section tests) + the real-window `4a-memory-save` check (the
  approval banner carries the exact save text; Approve runs the save).

### Item 3 — Core facts injection (commits `6459ec7`, `f25fcd5`)

- `coreFactsLayerFor` builds the core facts layer from the store (`listCore`): global core
  memories + the agent's own core ones, labelled as notes about the user that are not
  instructions and grant no permission. Memory-off removes the layer entirely. The layer rides
  AFTER the system prompt layers and BEFORE the conversation, preserving the cached prefix
  (prompt-cache stability: the cached prefix is untouched — the same discipline as the 3e state
  notes).
- The chat's core fact set is captured ONCE and PERSISTED on the chat row (migration 10:
  `chats.core_fact_ids`) so it survives a restart: new core facts appear in NEW chats only;
  edits and deletions apply at once (the ids filter the layer). The 2000-char core cap
  (`MemoryCapError`) is enforced in the store: save/edit/make-global commands refuse with
  bad-request, the tool reports it as a JSON error; a non-core save is never capped.
- Proof: `agent-service.test.ts` "memory page commands (stage 4a item 5)" (the four core-facts
  wire tests: the layer label and fixed set, the set fixed at chat start, an edit applies at
  once, a deletion drops out of the next request) + 8 cap tests (the cap refusal on save, the
  edit and make-global paths, non-core never capped) + real-window proof through the save check
  (the memory row and its core flag land in the sqlite file).

### Item 4 — Memory off (commits `319df7e`, `8a093f3`)

- `/nomemory` on the 3b slash framework: `toggle-memory-off` flips the stored `memory_off`
  column (the same seam as the other toggles), emits the change and reports the new state; the
  command is in the UI list and in `STATE_TOGGLE_COMMANDS` so it can be typed during a running
  reply. The chip menu carries the "Memory off" item (sends the whole toggled state).
- Enforcement: a memory-off chat does NOT advertise the memory tool (`toolsFor` gates the
  definition on the live flag); a temporary chat never does (memory off by construction); an
  IN-FLIGHT memory call is REFUSED when memory turns off while its approval is pending (the tool
  reads the live flag at call time — the save never lands); with the tool not advertised a
  memory-off chat's request carries no `memory` tool at all.
- Proof: `agent-service.test.ts` "memory off (stage 4a item 4)" (5: a memory-off chat does not
  advertise the tool, a memory-on chat does, a temporary chat never does, an in-flight call is
  refused mid-turn, a memory-off chat stores no memory through the tool) + `chat-view.test.tsx`
  (the chip-menu "Memory off" item flips the flag and the chip reads "Memory off") +
  real-window `4a-memory-off` (below).

### Item 5 — The Memory page (commit `97f5844`)

- Protocol: `list-memories`, `search-memories`, `save-memory`, `edit-memory`, `delete-memory`,
  `make-memory-global` commands and their result envelopes (most-specific-first in the command
  result union); `packages/protocol/src/memory.ts` carries the `memorySchema` (the wire shape).
- Core: thin command handlers over the store in `agent-service`, refusing readably without a
  database (the rules-command fail-closed shape).
- UI: `ChatStore` state (`memories`, `memoryHits`) and the memory methods; `MemoryPage` wired
  into `App` behind the header's Memory button — list, search (with snippets), edit inline,
  delete, mark core, make global; the honest empty state ("No memories yet") when the list is
  empty.
- Proof: `agent-service.test.ts` "memory page commands (stage 4a item 5)" (8 service tests:
  list newest-first, save records the source chat and defaults, edit changes content and subject
  and refuses an unknown id, delete removes and refuses an unknown id, make-global promotes and
  clears the agent id, the commands refuse readably without a database) +
  `MemoryPage.test.tsx` (10: the rows, the empty state, the search flow with snippets, edit,
  delete, mark core, make global) + `chat-store.test.ts` "ChatStore memory page (stage 4a item
  5)" (7) + real-window `4a-memory-page` (below).

### Item 6 — Real-window verification (commits `6e58268`, `730716e`)

- Harness (`6e58268`): the fake tools server gains the `memory-save` scenario — the FIRST fresh
  turn asks the `memory` tool to SAVE (the approval banner holds the turn open: the
  save-with-approval check's window), every later request answers with a plain text reply, and
  EVERY request logs the tools it advertises (the memory-off check proves the tool is removed
  from the wire). Driver `apps/desktop/scripts/verify-4a-memory-window.mjs`: four checks, raw
  CDP input only, temp HOME/XDG/`KLEIO_DATA_DIR` per check (decision 019 discipline), ports
  `9700 + (idx+1)*7`.
- **5/5 checks PASS in `all` mode** against the built app (the fifth, `4a-memory-edit-delete`,
  was added by the bug-fix-3 pass — see below):
  1. **4a-memory-save** — the save asks with the exact text ("language: The user prefers the
     reply language English."), Approve runs the save, and the sqlite file holds exactly one
     memory row with the source chat recorded. (Shots: `kleio-4a-memory-save-asked.png`,
     `kleio-4a-memory-save-after.png`.)
  2. **4a-memory-recall** — a NEW chat's request carries BOTH the `memory` tool AND the saved
     CORE memory's content: the fake server logs every request's message history (full content
     since the stage-4a fix pass), and the check reads the NEW chat's request (the tagged line
     set carrying "hello there") and requires the `memory` tool in `tools=[...]` AND the core
     facts layer line "- language: The user prefers the reply language English." in the request
     body. This is the STRONGER proof the stage-4a bug fix pass required: the tool being
     advertised alone (the original check) proved nothing about recall. The original negative
     ("the old chat's requests carry no layer") was DROPPED in the bug-fix-3 pass: request #3
     is the utility model's TITLE request, which carries the user message and matched the old
     filter — a driver bug, not a product one. (Shot: `kleio-4a-memory-recall.png`.)
  3. **4a-memory-off** — `/nomemory` through the composer (the 3e-proven send sequence: type,
     verify the composer, Enter, wait for the slash menu to close, click Send, wait for the
     composer cleared), the chip reads "Memory off", the sqlite row carries `memory_off=1`, and
     the NEXT request's tools list is `terminal,file_read,file_edit` — no `memory`. (Shots:
     `kleio-4a-memory-off-chip.png`, `kleio-4a-memory-off-after.png`.)
  4. **4a-memory-page** — the saved memory appears on the Memory page with its subject, content,
     scope ("agent") and source chat ("From main"), with no error banner. (Shot:
     `kleio-4a-memory-page.png`.)
  5. **4a-memory-edit-delete** (bug-fix-3 pass) — the Memory page EDITS the saved memory (new
     content and subject through the inline form), toggles it core (off then on — the tool
     saved it `core=true` already) and DELETES it, every step a real click with no error banner
     at any point; the sqlite file is read after every step and shows the edited row, `core=1`,
     then no rows. This is the real-window proof of migration 13: the broken migration-12
     triggers threw "SQL logic error" on the edit and the delete here. (Shots:
     `kleio-4a-memory-edit-delete-1-page.png` … `-4-deleted.png`.)
- Evidence: 10 PNGs in `docs/screenshots/stage-4a/` + the per-check server logs.
- **Product bug found and fixed by the run (`730716e`):** `4a-memory-page` failed with the page
  showing "No memories yet" while the row was stored. Root cause: `rowToMemory` passed SQL
  `NULL` through for `agent_id` and `source_chat_id`; the protocol `memorySchema`
  (`agent_id: z.string().optional()`) rejects `null`, so the preload's response union parse
  matched the `okResultSchema` branch and SILENTLY dropped the `memories` array — the store got
  `{ok: true}` with no memories. The unit tests missed it (the fake `memoryDb` in
  `agent-service.test.ts` does not return NULL columns). Fix: `rowToMemory` converts `NULL` to
  `undefined` for both columns (the wire shape is `string | undefined`), with comments
  explaining why. The unit tests were NOT changed to hide the gap — the real window is the proof.
- **Driver bugs found and fixed by the runs (`730716e`):** the memory-off check's typed + Enter
  never submitted (the open slash menu consumed the Enter) — now the proven 3e
  `sendCommandAndWait` sequence; the save/recall/page checks blocked waiting for the turn to end
  while the approval banner held it open — now they wait for the banner and approve; the page
  check read the empty state before the async `list-memories` load landed — now it waits for the
  row; the diagnostics left during the hunt are removed; `KLEIO_4A_KEEP=1` keeps the temp folder
  for inspection.

### Item 7 — Documentation (this commit)

- This report + the `docs/PROGRESS.md` stage-4a entry and status paragraph.

### Stage-4a bug fix pass (commits `33f4ac1`, `5d27ed1`, `745545f`, `28d6349`, `54e9fed`, `c507d4f`, this)

The 4a review found eight bugs; each was fixed test-first (a failing test, then the fix) and
committed on its own:

1. **Agent-scope memory with no agent id** (`33f4ac1`): a save with the default (agent) scope
   stored `NULL` agent id, so `listCore` never returned it. `save()` now stores the agent id
   (the store's own default plus the caller's), the service passes its agent id, and migration 11
   gives existing agent-scope rows with no agent id "main". Real-DB tests
   (`apps/desktop/src/core-host/db-memories.test.ts`) prove the row, `listCore`, and the
   backfill migration.
2. **Search matched only the exact phrase** (`5d27ed1`): migration 12 rebuilds `memory_search`
   as a plain FTS5 table over content + subject; `search()` builds a quoted-word OR expression
   (any order, syntax-safe), ranks with bm25, and the snippet marks the matched word. Real-DB
   tests pin word order, ranking, subject-only hits, special characters and the snippet.
3. **The update approval text WROTE before approval** (`745545f`): `approvalText` called
   `memories.update(id, {})` — a write gated by the very approval it was building. It now reads
   with `get()`; `update` only runs from `run()`. A recording-store test proves no write.
4. **The delete approval box showed only the id** (`745545f`): it now shows `subject: content`
   (unknown id falls back to the id).
5. **Read-only refused memory search** (`28d6349`): `chat-state.ts` gained the memory entry —
   search is not mutating, save/update/delete are, unknown/missing fail closed. A read-only
   chat now runs a search and refuses a save; both are tested.
6. **The tool description did not guide the model** (`54e9fed`): it now says to save only facts
   that matter in a later chat (never the current task's details) and to search first and update
   instead of adding a near-duplicate.
7. **The recall check only proved the tool was advertised** (`a92eb86`): the fake server now
   saves the memory with `core: true` and logs full request content; the driver's
   `4a-memory-recall` reads the NEW chat's request and requires the `memory` tool AND the
   core facts layer carrying the saved content. (The bug-fix-3 pass corrected this check's log
   parsing — see item 8 — and dropped its old negative: the utility model's TITLE request
   carries the user message and matched the old "old chat" filter, a driver bug, not a product
   one.) `STAGE-4A-REPORT.md`'s recall description is corrected accordingly.
8. **FTS5 triggers used the wrong form** (`c507d4f` + the driver/docs commits after it):
   migration 12 created `memory_search` as a plain FTS5 table, but its delete and update
   triggers used the `INSERT ... VALUES ('delete', ...)` form, which only works for
   external-content or contentless tables. This caused "SQL logic error" on edit and delete
   operations — on a REAL database, which is why the fix is proven against the real driver, not
   a fake. Migration 13 replaces those triggers with the correct plain-table form
   (`DELETE FROM memory_search WHERE rowid = old.rowid`, then INSERT the new row) and rebuilds
   the index from the memories table; migration 12 is untouched (a database already on 12
   migrates forward). Real-DB tests in `db-memories.test.ts` cover editing content, editing
   subject, marking core, making global, and deleting — each verifies the search index is
   updated correctly (new words found, old words gone). The real-window check
   `4a-memory-edit-delete` performs the same edit / mark-core / delete from the Memory page
   with real clicks and no error banner, proving the fix end to end.

## Commit table

| #   | Item                           | Commits                         | Proof                                                                                                                                                     |
| --- | ------------------------------ | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | `/away abc` mid-turn fix       | `5b25c27`                       | chat-view test (mistyped argument refused, reply keeps running)                                                                                           |
| 1   | Memories table + FTS5 store    | `a310062`                       | migrations suite (full schema, every earlier version); store exercised end to end (item 5 + real window)                                                  |
| 2   | Memory tool + wiring + setting | `6b382ae`, `2b18b92`, `073c26c` | 3 service + 2 settings-store + settings UI tests; real-window `4a-memory-save` PASS                                                                       |
| 3   | Core facts injection           | `6459ec7`, `f25fcd5`            | 4 wire tests (label, fixed set, edit, deletion) + 8 cap tests + `chats.core_fact_ids`                                                                     |
| 4   | Memory off                     | `319df7e`, `8a093f3`            | 5 service tests (incl. in-flight refusal) + chip-menu test; real-window `4a-memory-off` PASS                                                              |
| 5   | Memory page                    | `97f5844`                       | 8 service + 10 page + 7 store tests; real-window `4a-memory-page` PASS                                                                                    |
| 6   | Real-window verification       | `6e58268`, `730716e`            | driver 5/5 PASS in `all` mode (the 5th check added by the bug-fix-3 pass); 10 PNGs in `docs/screenshots/stage-4a/`; NULL-schema product bug found + fixed |
| 7   | Documentation                  | this commit                     | this report + PROGRESS.md                                                                                                                                 |

## Test results (honest)

`pnpm check` at the bug-fix-3 head (before this docs commit):

- **typecheck:** PASS (`tsc -b && tsc -p tsconfig.tools.json`, clean).
- **lint:** PASS (`biome check .`, exit 0, 0 errors — 146 warnings / 292 infos, the
  pre-existing baseline; the count is identical to the clean-tree baseline).
- **tests:** PASS — **2482 tests / 98 files**, no failures, no skipped tests (three
  consecutive full runs, all green; one earlier run showed a single flaky failure in
  `chat-store.test.ts` "a tool row stays above the reply when a subsequent image send is
  refused" — a 3e ordering test unrelated to memory that passes on retry; it is NOT a
  memory-pass regression and was not touched).
- **`pnpm check` as a whole:** exits 0.

The real-window run itself: **5/5 checks PASS in `all` mode** (the run log ends
`=== summary: 5/5 PASS ===`, exit 0). The memory-off check's PASS assertion includes the sqlite
row (`memory_off=1`) AND the last request's tools list without `memory`; the new
`4a-memory-edit-delete` check's assertion includes the sqlite file after every step (the edited
row, `core=1`, then no rows) AND no error banner at any step.

## Safety

- All tests and the window run used the fake model server and temp HOME/XDG_RUNTIME_DIR/
  `KLEIO_DATA_DIR` dirs (`mkdtemp` per check). The real database, settings, rules and backups
  were never touched; the driver's settings file lives only inside each scenario's own temp home.
- No secrets in logs or the database; nothing pushed.

## What 4A deliberately did NOT do

- No memory links (the memory graph), no links view — later stages per the 4A brief.
- No memory compaction / summarisation — later.
- No document readers / attachment memory — later.
- No automatic memory extraction: the model asks the `memory` tool only when the user said or
  confirmed something; the tool never runs on its own.
- No memory changes from any tool or skill other than the `memory` tool itself.

## What could NOT be verified / known gaps

1. **The FTS5 search path now has real-database tests** (bug fix 8, `c507d4f`): the store's
   `search` runs FTS5 MATCH, and migration 13 fixed the triggers that kept the index in step.
   Real-DB tests in `db-memories.test.ts` now cover editing content, editing subject, marking
   core, making global, and deleting — each verifies the search index is updated correctly
   (new words found, old words gone). The real-window checks still do not exercise the Memory
   page's search BOX (they list, save, edit and delete), but the FTS5 path is proven at the
   database level and the edit/delete writes are proven in the real window.
2. **The memory page's save path** (the page's own Save button) is unit-tested (`MemoryPage.test.tsx`)
   but not run in the real window; the window saves through the model tool instead (the ask-and-
   approve path the item-2 spec describes).
3. **The NULL-schema bug's unit-test gap** was not closed with a new unit test: the fake
   `memoryDb` in `agent-service.test.ts` still returns no NULL columns, so the same schema
   mismatch could reappear in a future refactor. The fix is in `rowToMemory` (the wire shape is
   `string | undefined`, enforced by the protocol schema itself); a fake that modelled NULL would
   be the honest follow-up.

**Model for this report:** `docs/STAGE-3E-REPORT.md`; the 4A brief was given as the task
instructions (items 0–6 plus docs), not a stage document in the repo.
model for this report.
