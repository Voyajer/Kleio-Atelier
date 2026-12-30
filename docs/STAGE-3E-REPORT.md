# Stage 3E Report: Chat State and Temporary Chats

**Date:** 2026-12-29
**Commit range:** `687e30e` → `a18b744` (17 commits) plus the fix-pass item 8 commit and this docs commit
**Status:** All 9 items of part 3e are implemented, tested and committed, and the **fix pass** (8 items, `c05387d` → the item-8 commit) closed the four deviations the original report listed: the header chip is built (`c1558e8`), `/away` duration expiry self-expires (`68ad6fc`), keep-chat carries the queued approvals (`a843033`), the driver's `all` mode runs all checks (`a18b744`), and the three state commands (`/away`, `/readonly`, `/careful`) can be typed into the composer DURING a running reply (fix-pass item 8). Real-window verification passed **9/9** against the built app with the fake tools server and temp data dirs. Decisions 048–051 record the four stage-3e design decisions. Remaining deviations from the spec are listed honestly in "What still does not match part 3e" below.

## What was built, per item

### Item 1 — Fields and migration (commit `687e30e`)

- Four columns on the `chats` table via the 3a forward-migration pattern (copy before, WAL): `attendance` (`present` | `away`, default `present`), `read_only` (boolean, default 0), `careful` (boolean, default 0 — independent of `read_only`), `memory_off` (boolean, default 0 — stored, no UI toggle yet; takes effect in stage 4).
- `packages/core/src/store/db-chats.ts`: `getState`/`setState` on the store interface, the state rides the wire on `ChatInfo`; a state write creates the chat row when it has none. `packages/protocol` carries the fields through `get-chat-state` / `set-chat-state` commands and events (validated like every command).
- Proof: `packages/core/src/store/db-chats.test.ts` "the chat state (stage 3e item 1)" (4 tests: defaults, setState/getState round-trip, state creates the row, the wire carries it); `apps/desktop/src/core-host/db-history.test.ts` "db-backed state: the chat state (stage 3e item 1)" (5 tests: defaults, set+read, **survives a restart through a second service over the same file**, `chats-changed` with `reason: 'state'`, state creates the row).

### Item 2 — Slash commands and send-ends-away (commits `a744b53`, `cdc41c0`; chip, expiry and mid-turn composer sends built in the fix pass)

- `/away [duration]`, `/readonly`, `/careful` added to the 3b slash-command framework (`packages/core/src/agent/slash-commands.ts`), each toggling its own column; `/away 30m` parses a duration; a bad argument answers usage, never guesses. Toggling emits `chats-changed` with `reason: 'state'`, closes the turn (`message-completed` + `turn-finished` + `status idle` — fix `9cd0926`), and a toggle reply is stored as a local note, never sent to the model.
- A REAL user message ends away (`send-message` flips attendance to present, emits "Away mode ended: you sent a message." and the stored flip). A slash command does NOT end away — fixed in `9cd0926` after the real-window driver caught `/readonly` silently flipping away back off (the flag the user just set was lost).
- UI slash menu: `/away`, `/readonly`, `/careful` were missing from the UI command list and are now listed (fix `cdc41c0`); a toggle command sends straight through with no confirmation.
- **Header chip (fix pass item 2, `c1558e8`):** the compact chip in the chat header is built — "Normal" when nothing is on, otherwise the active states joined ("Away, Read-only"), coloured, and clickable to open a menu that toggles each state (the same `set-chat-state` path the slash commands use). Proof: `packages/ui/src/features/chat/chat-view.test.tsx` chip tests; real-window check `3e-chip` PASS (label "Away, Read-only", toggle flips the chip).
- **Mid-turn composer sends (fix pass item 8):** `/readonly`, `/careful` and `/away [duration]` can be typed into the composer DURING a running reply — `submit` in `ChatView.tsx` and `send` in `chat-store.ts` let exactly those three commands through the running guard (the core dispatches them before its own guard and suppresses the turn-closing events, so the running reply is untouched: no stop, no user bubble, queued attachments untouched). Any other text while a reply runs still does not send and STAYS in the box. Proof: 4 `chat-store.test.ts` + 4 `chat-view.test.tsx` tests; real-window check `3e-midturncomposer` PASS (the command lands mid-banner, the reply keeps running, the NEXT tool call of that reply is refused "Not run: this chat is read-only.", the db row carries `read_only=1`).
- **`/away` duration expiry (fix pass item 3, `68ad6fc`):** an away with a duration (`/away 30m`) now expires on its own — the core arms a timer for the parsed duration and a startup sweep expires any away that lapsed while the app was closed; the away note and the queue behaviour follow the expiry. Proof: `packages/core/src/agent/agent-service.test.ts` expiry tests; real-window check `3e-away` PASS.
- Proof: `packages/core/src/agent/agent-service.test.ts` "the state toggles (stage 3e item 2)" (8 tests: /away toggles and reports, duration parses, bad argument = usage, /readonly and /careful toggle their own independent columns, the toggle emits chats-changed with reason state, a toggle closes the turn, show-model closes the turn the same way, a user message ends away with the notice and the stored flip); `packages/ui/src/features/chat/chat-view.test.tsx` "stage 3e: a chat-state toggle command sends straight through (no confirmation)" + the slash-menu listing tests.

