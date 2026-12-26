# Stage 3 Fix Pass Report

**Date:** 2026-12-25
**Status:** COMPLETE — all 9 items implemented, tested, real-window-verified, and committed.
`pnpm check` green (1847 tests, 79 files). The new real-window driver
`apps/desktop/scripts/verify-3-fix-window.mjs` passes 8/8 checks.

## Summary

This fix pass closes NINE items found after the Stage 3B completion and fix pass. Items 1–8 are
behavioural fixes; item 9 is the verification item itself (the new window driver plus the re-run of
the three existing ones), recorded here as its own row so every one of the nine has a commit and a
proof. The central behavioural change is **decision 043: messages are addressed by their stored
database row id** (`messages.id`), never by a 1-based position. Position addressing (decision 039)
survived every rename, pin, branch and swipe because it re-derived the row each time; the row id is
the stable identity, and with it the UI can address a message **live** — the moment it appears, not
after a reload.

Commits, oldest → newest:

| Commit    | Item(s) | What                                                                                                                                                     |
| --------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `58bfb42` | 1       | decisions: 043 (new) + the 039 amendment — address by row id, not by position                                                                            |
| `263e4b4` | 1       | protocol: `rowId` optional on every message, `message-completed` carries it, swipe group loses `position`                                                |
| `2f538e8` | 1       | core: `resolveRow` is the one addressing primitive; positional indexing DELETED                                                                          |
| `3841812` | —       | repo formatter applied to the row-id commits                                                                                                             |
| `58dd1ab` | 1       | UI/desktop: every operation takes and sends the row id; action testids end in the row id                                                                 |
| `830c6ea` | 2       | 14 end-to-end tests over a realistic chat through the real core + UI store, SQL before/after every operation                                             |
| `0feea2e` | 3       | 5 tests: local_note survives restart and chat switch, never reaches the model                                                                            |
| `c19fa98` | 4       | branch copies only visible rows (no inactive candidates), keeps markdown toggle and notes                                                                |
| `bdb1e7c` | 6       | context menus render in a body portal, placed by a pure flip/clamp function                                                                              |
| `178b5cb` | 5       | "+ New" switches to a visibly empty chat, hydrates on open, stores nothing                                                                               |
| `25230fe` | 7, 8    | replace-a-typed-title with confirmation; search input row; `/model` show; stage labels                                                                   |
| `4190afb` | 1       | assistant `message-completed` carries the stored row id (the live-action-bar gap)                                                                        |
| `7b97ced` | 1       | user bubble learns its row id live; the two verify-3b-fix window FAILs were this gap                                                                     |
| `78876fa` | 9       | the new `verify-3-fix-window.mjs` driver (8/8), the three existing drivers re-run green, this report, `docs/PROGRESS.md`, 19 screenshots + 8 server logs |

An item without proof is not done. Every item below lists its commits and the tests plus real-window
evidence that prove it, all run against real implementations (no placeholders, no skipped tests).

## Item-by-Item Details

### Item 1: Row-Id Addressing, End to End (decision 043)

**Commits:** `263e4b4` (protocol), `2f538e8` (core), `3841812` (formatter), `58dd1ab` (UI),
`4190afb` (assistant live row id), `7b97ced` (user bubble live row id + driver fixes).

**What was implemented:**

- Protocol: `chatMessageSchema` gains an OPTIONAL `rowId` (the `messages.id` of the stored row;
  absent on an optimistic local message — exactly how the UI knows it is not yet addressable).
  `toModelMessages()` strips it before the request (a Kleio identity field, not the wire shape).
  The swipe group loses its positional `position` field: a group is matched by `activeId` row id.
  The six addressing commands keep the `messageId` field name; its meaning is now the row id.
- Core: `resolveRow()` (`WHERE id = ? AND chat_id = ?`) is the only addressing primitive — a row in
  another chat is unknown here, never a target. An unknown id returns false and opens NO
  transaction. 039's group semantics stand: whole tool-call groups, branch copies up to and
  including the target, delete removes the target and everything after.
