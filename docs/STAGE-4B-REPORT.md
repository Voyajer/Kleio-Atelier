# Stage 4B Report: Context Window Management

**Date:** 2027-01-01
**Commit range:** `bf9f59d` → `1c6374a` (items 1–5) plus the item-6 commit (real-window checks +
the compaction pin fix + this report)
**Status:** All 6 items of stage 4B are implemented, tested and committed, and the 5-item fix pass
(2027-01-01, see below) closed five review gaps. The real-window verification passed **3/3**
against the built app with the fake model server and temp HOME/data folders (item 6), and the fix
pass added a fourth check (`4b-double-compaction`) that proves a chat compacts TWICE — **4/4 PASS**.
Item 6's run found and fixed one real product bug: a pinned message could be COVERED by a summary
(compaction ignored pins), contradicting item 5's committed claim that "a pin survives pruning AND
summarising" — fixed in the item-6 commit with a regression test. `pnpm check` green at the
fix-pass head: typecheck clean, lint 0 errors (pre-existing warnings unchanged), **2679 tests /
105 files pass**.

## What was built, per item

### Item 1 — A skipped tool call still ends its row (commit `bf9f59d`)

- Calls announced by `tool-call-started` but never run (repeated-call/tool-loop stop,
  invalid-arguments brake, user stop, or an error) now emit `tool-call-finished` with status
  `'not-run'` before the skipped message is pushed, so no chat row is left pending.
- Proof: `run-turn-tools.test.ts` adds four tests, one per skip path.

### Item 2 — "What should Kleio call you?" (commit `2dbed64`)

- A `userName` setting: one system line ("The user's name is X. Address them as X when you use a
  name.") rides AFTER the character layer, and the name is shown on user bubbles. The field
  round-trips through the protocol connection schema and the persisted settings file; absent stays
  absent (no line, no bubble change).
- Proof: `connection.ts` schema test, `SettingsForm.tsx` test, `chat-view.test.tsx` bubble test.

### Item 3 — Context budget + pruning (commit `70deb26`)

- New module `packages/core/src/agent/context-budget.ts`: the token estimate (~4 chars/token,
  765/image), the budget builder (effective size from decision 005, reply reserve from
  `maxOutputTokens` or the 4096 default, 8192 large-tool-result reserve) and `pruneToFit` — drop
  OLD images first, drop whole old tool steps second (never split a call from its result), shorten
  old tool outputs third. Never touches system layers, pinned items or the latest turn; the stored
  history is never mutated.
- `runTurn` takes an optional `contextBudget` and re-prunes the REQUEST copy before every model
  step. `agent-service` passes the budget built from `effectiveContextSize(config, detected)` — a
  tiny manual size prunes the old image from the wire while the history keeps it; no size at all
  means no pruning (the honest "cannot estimate against nothing" case).
- Proof: 17 unit tests for the module, 3 `runTurn` integration tests.

### Item 4 — Summary compaction (commit `41f926f`)

- New module `packages/core/src/agent/compaction.ts`: when the request still does not fit AFTER
  pruning, the OLDEST messages are summarised with the chat's model (the utility model when one is
  set, like the title flow). The summary is sent IN PLACE OF the covered messages, AFTER the system
  layers, labelled as a RECORD (`>>> kleio-summary: …`, not instructions, grants no permission).
  The summary is STORED BESIDE the history (`chat_summaries`, migration 15) and reused on later
  requests; editing or deleting a covered message DISCARDS it. `/compact` summarises on demand. A
  failed summarising call is SAID so, plainly, and the history stays as-is.
- Proof: 11 unit tests for the module, plus the service-level compaction tests (tiny size replaces
  covered messages, stored summary reused without a second call, failed call leaves the request
  uncompacted and says so, delete discards, edit keeps).

### Item 5 — The context panel with pins (commit `1c6374a`)

- protocol: `contextPinSchema` / `ContextPin`; `set-context-pins` command;
  `contextPinsResultSchema` (`{ok, pins}`, most-specific-first in the union); `contextPins`
  optional on open-chat and get-state results.
- core: `chats.context_pinned_json` (migration 15) via `getPins`/`setPins`; the
  `set-context-pins` handler (identity-less pin refused; no-database refused); the pins ride the
  turn's context budget (item 3) so a pinned message is never pruned or summarised; get-state reads
  them back.
- ui: `ChatStore` carries `contextPins`; the fake connection implements the command; `ContextView`
  renders the rows, the per-message token estimate, the total against the effective context size
  (the honest "no context size known" when there is none), the pin toggles and the pinned list; the
  header's Context button toggles the panel in the right-hand slot (one at a time with the
  terminal); `/compact` marked implemented (item 4).
