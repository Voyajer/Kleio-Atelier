# Stage 2F Report: the items 6–14 fix pass and the full 16-check verification

**Date:** 2026-12-22
**Commit range:** `7ead758` → `ab0a76c` (the 2g items 6–14, 9 commits)
**Status:** Complete. Every item implemented, tested, committed and verified in the real window against the fake tools server. The full 16-check suite (`apps/desktop/scripts/verify-2g-terminal-tabs.mjs`) passes end to end, exit 0. Screenshots in `/tmp/kleio-2f-shots/`.

Stage 2g was delivered as two passes: the first five items (rule dialog, theme, system prompt, inline approvals, live theme) and this fix pass (items 6–14: the eight behavioural fixes plus the fake-server scenarios and window checks that prove them). This report covers the fix pass; the full 16-item record is in `docs/STAGE-2G-REPORT.md`.

## The items

### Item 6: Failed-start terminals are honest (commit `7ead758`)

A terminal that fails to start (bad cwd, missing shell, unwritable rcfile) is now honest: the entry is dropped, it does NOT burn the chat's cap, nothing is announced, and the refusal carries the host's reason. A pty exit drops the terminal with the same construction as `kill()` — flush first (the dying shell's output still reaches the tab), dispose subscriptions, emit `terminal-closed` at the same instant — so a shell that exited, crashed or never really started can never linger as a clickable zombie tab. A killed terminal does not announce twice when its pty exits later.

**Proof:** 4 new tests in [`manager.test.ts`](../packages/core/src/terminal/manager.test.ts) (spawn-throws refusal + no cap burn, pty-exit drop + closed event + flush-before-drop, double-announce guard, dead terminals do not count against the cap — 4 more opens succeed after all die). Real window: the `failed-start` check PASSES — the refusal is visible and the cap is not burned (`kleio-2g-10-failed-start.png`, `kleio-2g-10b-failed-start-cap.png`).

**Honest caveat:** node-pty 1.1.0 does not throw synchronously for a bad cwd, so the sync-refusal path is unit-tested only; the real-window check exercises the end-to-end refusal flow.

### Item 7: Optional terminalId (commit `d919474`)

`terminalId` is now OPTIONAL for run/read/send_input/interrupt/close. An explicit id always wins; an absent id resolves to the chat's single live terminal; `run` with zero terminals opens one in the working folder first; 0 or 2+ terminals for a non-run action refuses honestly ("ambiguous: … name one with terminalId"). Results, still-running messages and approvals report the RESOLVED id; the approval text names "this chat's terminal", never an id.

**Proof:** 8 new tests in [`terminal-tool.test.ts`](../packages/core/src/tools/terminal-tool.test.ts) (54 total). Real window: the `implicit-run` check PASSES (`kleio-2g-11-implicit-run-approval.png`, `kleio-2g-11-implicit-run-result.png`).

### Item 8: Optional agent justification (commit `08f92eb`)

The registry no longer fabricates a justification — a call carries a justification ONLY when the tool's `approvalText` supplied one. Every terminal action accepts an optional `justification` (1–2000 chars) passed through verbatim; the UI labels it "Agent's reason". **Forgery test:** a made-up reason in the arguments does NOT bypass the approval — the request still asks, the command does not run while pending, deny still denies, and the reason is display-only (never read by rules; decision 012's invariant unchanged).

**Proof:** 4 terminal-tool tests (58 total), 2 tools tests (36 total), 1 chat-view test (74 total). Real window: the `justification` check PASSES (`kleio-2g-12-justification.png`).

### Item 9: Per-action approval table (commit `baf634c`)

New registry seam `approvalFor?(input): boolean` on `ToolDefinition`. Terminal tool: open/run/send_input/interrupt/close ASK (state changes); list and read do NOT (pure observations). `file_read` is `approval: 'never'` again (decision 017(a) reversed in 2g): a read changes nothing on disk; the exfiltration path is bounded by the envelope, the size cap and the history trail. `file_edit` still always asks (decision 012(b)).

**Proof:** terminal-tool 60 tests (list/read straight through; asking actions still ask), file-tools 34 tests (read no-request, edit still asks). Real window: the `read-no-ask` check PASSES (`kleio-2g-13-read-no-ask.png`).

### Item 10: Approval timeout default is one hour (commit `5b1788b`)

`DEFAULT_TIMEOUT_MS` 5 min → 60 min; `DEFAULT_MIN_TIMEOUT_MS` stays 30 s; `APPROVAL_TIMEOUT_DEFAULT_SECONDS` 300 → 3600; DESIGN.md §7 default line amended. The setting path is unchanged.

**Proof:** approvals tests (1 h default, 2 h custom override), protocol test (pins 3600/30), agent-service test (pins the constant and the absent-setting deadline). Real window: the `timer-one-hour` check PASSES (`kleio-2g-14-timer-one-hour.png`).

### Item 11: The completion event carries its model step (commit `8515f1f`)

`messageCompletedEventSchema.message` gains optional `step` (0-based, display-only, absent on older cores); `run-turn.ts` stamps the step the turn ended on; `chat-store.ts` carries it onto the UI message. One assistant message per model step is the DESIGN.md storage shape; the step lets the UI group a step's reasoning/text/tool lines. History and wire shape unchanged.

**Proof:** run-turn test (step 0), run-turn-tools test (two steps → two assistant messages, completion carries step 1), chat-store tests (step rides the event; no step invents nothing). Real window: the `one-message-per-step` check PASSES (`kleio-2g-15-one-message-per-step.png`).

### Item 12: Hide KLEIO-PROMPT markers (commit `422ad60`)

New protocol module [`terminal-markers.ts`](../packages/protocol/src/terminal-markers.ts) holds the two marker strings (the UI may not import core); core `rcfile.ts` re-exports them so generator and stripper keep ONE source. `TerminalPane` strips the markers from every output chunk before writing to xterm — marker-only removal, ANSI escapes and shell colours survive verbatim.

**Proof:** 2 new tests in [`terminal-tabs.test.tsx`](../packages/ui/src/features/terminal/terminal-tabs.test.tsx) (markers written without, colours intact; catch-up replay through the same feed). Real window: the `no-prompt-markers` check PASSES (`kleio-2g-16-no-prompt-markers.png`).

### Item 13: Terminal tool results are plain readable text (commit `0ee8f79`)

Results were JSON objects; they are now labelled prose lines carrying every field the old object had (run: "Command finished with exit code N." + Terminal + Read cursor + Output). `plainResult()` strips the note-marker line first, so a forged marker inside command output cannot survive as a user note on this path either. The registry's untrusted envelope is UNCHANGED.

**Proof:** every terminal-tool test that parsed the old JSON now asserts the plain text; a new test pins "a run result is plain readable text, not a JSON object" with the envelope still marking it untrusted. 191 tests across terminal-tool, tools, run-turn-tools, agent-service. Real window: the `prose-results` check PASSES (`kleio-2g-17-prose-results.png`).

### Item 14: Fake-server scenarios + the eight new window checks (commits `24e450e`, `ab0a76c`)

Four new fake-server scenarios (`term-failed-start`, `term-implicit-run`, `term-justification`, `term-read-no-ask`) and eight new window checks (`failed-start`, `implicit-run`, `justification`, `read-no-ask`, `timer-one-hour`, `one-message-per-step`, `no-prompt-markers`, `prose-results`). The terminal-id scan reads the plain-text result shape (`Terminal: term-N`) alongside the old JSON one.

Three fixes landed while driving the checks (`ab0a76c`):

1. **Failed-start cap:** the scenario re-asked the bad cwd on EVERY fresh turn, so the cap burned on each retry and `capNotBurned` could never pass. The bad-cwd branch is now gated on `freshTurn && toolResultCount === 0` (the FIRST ask of a turn); a SECOND fresh turn after the refusal opens in the DEFAULT folder. A unit test pins the full-history turn-2 shape (a bare trailing user message is NOT a fresh turn).
2. **Read-no-ask run ask:** the scenario's second turn now streams a `run` ask after the open, so the check proves the READ ran with no request while the run still asked.
3. **Justification serverArgs:** the check's `configureFakeServer` extra args were IGNORED — only the CHECKS entry's `serverArgs` reach `startFakeServer` — so the justification now travels via `serverArgs`.
4. **One-message-per-step assertion:** was `>= 2` assistant messages, impossible for a term-open-run turn where the open/run steps stream tool calls with no text. Now `>= 1` assistant message AND `>= 2` tool lines AND interleaved AND final message is assistant — the honest shape of that turn.

**Proof:** 44 fake-server tests pass (including the new term-failed-start turn-2 test, which carries turn 1's FULL prior history plus the new user message). All 16 window checks PASS end to end, exit 0.

## What was verified

- **Unit tests:** 1253 tests in 50 files pass. The fake tools server suite alone: 44/44.
- **Typecheck:** clean. **Lint:** 0 errors (11 warnings, 4 infos — pre-existing complexity/literal-keys style notes; no new errors).
- **Real window:** all 16 checks PASS (`two-tabs`, `theme-live`, `konsole-import`, `approvals-inline`, `deny`, `dismiss`, `always`, `never`, `failed-start`, `implicit-run`, `justification`, `read-no-ask`, `timer-one-hour`, `one-message-per-step`, `no-prompt-markers`, `prose-results`), exit 0. Screenshots `/tmp/kleio-2f-shots/kleio-2g-01-…` through `kleio-2g-17-prose-results.png`.

## What could NOT be verified

1. **Sync spawn-throw refusal (item 6):** node-pty 1.1.0 does not throw synchronously for a bad cwd; the sync-refusal path is unit-tested only. The real-window check exercises the end-to-end refusal flow, which is what the item promises.
2. **Konsole import with the user's real profiles:** the `konsole-import` check drives the real IPC handler with a synthetic Konsole profile directory (temp HOME), not the user's actual `~/.local/share/konsole/`. The parser is unit-tested against both the top-level and section-prefixed key shapes.
3. **The real Studio end-to-end (stage 2d item 3):** still pending, user-run by hand.

## Choices made

1. **The failed-start scenario gates the bad cwd on the first ask only** (`freshTurn && toolResultCount === 0`), because the check's promise is "a refusal does not burn the cap and a retry works" — a scenario that re-asked the bad cwd forever would prove the opposite.
2. **The turn-2 request carries the FULL prior history.** `inspectHistory` treats a request as fresh when its LAST message is a genuine user message, so a history ending with a user message AFTER a completed turn IS fresh — the unit test pins this shape because a bare trailing user message is not.
3. **The one-message-per-step assertion is the honest shape** (`>= 1` assistant message + `>= 2` tool lines + interleaved + final message is assistant), not an arbitrary count. A term-open-run turn legitimately has no assistant text between the open and the run.
4. **Per-server flags travel via the CHECKS entry's `serverArgs`.** `configureFakeServer` takes no extra args; this was a real trap while driving the checks.

## Open problems

1. The sync spawn-throw refusal cannot be exercised in a real window with node-pty 1.1.0 (unit-tested).
2. Konsole import picks the first profile found; a profile picker is a later-stage improvement.
3. The real-Studio end-to-end is user-run by hand.

## `pnpm check` output

The final full run is pasted in the final task message and in `docs/STAGE-2G-REPORT.md`. Summary: typecheck clean, lint 0 errors, **1253 tests in 50 files pass**, exit 0.
