# Stage 3B Fix Pass Report

**Date:** 2026-12-24 (initial) / 2026-12-25 (completion pass + swipe UI fix pass)
**Status:** COMPLETE — all 4 items implemented, tested end-to-end, real-window-verified, and committed

## Summary

This fix pass implements four items from the Stage 3B feedback. The first
pass (commits `cd44f3d`, `b0ebd42`, `f791519`, `1c2549f`) delivered the
protocol/storage layers only — with placeholder tests and no UI. The
completion pass (commits `11b68fc`, `7b297d1`, `3e7a725`, `7fc77fb`) closed
the four gaps: real swipe UI end-to-end, the DB-backed markdown toggle wired
through the whole stack, and a real-window verification script following the
decision 019 harness pattern.

An item without proof is not done. Every item below lists its commits and
the tests that prove it, run against real implementations (no placeholders,
no skipped tests).

## Item-by-Item Details

### Item 1: Slash Replies as Local Notes

**Commits:** `cd44f3d` (initial), verified unchanged in the completion pass.

**What was implemented:**

- `local_note` role in the protocol message schema (`packages/protocol/src/messages.ts`)
- Slash command replies stored as `local_note`, never sent to the model
  (`packages/core/src/agent/agent-service.ts`)
- Snapshot filtering of `local_note` in `packages/core/src/history/in-memory-history.ts`
  and `packages/core/src/store/chat-history.ts`
- UI renders local notes with the "Note" label; export labels them
  "Note (local only)"

**Proof:**

- `packages/core/src/agent/agent-service.test.ts`: "slash replies are stored
  as local_note, never sent to the model", "model request after slash command
  contains no local notes", "normal turn after /help has clean alternating
  history" — all passing in the final run.
- `packages/ui/src/features/chat/chat-view.test.tsx`: the slash-command suite
  (6 tests) passing.

### Item 2: Swipe Candidates — Storage AND UI, End-to-End

**Commits:** `b0ebd42` (storage + decision 042), `11b68fc` (core/protocol
commands, e2e tests, real store unit tests), `7b297d1` (the UI),
`6c9a7e4` (the swipe entry point on the latest no-tool reply — the UI gap
that blocked the first candidate), `12ee4ef` + `3dd0861` (the driver and the
swipe-group position fix — the real-window proof).

**What was implemented:**

- Storage (decision 042): migration v4 (`parent_id`, `is_active`),
  `createSwipeGroup` (idempotent), `addSwipeCandidate`, `switchSwipeCandidate`,
  `cleanupSwipeCandidates` (on the next user message), `getSwipeGroupId`,
  `getSwipeCandidates`; active-only snapshot/search/export filters.
- Protocol: `swipe-regenerate` / `swipe-switch` commands, `swipeGroups` on
  the state/open-chat results (`packages/protocol/src/commands.ts`,
  `packages/protocol/src/rpc.ts`).
- Core: `handleSwipeRegenerate` guards — the last row must be an assistant
  reply, it must BE the last row, and any row of the reply's turn_id that is
  a tool call or tool result is refused (a swiped tool turn stays honest);
  `handleSwipeSwitch` validates the target belongs to the group.
- UI: `swipeGroups` in `ChatStoreState`, `swipeRegenerate`/`swipeSwitch`
  store methods, the `‹ n/m ›` `SwipeArrows` component in `ChatView.tsx`
  (wrapping arrows, position counter, per-reply Regenerate button, all with
  `data-testid`s), wired through `App.tsx`.

**Proof:**

- `apps/desktop/src/core-host/swipe-candidates.test.ts`: 10 end-to-end tests
  against `node:sqlite` on temp files — regenerate creates candidates,
  switching changes the active one, the next message deletes the inactive
  ones, candidates survive a restart, export contains only the active one,
  search indexes only the active one, the tool-turn refusal, the
  no-database refusal, AND the two position regression tests (the group
  position follows the rendered reply — decision 039 — over the
  snapshot-visible rows; both fail on the old filtered-rows computation).
  All assertions read the STORED rows back with SQL.
- `packages/core/src/store/swipe-candidates.test.ts`: 7 unit tests against a
  recording fake database, pinning the SQL contract of each store function.
- `packages/ui/src/state/chat-store.test.ts`: 4 swipe tests (load carries the
  groups, regenerate/switch send the commands, a failure surfaces honestly).
- `packages/ui/src/features/chat/chat-view.test.tsx`: 10 swipe tests (arrows
  at the stored position, the entry point on the latest no-tool reply,
  entry point only there, next/prev send the command with the right ids,
  wrapping, regenerate button, single candidate shows nothing, the click
  sends swipe-regenerate, the tool-turn reply keeps the regenerate-from-here
  warning and shows no swipe control).