- Live identity: `History.append` RETURNS the stored row id; `run-turn`'s `recordReply` stamps it
  onto the assistant completion event; the agent service emits `message-completed` for the stored
  user message with its row id, and `chat-store.finishMessage` stamps the optimistic bubble by
  role+content match without duplicating it. **A bubble is addressable the moment it appears** —
  this was the root cause of the two verify-3b-fix window FAILs (swipe-candidates,
  markdown-toggle-db), which were this gap, not driver bugs.
- UI: `UiMessage.rowId?`; action testids end in the row id (`edit-message-`, `delete-message-`,
  `regenerate-message-`, `branch-message-`, `edit-form-`, `edit-save-`); `MessageActions` renders
  nothing for a message with no row id; `markdownToggles` is `Record<rowId, boolean>`.

**Proof:**

- `packages/protocol`: 7 new wire-contract tests (row id rides a history message and a
  message-completed event; no-row-id is legal; the group has no position; all six commands parse
  with a row id; `toModelMessages` strips it).
- `packages/core/src/store/message-operations.test.ts`: the 043 suite (edit the named row ignoring
  every other row; delete the named row + everything after; a tool-call group stays whole when the
  addressed row sits inside it; truncate keeps the named row; branch copies up to and including it;
  an unknown id is an error for EVERY operation and changes nothing — writes nothing, opens no
  transaction, creates no chat; a row in another chat is never a target).
- `apps/desktop/src/core-host/row-id-addressing.test.ts` (14 tests): the realistic-chat e2e suite —
  UI rowIds equal actual `messages.id`, order matches `ORDER BY seq`, edit/delete/regenerate/
  branch/swipe/markdown-toggle change exactly the intended rows (SQL diff by row id), the
  no-orphan invariant runs after EVERY operation, the incomplete message is covered, and the two
  history reads (`snapshot` vs `snapshotForUi`) are distinct and independently correct.
- `apps/desktop/src/core-host/db-history.test.ts`,
  `packages/ui/src/state/chat-store.test.ts` (two optimistic-bubble stamp tests),
  `packages/core/src/agent/run-turn.test.ts` (a row-naming history carries the id, an in-memory
  history carries none).
- **Real-window proof:** `verify-3-fix-window.mjs` check `item-1-live-row-id` PASSES (below): a
  delete on a row AFTER a tool turn and an edit on the user bubble BEFORE it, with SQL before/after
  proving no orphaned `tool_call`/`tool_result`.
- **Root-cause fix:** `4190afb` + `7b97ced` closed the two previously failing 3b-fix window checks;
  `verify-3b-fix-window.mjs` is 3/3 PASS again (re-run after these commits, see below).

### Item 2: Row-Id Addressing E2E on a Realistic Chat

**Commits:** `830c6ea` (the test file; the behaviour it pins is the item-1 protocol).

**What was implemented:** `apps/desktop/src/core-host/row-id-addressing.test.ts` — a realistic chat
built through the REAL core and the UI store over a temp sqlite database (stage safety rule): a
user message, a tool turn with SEVERAL `tool_call` parts in ONE assistant step and MULTIPLE tool
result rows, approval notes, a `/help` local_note row, a plain reply, a swiped reply (ACTIVE +
INACTIVE candidate, decision 042) and an INCOMPLETE row (`status='incomplete'`). All EIGHT
operations run through the UI store on messages AFTER a tool turn, with SQL before/after every one,
diffed by row id. The no-orphan invariant runs after EVERY operation. `local_note` is EXCLUDED from
`snapshot()` but present with a rowId in `snapshotForUi()`; the model view never carries a rowId.

**Proof:** 14 tests, all passing in the final `pnpm check` (shown in `row-id-addressing.test.ts (14 tests)`
in the verbatim output below). The tests assert exactly which rows changed, so positional counting
cannot return.

### Item 3: Local Notes Survive Restart and Chat Switch, Never Reach the Model

**Commits:** `0feea2e` (the tests; the survival behaviour already worked — no core bug found).