### Item 3 — Read-only (commit `870f663`)

- `packages/core/src/tools/chat-state.ts`: the per-action mutating table (terminal `open`/`run`/`send_input`/`interrupt`/`close` and `file_edit` are mutating; terminal `list`/`read` and `file_read` are not; a tool or action with no declared answer is treated as mutating — fail-closed).
- The read-only path asks the registry's `isMutatingAction` and refuses with "Not run: this chat is read-only." — a tool result, NEVER an approval request. Read-only wins over the away queue (mutating calls are refused, not queued).
- Proof: `packages/core/src/tools/chat-state.test.ts` "the per-action table (stage 3e item 3)" (20 tests over terminal, file tools, unknown tools and `isMutatingAction`, incl. unknown/missing action fail-closed); `packages/core/src/tools/tools.test.ts` "read-only refusal (stage 3e item 3)" (8 tests: mutating terminal refused without asking, `list`/`read`/`file_read` allowed, `file_edit` refused, unknown tool fail-closed, **a forged argument trying to change the action does not bypass the refusal**).

### Item 4 — Careful (commit `d98f4a8`)

- Careful ignores Always rules for the chat (Never rules still block) and asks approval for EVERY tool call — including the ones the action table normally lets through (`list`, `read`). The approval box carries the note "Careful mode: every call asks".
- Careful with read-only also on: mutating calls are refused without asking, reads ask.
- Proof: `packages/core/src/tools/tools.test.ts` "careful mode (stage 3e item 4)" (4 tests: every call asks including `list`, **an Always rule that would cover the command does not skip the request**, a Never rule still blocks, careful+read-only combination).

### Item 5 — Away approval queue (commit `cf8b188`)

- A call that would ask in an away chat does not wait: it returns "Not run: needs approval and the user is away; queued." immediately, the request is stored in the approvals table with status `queued` (`packages/core/src/store/db-approvals.ts`: `queueApproval`, `listQueued`, `dismissQueued`), and the agent gets the queued result and continues.
- New commands `list-queued-approvals` and `dismiss-queued-approval`. The UI shows "N waiting while you were away" with the exact action, the segments and the 2g Always/Never dialog, and a Dismiss button — deliberately **no Approve button** (decision 049): approving never resumes anything; the user creates a rule from a queued request and tells the agent in chat to try again, which makes a fresh request.
- The queue survives a restart; a user message ends away and the queue stays; a present chat never queues; a slash command does not end away (fix `9cd0926`).
- Proof: `packages/core/src/store/db-approvals.test.ts` "the away queue (stage 3e item 5)" (6 store tests); `packages/core/src/tools/tools.test.ts` "the away queue (stage 3e item 5)" (8 registry tests: returns at once, queued with the exact action, `list`/Always-covered/Never-blocked not queued, careful queues `list`, read-only wins, no queue store behaves as before); `apps/desktop/src/core-host/db-history.test.ts` "the away queue (stage 3e item 5, real database)" (7 service tests incl. **survives a restart** and the slash-does-not-end-away fix); `packages/ui/src/features/chat/chat-view.test.tsx` "the away queue (stage 3e item 5)" (5 tests) + `packages/ui/src/state/chat-store.test.ts` "the away queue (stage 3e item 5)".

### Item 6 — State note in the request (commit `dcb5a03`)

- `chatStateNotesFor` adds a short plain-text system note per active state — away: "The user is currently away. Commands that need approval will not run: they are queued for the user to review when they return." read-only: "This chat is read-only. Tools that change anything will not run." — placed AFTER the global and character prompt layers and BEFORE the conversation, as extra system layers (decision 050), rebuilt from the CURRENT state every request, never stored in history, never shown as if the user wrote it.
- The away note keys off the attendance the TURN started with (`chat.turnAway`, captured in `send-message` BEFORE the away flip) so the flip cannot make the turn ask instead of queue.
- Proof: `apps/desktop/src/core-host/db-history.test.ts` "the state note in the request (stage 3e item 6, real database)" (7 tests: the exact two-layer shape before item 6, away rides after the two prompt layers and before the conversation, read-only as its own note, both on = four layers with the cache prefix untouched, **changing state between turns changes ONLY the note**, the note is rebuilt from the current state and never stored, a no-database service sends the two-layer request exactly as before).