- **Real-window proof (2026-12-25, re-run after the fixes):** the
  `swipe-candidates` check PASSES against the built app: the entry point
  (Regenerate only) is on the latest no-tool reply, clicking it creates the
  candidate and the `‹ 2/2 ›` arrows appear, the next arrow switches, the
  second turn's request carries exactly ONE assistant row (the fake server's
  request log proves the inactive candidate was dropped from storage), and
  the arrows are gone after the next message. Screenshots:
  `docs/screenshots/stage-3b-fix/kleio-3b-fix-swipe-{1,2,3,4}-*.png`.
- **Bugs found and fixed during the real-window run (this pass):**
  1. **UI gap (commit `6c9a7e4`):** no UI entry point existed to create the
     FIRST swipe candidate — the `swipe-regenerate-<position>` button lived
     inside `SwipeArrows`, which rendered nothing for a group with ≤1
     candidate. Fixed: `SwipeControl` renders the control (Regenerate only,
     no arrows) on the LATEST assistant reply of a turn that ran NO tools;
     tool-call replies keep the existing "Regenerate from here" warning
     flow and are refused by the core anyway.
  2. **Swipe-group position (commit `3dd0861`):** `swipeGroupsFor` computed
     each group's position over the group's OWN rows (always 1 for a
     one-candidate group) while the UI and the handlers address a reply by
     its position over the snapshot-visible rows — the UI never matched the
     group to the rendered reply, so the arrows never appeared after the
     first swipe. Fixed: the position is now the ACTIVE candidate's position
     among the snapshot-visible rows (the row the transcript renders), and
     two regression tests pin it.

### Item 3: Markdown/Raw Toggle Persisted in the Database — Fully Wired

**Commits:** `f791519` (migration v5 + store functions, UI not wired),
`3e7a725` (the completion: whole-stack wiring).

**What was implemented (completion pass):**

- Protocol: `set-markdown-toggle` command (`messageId` = the 1-based
  position, `showRaw` boolean); `markdownToggles` (record keyed by position)
  on BOTH `openChatResultSchema` and `stateResultSchema`.
- Core: `handleSetMarkdownToggle` resolves position → row id and writes the
  `markdown_toggle` column; `markdownTogglesFor` maps rows → positions and
  rides `get-state` and `open-chat`.
- UI: `markdownToggles: Record<number, boolean>` in `ChatStoreState`,
  hydrated in `load()`; `setMarkdownToggle(position, showRaw)` store method
  sends the command then reloads; `MessageBubble` now takes `position`,
  `showRaw` and `onSetMarkdownToggle` props and reads the STORE, not
  localStorage. The localStorage cache, its module-level cache and
  `__resetRawTogglesForTests` are REMOVED — the DB is the single holder, so
  the toggle survives a profile reset and appears in backups (the column is
  part of the messages table the backup copies).

**Proof:**

- `apps/desktop/src/core-host/markdown-toggle.test.ts`: 5 real-DB tests
  against `node:sqlite` on temp files — the command writes the column
  (read back with SQL: `[null, 1]`), a fresh service on the SAME database
  reads the toggle back through `get-state`, a checkpointed backup of the
  database carries the column, `get-state` carries the toggles keyed by
  position, and the no-database refusal is honest.
- `packages/core/src/store/markdown-toggle.test.ts`: 3 unit tests pinning the
  SQL contract of the store functions.
- `packages/ui/src/state/chat-store.test.ts`: 4 tests (load carries the
  toggles, an absent field marks nothing, the command carries the position
  and showRaw, a failure surfaces).
- `packages/ui/src/features/chat/chat-view.test.tsx`: 2 tests (the toggle
  click sends the command with the position; a stored toggle from the core
  is applied on hydration).

### Item 4: Real-Window Verification

**Commits:** `7fc77fb`, plus the verification-pass driver fixes and the
restart-observation harness change (`5bf6268`).

**Verification run commands (2026-12-25):**

```
pnpm run build   # (apps/desktop) build the app the driver launches
node apps/desktop/scripts/verify-3b-fix-window.mjs check markdown-toggle-db
```

Run against the built app with `DISPLAY=:1`, the fake model server, and a
temp HOME/XDG_RUNTIME_DIR/KLEIO_DATA_DIR; screenshots into
`KLEIO_3B_FIX_SHOT_DIR`.

**What was implemented:**