**Proof:** `apps/desktop/src/core-host/local-note-survival.test.ts` (5 tests): restart on the SAME
temp database carries the note with its stored rowId in the right seq position (snapshotForUi has
it, snapshot does not); restart with a swipe group + incomplete row survives together; chat A's
note stays across repeated chat switches with no cross-chat leakage; the note's text and role
appear in NO model request body (the fake's requests log is the wire evidence); the two history
reads are distinct and independently correct on the same stored rows.

**Real-window proof:** `item-3-local-note` PASS — `/help` renders a local note, the fake server log
carries NO chat request for it and NO local note, and the note SURVIVES an app restart.

### Item 4: Branch Copies Only What Is Visible

**Commits:** `c19fa98`.

**What was implemented:** `branchChatFromMessageId` copied EVERY row with `seq <= target`,
including inactive swipe candidates (`is_active = 0`), and its INSERT dropped the `markdown_toggle`
column — both violated the requirement. The fix: `toCopy` filters out inactive candidates; the
copied-row INSERT carries `parent_id`, `is_active` and `markdown_toggle`; the copied ACTIVE
candidate becomes a normal row in the new chat (`parent_id = NULL`, `is_active = NULL` — the honest
shape for a row with no siblings there).

**Proof:**

- `apps/desktop/src/core-host/branch-copies-visible.test.ts`: the branch does NOT copy inactive
  swipe candidates, preserves the markdown toggle and the note, and the copied note and toggle
  reach the UI on the NEW chat after a restart.
- `packages/core/src/store/message-operations.test.ts`: "copies rows up to and including the row
  the id names when branching".
- **Real-window proof:** `item-4-branch-visible-only` PASS (below): the source holds an inactive
  swipe candidate; the new chat holds exactly the visible rows + the note; SQL orphan check empty.

### Item 5: "+ New" Switches to a Visibly Empty Chat

**Commits:** `178b5cb`.

**What was implemented:** `ChatStore.openChat()` hydrates the transcript from the stored history
(the carried-over gap: it sent the command but never hydrated, so switching chats left the OLD
transcript on screen); `createChat()` gained `clearVisibleChat()` and sets `draftChatId`, so "+ New"
shows a visibly empty chat; `ChatsPanel` renders a highlighted draft row; the composer focuses on
draft/nonce.

**Proof:** `apps/desktop/src/core-host/new-chat-draft.test.ts` (7 tests, end-to-end against the real
core over a temp database): the draft shows empty, the DB carries NO message row for it, the
transcript hydrates on open, and the draft row disappears once the chat has content. Plus
`packages/ui/src/features/chat/new-chat.test.tsx` and the renderer layout tests.

**Real-window proof:** `item-5-new-chat-empty` PASS — draft exists, transcript empty, nothing stored.

### Item 6: Context Menus in a Portal

**Commits:** `bdb1e7c`.

**What was implemented:** menus render in a body portal (placed by a pure flip/clamp function,
`menu-position.ts`), so a chat row's menu is never clipped by an `overflow: hidden` ancestor.

**Proof:** `packages/ui/src/features/chat/context-menu.test.tsx` + `menu-position.test.ts` (portal
mount, Escape/outside close, flip/clamp placement math). Real-window: `item-6-menu-portal` PASS —
the menu is found globally by `data-chat-id`, its box is numerically inside the viewport, and it
closes on Escape and on an outside click.

### Item 7: Replace-a-Typed-Title with Confirmation (decision 035 amendment)

**Commits:** `25230fe`.

**What was implemented:** the explicit regenerate-title command no longer refuses a typed title —
the panel asks "Replace your typed title?" first (the 041 confirmation pattern), then the core
clears the title, resets the try state, re-stamps `title_source='auto'` and re-runs the flow. The
automatic flow's never-overwrite invariant is unchanged (`setAutoTitle` guard + `runTitleFlow`
typed-title early return), proven by the NONE-x3 + 40-char-fallback tests. Failures are a quiet
inline notice (`titleNotice` / `testid title-failure-notice`), never the red error banner; the log
stays loud through `onLog`.