- Proof: 4 core tests (write/read-back, pinned message survives the prune, identity-less pin
  refused, no-database refused), 4 store, 10 view, 2 App.

### Item 6 — Real-window checks + the compaction pin fix (this commit)

- **The fake tools server gains a `long-plain` scenario** (`scripts/e2e-fake-tools-server.ts`): the
  FIRST fresh turn of a chat answers with ONE long plain reply (many DISTINCT sentences, default 400
  via `--long-reply-sentences` / `KLEIO_E2E_TOOLS_LONG_REPLY_SENTENCES`), every later request the
  short plain reply. A tiny manual context size then overflows on the SECOND turn — the
  compaction/pruning window the check drives.
- **The driver** `apps/desktop/scripts/verify-4b-window.mjs` (decision-019 harness pattern) runs
  three checks against the built app with a temp HOME + `KLEIO_DATA_DIR` and the fake server only:
  - `4b-panel-estimates` — the context panel opened from the header shows "About N of 300 tokens of
    the next request", a per-message "~N tok" estimate and a pin toggle on a stored row. **PASS.**
  - `4b-pin-survives` — with `contextSizeOverride 300`, pinning the first user message and sending
    a second turn keeps the pinned text ON THE WIRE (the fake server's request log shows it in the
    second turn's request) while the panel still shows the row as Pinned. **PASS.**
  - `4b-panel-slot` — the header Context button opens the panel; the Terminal button switches the
    right-hand slot and the context panel is hidden while the terminal is open; clicking Context
    with the terminal open does not close the terminal (the context stays hidden — the honest App
    rule, recorded as observed). **PASS.**
- **The bug item 6 found and fixed:** the `4b-pin-survives` check FAILED on the first run. The wire
  for the second turn showed the pinned first user message REPLACED by the `>>> kleio-summary`
  message — compaction covered it. Item 5's commit message claimed "a pin survives pruning and
  summarising", but its core test only proved "survives the PRUNE" (`pruneToFit`'s `matchesPin`
  guard); `applyCompaction` in `run-turn.ts` ignored pins entirely. Fixed in
  `applyCompaction`: a pinned message is never covered by a summary — a stored summary is reused
  only when no covered row is pinned, and a fresh summary covers everything EXCEPT the pinned rows.
  A covered slice left with no row ids (only system layers, or only pinned rows) makes NO
  summarising call (that is "nothing to cover", not a failed call, so the failure notice does not
  fire for it). Regression test: `agent-service.test.ts` "item 6 fix: a pinned message is NEVER
  covered by a summary".
- **Screenshots:** 6 PNGs in `docs/screenshots/stage-4b/`, each opened and confirmed to show what
  the check claims (the estimates panel with "About 19 of 300 tokens" and per-row `~N tok`; the pin
  toggled to "Pinned" with the row listed; the panel open / terminal open / context hidden states;
  the second-turn request carrying the pinned message on the wire — read from the server's own log).

## What was verified

- **`pnpm check` green** at the item-6 head: typecheck clean, lint 0 errors (the pre-existing
  warning baseline unchanged), **2662 tests / 105 files pass**.
- **Real window:** all 3 checks PASS end to end in `all` mode (exit 0), observed in the built app
  with the fake model server; the pin-survives wire proof is read from the fake server's own request
  log, not from the UI.
- **Safety rules:** temp data folders everywhere (`mkdtemp` per check); fake server only — no real
  model server contacted; no real user settings/database touched.

## What could NOT be verified / known gaps

1. **The terminal pane's PTY content is not visible in the headless window screenshots** — the
   `4b-panel-slot` check asserts the DOM state (`terminalOpen: true`, `contextOpen: false`), which
   is the honest evidence; the PTY output itself is not rendered in the captured PNG.
2. **The compaction pin fix is proven at the unit + service level and on the wire, but the
   `covered_seq` value in the regression test is an implementation detail** — the property under
   test (the pinned row rides the wire, never covered) is asserted directly; the stored `covered_seq`
   is asserted for completeness but its exact value depends on the covered-slice computation.
3. **The `long-plain` scenario's distinct-sentence change is untested in isolation** — it is exercised
   end to end by `4b-pin-survives` (the reply's size overflows the budget and the check reads the
   wire), but no unit test asserts the sentence-distinctness property itself.

## Stage 4B fix pass (5 items, 2027-01-01)

A review pass over stage 4B found five gaps. Each item landed with its failing test first and its
own commit; `pnpm check` was green at every commit (the last head: **2679 tests / 105 files**).

### Item 1 — compaction keeps the previous exchange verbatim (commit `03ab3c7`)

- `safeCutIndex` now cuts AT THE PREVIOUS EXCHANGE'S START (the last user message before the latest
  turn), not at the latest turn's start — the user's own words from one turn ago were being
  summarised away. The kept region grows BACKWARD over any tool step that opens it, so a cut never
  lands between a tool call and its result.