`apps/desktop/scripts/verify-3b-fix-window.mjs`, following
`verify-3b-window.mjs` and decision 019 exactly: builds, launches the BUILT
app with `--remote-debugging-port`, temp HOME/XDG_RUNTIME_DIR/KLEIO_DATA_DIR,
the fake model server (`scripts/e2e-fake-tools-server.ts`), raw CDP
`Input.dispatchMouseEvent`/`Input.dispatchKeyEvent` only (never
`element.click()`), screenshots + server logs into
`KLEIO_3B_FIX_SHOT_DIR` (default `/tmp/kleio-3b-fix-shots`), honest
PASS/FAIL/NOT-OBSERVED verdicts. Three checks:

1. `slash-help-no-chat` — /help answered by the core with NO chat request in
   the fake server's log; a normal message then produces exactly ONE chat
   request; the transcript alternates correctly.
2. `swipe-candidates` — swipe-regenerate creates a candidate (the arrows
   appear), the next arrow switches, the next message cleans the group up
   (the arrows are gone afterwards).
3. `markdown-toggle-db` — the toggle flips to Rendered with
   `aria-pressed=true`, the stored `markdown_toggle` column reads 1, and —
   after the app is KILLED and RELAUNCHED on the SAME temp data dir — the
   toggle is STILL "Rendered" with `aria-pressed=true` in the real window.

**The restart check (check 3) — OBSERVED in the real window (2026-12-25,
commit `5bf6268`).** The earlier honest limitation ("a full restart-in-driver
proof requires a second app launch, which the single-app harness does not
support") is RESOLVED: `runScenario` now exposes a `restart` handle (the
same pattern as the 2d `rules-restart` and 3a `kill-midstream-restart`
checks) — it kills the app, relaunches it with the SAME temp HOME/data env,
and reconnects over CDP. Check 3 uses it:

- Command: `node apps/desktop/scripts/verify-3b-fix-window.mjs check markdown-toggle-db`
  against the built app (`pnpm run build` first), `DISPLAY=:1`, fake model
  only, temp HOME/XDG_RUNTIME_DIR/KLEIO_DATA_DIR.
- Observed: `toggleLabel: Rendered`, `togglePressed: true` after the click;
  the stored DB read with `node:sqlite` returned
  `[{"seq":0,"role":"user","markdown_toggle":null},{"seq":1,"role":"assistant","markdown_toggle":1}]`;
  after `restart()` the relaunched window showed
  `afterRestart: {"toggleLabel":"Rendered","togglePressed":true}` —
  `persistedInWindow: true`. Verdict: **PASS**.
- Screenshots: `docs/screenshots/stage-3b-fix/kleio-3b-fix-toggle-1-before.png`,
  `kleio-3b-fix-toggle-2-after.png`, `kleio-3b-fix-toggle-3-after-restart.png`
  (the after-restart shot shows the raw markdown and the "Rendered" button in
  the freshly launched app).

The DB-level proof remains the unit test in
`apps/desktop/src/core-host/markdown-toggle.test.ts` (a fresh agent service
on the SAME database file reads the toggle back); the real-window run now
observes the same persistence through the actual app.

## Test Results

**Final run (`pnpm check`, 2026-12-25, after the restart-observation change
`5bf6268`):** typecheck, lint and the full suite all pass:

```
Checked 274 files in 69ms. No fixes applied.
Found 52 warnings.
Found 104 infos.
 Test Files  71 passed (71)
      Tests  1722 passed (1722)
```

No skipped tests. No disabled lint rules. TypeScript strict throughout; no
`any` was introduced.

## Migration Summary

Two migrations, forward-only, tested in `packages/core/src/store/migrations.test.ts`:

- **Version 4:** `parent_id` + `is_active` on messages (swipe candidates)
- **Version 5:** `markdown_toggle` on messages (toggle persistence)

## Decision Files

- `docs/decisions/042-swipe-candidates-storage.md` — the swipe candidates
  storage shape; supersedes the deferral in decision 039.

## Verification Run Results (2026-12-25, final re-run)

The verification script was executed against the built app with a display,
after the swipe UI entry point (`6c9a7e4`) and the swipe-group position fix
(`3dd0861`) landed. Final results — ALL THREE CHECKS PASS:

- ✅ **slash-help-no-chat: PASS** — /help answered by the core, no chat request
  in the fake server's log, exactly one chat request for the normal message,
  transcript alternates correctly (user, local_note, user, assistant).
- ✅ **swipe-candidates: PASS** — the entry point (Regenerate only) is on the
  latest no-tool reply; clicking it creates the first candidate and the
  `‹ 2/2 ›` arrows appear; the next arrow switches; the second turn's request
  carries exactly ONE assistant row (the fake server's request log proves the
  inactive candidate was dropped from storage before the request); the arrows
  are gone after the next message. Screenshots and the server log are in
  `docs/screenshots/stage-3b-fix/`.