**Proof:** `apps/desktop/src/core-host/db-history.test.ts` (+82 lines: the replace flow stores
`title_source='auto'`, the typed-title guard still wins automatically), `agent-service.test.ts`,
`chat-layout.test.ts` (the confirm dialog), decision `035` amended.

**Real-window proof:** `item-7-title-replace` PASS — typed title → confirm dialog shown → "yes"
replaces the DB title; node:sqlite reads back `dbTitle: "Kleio Fake Title"`,
`dbTitleSource: auto`, `titleInDb: true`, `sourceAuto: true`.

### Item 8: Search Row, `/model` Show, Stage Labels

**Commits:** `25230fe`.

**What was implemented:** the panel search box is ONE input+button row with the two labelled
checkboxes below; `/model` with no name reports the current provider and model (new `show-model`
slash result); `/tasks` and `/timers` say stage 4, not 3e.

**Proof:** `apps/desktop/src/renderer/chat-layout.test.ts` (+68 lines: the input/button row and the
labelled checkboxes), `packages/ui` slash-command tests for `show-model`.

**Real-window proof:** `item-8-search-model-labels` PASS — the search row finds the distinctive
message, `/model` show answers with the model, and the stage labels render.

### Item 9: Real-Window Verification (the new driver + the three re-runs)

**Commits:** `78876fa` (the driver, its screenshots/server logs, this report and `docs/PROGRESS.md`);
the driver fixes that made the three pre-existing drivers green again are in `7b97ced`.

**What was implemented:** a new raw-CDP driver `apps/desktop/scripts/verify-3-fix-window.mjs` with
eight checks (one per behavioural item), and the three existing drivers re-run after the row-id
change. Raw `Input.dispatchMouseEvent`/`Input.dispatchKeyEvent` only — never `element.click()` —
fake model only, fresh temp HOME/XDG_RUNTIME_DIR/KLEIO_DATA_DIR per scenario, server logs copied
into the shot dir before each `rm`. Added to `tsconfig.tools.json` so the typecheck covers it.

**Proof:** 8 checks, all PASS (see "Verification Run Results" below for the raw summary and the
per-check detail). 19 screenshots + 8 server logs in `docs/screenshots/stage-3-fix/`.
Pre-existing drivers re-run: `verify-3a-window.mjs` 6/6, `verify-3b-window.mjs` 9/9,
`verify-3b-fix-window.mjs` 3/3.

## Test Results

**Final run (`pnpm check`, 2026-12-25, after commit `7b97ced` and before the driver/docs commit):**
typecheck (`tsc -b && tsc -p tsconfig.tools.json` — the new driver is included), lint and the full
suite all pass:

```
$ pnpm run typecheck && pnpm run lint && pnpm run test
$ tsc -b && tsc -p tsconfig.tools.json
$ biome check .
Checked 286 files in 70ms. No fixes applied.
Found 98 warnings.
Found 184 infos.
 Test Files  79 passed (79)
      Tests  1847 passed (1847)
   Start at  05:43:22
   Duration  3.35s
```

The 98 warnings + 184 infos are the repo's pre-existing lint budget (the repo formatter pass
`3841812` is what settled them; none were introduced or silenced by this pass). No skipped tests.
No disabled lint rules. TypeScript strict throughout; no `any` was introduced. The full verbatim
output (544 lines) is quoted in the completion report message.

## Verification Run Results (2026-12-25)

### The three existing window drivers, re-run after the row-id change: ALL GREEN

- `apps/desktop/scripts/verify-3a-window.mjs` — **6/6 PASS** (chat-management,
  search-finds-message, kill-midstream-restart, restored-followup-history, title-flow,
  rules-import). Driver fixes in `7b97ced`: the context menu is a body portal (`bdb1e7c`) so menu
  queries go global; settings is a two-pane layout (`5b02737`) so the rules check clicks the nav
  button first.
- `apps/desktop/scripts/verify-3b-window.mjs` — **9/9 PASS** (markdown-rendering, streaming-safe,
  code-blocks, math-rendering, security, edit-delete-regenerate, branch, export, slash-commands).
  Driver fix in `7b97ced`: edit-delete-regenerate waits for the action bar and the user bubble's
  own edit action before clicking (the bubble is now addressable live).
