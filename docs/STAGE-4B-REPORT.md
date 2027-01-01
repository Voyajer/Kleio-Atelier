# Stage 4B Report: Context Window Management

**Date:** 2027-01-01
**Commit range:** `bf9f59d` → `1c6374a` (items 1–5) plus the item-6 commit (real-window checks +
the compaction pin fix + this report)
**Status:** All 6 items of stage 4B are implemented, tested and committed. The real-window
verification passed **3/3** against the built app with the fake model server and temp HOME/data
folders. Item 6's run found and fixed one real product bug: a pinned message could be COVERED by a
summary (compaction ignored pins), contradicting item 5's committed claim that "a pin survives
pruning AND summarising" — fixed in the item-6 commit with a regression test. `pnpm check` green at
the item-6 head: typecheck clean, lint 0 errors (pre-existing warnings unchanged), **2662 tests /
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

**Full report:** this file. **Progress:** `docs/PROGRESS.md`.