### Item 7 — Temporary chats (commit `9cdd35f`)

- `create-chat` can ask for `temporary` (`packages/protocol`); the chat lives in an in-memory store behind the same store interface (history, state, and an in-memory approvals audit — `queueApproval`/`dismissQueued` without db rows); attachments go to a temp folder wiped when the chat closes or Kleio exits; `memory_off` is implied; excluded from search, backups, titles and the recent list; a "Temporary" label + "Keep" button in the chat header and a badge on the draft row; `keep-chat` promotes the chat into the database as a normal chat — the plain in-memory `snapshot()` copy PLUS the queued approvals (fix pass item 4, `a843033`: the queue rows are written into the approvals table on promotion, so a queued approval of a temporary chat survives the promotion); rules created from it (Always/Never) save normally (they belong to the user); it disappears when closed, on restart and on crash by design.
- When the selected model's provider is not local, the chat shows that the model's server still receives the conversation, once per chat — the store's `tempWarningShown` flag + `markTempWarningShown` are the hiding mechanism (store-tested); nothing sets it automatically any more (fix `bf1997c` — the view used to auto-mark on first render, which removed the warning after ONE painted frame; the unit tests passed only because `renderChat` never passed the prop).
- Proof: `packages/protocol/src/protocol.test.ts` (4 temporary-chat tests); `apps/desktop/src/core-host/temp-chats.test.ts` "temporary chats (stage 3e item 7, real database)" (8 tests: full conversation with a tool call and an away approval leaves **NO db rows**, state in memory, in-memory queue, **keep-chat promotes with the rows appearing**, keep-chat refuses a non-temporary chat, closing wipes attachments with no trace, **a fresh service over the same file finds nothing of an unclosed temp chat** (kill the app), a promoted chat survives a restart); `packages/ui/src/state/chat-store.test.ts` "temporary chats (stage 3e item 7)" (5 tests) + `chats-panel.test.tsx` (3 tests: the button fires, the badge shows on the temp draft row only).

### Item 8 — Real-window verification (commits `cdc41c0`, `9cd0926`, `bf1997c`, `89d2b57`; fix pass item 6 `a18b744`)