- `apps/desktop/scripts/verify-3b-fix-window.mjs` — **3/3 PASS** (slash-help-no-chat,
  swipe-candidates, markdown-toggle-db). The two previously failing checks (swipe-candidates,
  markdown-toggle-db) were the missing live row id — `4190afb` + `7b97ced` fixed the ROOT CAUSE in
  the core/UI, and the driver's markdown-toggle assertion was corrected to the row-id-keyed stored
  value. The restart check (kill + relaunch on the same temp data dir, `persistedInWindow: true`)
  still passes.

All three were run against the built app (`pnpm run build` from the repo root first), `DISPLAY=:1`,
the fake model server only, temp HOME/XDG_RUNTIME_DIR/KLEIO_DATA_DIR. Verbatim output:
`verify-3a` 6/6, `verify-3b` 9/9, `verify-3b-fix` 3/3 (quoted in the completion message).

### The new driver: `apps/desktop/scripts/verify-3-fix-window.mjs` — 8/8 PASS

Command (2026-12-25, against the built app):

```
KLEIO_3_FIX_SHOT_DIR=docs/screenshots/stage-3-fix node apps/desktop/scripts/verify-3-fix-window.mjs all
```

Raw CDP `Input.dispatchMouseEvent`/`Input.dispatchKeyEvent` only (never `element.click()`), fake
model only, temp dirs created by the driver, server logs copied into the shot dir before each
`rm`. Screenshots (19) and server logs (8) live in `docs/screenshots/stage-3-fix/`. Summary:

```
--- summary ---
PASS         item-1-live-row-id
PASS         item-2-row-id-addressing
PASS         item-3-local-note
PASS         item-4-branch-visible-only
PASS         item-5-new-chat-empty
PASS         item-6-menu-portal
PASS         item-7-title-replace
PASS         item-8-search-model-labels
```

Per-check detail (all values read from the run's own output):

- **item-1-live-row-id: PASS** — after two tool turns, a DELETE on a row AFTER the tool turn and an
  EDIT on the user bubble of turn 1 (the LIVE-rowId proof — the edit testid names a stored row):
  `editId: 01a2accb-31d8-739e-8b5f-04e3c181e08`, `deleteId: 01a2accb-38aa-794b-82ca-dd257083108`,
  `editRowExists: true`, `hasToolRows: true`, `deleteRemoved: true`,
  `earlierToolGroupSurvived: true` (the earlier tool group is still whole), `editLanded: true`, and
  node:sqlite reads of `<KLEIO_DATA_DIR>/kleio.db` before/after:
  `beforeOrphans: []`, `afterDeleteOrphans: []`, `afterOrphans: []` — **no orphaned
  tool_call/tool_result** (decision 039 group semantics survive row-id addressing). Note: `editMessageById`
  DELETES everything after the addressed row (message-operations.ts), so the edit is applied LAST
  in the driver's ordering. Screenshots: `kleio-3-fix-item1-{1-tool-turn,2-after-turn2,3-after-delete,4-after-edit}.png`.
- **item-2-row-id-addressing: PASS** — every UI rowId (read off the action testids) equals an
  actual `messages.id`: `uiRowIds` ⊆ `storedIds` (3 action rows per message), `allKnown: true`,
  `seqOrder: ["user","assistant"]`, `orderMatches: true`. Screenshot: `kleio-3-fix-item2-row-ids.png`.
- **item-3-local-note: PASS** — `/help` renders a note (`noteRendered: true`), the fake server log
  carries NO chat request for it (`noChatRequestForHelp: true`) and no local note
  (`noLocalNoteInLog: true`), and the note SURVIVES an app restart (`noteSurvivedRestart: true`,
  via the harness `restart` handle). Screenshots: `kleio-3-fix-item3-{1-help,2-after-restart}.png`.
- **item-4-branch-visible-only: PASS** — a real swipe group is built first (the source holds an
  inactive candidate: `hasInactiveCandidate: true`, `inactiveSourceCount: 1`), then "Branch from
  here" copies exactly the VISIBLE rows: `visibleUpToTarget: 1`, `expectedCount: 2` (the visible
  row + the "branched from" note), `newRowCount: 2`, `copyCountMatches: true`, `noInactiveCopied: true`,
  the note is a user-role row at seq 0 (`notePresent: true`), and the new chat is orphan-free
  (`orphans: []`). The new chat is identified by scanning ALL chats for the branch-note row, not by
  list order (list order is `pinned DESC, last_message_at DESC` and a fresh branch chat has no
  messages). Copied rows get FRESH UUIDs, so the proof is count + role + orphan checks, not id-set
  equality. Screenshots: `kleio-3-fix-item4-{0-swipe-group,branch}.png`.