- Proof: `compaction.test.ts` cut tests + the service test "the kept previous exchange carries its
  reasoning when Preserve reasoning is on".

### Item 2 — size-check stored-summary reuse, pinned rows ride, edit discards (commit `f36582f`)

- A stored summary is reused ONLY when the request FITS WITH it; when it still does not fit, a NEW
  summary is made that INCLUDES the newer messages — a chat can compact more than once.
- A pinned message inside the covered range no longer blocks reuse (the summary replaces the covered
  rows it can; the pinned rows still ride).
- Editing the LAST covered row discards the stored summary even when no later row is deleted.
- Proof: `agent-service.test.ts` compaction tests (the size-check reuse, the pinned-covered-range
  reuse, the edit-discards tests).

### Item 3 — Stop cancels summarising, 5-minute timeout, chat shows summarising (commit `c30d2b8`)

- The summarising call rides the TURN's abort signal (not a throwaway controller), so the user's
  Stop cancels a running summary. A 5-minute timeout is the backstop.
- The chat is told the summarising is RUNNING ("Summarising the older conversation…") before the
  call starts, and the stored summary rides as a chat note where the compaction happened.
- Proof: `agent-service.test.ts` (the Stop-cancels test, the chat-shows-summarising test).

### Item 4 — the context panel from the core's breakdown, remove-from-context + undo (commit `71e0aa9`)

- protocol: `get-context-breakdown` + `remove-from-context` commands; the breakdown result carries
  the parts (kind, label, tokens, rowId, role), the size and the total.
- core: `contextBreakdownFor()` builds the breakdown from `initialMessages` + the system layers +
  the core facts + the stored summary (covered rows and removed rows left OUT); `runTurn` filters
  `removedContextRowIds`; the removals store (`chat_context_removals`, migration 16) marks a row
  TOGETHER with its tool group (never orphaned) and is undoable.
- UI: `ContextView` holds the core's breakdown locally (refreshed on open and on every message
  change), shows pins by TEXT not raw ids, offers Remove/Undo per stored row, and the compaction
  note rides collapsed with the summary expandable.
- App: the context button works while the terminal is open and REPLACES it (the slot is one at a
  time); `/context` opens the panel (the core still answers the usage text).
- Proof: 8 core breakdown tests, 9 view tests, 3 App tests (11 App tests total).

### Item 5 — the real-window double-compaction check (this commit)

- **The fake tools server answers the summarising call** (`scripts/e2e-fake-tools-server.ts`): the
  request whose FIRST message is the summary system prompt ('You summarise a conversation for
  context compaction.') is detected by shape (`isSummaryRequest`, the same rule decision 035(e)
  gives the title flow) and answered with a fixed summary text — no chat reply. Proof: two new
  `e2e-fake-tools-server.test.ts` tests (the summary shape is answered as a summary; a chat-shaped
  request under `long-plain` still gets the plain reply).
- **The driver gains `4b-double-compaction`** (`apps/desktop/scripts/verify-4b-window.mjs`): with
  `contextSizeOverride 300` and the `long-plain` fake, four turns. PASS requires: the fake answered
  a summary-shaped call, the chat shows the summarising note TWICE (a second compaction happened),
  and the THIRD turn's request — the first sent after the first compaction — carries the stored
  summary marker (`>>> kleio-summary:`) on the wire, read from the fake server's own request log.
  **PASS** (2 summary calls, 2 summarising notes, marker on the wire).
- **The two existing checks were updated to the new semantics** (they asserted the OLD behaviour and
  would have failed): `4b-panel-slot` now asserts the REPLACE rule (clicking Context with the
  terminal open REPLACES it — the terminal closes, the panel renders); `4b-pin-survives` asserts the
  pinned list by TEXT (the item-4 panel shows pins by message text, not raw ids);
  `4b-panel-estimates` waits for the async core breakdown instead of a fixed sleep.
- **Screenshots:** `kleio-4b-double-compaction-first.png` and `kleio-4b-double-compaction-second.png`
  (the second shows the NOTE "Summarising the older conversation…" and the summary note), each
  opened and confirmed. The other stage-4b PNGs were re-opened too: the estimates panel ("About 293
  of 300 tokens", per-row `~N tok`), the pin states ("Pinned" + the pinned list by text), and the
  slot states (context open / terminal open / context replacing the terminal).

**Full report:** this file. **Progress:** `docs/PROGRESS.md`.