- Driver `apps/desktop/scripts/verify-3e-window.mjs` (~1950 lines): raw CDP input only, fake tools server only, temp HOME/XDG/`KLEIO_DATA_DIR` per check (verify-3c harness + verify-3a hooks, decision 019 discipline). **9/9 checks PASS** in `all` mode (fix pass item 6 `a18b744`; the ninth check is fix-pass item 8):
  1. **3e-state** — `/away`, `/readonly`, `/careful` toggle (the UI slash menu now lists them), read-only and careful set together, the chat's sqlite row carries all three flags, a **kill + relaunch** over the same data folder keeps read-only + careful in the row, and a user message ends away with the local note.
  2. **3e-readonly** — a mutating tool call (`terminal run`) is refused with "Not run: this chat is read-only." as a tool result — no approval banner ever appears.
  3. **3e-careful** — careful mode asks approval for a call the rules would not cover; the approval box carries "Careful mode: every call asks"; approving proceeds.
  4. **3e-away** — `/away`, then a tool call that would ask returns the queued result immediately, the "N waiting while you were away" list shows with the exact action and Dismiss, the queue survives a restart, and the rule-from-queue → retry path works.
  5. **3e-temp** — "+ Temp" creates the chat, the Temporary label + Keep button show, the non-local warning names the provider ("Unsloth Studio") and **STAYS for the chat**, the db file shows no rows for it, and the Keep click promotes it (row written, verified in the sqlite file).
  6. **3e-midturn** (fix pass item 1, `91a318e`) — with a reply running, the chip toggle (read-only) applies from the NEXT tool call: the approval banner stays up, the Stop button is present, and the sqlite row carries `read_only=1` (the toggle does not produce a transcript note; the chip label + db row are the proof).
  7. **3e-chip** (fix pass item 2, `c1558e8`) — the header chip reads the joined state ("Away, Read-only"), is coloured, and its menu toggles the state (the chip label flips after the toggle).
  8. **3e-midturncomposer** (fix pass item 8) — `/readonly ` typed INTO THE COMPOSER during a running reply (the `mid-two-asks` scenario's first ask holds the turn open): the command is submitted (the "Read-only mode on." note appears), the reply is NOT ended (Stop + banner still up), the NEXT tool call of that reply is refused — "Not run: this chat is read-only." on the tool line, no second approval banner — the db row carries `read_only=1`, and the turn still ends with the plain reply.
  9. **3e-roworder** (fix pass item 5, `c05387d`) — after a tool-using reply, an image send refused for no vision leaves the tool row in the transcript (same count, same order) above the assistant reply, and the no-vision prompt is visible.
- Evidence: 17 PNGs in `docs/screenshots/stage-3e/` + the per-check server logs.
- **Bugs found and fixed by the run** (all in the fix commits above):
  - the UI slash menu was missing `/away`, `/readonly`, `/careful` (`cdc41c0`);
  - toggle slash cases did not emit their closing events (the UI kept a stuck running flag) — `emitSlashReply` now emits `message-completed` + `turn-finished` + `status idle` (`9cd0926`);
  - slash commands ended away mode (`/readonly` after `/away` silently flipped the flag back) — commands no longer end away (`9cd0926`);
  - the tools memo (`chat.tools`) was state-blind: a turn built with the turn-START state (captured in `send-message` before the away flip, `turnState`/`turnRegistryAway`) and the memo rebuilds when the live flags change (`chat.toolsState`) — the registry now enforces the state the user set (`9cd0926`);
  - the non-local temp warning was removed after one painted frame (`bf1997c`, item 7 above).
- **Harness bug, FIXED in the fix pass (item 6, `a18b744`):** the driver's `all` mode used to stop after the first check. The original diagnosis (the restart's `process.kill(-pid)` kills the driver's own group) was wrong — the group-kill guard proved the children lead their own groups. The real cause: `spawnTracked` waited on the child's `close` event, which also waits for stdio EOF; a detached child can leave a grandchild holding the pipe open, so `close` never fired, the unref'd fallback timer could not keep the event loop alive, and the driver exited silently after the first check. The fix: wait on `exit` (the process is gone) instead, and skip the SIGKILL phase when SIGTERM already ended the child. The port formula also hashes the check name (FNV-1a) instead of using its position, so appending a check no longer collides. `all` mode now runs all nine checks: **9/9 PASS**.
- **Composer-selector bug, found and fixed while writing the item-8 check:** the driver typed into a bare `textarea` selector, which matched the approval banner's note field (it sits earlier in the DOM) — the first run of `3e-midturncomposer` typed `/readonly` into the note field and the command rode the approval note to the model instead of running. The fix: every composer typing/read in the driver now targets `[data-testid="composer"]` (the composer's own testid), and the refused-line expansion targets `.tool-call-not-run` (the refused line is the SECOND tool line; a bare `.tool-call .tool-call-toggle` would expand the approved first line and read its output).

### Item 9 — Documentation (this commit)

- This report, the `docs/PROGRESS.md` status block + Stage 3e entry, the `docs/DESIGN.md` "Chat state" section update (read-only and careful as two independent toggles), and decisions 048–051 in `docs/decisions/`.

## Commit table

| #   | Item                            | Commits                                                              | Proof                                                                                   |
| --- | ------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| 1   | Fields and migration            | `687e30e`                                                            | 4 store tests + 5 db-history tests (incl. restart)                                      |
| 2   | Slash commands + send-ends-away | `a744b53`, `cdc41c0`, `9cd0926` (toggles)                            | 8 toggle tests + UI menu tests                                                          |
| 3   | Read-only                       | `870f663`                                                            | 20 per-action-table tests + 8 refusal tests (incl. forged argument)                     |
| 4   | Careful                         | `d98f4a8`                                                            | 4 careful tests (Always ignored, Never blocks, both-on)                                 |
| 5   | Away queue                      | `cf8b188`, `9cd0926`                                                 | 6 store + 8 registry + 7 service + 5 UI tests (incl. restart, slash-does-not-end-away)  |
| 6   | State note in the request       | `dcb5a03`                                                            | 7 request-shape tests (exact text, rebuild, cache prefix)                               |
| 7   | Temporary chats                 | `9cdd35f`, `bf1997c`                                                 | 4 protocol + 8 temp-chat + 5 store + 3 panel tests (db emptiness, promotion, kill)      |
| 8   | Real-window verification        | `cdc41c0`, `9cd0926`, `bf1997c`, `89d2b57`, `a18b744`, item-8 commit | driver 9/9 PASS in `all` mode; 17 PNGs + per-check logs in `docs/screenshots/stage-3e/` |
| 9   | Documentation                   | this commit                                                          | this report + PROGRESS.md + DESIGN.md + decisions 048–051                               |