- **item-5-new-chat-empty: PASS** — `draftExists: true`, `emptyTranscript: true`, `storedNothing: true`
  (no message row for the draft). Screenshot: `kleio-3-fix-item5-1-new-chat.png`.
- **item-6-menu-portal: PASS** — the menu is found globally by `data-chat-id` (body portal), its
  box `{"x":238.2,"y":160.7,"w":127.4,"h":146}` is inside the `1100x734` viewport
  (`inViewport: true`), and it closes on Escape (`closedOnEscape: true`) and on an outside click
  (`closedOnOutside: true`) while reopening (`reopened: true`). Screenshots:
  `kleio-3-fix-item6-{1-menu-open,2-menu-closed}.png`.
- **item-7-title-replace: PASS** — typed title → `confirmShown: true` → "yes" → `titleReplaced: true`;
  node:sqlite reads back `dbTitle: "Kleio Fake Title"`, `dbTitleSource: "auto"`, `titleInDb: true`,
  `sourceAuto: true`. Screenshots: `kleio-3-fix-item7-{1-typed-title,2-confirm-dialog,3-title-replaced}.png`.
- **item-8-search-model-labels: PASS** — `searchFound: true` (the distinctive word),
  `modelAnswered: true` (`/model` with no name), `labelsRendered: true`. Screenshots:
  `kleio-3-fix-item8-{1-search,2-model-show}.png`.

## Known Limitations

1. **Item-1 edit semantics:** editing a row DELETES everything after the addressed row (this is
   the intended truncate-after behaviour from decision 039, not a bug). The driver therefore
   deletes first and edits second, and asserts the earlier tool group survived the delete.
2. **Item-4 branch proof shape:** copied rows get fresh UUIDs (by design — a branch is a new
   conversation, not a pointer), so the driver proves the copy by row count, the note's role/seq,
   the absence of the inactive candidate, and the orphan check — NOT by id-set equality. The proof
   is count/role/orphan-based; exact set identity is not asserted and could not be, since the copied
   rows are new rows by definition.
3. The export check in `verify-3b-window.mjs` still does not observe the native OS save dialog or
   the file write (a native dialog cannot be driven over CDP); the write path is proven by the unit
   tests. Unchanged from the 3B fix pass; out of scope for this pass.
4. **Item-7's quiet title notice is PER-STORE, not per-chat:** `titleNotice` lives on the single
   `ChatStore` state (`packages/ui/src/state/chat-store.ts`), not on the per-chat record, so a
   failure notice raised while chat A is open is still there if the user switches to chat B (it is
   cleared only by a new notice, a successful run, or the dismiss button). This is the deliberate
   "one quiet inline notice" shape, not a per-chat queue.
5. **The "no overflow" assertions are CSS-rule checks in jsdom, not a painted layout:**
   `chat-layout.test.ts` parses `styles.css` and asserts the declarations exist (for example
   `overflow-x: hidden`, `overflow-y: auto`, `overflow-wrap: anywhere`), and
   `context-menu.test.tsx` stubs `getBoundingClientRect()` with hand-written rects because jsdom
   computes no layout. Nothing in the unit suite measures real painted geometry; the real geometry
   comes only from the window driver's `Runtime.evaluate` measurements (item 6's in-viewport box)
   and the screenshots.