- ✅ **markdown-toggle-db: PASS** — the toggle flips to "Rendered" with
  `aria-pressed=true` after the click; the stored `markdown_toggle` column
  reads 1 (node:sqlite on the temp database file); and after the app is
  KILLED and RELAUNCHED on the SAME temp data dir, the toggle is STILL
  "Rendered" with `aria-pressed=true` IN THE REAL WINDOW
  (`persistedInWindow: true`). The restart is OBSERVED, not inferred.
  Screenshots: `docs/screenshots/stage-3b-fix/kleio-3b-fix-toggle-{1-before,
  2-after,3-after-restart}.png`.

**Bugs found and fixed during the verification runs (both passes):**

1. **chat-store.ts: local_note role not appended in finishMessage** — the
   `finishMessage` method only appended messages with role `'user'` or
   `'assistant'`, not `'local_note'`. Fixed by adding `'local_note'` to the
   condition. Test added: "a local_note message-completed (the /help reply) is
   APPENDED".
2. **Driver: chatRequestCount over-counted** — the regex counted every line
   mentioning "chat request #N" (the server logs the number on multiple lines
   per request). Fixed by counting distinct request numbers and excluding the
   utility-model title request.
3. **Driver: transcript order check used stale state** — the check used
   `atHelp.messages` (state captured before sending "hello") instead of the
   final state. Fixed by using `afterTurn.messages`.
4. **UI: no entry point for the first swipe candidate** — the
   `swipe-regenerate-<position>` button lived inside `SwipeArrows`, which
   rendered nothing for a group with ≤1 candidate. Fixed in `6c9a7e4`:
   `SwipeControl` renders the control on the latest no-tool assistant reply
   (Regenerate only, no arrows); tool-turn replies keep the regenerate-from-
   here warning and are refused by the core anyway.
5. **Core: swipe-group position did not follow the rendered reply** —
   `swipeGroupsFor` computed the position over the group's own rows (always
   1 for a one-candidate group) instead of over the snapshot-visible rows the
   UI addresses. Fixed in `3dd0861`: the position is now the ACTIVE
   candidate's position among the snapshot-visible rows, with two regression
   tests (they fail on the old computation).
6. **Driver: swipe check race conditions** — waiting for "Ready" after the
   click returned before the re-run even started (the state is Ready until
   the core emits `connecting`); the log lines carry a `[fake-tools] ` prefix
   and are truncated without `--full-log-content`; after the cleanup the
   control div legitimately remains (the entry point on the old reply), so
   "arrows gone" is checked as counter/prev/next absent, not the div. Fixed
   in `12ee4ef` and the follow-up driver edits.

## Known Limitations

1. ~~**The swipe-candidates check cannot be fully tested end-to-end from the
   UI.**~~ RESOLVED in `6c9a7e4`: the swipe control (Regenerate only, no
   arrows) now renders on the latest no-tool assistant reply as the entry
   point to the swipe flow, and the real-window check PASSES end-to-end
   (entry point → click → `‹ 2/2 ›` arrows → switch → storage cleanup).
2. ~~**Check 3's restart persistence is NOT OBSERVED in the driver.**~~
   RESOLVED in `5bf6268`: the harness gained a `restart` handle (kill,
   relaunch on the same temp data dir, reconnect), and check 3 now observes
   the toggle persisting across a REAL app restart in the window
   (`persistedInWindow: true`), plus the stored column read with
   `node:sqlite`. Verdict: PASS.

## Conclusion

All four items are complete, each with named commits and passing tests that
read the real stored state back, and the real-window verification now PASSES
all three checks. Item 2 (swipe candidates) is complete end-to-end: storage,
protocol, core, the UI entry point (`6c9a7e4`), the position fix (`3dd0861`),
and the real-window proof (2026-12-25 re-run: all three checks PASS).

- ✅ Item 1: Slash replies as local notes — `cd44f3d`, proven by agent-service tests + real-window check PASS
- ✅ Item 2: Swipe candidates — `b0ebd42`, `11b68fc`, `7b297d1`, `6c9a7e4`, `12ee4ef`, `3dd0861`; proven by 10 e2e + 7 store + 10 UI tests; real-window check PASS (entry point → arrows → switch → storage cleanup)
- ✅ Item 3: Markdown toggle in the DB, whole stack — `f791519`, `3e7a725`, proven by 5 real-DB + 3 store + 6 UI tests + real-window check PASS (toggle flip, stored column, and — in `5bf6268` — persistence across a REAL app restart observed in the window)
- ✅ Item 4: Real-window verification script — `7fc77fb` + this pass's fixes + `5bf6268` (restart handle), executed 2026-12-25: 3/3 PASS, including the restart check OBSERVED in the real window