### The fix pass (8 items, `c05387d` → the item-8 commit)

| #   | Fix-pass item                                                     | Commit      | Proof                                                                                                                    |
| --- | ----------------------------------------------------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| 1   | A state toggle applies from the next tool call of a running reply | `91a318e`   | 356-line agent-service test block + fake-model mid-turn support; real-window `3e-midturn` PASS                           |
| 2   | A header chip shows the chat state and toggles it                 | `c1558e8`   | 11 chat-view tests (default, joined, menu, whole-state command, event path, mid-turn, inert); real-window `3e-chip` PASS |
| 3   | An away with a duration expires on its own                        | `68ad6fc`   | schema v8 `away_until`; 7 store + 7 service (fake clock) + 2 restart tests; real-window `3e-away` PASS                   |
| 4   | keep-chat carries the queued approvals into the database          | `a843033`   | `temp-chats.test.ts` "keep-chat carries the queued approvals" (real database)                                            |
| 5   | Tool row order after a refused send                               | `c05387d`   | 2 chat-store tests (row stays, not duplicated/lost); real-window `3e-roworder` PASS                                      |
| 6   | The `all` mode of the driver runs all checks                      | `a18b744`   | `exit`-instead-of-`close` wait, hashed ports, 3 new checks; `all` mode 8/8 PASS                                          |
| 7   | Docs (commit `511cbe7`)                                           | `511cbe7`   | this section + PROGRESS.md update                                                                                        |
| 8   | The three state commands run from the composer while a reply runs | this commit | 4 chat-store + 4 chat-view tests + `mid-two-asks` fake-server scenario (1 test); real-window `3e-midturncomposer` PASS   |

## Test results (honest)

`pnpm check` at the fix-pass item-8 commit (before this docs commit):

- **typecheck:** PASS (`tsc -b && tsc -p tsconfig.tools.json`, clean).
- **lint:** PASS (`biome check .`, 0 errors; pre-existing warnings only).
- **tests:** PASS — **2404 tests / 95 files**, no failures, no skipped tests (the +9 are the item-8 tests: 4 chat-store + 4 chat-view + 1 fake-server scenario test; the count also carries the removed duplicate test constant).

The docs commit re-runs the full `pnpm check` before committing (result recorded in the commit message).

The real-window run itself: **9/9 checks PASS in `all` mode** (the item-8 commit). The 3e-temp check's PASS assertion includes the warning naming the provider (`warned.tempWarning.includes('Unsloth Studio')`).

## Safety

- All tests and the window run used the fake tools server and temp HOME/XDG_RUNTIME_DIR/`KLEIO_DATA_DIR` dirs (`mkdtemp` per check). The real database, settings, rules and backups were never touched.
- The 3e-temp check writes a settings file only inside the scenario's own temp home (verified: the settings path is under `XDG_CONFIG_HOME ?? ~/.config` + `/kleio/settings.json` inside the temp HOME).
- No secrets in logs or the database; nothing pushed.

## What still does not match part 3e

The fix pass (`c05387d` → the item-8 commit) closed deviations 1, 2, 3 and 7 of the original list: the header chip is built (`c1558e8`), `/away` duration expiry self-expires (`68ad6fc`), keep-chat carries the queued approvals (`a843033`), the driver's `all` mode runs all nine checks (`a18b744` + item 8), and the three state commands can be typed into the composer during a running reply (item 8). What remains:

1. **Temporary chats skip the title flow** (item 7). A temporary chat is excluded from titles by design; `keep-chat` promotion does not kick off a title request for the promoted chat (the user can regenerate one). Minor, by design.
2. **State notes ride as extra system layers** (item 6), not as an appended layer inside the last system message. The note is still placed after the global and character prompts and before the conversation, is rebuilt every request and never stored — the spec's placement and caching requirements are met; the "one extra system message" shape is a deviation recorded in decision 050 §2.
3. **The away note keys off the pre-flip attendance** (item 6): the note describes the state the turn started with, so a user message that ends away still carries the away note for that one request (the queue behaviour is correct: the turn queues, not asks). Recorded in decision 050 §3.

## What 3e deliberately did NOT do

- No approve button in the away queue — approving never resumes anything (decision 049, spec: "There is deliberately no Approve button").
- No timer/task-started away (stage 4+ per "Not in stage 3"); the chip's timer-origin is not built.
- No memory-off enforcement — the column exists, takes effect when memory arrives in stage 4.
- No state changes from any tool, skill or character — only the user, through the UI or a core-handled slash command (decision 048 §1).