6. **The three pre-existing window drivers and the new one were NOT re-run during the final
   documentation audit.** Their PASS records are the 2026-12-25 runs against the built app; the
   audit re-verified the check NAMES and COUNTS in each driver's `CHECKS` table (3a 6, 3b 9,
   3b-fix 3, 3-fix 8 — all match this report) and re-ran the unit suite and `pnpm check`, but did
   not relaunch the app. A green driver record is therefore "observed once on 2026-12-25", not
   re-observed by the audit. **RESOLVED 2026-12-26: the independent re-verification below re-ran
   all four drivers against a fresh build from HEAD — 8/8, 6/6, 9/9, 3/3, all PASS.**
7. **The recorded `pnpm check` output in this report is a partial excerpt** (the biome diagnostic
   block and the per-file test lines are elided). The full verbatim output is pasted in the final
   completion message, per the user's request.

## Conclusion

All nine items are complete, each with named commits, tests that read the real stored state back,
and real-window evidence:

- ✅ Item 1: row-id addressing end to end — `263e4b4`, `2f538e8`, `3841812`, `58dd1ab`, `4190afb`, `7b97ced`; proven by 7 protocol + 9 message-operations + 14 row-id-addressing + 2 chat-store tests; real-window `item-1-live-row-id` PASS with three empty orphan lists.
- ✅ Item 2: e2e on a realistic chat — `830c6ea`; 14 tests, SQL diff by row id after every operation.
- ✅ Item 3: local_note survival — `0feea2e`; 5 tests + real-window `item-3-local-note` PASS (restart-observed).
- ✅ Item 4: branch copies visible only — `c19fa98`; e2e tests + real-window `item-4-branch-visible-only` PASS (inactive candidate proven present in the source, absent in the copy).
- ✅ Item 5: "+ New" empty chat — `178b5cb`; 7 e2e tests + real-window `item-5-new-chat-empty` PASS.
- ✅ Item 6: context-menu portal — `bdb1e7c`; portal tests + real-window `item-6-menu-portal` PASS (numerically in-viewport, Escape + outside close).
- ✅ Item 7: replace-a-typed-title — `25230fe`; db-history/agent-service/UI tests + real-window `item-7-title-replace` PASS (DB read-back `title_source='auto'`).
- ✅ Item 8: search row, `/model` show, stage labels — `25230fe`; layout tests + real-window `item-8-search-model-labels` PASS.
- ✅ Item 9: real-window verification — `78876fa` (driver fixes in `7b97ced`); the new `verify-3-fix-window.mjs` at 8/8 plus the three existing drivers re-run 6/6, 9/9, 3/3; 19 screenshots + 8 server logs in `docs/screenshots/stage-3-fix/`.

**Decisions touched by this pass:** 043 (NEW, `58bfb42`), 039 (amended, `58bfb42`), 034 (amended,
`178b5cb`), 035 (amended, `25230fe`). All three amendments are purely ADDITIVE — each is an
"## Amendment (…, 2026-12-25)" section appended to the file with zero deleted lines, so the
original decision text is intact in every case.

`pnpm check` green (1847 tests, 79 files). The three pre-existing window drivers re-run green
(6/6, 9/9, 3/3), including the two previously failing 3b-fix checks whose root cause was fixed by
`4190afb` + `7b97ced`. Nothing pushed; everything committed locally.

## Independent re-verification (2026-12-26)

A later pass re-checked all nine items against the committed code instead of against this report's
claims, and re-ran every window driver by hand. `git pull` reported "Already up to date"; the tree
was clean and `HEAD` == `origin/main` == `38fd9b0` (0 ahead / 0 behind).

**Code checks (grep/read, all confirmed present):**

- Item 1: `resolveRow()` is the sole addressing primitive in
  `packages/core/src/store/message-operations.ts` (defined at line 101, five call sites); the
  positional helpers `rowIdAtPosition` and `positionOfMessage` are GONE from `packages/` and
  `apps/`; `swipeGroupsFor` survives only as the group→row-id matcher in `agent-service.ts` (it
  returns groups keyed by `activeId`, not positions). `rowId` is optional on the protocol message
  (`messages.ts:72`) and stripped before the model request (`messages.ts:90`). Decision 039 carries
  its "SUPERSEDED by decision 043" amendment (line 72ff) and 043 exists.
- Item 3: `snapshotForUi()` is a distinct read at `chat-history.ts:302`, used by the UI paths
  (`agent-service.ts:2025`, `:2219`) while `snapshot()` feeds the model.
- Item 4: `toCopy` filters `row.is_active !== 0` (`message-operations.ts:295`) and the copied-row
  INSERT carries `parent_id`, `is_active` and `markdown_toggle` (line 319, value at line 334).
- Item 5: `draftChatId` / `clearVisibleChat()` in `chat-store.ts` (line 2432), rendered as the
  highlighted draft row in `ChatsPanel.tsx`.
- Item 6: `createPortal` in `ContextMenu.tsx` with the pure `placeMenu()` in `menu-position.ts`;
  Escape, outside-click (`mousedown` capture), `resize` (re-places) and `blur` listeners all wired.
- Item 7: the "Replace your typed title?" confirmation at `ChatsPanel.tsx:197`; failures surface as
  `state.titleNotice`, explicitly documented as never the red error banner; decision 035 carries its
  amendment at line 131 ("the explicit `regenerate-title` command REPLACES a typed title").
- Item 8: `show-model` slash result in `packages/core/src/agent/slash-commands.ts:106` handled at
  `agent-service.ts:1524`; the `/tasks` and `/timers` stage-4 labels at `slash-commands.ts:154`;
  the search row's `.chats-search-row` / `.chats-search-toggles` structure asserted by
  `chat-layout.test.ts`.

**What I ran, against a fresh `pnpm run build:core-host && pnpm run build` from HEAD:**

| Driver                         | Result                                     |
| ------------------------------ | ------------------------------------------ |
| `verify-3-fix-window.mjs all`  | **8/8 PASS** (item-1 … item-8)             |
| `verify-3a-window.mjs all`     | **6/6 PASS**                               |
| `verify-3b-window.mjs all`     | **9/9 PASS**                               |
| `verify-3b-fix-window.mjs all` | **3/3 PASS**                               |
| `pnpm check`                   | exit **0** — 1847 tests / 79 files, ~3.0 s |

The item-1 detail, re-read from that run: `editId: 01a2af06-c28e-7cf3-8c7f-576cd1b3e08`,
`deleteId: 01a2af06-c95b-72da-80fd-37e8a24b108` (real UUIDv7 stored ids, not positions),
`hasToolRows: true`, `deleteRemoved: true`, `earlierToolGroupSurvived: true`, `editLanded: true`,
and `beforeOrphans` / `afterDeleteOrphans` / `afterOrphans` all `[]`. I also opened
`kleio-3-fix-item1-3-after-delete.png` and confirmed the `echo` tool-call lines with their `ok`
results are intact above the follow-up turn.

**Safety and evidence integrity:** the re-runs wrote to fresh temp shot dirs
(`/tmp/kleio-3-fix-verify-rerun`, `/tmp/kleio-3-fix-item1-only`) so the committed evidence under
`docs/screenshots/stage-3-fix/` is unmodified — that directory holds 19 PNG + 8 server logs (27
tracked files), matching this report's "19 screenshots + 8 server logs" claim. Real
`~/.config/kleio/settings.json` (mtime 2026-12-24 14:54) and `~/.local/share/kleio/kleio.db`
(mtime 2026-12-24 21:47) both predate the runs and were untouched; fake model only, temp HOME /
XDG_RUNTIME_DIR / KLEIO_DATA_DIR per scenario. The working tree stayed clean — **no code change was
needed; the pass's claims held.**

**One honest finding left open:** `createDbSearchStore`'s `search()` scores cognitive complexity
**66** against the repo's 25 limit (`packages/core/src/store/db-search.ts:78`), with a second at
**36** in `packages/ui/src/connection/fake-connection.ts:406`. These are inside the pre-existing
98-warning lint budget that `pnpm check` exits 0 with, and none were introduced by this pass — but
the 66 is a genuine refactor candidate for a later stage, recorded here rather than silently
ignored.
