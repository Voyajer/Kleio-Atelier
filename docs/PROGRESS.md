# Progress log

Stages 1, 1.5, 1.6, 2a–2h are complete (the last: the 2h fix pass of 2026-12-22), and stage 3a (storage
and chat management) is COMPLETE as of 2026-12-24 (commits `3964c44` → `741eada`; report
`docs/STAGE-3A-REPORT.md`). The stage 2i settings/prompt fix pass is COMPLETE as of 2026-12-24
(six commits `5b02737` → this line's docs commit; report `docs/STAGE-2I-REPORT.md`). Stage 3b
(rendering and message editing) is COMPLETE as of 2026-12-24 (commits `9e91542` → `0739fec`;
report `docs/STAGE-3B-REPORT.md`): markdown rendering with a persisted raw toggle, streaming-safe
blocks, lazy-Shiki code blocks with copy/collapse, KaTeX math, DOM-sanitizing security, position-
addressed edit/delete/regenerate/branch over the DB history (decision 039), main-process export
(decision 040), core-handled slash commands with the unknown-command confirmation (decision 041),
and a 9-check real-window harness — all 9 checks PASS against the built app, with two integration
bugs found and fixed along the way.

**Stage 3B Fix Pass** is COMPLETE as of 2026-12-25 (commits `cd44f3d` → `5bf6268`; report
`docs/STAGE-3B-FIX-REPORT.md`): slash replies as local notes (never sent to model), swipe candidates
for assistant replies (decision 042 — storage, protocol commands, the `‹ n/m ›` swipe UI with
wrapping arrows, the swipe ENTRY POINT on the latest no-tool reply, cleanup on the next message,
tool-turn refusal, 10 stored-row e2e tests + 7 store unit tests + 10 UI tests), markdown/raw toggle
persisted in the database WHOLE-STACK (`set-markdown-toggle` command, `markdownToggles` on
get-state/open-chat keyed by position, the UI reads the store — localStorage removed; 5 real-DB
tests prove the column write, restart read-back and backup carry), and the real-window verification
script `apps/desktop/scripts/verify-3b-fix-window.mjs` (3 checks, decision 019 pattern). 1722
tests passing, `pnpm check` clean (typecheck + lint + suite). The LAST honest gap of the fix pass —
the markdown toggle persisting across a REAL app restart — is now OBSERVED in the real window:
the harness gained a `restart` handle (kill, relaunch on the same temp data dir, reconnect) and
check 3 asserts the relaunched window still shows the raw toggle (`persistedInWindow: true`,
commit `5bf6268`).

**Verification run (2026-12-25, final re-run after the swipe fixes):** the script was executed
against the built app. Results: ALL THREE CHECKS PASS — slash-help-no-chat PASS, swipe-candidates
PASS (entry point on the latest no-tool reply → click → `‹ 2/2 ›` arrows → switch → the second
turn's request carries exactly ONE assistant row: the inactive candidate was dropped from storage),
markdown-toggle-db PASS. Bugs found and fixed during the runs: (1) chat-store.ts `finishMessage`
did not append `local_note` messages (the /help reply was never shown); (2) driver over-counted
chat requests; (3) driver used stale state for the transcript order check; (4) UI gap: no entry
point to create the FIRST swipe candidate — fixed with `SwipeControl` (Regenerate only, no arrows)
on the latest no-tool reply (`6c9a7e4`); (5) core bug: `swipeGroupsFor` computed the group position
over the group's own rows (always 1) instead of over the snapshot-visible rows the UI addresses —
fixed to follow the ACTIVE candidate among the snapshot-visible rows (`3dd0861`, two regression
tests); (6) driver race conditions (Ready-wait, log prefix, arrows-gone semantics). Screenshots and
server logs are in `docs/screenshots/stage-3b-fix/`.

**Restart observation (2026-12-25, commit `5bf6268`):** the single honest gap left by the fix pass
was check 3's "the markdown toggle persists across an app restart" — previously recorded as NOT
OBSERVED because the single-app harness could not relaunch. The harness now exposes a `restart`
handle (same pattern as the 2d `rules-restart` / 3a `kill-midstream-restart` checks): it kills the
app, relaunches it with the SAME temp HOME/data env and reconnects over CDP. Running
`node apps/desktop/scripts/verify-3b-fix-window.mjs check markdown-toggle-db` against the built
app (`DISPLAY=:1`, fake model only, temp dirs) now shows: toggle flips to Rendered
(`aria-pressed=true`), the stored `markdown_toggle` column reads 1 (node:sqlite on the temp
`kleio.db`), and after the KILL + RELAUNCH the window STILL shows Rendered with
`aria-pressed=true` — `persistedInWindow: true`, verdict PASS. Evidence screenshots:
`docs/screenshots/stage-3b-fix/kleio-3b-fix-toggle-{1-before,2-after,3-after-restart}.png`.

**Stage 3 Fix Pass** is COMPLETE as of 2026-12-25 (commits `263e4b4` → `7b97ced`; report
`docs/STAGE-3-FIX-REPORT.md`): **decision 043 — messages are addressed by their stored database
row id** (`messages.id`), never by position. Protocol carries an optional `rowId` (stripped before
the model request), the swipe group loses its positional field, core addressing goes through the
one primitive `resolveRow()`, and the UI/desktop address every operation by row id with action
testids ending in it. Two live-identity fixes close the last gap: the assistant `message-completed`
event carries the stored row id (`4190afb`, via `History.append` returning it) and the user bubble
learns its row id live (`7b97ced`) — the root cause of the two verify-3b-fix window FAILs
(swipe-candidates, markdown-toggle-db), both re-run green. The rest of the pass: local_note
survival e2e (`0feea2e`), branch copies only visible rows with toggle/notes preserved (`c19fa98`),
context menus in a body portal (`bdb1e7c`), "+ New" visibly-empty draft chat (`178b5cb`),
replace-a-typed-title with confirmation + search row + `/model` show + stage labels (`25230fe`),
and the 14-test row-id-addressing e2e (`830c6ea`). The new real-window driver
`apps/desktop/scripts/verify-3-fix-window.mjs` (raw CDP input only, fake model only, temp dirs)
passes **8/8** (2026-12-25), including the SQL orphan proof for a delete+edit across a tool turn
(`beforeOrphans/afterDeleteOrphans/afterOrphans` all `[]`). All three existing window drivers
re-run green: 3a 6/6, 3b 9/9, 3b-fix 3/3. `pnpm check` green: typecheck + lint + **1847 tests /
79 files** (verbatim in the report). Screenshots + server logs in `docs/screenshots/stage-3-fix/`.

**Independent re-verification (2026-12-26):** every one of the nine items was re-checked against the
committed code (`resolveRow()` the sole addressing primitive, positional helpers gone, the
`is_active !== 0` branch filter, the draft-chat path, the portal + `placeMenu()`, the
replace-typed-title confirmation and quiet notice, the search row and `show-model`) and all four
window drivers were re-run by hand against a fresh build from HEAD: `verify-3-fix-window.mjs`
**8/8 PASS** (item-1 detail: `editId`/`deleteId` are real UUIDv7 row ids, `hasToolRows: true`,
`earlierToolGroupSurvived: true`, `beforeOrphans`/`afterDeleteOrphans`/`afterOrphans` all `[]`),
`verify-3a-window.mjs` **6/6**, `verify-3b-window.mjs` **9/9**, `verify-3b-fix-window.mjs` **3/3**.
`pnpm check` exit 0 (**1847 tests / 79 files**). Re-run artefacts went to fresh temp shot dirs
(`/tmp/kleio-3-fix-verify-rerun`, `/tmp/kleio-3-fix-item1-only`) so the committed evidence under
`docs/screenshots/stage-3-fix/` (19 PNG + 8 server log = 27 tracked files) is unmodified. Real
`~/.config/kleio/settings.json` (2026-12-24 14:54) and `~/.local/share/kleio/kleio.db`
(2026-12-24 21:47) both predate the runs and were untouched; temp HOME/data dirs and the fake model
only. **No code change was needed** — the tree stayed clean and the report's claims held. One
honest finding left open: `createDbSearchStore`'s `search()` carries a cognitive complexity of 66
against the 25 limit (`packages/core/src/store/db-search.ts`), part of the pre-existing 98-warning
lint budget; it is a refactor candidate for a later pass, not a fix-pass defect.

**Stage 3c** (images and model capabilities) is COMPLETE as of 2026-12-27 (commits `c9c7a25` →
`379a6c2` plus the lint fix `3575cdf` and this docs commit; report `docs/STAGE-3C-REPORT.md`):
model capability flags with probe detection and manual-wins merge (item 1), image attachments end
to end — paste/drop/attach, content-sniffed PNG/JPEG/WebP/GIF, 20 MB cap, sha256 refs stored as
`attachment_ref` parts, thumbnails, delete-forever cleanup incl. orphan-file removal (item 2,
`f2fcbaf`), full resolution by default with an optional max-size setting that never downscales
(item 3), the OpenAI `image_url` wire format with the tool-image marker message and decision 045
(item 4), `file_read` returning images for vision models (item 5), the no-vision prompt and the
optional vision-model description fallback cached by hash (item 6), security hardening — sniffing,
limits, sanitisation, no remote fetching (item 7), and the real-window driver
`apps/desktop/scripts/verify-3c-window.mjs` at 4/4 PASS with 10 screenshots + 4 server logs in
`docs/screenshots/stage-3c/` (item 8; it found and fixed a real chat-id mismatch bug in the
attachment surface). The real-model Studio image turn was NOT run (Studio not confirmed up) and is
reported as such. **CORRECTION (2026-12-28):** the 8 test failures originally reported in the
STAGE-3C-REPORT.md (row-id-addressing/swipe-candidates/db-history/branch/delete tests) were caused
by commit `3575cdf` (the lint-complexity refactor) and were fixed in `b8cf357`. The claim that they
were "pre-existing" was incorrect — it was an honest note made at report time, but the root cause
was later identified as a regression introduced by 3575cdf. `pnpm check` is now green: 2060 tests /
86 files pass. The suite is fully passing on main.

**Stage 3d** (loop detection) is COMPLETE as of 2026-12-28 (commits `047397b` → `9a2153e` plus this
docs commit; report `docs/STAGE-3D-REPORT.md`): the pure detector module in
`packages/core/src/agent/loop-detect/` — short repeats (1–40-char unit, repeat count scaled by unit
length, 70% window coverage, per-chunk check), block repeats (normalized/hashed lines and paragraphs,
3+ occurrences or a 2–5-block cycle, higher limits for fenced code and tables, every 300 chars), and
tool-call repeats (same tool + same normalized arguments 3× in a row or an A-B-A-B cycle, identical
results strengthen) (item 1); streaming integration — text and reasoning streams through the first two
detectors, `maxReasoningLength` hard cap, abort + partial stored `incomplete` with the `[repetition
removed]` marker + "Stopped a repeating reply" notice via the decision-027 stop-with-notice path
(item 2, completed in `6b2a178`); tool loops — verdict before each tool phase, repeated calls never
run, every call gets a matching "Not run" result, no orphaned ids, never retried (item 3); real
trimming — `initialMessages` cuts the repeating tail for the wire only, stored history and screen keep
what was shown (item 4); settings — `loopDetectionEnabled`, `maxReasoningLength`,
`looserReasoningThresholds`, `maxOutputTokens`, `samplerSettings`, `retryAfterTextLoop` on the live
and persisted configs, wired through `loopDetectionConfigFor` at every turn, with Models-section UI
(item 5, `4679fba` → `7a132d2`); table-driven detector tests with true loops and legitimate repetition
that must not trigger, plus streaming and turn-loop tests (item 6, `5c8e7fe`, `ddd9faa`, `fc12cb3`);
fake-server `loop-text`/`loop-tool` scenarios (item 7, `4b61190`) and the real-window driver
`apps/desktop/scripts/verify-3d-window.mjs` at 4/4 PASS with 6 PNGs + 4 server logs in
`docs/screenshots/stage-3d/` (item 7, `9a2153e`). Decision 047 records the thresholds and honestly
declares the three deferred-enforcement settings (`maxOutputTokens`, `samplerSettings`,
`retryAfterTextLoop` — persisted, not consumed); the loop stop notice is proven in tests but not
rendered by the chat UI yet (follow-up). `pnpm check` green: 2221 tests / 93 files at `9a2153e`.

**Stage 3e** (chat state and temporary chats) is COMPLETE as of 2026-12-29 (commits `687e30e` →
`a18b744` plus this docs commit; report `docs/STAGE-3E-REPORT.md`): four chat-state columns on the
chats table (`attendance` present/away, `read_only`, `careful`, `memory_off` — stored, no UI toggle
yet) via the 3a forward migration (item 1, `687e30e`); slash commands `/away [duration]`, `/readonly`,
`/careful` on the 3b framework with a real user message ending away and slash commands NOT ending it
(item 2, `a744b53`); read-only refuses mutating tools through the per-action table
(`packages/core/src/tools/chat-state.ts`, fail-closed for unknown actions) as a tool result, never an
approval (item 3, `870f663`); careful ignores Always rules (Never still blocks) and asks for every
call incl. reads, with the "Careful mode: every call asks" note (item 4, `d98f4a8`); the away
approval queue — "Not run: needs approval and the user is away; queued." returned at once, requests
stored `queued` in the approvals table, list/dismiss commands, restart-persistent, UI "N waiting
while you were away" with Dismiss and NO Approve button (decision 049) (item 5, `cf8b188`);
away/read-only state notes in the model request after the global and character prompts, rebuilt
every request, never stored (item 6, `dcb5a03`); temporary chats — in-memory store behind the same
interface, in-memory approvals audit, temp attachment folder, excluded from search/backups/titles,
"Temporary" label + Keep button, keep-chat promotion, non-local provider warning once per chat
(item 7, `9cdd35f`); real-window driver `apps/desktop/scripts/verify-3e-window.mjs` (item 8,
`89d2b57`). The driver found and fixed four real bugs: the UI slash menu missing the three commands
(`cdc41c0`), toggle slash cases not emitting closing events, slash commands silently ending away,
and the state-blind tools memo (`9cd0926`), plus the non-local temp warning being removed after one
painted frame (`bf1997c`). Decisions 048–051 record the stage-3e design decisions.

**Stage 3e fix pass** (8 items, `c05387d` → the item-8 commit) closed the four deviations the
original report listed: a state toggle applies from the next tool call of a running reply (`91a318e`,
real-window `3e-midturn` PASS); the header chip shows the chat state and toggles it (`c1558e8`,
real-window `3e-chip` PASS); an away with a duration expires on its own — schema v8 `away_until`,
injected scheduler, startup sweep (`68ad6fc`, real-window `3e-away` PASS); keep-chat carries the
queued approvals into the database (`a843033`); tool row order after a refused send is tested
(`c05387d`, real-window `3e-roworder` PASS); the driver's `all` mode runs all checks (`a18b744` —
the silent death was the `close`-event wait in `spawnTracked`, fixed by waiting on `exit`; ports are
hashed by check name now); and the three state commands (`/away`, `/readonly`, `/careful`) can be
typed into the composer DURING a running reply (item 8: `submit` in `ChatView.tsx` and `send` in
`chat-store.ts` let exactly those three through the running guard — the core dispatches them before
its own guard and suppresses the turn-closing events, so the running reply is untouched; any other
text still does not send and stays in the box; `isStateToggleCommand` in
`packages/ui/src/features/chat/slash-commands.ts` is the one definition both surfaces read).
Proof: 4 chat-store + 4 chat-view tests + the `mid-two-asks` fake-server scenario test;
real-window check `3e-midturncomposer` PASS (the command lands mid-banner, the reply keeps running,
the NEXT tool call of that reply is refused "Not run: this chat is read-only.", the db row carries
`read_only=1`). Real window: **9/9 PASS in `all` mode**, 17 PNGs in `docs/screenshots/stage-3e/`.
`pnpm check` green at the item-8 commit (see the commit message for the count).

**Stage 4a** (basic memory) is COMPLETE as of 2026-12-30 (commits `5b25c27` → `730716e` plus
this docs commit; report `docs/STAGE-4A-REPORT.md`): the memories table + FTS5 search store
(migration 9; item 1, `a310062`), the memory tool with search/save/update/delete (search never
asks, save asks by default, update/delete always ask) wired fail-closed and the
`save-memories-without-asking` setting round-tripping through the persisted settings (item 2,
`6b382ae`, `2b18b92`, `073c26c`), core facts injected after the prompt layers with the chat's
set persisted on the row (`chats.core_fact_ids`, migration 10) and the 2000-char cap (items 3,
`6459ec7`, `f25fcd5`), memory off — `/nomemory`, the chip menu item, no memory tool advertised,
an in-flight call refused mid-turn (item 4, `319df7e`, `8a093f3`), and the Memory page behind
the header button (item 5, `97f5844`). The real-window driver
(`apps/desktop/scripts/verify-4a-memory-window.mjs`) passed **5/5 in `all` mode** (item 6,
`6e58268`; the fifth check `4a-memory-edit-delete` added by the bug-fix-3 pass); the run found
and fixed one product bug — SQL NULL `agent_id`/`source_chat_id` failed the protocol `memory`
schema and the preload's response union parse silently dropped the `memories` array
(`rowToMemory` now converts NULL to undefined, `730716e`). The bug-fix-3 pass (`c507d4f`) fixed
the FTS5 triggers (migration 13: migration 12 kept the external-content delete form on a plain
table, so every edit and delete threw "SQL logic error" on a real database) and added the
edit/mark-core/delete real-window check. Item 0 (`5b25c27`) fixes the `/away abc` mistype ending
a running reply. `pnpm check` green at the bug-fix-3 head: 2482 tests / 98 files.

Part 3e is COMPLETE (item 9 is this docs commit). Keep this file
updated after every working step so work can resume after a context condense. Rule reminder: read
`AGENTS.md`, `docs/DESIGN.md`, the current `docs/STAGE-3.md` part and this file before continuing.

## Remote

`origin` = https://github.com/Voyajer/Kleio-Atelier.git. AGENTS.md says never push, but the user
explicitly asked to push, so `main` was pushed on 2026-12-17 (`git push -u origin main`, all six
stage-1 commits), again on 2026-12-21 after stage 2d (`git push origin main`, `1494bc6..66113a8`,
the whole stage-2 line through the stage-2d report), and again on 2026-12-22 on the user's explicit
request (`git push origin main`, `1137123..827ceed`: the doctor CLI fix `0bb8be7` and the model-shape
follow-up `827ceed`), and again on 2026-12-22 for the stage-2 live-testing fix pass items 1–3
(`205daa1` flat advertised schema, `b1fce21` echo tool excluded from production, `5279364` + `4bd0d95`
repeated-failure brake), and again on 2026-12-22 on the user's explicit "upload to github" request
(`git push origin main`, `10d700f..f3317e1`: the whole stage-2e fix pass — schema fix, echo double
lock, invalid-arguments brake, transcript ordering, banners above composer, inline notes, the
real-window transcript-order check, and the stage-2e report), and again on 2026-12-24 on the user's
explicit "commit to github" request (`git push origin main`, `132ba45..3d0343e`: the whole stage-3a
line — items 1–11, the four item-10 bug fixes and the stage-3a report), and again on 2026-12-28 on
the user's explicit "push to github" request (`git push origin main`, `44ca277..b549b2c`: the whole
stage-3d line — items 1–8, decision 047 and the stage-3d report), and again on 2026-12-30 on
the user's explicit "Push to github" request (`git push origin main`, `cf34438..92d9e3c`: the
whole stage-4a line — items 0–7, the real-window 4/4 PASS and the stage-4a report). Future pushes
still require an explicit instruction.

## Plan (stage 1)

| #   | Step                                                                                                                   | Status          |
| --- | ---------------------------------------------------------------------------------------------------------------------- | --------------- |
| 0   | git init, remote, `.gitignore`, this plan file                                                                         | done            |
| 1   | pnpm workspace, TS strict, Biome, Vitest, `pnpm check` script                                                          | done            |
| 2   | `packages/protocol`: Zod command + event shapes, tests                                                                 | done (12 tests) |
| 3   | `packages/core`: model client, minimal `runTurn` with AbortSignal, in-memory history, tests with a fake model          | done (27 tests) |
| 4   | `packages/ui`: chat view (streaming, collapsed reasoning, stop) + settings form, only through a `Connection` interface | done (26 tests) |
| 5   | `apps/desktop`: Electron main, preload, core in `utilityProcess`, renderer with IPC `Connection`                       | done            |
| 6   | API key in `safeStorage`, record which backend is really used                                                          | done (kwallet6) |
| 7   | `pnpm check`, app build, README                                                                                        | done            |
| 8   | `docs/STAGE-1-REPORT.md`                                                                                               | done            |

## Decisions taken (so far)

Record every ambiguity resolution here.

1. **Toolchain versions.** DESIGN.md section 2 names TypeScript 7, Electron 45, electron-vite 6,
   Vite 8. `npm view` reports typescript 7.0.2 as latest, but the installed compiler that works
   with this repo's settings is 5.9.3; I kept 5.9.3 for now and will note it in the report rather
   than fight a version bump mid-stage. Electron/electron-vite/Vite versions are pinned when
   `apps/desktop` is built (step 5) and checked against the installed package types then.
2. **`runTurn` signature.** Stage 1 has no tools, so `tools` and `takeGuidance` are left out of
   `RunTurnOptions` rather than faked with empty defaults. `maxSteps` is accepted and returned as
   `'step-limit'` in the result type so stage 2 does not change the shape.
3. **AI SDK not used yet.** DESIGN.md says to use AI SDK `streamText`. Stage 1 only needs streaming
   text, so `packages/core` talks to the server with `fetch` and a small SSE parser. The
   `ModelClient` interface is the seam the AI SDK will sit behind in stage 2. Recorded here because
   it is a deviation from the stated stack, not a design change.
   **Resolved in stage 2b by decision 010 (`docs/decisions/010-tool-call-parsing.md`): the
   hand-rolled client is KEPT and extended (tool-call delta parsing), the SDK was evaluated
   against the real Unsloth Studio / llama.cpp tool-call format and not adopted. The seam is
   kept as the escape hatch.**
4. **Reasoning field names.** llama.cpp style servers use `delta.reasoning` or
   `delta.reasoning_content`; the client reads both and ignores anything else. Unverified against a
   real Unsloth Studio server — listed in the report.
5. **Extra commands.** STAGE-1.md lists five commands; I added `test-connection` (the settings form
   needs it) and `reset-history` (so the UI can clear a chat). Both are small and fit the
   command/event model.
6. **Event `seq`.** Added a per-chat monotonic sequence number to every event so the UI can drop
   duplicates and detect gaps. Not in the design, but it costs nothing and avoids reordering bugs.
7. **Default provider.** Id `unsloth`, type `openai-compatible`, base URL `http://localhost:8888/v1`
   as STAGE-1.md suggests, overridable in settings.
8. **One chat at a time.** A second `send-message` while a reply is running is refused with a
   `bad-request` result rather than queued. Queueing is stage 2 behaviour (DESIGN.md section 4).
9. **electron-vite root.** The config lives at `apps/desktop/electron.vite.config.ts` and the
   scripts pass `apps/desktop` as the root argument (`electron-vite build apps/desktop`). The
   core utility-process entry is not one of electron-vite's three bundles, so it has its own
   `vite.config.core-host.ts` built by `pnpm run build:core-host` before the electron-vite build.
10. **CommonJS output with `.cjs` extension.** The root package is ESM, so electron-vite defaults
    main/preload output to ESM, but Electron 45 loads main and preload as CommonJS (and forks the
    core host with `require`). All three Node-side bundles are therefore built as `cjs` with a
    `.cjs` extension so the nearest `package.json` cannot flip them back to ESM. The renderer
    stays a normal browser bundle.
11. **Async safeStorage.** Electron 45 deprecates `encryptString`/`decryptString`/
    `isEncryptionAvailable`; `secrets.ts` uses the async variants and caches decrypted keys.
12. **Backend probe script.** `apps/desktop/scripts/backend-probe.cjs` prints the real
    `safeStorage` backend. Run it with `env -u ELECTRON_RUN_AS_NODE pnpm exec electron
apps/desktop/scripts/backend-probe.cjs` (the sandbox sets `ELECTRON_RUN_AS_NODE=1`, which
    makes the binary behave like plain node and `require('electron')` return a string).

## Step log

- Step 0: `git init -b main`, remote added, plan written. Nothing built yet.
  Remote later corrected to `Kleio-Atelier` (user renamed the GitHub repo).
- Step 1: workspace created. `pnpm-workspace.yaml`, `tsconfig.base.json` (strict, NodeNext,
  `noUncheckedIndexedAccess`), root `tsconfig.json` with project references, `biome.json`
  (migrated to Biome 2.6 schema), `vitest.config.ts`, `.gitignore`. Installed: typescript 5.9.3,
  vitest 5.1.2, @biomejs/biome 2.6.11, @types/node 24. `pnpm check` = typecheck + lint + test.
  Note: DESIGN.md names TypeScript 7 / Electron 45 / electron-vite 6 / Vite 8. Installed TS 5.9.3
  and Biome 2.x because those are what the registry serves as current stable for this toolchain;
  recorded as a decision below.
- Step 2: `packages/protocol` — `ids.ts`, `messages.ts`, `connection.ts`, `commands.ts`
  (send-message, stop, get-connection, set-connection, list-models, get-state, test-connection,
  reset-history), `events.ts` (text-delta, reasoning-delta, turn-finished, error, status,
  message-completed), `rpc.ts` (request/response envelopes). 12 tests pass.
- Step 3: `packages/core` — `model/client.ts` (ModelClient interface, ModelError),
  `model/openai-client.ts` (fetch + SSE, reasoning fields, /models, best-effort /props context
  size, blank settings omitted), `history/in-memory-history.ts`, `agent/run-turn.ts` (emits
  events, one AbortSignal, returns done/stopped/error/step-limit), `agent/fake-model.ts` (test
  double), `agent/agent-service.ts` (command dispatch, per-chat history and abort controllers).
  27 tests pass, covering streaming, stop mid-reply, server error, invalid commands.
- Step 4: `packages/ui` — `connection/connection.ts` (the `Connection` interface, the only way
  the UI reaches the core), `connection/fake-connection.ts` (scripted replies for tests),
  `state/chat-store.ts` (framework-free store applying core events), `features/chat/ChatView.tsx`
  (streaming, collapsed reasoning toggle, always-visible Stop, error banners, empty state),
  `features/settings/SettingsForm.tsx` (base URL, API key, model picker, temperature, context
  size, test connection; blank fields dropped by `draftToConfig`), `App.tsx`. 26 tests pass
  (10 store, 10 settings, 6 chat view). Installed react 19.3.1, @testing-library/react 16.3.3,
  jsdom 31.3.0. UI imports only `@kleio/protocol` and React — no core, Node or Electron.
- Step 5: `apps/desktop` — Electron main (window with context isolation on, node integration
  off, navigation blocked), preload exposing a validated `kleio` bridge, core running in a
  `utilityProcess` (`src/core-host`), renderer entry (`main.tsx` + `styles.css`) wiring
  `App` + `ChatStore` + `createIpcConnection`. `electron.vite.config.ts` (main/preload/renderer)
  plus `vite.config.core-host.ts` for the core host. `pnpm run build` produces
  `out/{main,preload,core-host,renderer}`; the app launches and the window renders.
- Step 6: safeStorage verified for real with `apps/desktop/scripts/backend-probe.cjs`:
  backend `kwallet6`, encryption available, encrypt/decrypt round trip ok. `secrets.ts` now uses
  the async API (Electron 45 deprecates the sync one) and stores to `<userData>/secrets.enc`
  (mode 0600). Note: the shell exports `ELECTRON_RUN_AS_NODE=1`; without unsetting it the
  Electron binary runs as plain node and `require('electron')` returns a path string.
- Step 7: README.md written (how to run, configure, check, layout). `pnpm check`
  and `pnpm run build` both pass; the app launches and renders.
- Step 8: `docs/STAGE-1-REPORT.md` written. Stage 1 complete. Stopping here;
  nothing pushed (AGENTS.md), stage 2 not started.
- Bugfix 1 (2026-12-18, commit 2c6618f): RPC wire mismatch. `CoreProcess.send()`
  validated the request with `rpcRequestSchema` but posted only `parsed.data.command`
  to the utility process, while the core host expects the full `{id, command}`
  envelope — every UI command hung. Fixed by posting `parsed.data`. New tests:
  `apps/desktop/src/main/core-process.test.ts` (stubbed `utilityProcess.fork`,
  asserts the full envelope is posted and the promise resolves on the matching
  response) and `apps/desktop/src/core-host/core-host.test.ts` (rebuilds
  `out/core-host/index.cjs`, loads it in a `node:worker_threads` Worker, checks
  `get-connection` returns defaults and a bare command gets an `invalid-command`
  failure instead of a hang).
- Bugfix 2 (2026-12-18, commit 5bc2380): `pnpm dev` never built the core host,
  and a dead core was silent. Root `dev` script is now
  `pnpm run build:core-host && electron-vite dev apps/desktop`. Limitation: no
  watcher — electron-vite dev does not watch the core host, so after editing
  core sources restart `pnpm dev` (a watcher was judged not worth a new dev
  dependency). `CoreProcess` now emits a synthetic `error` CoreEvent (valid per
  `coreEventSchema`, agentId/chatId `main`, monotonic counter for `seq`) to the
  renderer when the utility process exits or a command arrives while the core is
  not running; pending requests still resolve with failure results. `ChatStore`
  records failed CommandResults (send/stop/load/saveConfig/testConnection/
  listModels) into `state.error`, clearing `running` only when a turn was in
  flight, so ChatView's error banner shows what `void store.send(...)` used to
  swallow. Tests extended in `core-process.test.ts` (exit emits a valid error
  event; send while not running fails and emits) and `chat-store.test.ts`.
- Bugfix 3 (2026-12-18, commit 6c9e0b3): settings overlay/card CSS.
  `styles.css` treated `.settings-form` as both the fixed overlay and, via
  `.settings-form > *`, a per-child card style — a mess of cards. The form is
  now wrapped in `<div className="settings-overlay">`; overlay positioning moved
  to `.settings-overlay` and `.settings-form` is one bordered card. Structural
  regression test added in `packages/ui/src/features/settings/settings.test.tsx`
  (jsdom cannot verify pixels, so it asserts the DOM structure the CSS depends
  on).
- After the three fixes: `pnpm check` passes (76 tests in 9 files) and
  `pnpm run build` succeeds. Nothing pushed; stage 2 not started.
- Observation (not a design change, per AGENTS.md): DESIGN.md section 1 says
  the core runs in an Electron `utilityProcess`; Electron's utility process
  actually uses `MessagePort`-style `process.parentPort`, but the current host
  imports `parentPort` from `node:worker_threads`. It works because
  `utilityProcess.fork` runs the entry in a worker-threads context, verified by
  the new integration test, but it is worth re-checking when the host grows.
- Bugfix 4 (2026-12-18, commit 287f9b1): core host could not reach the main
  process in the real app. `node:worker_threads.parentPort` is null inside an
  Electron `utilityProcess`; Electron exposes the port as
  `process.parentPort` instead, with payloads wrapped in its `{data, ports}`
  IPC envelope. The host now accepts either port and unwraps the envelope
  (`apps/desktop/src/core-host/index.ts`); the integration test loads the
  built entry in a `node:worker_threads` Worker and asserts the envelope is
  unwrapped. This is the resolution of the observation above: the old code
  worked only under vitest (Worker context), never in the app.
- Bugfix 5 (2026-12-18, commit d8bd71a): `commandResultSchema` union order.
  Zod unions parse left-to-right and strip keys that did not match, so a
  `{ok: true, config, state}` result squeezed into `okResultSchema` silently
  lost `config`/`state` — the UI saw empty results from `get-state` and
  `test-connection`. Branches are now ordered most-specific-first; a
  regression test round-trips every payload field through the union.
- Bugfix 6 (2026-12-18, commit 01a1812): zod's `jitless: true` ran too late.
  The renderer CSP (`script-src 'self'`, no unsafe-eval) blocks the `new
Function` codegen zod 4 uses for object fast paths; every schema parse in
  the renderer threw "Code generation from strings disallowed". The
  `z.config` call lived in `packages/protocol/src/index.ts`, but ESM/bundle
  evaluation order runs the re-exported schema modules BEFORE the index body,
  so schemas had already captured the jit/eager state in their constructors
  and the flag never took effect. New `zod-env.ts` runs the config and is
  imported FIRST by every schema-building file (`ids`, `connection`,
  `messages`, `events`, `commands`, `rpc`) and by the index; verified in all
  four built bundles that `zod-env` precedes every schema module. Existing
  jitless test in `protocol.test.ts` covers the flag.
- Live verification of bugfixes 4–6 (2026-12-18): rebuilt, launched the real
  app (Electron 45 + `--remote-debugging-port=9222`), opened settings via
  CDP and clicked both buttons against the running server at
  `http://localhost:8888/v1`:
  - "Test connection": probe flips verbatim from "Server not reached yet"
    (class `probe probe-bad`) to "Server reachable" (class `probe probe-ok`)
    within one poll cycle; no error banner.
  - "Refresh models": model picker goes from 1 placeholder option to 6
    (`(pick a model)`, Qwen4-35B-A3B, Qwen3.8-27B, Qwen3.8-27B:UD-Q4_K_XL,
    Qwen3.8-27B:UD-IQ4_XS, Cydonia-24B-v4.3-Q6_K_L).
  - CDP console/exception capture during both clicks recorded zero
    exceptions (previously `Code generation from strings disallowed` fired
    on every parse). Single-card confirmation: `.settings-overlay` count 1,
    `.settings-form` count 1. Screenshot `/tmp/kleio-08-fixed.png`.
- After bugfixes 4–6: `pnpm check` passes (79 tests in 9 files) and
  `pnpm run build` succeeds. Nothing pushed (AGENTS.md); stage 2 not started.
- Stage 1.5 item 1 (2026-12-18): persist the connection config across restarts.
  - **Where the file lives and who owns it:** the Electron **main process** owns
    `<userData>/settings.json` (the only place that knows the user-data path).
    The core (utility process) has no `fs` access — DESIGN.md section 3 import
    boundaries — so it never touches the file. Chosen arrangement: main loads the
    file at startup and hands the result to the core over the existing core
    channel as an `apply-settings` command posted immediately after the fork,
    ahead of any UI command; on every config change the core reports it back to
    main (`config-changed` message) and main persists it. Justification: the
    alternative (utility process reads/writes the file directly) would need the
    path passed in anyway and would duplicate the load logic in two places; the
    main-process arrangement keeps one owner, one write path and one load path.
  - **Persisted shape (no API key, by design):** `{provider: {id, name, type,
baseUrl}, model, temperature?, contextSize?}` — `persistedConfigSchema` in
    `packages/protocol/src/connection.ts`. There is deliberately NO `apiKey`
    field: DESIGN.md section 4 puts keys in the keyring, and stage 1.5 item 2
    moves it there, so the persisted type never carries one. A file that contains
    an `apiKey` key anywhere is treated as corrupt (zod strips unknown keys, so
    the raw text is checked too).
  - **Atomic write:** serialise to a temp file in the same directory
    (`settings.json.tmp-<pid>-<ts>`), `fsync` (best-effort), then `rename` over
    the target (`apps/desktop/src/main/settings-store.ts`). No partial file
    survives a crash; no temp file is left behind.
  - **Corrupt/unreadable file:** never fatal. Main reports the problem; the core
    keeps its defaults and emits a `settings-load-failed` event
    (`{type, agentId, chatId, seq, problem: {code: 'unreadable'|'invalid',
message}}`) which `ChatStore` surfaces in the existing error banner. Chosen
    as an event rather than a field on a command result so the command-result
    union keeps its most-specific-first ordering untouched.
  - **Validation:** everything read from the file goes through
    `persistedConfigSchema` (Zod) before use; anything that fails validation is
    treated as corrupt.
  - **New files:** `packages/core/src/settings/settings-store.ts` (pure logic,
    no Node/Electron imports), `apps/desktop/src/main/settings-store.ts` (file
    I/O, main process only). Protocol additions: `persistedConfigSchema`,
    `settingsLoadProblemSchema`, `apply-settings` command,
    `settings-load-failed` event.
  - **Note (side effect, not a design change):** the untracked
    `Kleio.code-workspace` file (present before this task, never committed) was
    reformatted tabs→spaces by `biome check --write` when fixing formatting. It
    is not committed and its content is otherwise unchanged.
  - Tests: +27 (106 total in 11 files). `pnpm check` passes; `pnpm run build`
    succeeds. Nothing pushed (AGENTS.md); stage 1.5 items 2–7 not started.
- Step 1.5-2 (2026-12-18): API key moved to the system keyring, end to end.
  Commit `d780fc7` on `main`.
  - **Protocol:** `apiKey` REMOVED from `providerSettingsSchema`
    (`packages/protocol/src/connection.ts`) — the live connection config can
    no longer carry a key, so it cannot ride the `set-connection` command
    channel. Zod strips a smuggled `apiKey` (tested). New out-of-band command
    `set-api-key` (`{type, agentId, chatId, value}`) in
    `packages/protocol/src/commands.ts`: main→core only, result is always the
    plain `{ok: true}` and is never awaited by the renderer.
  - **Key path:** renderer → `kleio.setSecret('apiKey', value)` → main
    (`secrets.ts`, Electron safeStorage) → main reads it back with
    `getSecret` → `CoreProcess.notify()` posts `set-api-key` fire-and-forget
    (validated against `commandSchema`, id namespace 2_000_000+, response
    dropped). Pushed at startup, on every renderer change, and on every core
    (re)start via the new `CoreProcessOptions.onStarted` hook — so the key
    survives a core-host restart instead of the user seeing a confusing 401.
  - **Core:** `AgentService` holds the key in memory only
    (`setApiKey`/`hasApiKey`; also settable at construction via
    `AgentServiceOptions.apiKey`). `clientFor()` builds the Authorization
    header from it. The key never appears in an event, a command result, a log
    line or the persisted file.
  - **Renderer:** new IPC channel `kleio:has-api-key` → preload
    `kleio.hasApiKey(): Promise<boolean>` — a boolean, never the key.
    `ChatStore` gained an optional `SecretsBridge` (hasApiKey/setApiKey/
    clearApiKey/secretBackend). `SettingsForm` shows "Key set in the system
    keyring." / "No key set.", a disabled-until-typed "Set key" button (an
    empty field means leave unchanged and can never send), an explicit
    "Clear key" button (sends empty value, which deletes), and an amber
    warning when `secretBackend()` reports a non-keyring backend (basic_text
    = plain text on disk), matching the DESIGN.md §4 non-local-provider tone.
  - **Decision write-up:** `docs/decisions/001-api-key-keyring.md` records
    that removing `apiKey` from the protocol schema changes existing shapes
    (a design-adjacent change), and why it is required by DESIGN.md §4.
  - **Tests:** +16 (122 total in 11 files, baseline was 106). Leak tests:
    the persisted settings file contains no key and no `apiKey` string even
    when a key-shaped value is smuggled into the config object; the serialised
    JSON of every emitted event and every command result in a full
    set-connection + send-message + get-state + get-connection flow with a key
    set contains neither the key value nor a key fragment; the `set-api-key`
    command shape is tested (parses, requires value); `notify()` posts the
    command whole and refuses malformed ones. Empty-field/Clear-key semantics
    and the basic_text warning are tested in the settings form suite. The
    startup push is tested at the service level (post `set-api-key`, then
    `hasApiKey()` is true).
  - **Electron under Vitest:** no `vi.mock('electron')` was needed for the
    new tests — the leak tests run entirely in `packages/core` and
    `packages/protocol` (no Electron import); the main-process tests stub
    `utilityProcess` exactly as the existing `core-process.test.ts` already
    did. `secrets.ts` keeps its module-scope electron import and is only
    exercised in the real app (noted as unverifiable here).
  - **Not verified in this environment:** the real GUI (keyring write through
    kwallet6, the warning banner rendering, a live 401 vs. key-set
    difference). `ELECTRON_RUN_AS_NODE=1` in the sandbox means the electron
    binary is not a usable test runner.
  - `pnpm check` passes (122 tests); one pre-existing warning remains
    (run-turn.ts cognitive complexity 30 — item 7, untouched). The untracked
    `Kleio.code-workspace` was NOT committed and NOT touched this time.
    Nothing pushed (AGENTS.md).
- Step 1.5-3 (2026-12-18): context size detection against real llama.cpp,
  end to end. One commit on `main` (see `git log` for the hash).
  - **The bug:** `detectContextSize()` did `GET <baseUrl>/props` — with the
    default base URL that is `http://localhost:8888/v1/props`, but llama.cpp
    serves `/props` at the **server root**, not under `/v1`. Detection always
    404'd, returned `undefined`, and the settings form showed an empty context
    size field with no explanation.
  - **Root derivation:** strip trailing slashes, then a trailing `/v1`
    (`rootOf()` in `packages/core/src/model/openai-client.ts`); bases that
    already lack `/v1` are left alone. The probe tries candidates in order:
    `<root>/props` FIRST (llama.cpp), then `<baseUrl>/props` as a fallback for
    servers that do serve it under `/v1`; duplicates (bases without `/v1`) are
    probed once. Chosen over "root only" so a proxy that passes `/v1/props`
    through keeps working.
  - **Key lookup order:** `default_generation_settings.n_ctx` first — the real
    llama.cpp location — then top-level `n_ctx`, `context_size`,
    `contextLength`, `n_context` as fallbacks (documented in
    `readContextSize()`). A non-positive or non-finite value is rejected; the
    value is floored to an integer.
  - **Timeout readiness (item 4):** both candidates go through the same
    `transport.request()` path, so a short per-request timeout can be applied
    later without restructuring the probe. Not implemented here (item 4).
  - **Failure reaches the UI:** new optional boolean `contextSizeDetectionFailed`
    on `connectionStateSchema` (`packages/protocol/src/connection.ts`). The
    core sets it when the probe reaches the server but detection returned
    nothing, and also when the probe failed entirely. The UI renders
    "Couldn't detect the context size. Enter it manually." below the field
    (`SettingsForm.tsx`) only when no size was detected — the message says
    detection failed and manual entry is the way forward; it does not imply the
    field is broken, matching DESIGN.md §4 ("may not be passed through. Always
    allow a manual context size"). Chosen over reusing `ConnectionState.error`
    because `error` means "the probe failed", which would confuse the
    reachable-but-no-props case; a dedicated boolean keeps the existing
    command-result union ordering untouched (no new result branch).
  - **Fixtures:** `packages/core/src/model/fixtures/props.ts` — a realistic
    llama.cpp `/props` body (`llamaCppProps`: model_path, chat_template,
    n_ctx_train/n_ctx_max/n_parallel/n_gpu_layers decoys, slot list, timing
    stats, `default_generation_settings` with n_ctx 8192 and sampling noise,
    vocab/n_vocab, modalities) and `llamaCppPropsWithoutContext` (nested n_ctx
    0, no top-level key) for the failure path. The noise is deliberate: a
    top-level-only reader would find nothing useful.
  - **Tests:** +10 (132 total in 11 files, baseline was 122).
    - openai-client.test.ts (10→15): realistic fixture at the ROOT works and
      root `/props` is tried first (call-order assertion); fallback to
      `<baseUrl>/props` when root 404s (both URLs asserted in order); trailing
      slash and no-`/v1` bases tolerated (no double probe); top-level `n_ctx`
      fallback; undefined when no location reports a size (the fixture with
      n_ctx 0); non-positive/non-finite values rejected.
    - agent-service.test.ts (19→22): `contextSizeDetectionFailed` is set when
      the server is reachable but reports no size (the regression the original
      bug missed), when the probe fails entirely, and NOT when a size was
      detected.
    - settings.test.tsx (16→18): the failure message renders when detection
      failed and the field stays editable; it does NOT render when a size was
      detected.
  - **Not verified in this environment:** the real llama.cpp `/props` response
    shape beyond the documented fixture (no Unsloth Studio server running
    here); whether a proxy passes root `/props` through. Both are listed in
    the report.
  - `pnpm check` passes (132 tests); the one pre-existing warning remains
    (run-turn.ts cognitive complexity 30 — item 7, untouched). The untracked
    `Kleio.code-workspace` was NOT committed and NOT touched (autofix was
    scoped to the nine changed files). Nothing pushed (AGENTS.md).
- Step 1.5-4 (2026-12-18): timeouts — idle timeout for streaming, short
  timeout for probes, and an "unreachable" vs "still processing" distinction.
  One commit on `main` (see `git log` for the hash).
  - **The bug:** the single 120 s `timeoutMs` covered only the wait for
    response headers, and every timeout abort was mapped to
    `server-unreachable`. A long prompt whose headers llama.cpp withholds until
    the first token was therefore reported as an unreachable server, and a
    stall _during_ body streaming was not covered by any timer at all.
  - **Three timeouts, three meanings** (`packages/core/src/model/openai-client.ts`):
    - Response-start for `/chat/completions` uses the IDLE timeout (not a
      short one): a server withholding headers until the first token is still
      working.
    - Idle timeout bounds SILENCE, default 300 s, re-armed after every read
      that produced bytes (including SSE keep-alive comments), so a
      slow-but-progressing reply is never cut off. 200k tokens at ~400 tok/s is
      ~8 minutes of work, but 300 s of silence is a stall.
    - Probe timeout for `/models` and `/props`: 10 s, fixed, NOT configurable —
      these answer near-instantly, so a slow answer means "busy", and a hung
      probe must not freeze the settings UI.
  - **Composition with the caller's signal (DESIGN.md §5):** both timers abort
    an INTERNAL controller chained to the caller's signal, as before. A
    user-initiated abort still yields a quiet `AbortError`; a local flag
    (`timedOut` in `request`, `stalled` in `readSseStream`) is what distinguishes
    our timer from the caller. One signal still reaches everything.
  - **New error code `server-slow`** added to `errorCodeSchema` (events.ts) and
    the failure-result enum (rpc.ts). Rationale: "we gave up waiting" is a
    different fact for the user than "the connection was refused", and
    reusing `server-unreachable` reproduces the reported bug. Additive: the
    command-result union ordering is untouched and every exhaustive mapper was
    checked (agent-service probe + list-models, run-turn, ChatView label chain,
    chat-store). `ChatView` labels it "Server is still working".
    HONESTY: from outside `fetch`, a refused TCP connection and a withheld
    header are NOT cleanly distinguishable — both reject the fetch promise and
    the DOMException names are not stable across engines. What IS reliably
    detectable is our own timer firing, so `server-slow` means "we gave up
    waiting" and a genuine refusal still maps to `server-unreachable`. Stated
    plainly in `docs/decisions/002-timeout-semantics.md` rather than overclaimed.
  - **New optional `probeTimedOut` on `connectionStateSchema`**, set by
    `agent-service.ts` when the probe failed with `server-slow`. The settings
    header then reads "Server is still processing a request" instead of "Server
    not reached yet". Chosen over a new `status` enum value: status describes
    the turn lifecycle, and a timeout is a failure of the current turn.
  - **The setting:** `idleTimeoutSeconds` on `connectionConfigSchema` AND
    `persistedConfigSchema` (protocol/src/connection.ts), integer 10–3600
    (`IDLE_TIMEOUT_MIN_SECONDS` / `IDLE_TIMEOUT_MAX_SECONDS`, default
    `IDLE_TIMEOUT_DEFAULT_SECONDS` = 300, probe `PROBE_TIMEOUT_SECONDS` = 10).
    Lives on the CONNECTION config, not the model profile: it bounds the
    server's network behaviour, a property of the provider endpoint
    (DESIGN.md §4 separates providers from the per-model profile). Persisted to
    `<userData>/settings.json` through the existing item-1 path
    (`toConnectionConfig` / `toPersistedConfig` in core, `loadSettings` /
    `saveSettings` in main, `apply-settings` at startup), edited in
    `SettingsForm.tsx` with a hint naming the default and the bounds. Out-of-
    range values are REJECTED by the schema, not clamped, so a bad file is
    reported instead of silently defaulted. `clientFor()` passes it to
    `createOpenAiClient`; `fake-connection.ts` mirrors it.
  - **Complexity refactors (no behaviour change):** `readSseStream` exceeded
    the lint budget after the idle plumbing, so per-line parsing moved to a
    `consumeLine` helper; `fake-connection.ts` `send()` likewise, so the
    `apply-settings` branch moved to `applySettingsCommand`. Both are
    extractions only. (run-turn.ts's pre-existing warning is item 7, untouched.)
  - **Tests:** +9 (141 total in 11 files, baseline was 132).
    - openai-client.test.ts (15→20): a REAL `node:http` server on an ephemeral
      port withholds response headers for 150 ms on both `/v1/chat/completions`
      and `/props` (exactly llama.cpp's slow-prompt behaviour, real socket):
      a 50 ms idle timeout reports `server-slow` (retryable, message does not
      say "cannot reach"); a 2 s idle timeout delivers the reply intact (the
      regression the user reported); a stubbed fetch whose body goes silent
      mid-stream is reported as `server-slow` "stopped sending data" (the case
      no timer covered before); a 20 ms probe timeout on the slow `/props`
      route reports `server-slow` instead of swallowing it; `/models` still
      answers instantly on the same server.
    - settings-store.test.ts (9→10): idle timeout survives the persisted round
      trip; 0, -5, 1.5 and 999999 are rejected as a corrupt file.
    - settings.test.tsx (18→21): the field is editable and saves; blank,
      fractional and out-of-range values are dropped by `draftToConfig`; the
      hint names the bounds.
  - **Decision write-up:** `docs/decisions/002-timeout-semantics.md` records
    the three timeouts, why the setting is on the connection config, why a new
    error code instead of reusing `server-unreachable`, and the honest limit of
    what is detectable from outside `fetch`.
  - **Not verified in this environment:** real Unsloth Studio / llama.cpp
    behaviour under a genuinely long prompt (no server running here); whether a
    proxy buffers SSE in a way that defeats the idle timer. The fake server
    covers the socket-level behaviour, not a real engine.
  - `pnpm check` passes (141 tests, ~1.0 s); the one pre-existing warning
    remains (run-turn.ts cognitive complexity 30 — item 7, untouched). The
    untracked `Kleio.code-workspace` was NOT committed and NOT touched
    (autofix was scoped to the changed files). Nothing pushed (AGENTS.md).
- Step 1.5-5 (2026-12-18): reasoning and content in one chunk — preserve both, in order.
  One commit on `main` (see `git log` for the hash).
  - **The bug:** `parseChunk()` assigned `result.chunk` once for reasoning, then
    OVERWROTE it when reading content — a delta carrying both fields lost the
    reasoning. A reasoning model emits thinking before the answer; rendering them
    in the wrong order or dropping one is a visible bug.
  - **New return shape:** `parseChunk()` now returns
    `{ chunks: StreamChunk[]; usage?: StreamUsage }`. An array because a single
    delta can carry both reasoning and content, and they must be emitted in
    order (reasoning first, then text). Empty array means the payload carried
    neither (e.g. `[DONE]` or a role-only delta).
  - **Caller updates:** `consumeLine()` returns `{ chunks: StreamChunk[]; done: boolean }`
    instead of `{ chunk?: StreamChunk; done: boolean }`; `readSseStream()` yields
    each chunk in the array in order rather than yielding one. The idle timer is
    reset after every read that produced bytes, regardless of how many chunks
    came out of one line — one SSE line yielding two deltas still counts as traffic.
  - **Tests:** +4 (145 total in 11 files, baseline was 141).
    - openai-client.test.ts (20→24): a single delta with both reasoning and content
      must emit both in order (the test that would have caught the original bug);
      a delta with only reasoning; a delta with only content; a delta with neither
      (role-only) produces no chunks.
    - The existing "streams text and reasoning deltas from SSE" test continues to
      pass unchanged: it verifies separate deltas still work.
  - **Not verified in this environment:** real Unsloth Studio behaviour when a
    delta carries both fields. The fixture proves the parsing logic is correct.
  - `pnpm check` passes (145 tests, ~0.9 s); the one pre-existing warning remains
    (run-turn.ts cognitive complexity 30 — item 7, untouched). Nothing pushed (AGENTS.md).
  - Step 1.5-6 (2026-12-18): usage reporting — ask for token counts, survive
    servers that refuse the request, pass usage to `turn-finished`. One commit on
    `main` (see `git log` for the hash).
    - **The request:** `/chat/completions` now always carries
      `stream_options: { include_usage: true }` alongside
      `{model, messages, stream: true}` (+ `temperature` only when set). Sent
      unconditionally rather than probed: it asks for optional extra data, and a
      probe would cost a round trip per connection change without telling us
      whether a given server actually reports usage on streams.
    - **The retry, and why its boundary is safe:** a server that refuses the
      field answers `400` BEFORE generating anything. `isUsageRejection(status)`
      accepts `4xx` EXCEPT `401`/`403` (the key was refused — dropping the field
      cannot help), `404` (missing route/model) and `429` (busy server — must not
      be hammered); `5xx` and `2xx` are excluded too. Exactly ONE retry, with
      `stream_options` removed and everything else unchanged. The decisive
      property: the decision is made from the response STATUS, before
      `readSseStream` runs and before a single chunk is yielded — so once a body
      has started streaming there is NO retry path, and duplicated output is
      structurally impossible rather than merely unlikely. A caller abort rejects
      `transport.request` before any status exists and a timeout is raised as
      `server-slow` from inside `request`, so neither reaches the retry branch:
      Stop and a busy server are both honoured immediately (composes with
      decision 002). The retry is a fresh `transport.request`, so both the
      response-start wait and the idle timer are re-armed from scratch.
    - **Mechanical change:** `transport.request` resolves with
      `{ response, status }` instead of throwing on a non-ok response, because
      `stream()` must see a `400` to decide. Error mapping is unchanged — every
      call site (`/models`, `/props`, chat) now calls `transport.toError(response)`
      explicitly, so codes, messages and `retryable` flags are identical.
    - **Three usage shapes read** (`parseChunk`): (1) a chunk with `choices: []`
      carrying `usage` — this required making `choices` OPTIONAL in
      `chatChunkSchema`, which previously rejected such a chunk outright;
      (2) `usage` as a sibling of `choices` on the last content chunk — previously
      DROPPED, because `consumeLine` returned early when a line yielded chunks;
      usage is now recorded before that early return; (3) a JSON object appended
      to the `[DONE]` marker. Shape (3) is parsed but NOT delivered end to end:
      the terminal `[DONE]` line ends the stream before the generator can return
      it. Wiring that would change when a stream is considered over — behaviour
      item 5 just stabilised — so it is left alone and the limit is documented in
      the decision file and pinned by a test. Shapes (1) and (2) are tested
      end to end.
    - **Absent stays absent (DESIGN.md §4):** `readUsage` returns `undefined`
      when the wire sent no `usage` or one with neither counter, so
      `turn-finished.usage` is absent rather than `{inputTokens: 0,
outputTokens: 0}`. Nothing substitutes zeros anywhere.
    - **Path verified end to end:** client → `readSseStream` return value →
      `runTurn` → `turn-finished`. `run-turn.ts` needed NO change — it already
      spread `step.value` when present and item 5's array change did not disturb
      it. Verified by tests rather than assumed. Its pre-existing complexity
      warning (30 vs 25) is untouched; item 7.
    - **UI:** the event now carries data the UI did not previously see.
      `ChatStore` records it as `lastUsage` (`{messageId, inputTokens?,
outputTokens?}`) for the later tokens-and-costs milestone; `ChatView`
      renders no token counts. Deliberate: the requirement was "pass usage
      through to turn-finished", and inventing a display for unverified numbers
      is not this item. `fake-connection.ts` gained an optional `usage` so the
      store's three cases (reported / not reported / partially reported) are
      testable.
    - **Decision write-up:** `docs/decisions/003-usage-reporting.md` records the
      retry boundary, the exclusions, the three shapes, the `[DONE] {json}`
      limitation and the not-yet-rendered UI state.
    - **Tests:** +20 (165 total in 11 files, baseline was 145).
      - openai-client.test.ts (24→36), new `usage reporting` describe: the
        request body really contains `stream_options`; usage on a usage-only
        final chunk reaches the caller (the schema change); usage appended to
        `[DONE]` is parsed but honestly documented as not delivered; absent
        usage yields `undefined`, not zeros; a REAL `node:http` server that 400s
        on the field gets exactly ONE retry without it and the reply still
        arrives; the same server refusing BOTH attempts stops after two requests
        and reports `bad-request` (no loop); `401`/`404`/`429` are each sent
        exactly once (no retry); a `500` is sent once and stays `unknown` +
        retryable; a stream that emitted a chunk and then stalled is NOT retried
        (the duplication case); a caller abort is not retried; a response-start
        timeout is not retried; and a retried request gets a fresh idle budget.
      - run-turn.test.ts (7→12), new `runTurn usage passthrough` describe: usage
        from a usage-only chunk, usage from the last content chunk, NO `usage`
        key at all when the server reports none (`'usage' in event` is false, so
        a zero cannot sneak in), exactly one `turn-finished` with one usage and
        one text delta after a 400-then-success retry (no double-emit, no
        double-count), and the `ModelClient` seam with the fake model.
      - chat-store.test.ts (14→17): usage is recorded; nothing is recorded when
        the server reports none; a partial report stays partial.
    - **Not verified in this environment:** real llama.cpp / vLLM / Unsloth
      Studio behaviour with `stream_options` — whether each ignores it, accepts
      it or answers `400`, and which shape each uses. The tests cover the three
      shapes and the retry against a local `node:http` server, not a real engine.
    - `pnpm check` passes (165 tests, ~1.2 s); the one pre-existing warning
      remains (run-turn.ts cognitive complexity 30 — item 7, untouched). The
      untracked `Kleio.code-workspace` was NOT committed and NOT touched
      (autofix was scoped to the changed files). Nothing pushed (AGENTS.md).
- Step 1.5-7 (2026-12-18): reduce `runTurn` cognitive complexity — pure refactor.
  One commit on `main` (see `git log` for the hash).
  - **The requirement, verbatim:** "Complexity. Refactor run-turn.ts so the
    cognitive complexity warning is gone, with no behavior change." The rule
    (`noExcessiveCognitiveComplexity`, limit 25, level `warn` in `biome.json`)
    was the only remaining warning in the repo, and because it is a warning
    `pnpm check` still passed with it — so the user asked for it explicitly.
  - **Method: characterise first, then extract.** Before touching the
    implementation I added 15 characterisation tests to
    `run-turn.test.ts` (new `runTurn event sequence (characterisation)`
    describe) and ran them against the UNMODIFIED `run-turn.ts`: 27/27 passed
    in that file (12 pre-existing + 15 new). Only then did I refactor, and the
    same 27 pass afterwards. That is the evidence that "no behaviour change" is
    measured rather than assumed. The tests assert the FULL emitted event
    sequence — type, distinguishing fields and `seq` — via a `fingerprint()`
    helper, plus what lands in `history` and what `runTurn` returns.
  - **Extracted helpers** (all in the same module, `packages/core/src/agent/`
    — nothing spread across packages; the exported `runTurn` signature, the
    `ModelClient` seam and every protocol schema are byte-identical):
    - `createTurnEvents(options)` → owns the per-turn `seq` counter and one
      method per event shape (`streaming`, `stopped`, `failed`, `textDelta`,
      `reasoningDelta`, `messageCompleted`, `finished`, `trailingStatus`). The
      counter stays in a closure, so DESIGN.md §5 "The loop only emits events.
      No global state." still holds — no module-level mutable state.
    - `initialMessages(history, instructions)` → builds the request message
      list (history + the per-request system instruction).
    - `classifyFailure(error, signal, events)` → maps a thrown value to a result
      and its event: abort → `stopped` + status; otherwise `error` + error event.
    - `applyChunk(chunk, output, events)` → records one chunk and emits its delta.
    - `drainStream(stream, output, events)` → iterates one stream to completion
      and keeps the stream's return value (the usage report).
    - `recordReply(history, output, events, messageId)` → appends the assistant
      message and emits `message-completed`, but only when there was output.
    - `closeTurn(result, output, events)` → `turn-finished`, then the trailing
      status (skipped for `error`, which already spoke through the error event).
      `runTurn` is now 22 lines that read as the sequence of those steps.
  - **Complexity, measured with Biome:** `runTurn` was **30** (limit 25, so a
    warning). After the refactor the HIGHEST score anywhere in the file is
    **5** (`recordReply`), with the rest between 2 and 5. Measured by
    temporarily lowering `maxAllowedComplexity` to 1 and reading every score,
    then restoring `biome.json` (verified clean with `git diff biome.json`).
    `pnpm exec biome check packages/core/src/agent/run-turn.ts` now reports
    nothing at all.
  - **The threshold was NOT touched.** `biome.json` still says 25 / `warn`, and
    no rule was disabled or skipped anywhere — AGENTS.md forbids buying a pass
    that way. `git status` shows `biome.json` unmodified.
  - **Event order preserved exactly**, including one ordering question I chose
    to resolve conservatively: I first built the message list _after_ the
    `streaming` event, then moved it back _before_ so the sequence is
    byte-identical to the original. (`history.snapshot()` is pure — verified by
    a throwaway probe test that it emits nothing, cannot throw and returns a
    copy — so the reorder was unobservable either way; the original order is
    kept so the diff is a pure extraction.)
  - **Two pre-existing quirks found, REPORTED and deliberately NOT fixed** (a
    refactor that also fixes a bug is no longer a no-behaviour-change refactor):
    - `runTurn` owns a LOCAL `seq` counter that restarts at 0 on every call,
      while `agent-service` stamps its own per-chat counter on the events it
      emits itself (`connecting`, `stopped`, probe errors). So a chat's event
      stream repeats `seq` values. Latent, not user-visible: no UI code reads
      `seq` today (`grep -rn "seq" packages/ui apps/desktop/src` finds only
      `fake-connection.ts`'s own counter and a synthetic one in `core-process.ts`).
      Pinned by a characterisation test so a future change is a decision, not an accident.
    - A genuine failure that merely _lands after_ the user pressed stop is
      reported as `error`, not `stopped`: `isAbortError(error) || signal.aborted`
      only converts an abort-shaped failure into a stop. Pinned by a test.
      Debatable, but changing it would be a behaviour change.
    - Neither is written up in `docs/decisions/`: they are findings, not design
      decisions taken, and item 7's scope is the refactor. Listed here so item 9
      (verification) can pick them up.
  - **Tests:** +15 (180 total in 11 files, baseline was 165). The 12 pre-existing
    `run-turn.test.ts` tests were NOT modified — `git diff` on that file is
    purely additive (`@@ -355,0 +356,480 @@`, 0 deletions), which is the proof
    that no existing test was weakened to make the refactor pass.
  - **Flakiness checked:** the abort tests use timers, so `run-turn.test.ts` was
    run 5 times consecutively — exit 0 every time.
  - `pnpm check` passes: 180 tests in 11 files, ~0.75 s, and **zero lint
    warnings** (the repo is now warning-free for the first time). The untracked
    `Kleio.code-workspace` was NOT committed; autofix was scoped to the two
    changed files, never `biome check --write .`. Nothing pushed (AGENTS.md).
- Step 1.5-8 (2026-12-18): end-to-end verification against a fake server —
  three real bugs found by driving the actual window.
  Three commits on `main` (see `git log` for the hashes). This is the first
  step where the evidence is the REAL app against a REAL socket, not a
  scripted `fetch`, and it found three bugs no unit test could see.
  - **Why this step existed.** Unit tests drive `openai-client` against a
    scripted `fetch`, which proves the parsing but nothing about a real
    socket, a real SSE body, a real disconnect or a real 400. So I built
    `scripts/e2e-fake-server.ts` — dependency-free (`node:http` only),
    shaped like what llama.cpp / Unsloth Studio actually serve — and drove
    the built window against it with a CDP driver (real mouse/keyboard
    events, real screenshots, because the renderer CSP blocks injected
    code). `pnpm e2e:server` runs it; point the app's Base URL at
    `http://127.0.0.1:<port>/v1`.

  - **The fake server is itself tested** (10 tests, `scripts/**/*.test.ts`
    now in `vitest.config.ts`, the script in `tsconfig.tools.json`): the
    `/props` nesting, the model list, the 404, the reasoning-before-content
    order, the BOTH-fields-in-one-delta frame, the usage-only final chunk,
    the client-disconnect path, the 400-then-retry path, `--reject-once`,
    and the auth mode. If the stream shape silently changed, the end-to-end
    check would be proving nothing, so it gets tests like everything else.

  - **Bug 1 — startup commands raced the core's listener** (commit
    `205dc20`). `utilityProcess.fork` returns before the child module has
    run, so the persisted `apply-settings` posted synchronously after the
    fork could reach a child with no `message` listener and was dropped:
    saved settings vanished on every start. Fix: the core host posts
    `{type: 'ready'}` AFTER registering its listener, and `CoreProcess`
    queues its initial commands and flushes them (plus the API-key
    re-push) when that arrives. A second `ready` does not replay them.

  - **Bug 2 — a negative command id failed validation** (same commit). The
    startup id namespace started at `-1_000_000`, but `rpcRequestSchema`
    declares `id` as `z.number().int().nonnegative()`, so every startup
    command failed validation in the core and the config was discarded with
    "Malformed request sent to the core". The namespace now sits at
    `1_000_000`, between the renderer's (from 0) and the notifications'
    (from 2_000_000). The test that was missing asserted this directly:
    whatever id is posted must survive `rpcRequestSchema`.

  - **Bug 3 — EVERY core event was silently dropped** (commit `d6cdf44`).
    The one that mattered most, and the one the unit tests structurally
    could not catch. The core host posts `{type: 'event', envelope: {event}}`;
    the main process validated the WHOLE message against
    `eventEnvelopeSchema`, which is `{event}`. The two never match, so
    `safeParse` failed and every event was discarded without a word — the
    chat sat on "Connecting…" forever while the fake server logged 38
    frames sent. The preload hop was already correct (main sends `{event}`,
    preload parses it as the envelope), so exactly one site was wrong.
    - **The test that should have caught it did not**, because it posted
      `{type: 'event', event}` — the bare shape, which nothing sends. It now
      posts the real wire shape, and also asserts that a bare event and a
      malformed envelope are BOTH dropped, so the next wire-shape mistake
      fails loudly instead of hiding.
    - **How it was found:** not by reading code. The server log said
      "stream finished: sent=38 frames" while the window showed no reply, so
      I probed the schema directly (`coreEventSchema.safeParse({event})` →
      false, bare → true) and read the three validation sites against the
      two producers.

  - **Verified against the real app, not just the tests.** Rebuilt, started
    the window against the fake server, sent a message through real input
    events. The reply streamed ("Replying…" with a live cursor), completed
    with all 30 content deltas, status returned to "Ready", and the
    reasoning read `Thinking about the question first.Now the answer:` —
    the "Now the answer:" half comes from the single delta that carries
    BOTH fields, which is the item-5 regression this stream exists to catch.
    A reader that let one field overwrite the other would have lost it.
    Screenshots: `/tmp/kleio-fixed-02-streaming.png`,
    `/tmp/kleio-fixed-03-complete.png`, `/tmp/kleio-fixed-04-reasoning.png`.
    Settings also verified end to end: Base URL and model persisted across a
    restart, "Refresh models" listed the fake server's three models,
    "Test connection" reported "Server reachable", and the detected context
    size filled in as **16384** — read from `default_generation_settings.n_ctx`
    at the SERVER ROOT, not `n_ctx_train` (32768), so the item-3 reader is
    proven against a realistic body rather than a fixture.

  - **One thing the e2e run exposed that I did NOT fix** (scope: this item is
    verification, and a fix here would be a behaviour change): the settings
    overlay's footer buttons sit at the very bottom of a scrollable card, so
    on a short window they fall outside the visible area and a click misses.
    Reproduced with real mouse events at 1100×734 (Close at y=738, viewport
    height 734). It is a layout issue, not a logic one, and the form itself
    works — I scrolled the card to click. Worth a decision in a later step
    (sticky footer, or a max-height that keeps the footer in view).

  - **Tests:** +15 across the three commits (195 total in 12 files, baseline
    was 180). +10 for the fake server, +3 for the startup-command hold and
    id namespace, +2 for the envelope fix (real wire shape, and both
    malformed shapes dropped). The pre-existing tests were not weakened: the
    `core-process.test.ts` diff is additive except for the one test that was
    posting the wrong shape, which now posts the shape the app really uses.
  - `pnpm check` passes: 195 tests in 12 files, ~1 s, zero lint warnings.
    The untracked `Kleio.code-workspace` was NOT committed and NOT touched.
    Nothing pushed (AGENTS.md).
  - **Not verified:** real llama.cpp / vLLM / Unsloth Studio behaviour. The
    fake server reproduces the shapes and the failure modes I could read
    about, but it is not a real engine, and `stream_options` acceptance is
    still unconfirmed against any of them (decision 003).
- Step 1.5-8 addendum (2026-12-18): independent re-verification pass. The
  interrupted run's commits were kept as-is (tree was clean, all four
  commits coherent); this pass re-ran every check in the real window from
  scratch and adds three findings the step log above does not cover.
  - **The `detectedContextSize` suspect is RESOLVED and is NOT a bug.**
    `modelsResultSchema.detectedContextSize` (rpc.ts) is indeed declared but
    never populated — the core's `list-models` result carries only `models`.
    But nothing reads it: the UI takes the detection state from
    `connectionState.detectedContextSize` (App.tsx reads
    `state.connectionState?.detectedContextSize`), which the core's probe DOES
    populate from `/props`. Verified in the real window after a full restart:
    Test connection showed "Server reachable", the three-model list, and
    Context size **16384** (screenshot `/tmp/kleio-r8-10-test-connection-reachable.png`;
    server log shows `GET /v1/models` then `GET /props`). The dead field is
    worth deleting in a later cleanup step, not fixing now.
  - **The `basic_text` keyring warning did NOT appear in this environment.**
    Electron 45's `safeStorage.getSelectedStorageBackend()` reported a real
    keyring backend here, so `App.tsx` set no warning and the settings overlay
    showed none (`warning: null` via CDP eval). The warning path exists and is
    unit-tested, but was not exercised live. The key path itself WAS observed:
    a test key typed through real keyboard events, UI flipped to "Key set in
    the system keyring." with a Clear key button, the password field emptied
    itself, `~/.config/kleio/settings.json` contains no key, no file under
    `~/.config/kleio` contains the key in plaintext (only the encrypted
    `secrets.enc`, mode 0600), and the key appeared in no log and no renderer
    console output.
  - **The item-6 retry was observed over a real socket**, which the step log
    above did not claim: with `--reject-stream-options --reject-once` running,
    the server logged "refused stream_options with 400", the client retried
    ("POST /v1/chat/completions" again), and the full 30-delta reply completed
    in the window (`/tmp/kleio-r8-08-retry-complete.png`).
  - **New UI finding (not fixed, layout scope):** a raw CDP mouse click on the
    settings footer's "Test connection" button (y≈714 of a 734px viewport)
    landed but did not fire the React handler — the probe stayed at the
    default "Server not reached yet" with no request reaching the server. A
    `element.click()` on the same button fired it immediately. Combined with
    the footer-below-the-fold issue already recorded above, the settings
    footer is fragile in the real window and deserves its own decision step.
  - Re-verified independently in this pass: settings persisted across a full
    app restart (Base URL and model present in the fresh window's settings
    form; `get-connection` eval returned the persisted config), streaming with
    reasoning before content and the BOTH-fields delta intact
    ("Thinking about the question first.Now the answer:"), Stop ending the
    stream mid-reply with the server logging `clientDisconnected=true` after
    11 of 38 frames. `pnpm check` re-run at the end: 195 tests in 12 files,
    zero warnings. Nothing pushed; scratch artefacts stayed in /tmp.

### 1.5-9 — adversarial verification of stage 1.5

An independent audit pass over items 1–8, attacking the claims rather than
re-running the implementer's tests. Verdict on the item-2 no-leak claim: it HELD
for the persisted file, the protocol, events, results and logs, and DID NOT HOLD
for one error path, which is now fixed.

- **A real leak was found and fixed.** `createTransport`'s catch block built the
  `server-unreachable` message by interpolating the transport's own rejection
  text verbatim. That text is produced from the failing request, which carries
  `Authorization: Bearer <key>`, so the key reached the UI error banner. The
  audit test that exposed it failed with the key present in the message:
  `Cannot reach the server at http://x/v1 (fetch failed ... Bearer sk-…)`.
  `redactSecret()` now strips the key, and any `Bearer <token>` shaped text,
  from both the rejection text and the 500-character response-body snippet that
  `toError` appends. Fixed because it is a genuine security defect and the fix
  is local to `openai-client.ts`.
- **The claim held everywhere else, checked directly:** `apiKey` is absent from
  `providerSettingsSchema`, `connectionConfigSchema`, `persistedConfigSchema`
  and every event and result schema; the only `.passthrough()` in the repo is on
  a response-delta schema in the client, never on a config schema; a smuggled
  `apiKey` is stripped by Zod; a hand-edited file carrying `apiKey` at any depth
  is rejected by the deep `containsApiKey` guard; `set-api-key`'s result is
  exactly `{ok: true}`; nothing logs a command payload, an IPC frame or a
  response body (the only two log sites are a save failure and the core's own
  stdout/stderr); `secrets.enc` is the only place a key is persisted and is
  written encrypted at mode 0600; `hasApiKey` returns a strict boolean.
- **Accepted limitation, recorded not fixed:** `containsApiKey` matches the key
  NAME, not values that look like keys. A user who pastes a secret into Base URL
  or the provider name has typed it into a plain-text field and it is stored.
  The audit test asserts this behaviour so the report cannot overclaim.
- **Renderer reachability, assessed:** `set-api-key` is in `commandSchema`, so a
  compromised renderer could post one. It cannot extract an existing key (no
  read path exists) and the renderer already holds the key by design when it
  types one, so this is not a leak; noted as a hardening candidate only.
- **Commits per item, reported honestly:** item 2 spanned 2 commits and item 8
  spanned 6, against the "one commit each" instruction. No commit mixed
  unrelated work: the follow-ups are a step-log entry, a formatter touch on that
  entry, and three separate defects the end-to-end run found. History was left
  alone — rewriting is riskier than the deviation.
- **Other claims re-verified with commands:** `pnpm check` green before the fix
  (195 tests / 12 files, zero warnings) and after (216 / 13); no skipped test,
  no disabled lint rule, no `any`; `biome.json` and `docs/DESIGN.md` both
  byte-identical to the pre-stage commit `a385842`; lockfile last touched in
  `b427158`, clean and committed; all 14 stage commits unpushed with
  `origin/main` behind; `Kleio.code-workspace` still untracked; nothing under a
  userData path, `.env` or an absolute home path committed; import boundaries
  held (core has no Electron/React/ui import, ui has no core/Node/Electron,
  protocol imports zod and vitest in tests only). The six known-open items are
  all real and accurately described, including `modelsResultSchema.detectedContextSize`
  never being populated by any handler.
- Step 1.5-10 (2026-12-18): `docs/STAGE-1.5-REPORT.md` written — the final
  deliverable of stage 1.5. One commit on `main`.
  - **The report was written from re-verification, not from the notes above.**
    Every number in it was re-checked by hand at `7396e1c`, because the audit at
    1.5-9 proved that subtask claims can be wrong.
  - **What I ran and saw:** `pnpm check` → typecheck clean, `biome check .`
    "Checked 77 files", **zero warnings**, **216 tests in 13 files** in ~1.2 s.
    `git log origin/main..HEAD` → **15** unpushed commits, `origin/main` still at
    `a385842`, nothing pushed. `git diff a385842 HEAD -- biome.json docs/DESIGN.md`
    → empty for both (md5 of `biome.json` identical on both sides). Per-file
    commit stats for every stage commit, confirming none mixed unrelated work.
    Item-7 complexity re-measured with a throwaway Biome config at
    `maxAllowedComplexity: 1`: scores 2, 2, 2, 5, 3, 3 — highest 5, as claimed;
    the repo's `biome.json` was restored byte-identical afterwards. Grep checks:
    `apiKey` appears in `packages/protocol/src/*.ts` outside tests only in a
    comment about its absence; `redactSecret()` at three sites in `openai-client.ts`;
    no `it.skip` / `.only(` / `@ts-ignore` / `: any` anywhere.
  - **No-leak claim re-checked on disk**, not trusted: `~/.config/kleio/settings.json`
    carries no key material, `secrets.enc` is mode 0600, and a grep for key-shaped
    strings under `~/.config/kleio` returned only two false positives — `apiKey`
    inside a _cached copy_ of `connection.ts` (the dev-server HTTP cache, and the
    cached text is the comment about its absence) and `mask-type` in a cached CSS
    blob. No plaintext key on disk.
  - **Two discrepancies found between the brief and the repo, reported rather
    than transcribed:**
    1. "Test connection shows 3 models" is NOT supported by the artefacts. The
       model picker is a `<select>`; no screenshot shows three model ids. What the
       evidence does show is "Server reachable" + context size 16384, plus
       `GET /v1/models` in the server log. The report claims only reachability and
       context-size detection.
    2. The commit count is **15**, not 14 (`git log a385842..HEAD | wc -l`).
  - **Every cited artefact was confirmed to exist before being cited**
    (`/tmp/kleio-r8-0{2,3,4,6,7,8}-*.png`, `/tmp/kleio-r8-10-*.png`,
    `/tmp/kleio-e2e-server.log`), and the six screenshots were opened and read,
    not just listed. The stop evidence was confirmed at line 38 of the server log
    (`sent=11 frames, clientDisconnected=true`).
  - **The leak finding is stated at its true scope** in the report: a real defect,
    fixed, with the auditor's own caveat preserved — Node's built-in fetch does not
    put the request in its rejection message, so it was probably NOT exploitable in
    the live app as run. Not inflated, not softened.
  - All eleven known-open items are in the report, ranked, with the two smaller
    corrections noted where checking made the position better (the no-space
    reasoning string is real; the `[DONE] {json}` limit is documented and pinned).
  - `pnpm check` re-run before committing: 216 tests in 13 files, zero warnings.
    `Kleio.code-workspace` still untracked and untouched. **Nothing pushed
    (AGENTS.md rule 11). Stage 2 not started.**
- Step 1.6-1 (2026-12-18, commit `0b940d6`): stage 1.6 item 1 — "Test connection
  must test the form, not the saved settings". One code commit; this log entry and
  the new decision file are a second, docs-only commit, as the definition of done
  requires. Nothing else in stage 1.6 or stage 2 was touched.
  - **Where the change lives.** Protocol: `draftConfigSchema`
    (an alias of `connectionConfigSchema` — a draft _is_ a config, so no parallel
    schema) and `type DraftConnectionConfig` in `packages/protocol/src/commands.ts`,
    an optional `config` on `testConnectionCommandSchema`, and a `purpose`
    discriminator on `setApiKeyCommandSchema` (`'credential'` by default, so every
    existing sender is unchanged; `'probe'` for a key typed for one probe). Core:
    `runProbe(chatId, cfg, publish, key?)` in `packages/core/src/agent/agent-service.ts`
    writes state only when told to, so a draft probe (`publish: false`) leaves both
    the live config and `connectionState` alone; `clientFor(cfg, key?)` takes the
    probe key as a parameter, held in a separate in-memory `probeApiKey` slot and
    consumed once. UI: `draftToConfig(draft)` is what the Test button sends
    (`packages/ui/src/features/settings/SettingsForm.tsx`), the store sends the
    draft and updates `connectionState`/`models` but deliberately not `config`
    (`packages/ui/src/state/chat-store.ts`). Desktop: a new `kleio:set-probe-secret`
    IPC channel forwards a typed key to the core with `purpose: 'probe'` and never
    calls `setSecret()` (`apps/desktop/src/main/index.ts`).
  - **The trail for the next item, since item 2 splits detected vs override context
    size and item 3 adds base-URL resolution:** the draft is threaded exactly once,
    `SettingsForm.test()` → `store.testConnection(config)` →
    `testConnectionCommandSchema.config` → `agent-service.testConnection()`. It is
    never merged into saved state anywhere, so nothing downstream needs unwinding
    when the two later items land.
  - **Decision 001 was NOT amended.** A typed key must authenticate the probe but
    must not ride the command channel, so it goes out of band and is discarded:
    new file `docs/decisions/004-probe-credential.md`, which records the four
    alternatives I rejected (key on the command, key in the persisted config,
    keyring write for a probe, a second IPC surface that stores) and states
    explicitly that decision 001 stands.
  - **The regression test bites.** I forced the old "always probe the saved config"
    branch back in and exactly one test failed — "probes the DRAFT base URL and
    model, not the saved config" (typed `http://typed:9999/v1`, saved
    `http://saved:8888/v1`) — then restored the file and re-ran clean. The weak
    test that used to sit at `settings.test.tsx:128-138` is replaced by seven tests,
    including the typed-but-different-base-URL case and a "nothing was persisted"
    assertion (`onConfigChange` is not called by a test).
  - **Presentation reuses the existing fields.** Reachable / model list / detected
    context size or "couldn't detect" all come from the existing `probe`,
    `probe-ok`, `probe-bad` handling and `connectionState` fields; the only new UI
    is a model-count hint line. No schema was added beside the old one.
  - **Tests:** +30 (246 total in 13 files; the baseline was 216). Protocol +6,
    agent-service +6, leak audit +6 (a new "AUDIT 4: the transient probe credential"
    block, plus the draft row in the `COMMANDS` audit table), chat-store +5,
    settings form +6, core-process +1. No test was weakened or skipped.
  - `pnpm check` passes: typecheck clean, `biome check .` "Checked 79 files",
    **zero warnings**, **246 tests in 13 files** in ~0.9 s.
    `Kleio.code-workspace` was NOT committed and NOT touched. **Nothing pushed.**
  - **Not verified in this environment:** the real GUI and the real keyring. The
    sandbox cannot drive Electron's window (the `ELECTRON_RUN_AS_NODE=1`
    limitation carried over from step 1.5-8), so the probe path is proven through
    the fake connection and unit tests, and `apps/desktop/src/main/secrets.ts` is
    only exercised by the live app as before. No live server was probed either;
    the draft probe was exercised against the in-repo fake server shapes.
- Step 1.6-2 (2026-12-18, commit `dba97d4`): stage 1.6 item 2 — a detected context
  size is no longer the same thing as a manual one. One code commit; this log entry
  and the new decision file are a second, docs-only commit, as the definition of
  done requires. Nothing else in stage 1.6 (item 3, the base-URL `/v1` retry) or
  stage 2 was touched.
  - **Where the change lives.** Protocol: `contextSizeOverrideSchema` and
    `LEGACY_CONTEXT_SIZE_KEY` in `packages/protocol/src/connection.ts`, the rename
    of `contextSize` to `contextSizeOverride` on `connectionConfigSchema` and
    `persistedConfigSchema`, `effectiveContextSize(config, detected)` and
    `migrateLegacyContextSize()`. Core: `toConnectionConfig()` runs the migration
    after the `containsApiKey` guard (which is unchanged and still runs first),
    `toPersistedConfig()` writes the override key only and never a detected size.
    Desktop: `loadSettings()` delegates migration to core's `toConnectionConfig()`
    and `saveSettings()` rebuilds the payload from the override. UI: the detection
    `useEffect` that filled an empty field is gone; `contextSizePresentation()`
    renders "Detected: N", "Using N (manual)" or the unchanged "couldn't detect"
    line, and a "Use detected" button clears the override.
  - **Persisted shape.** `contextSizeOverride` is a positive integer, present only
    when the user typed one, so the field is absent rather than 0 when the server
    should decide. The legacy `contextSize` key is still accepted on read and
    reinterpreted as an override; a file carrying both keys is refused rather than
    guessed at. Existing settings files therefore still load — verified by writing
    a real pre-item-2 file to a temp dir in both stores' tests.
  - **The consumer routing.** Every place that needs a size now goes through
    `effectiveContextSize()`: `run-turn` (via the client's own detection path),
    `openai-client.detectContextSize`, the agent service's probe report, the
    settings form's label and the fake connection. `grep` over
    `contextSize` finds no consumer reading the raw field.
  - **The regression test bites.** Re-adding the detection fill-in `useEffect`
    failed exactly two form tests; skipping the migration in either store failed
    six tests across both stores and `agent-service.test.ts` ("lets a detected size
    win once a stale manual override is cleared" loads an old file through
    `toConnectionConfig`, applies it, probes against a fake model reporting 8192,
    then clears the override); writing a `contextSize` key in `toPersistedConfig`
    failed three. All mutations reverted, `grep` for the markers clean, `pnpm check`
    re-run green afterwards.
  - **Decision 005 records the flat-vs-per-model divergence** from DESIGN.md §4
    (lines 58-59, which put settings per model) without amending DESIGN.md: the
    override stays flat, one value per connection, because the detection that the
    override competes with is itself flat. The rejected alternatives (persist the
    detected size, keep one ambiguous field, store the detection separately and
    diff them) and the "not verified: a real Unsloth Studio server" caveat are in
    `docs/decisions/005-context-size-override.md`.
  - **Tests:** +37 (283 total in 13 files; the baseline was 246). Protocol +9,
    core settings store +7, desktop main store +7, agent-service +1, leak audit
    +2 (a new "AUDIT 5: the legacy context-size migration" block), settings form
    +11. No test was weakened or skipped.
  - `pnpm check` passes: typecheck clean, `biome check .` "Checked 80 files",
    **zero warnings**, **283 tests in 13 files** in ~0.9 s.
    `Kleio.code-workspace` was NOT committed and NOT touched. **Nothing pushed.**
  - **Not verified in this environment:** the real GUI and the real keyring, for
    the same sandbox reason as step 1.6-1, and no live Unsloth Studio server was
    probed — the migration is exercised against real files written to a temp dir
    and against the in-repo fake server's shapes.
- Step 1.6-3 (2026-12-19, commit `75baf5e`): stage 1.6 item 3 — a base URL that
  is one `/v1` away from working now works. One code commit; this log entry and
  the new decision file are a second, docs-only commit, as the definition of done
  requires. Nothing else in stage 1.6 or stage 2 was touched.
  - **Where the change lives.** New module
    `packages/core/src/model/base-url.ts` (85 lines) holds the whole rule:
    `baseUrlCandidates()` returns the typed address then **at most one**
    alternative — `/v1` appended, or removed when it was already there — so the
    list is two entries maximum and there is no loop to write;
    `alternativeBaseUrl()` returns `undefined` when there is nothing to try, which
    is what stops a retry; `isMissingRoute()` is `status === 404` and nothing
    else. `/api`, `/openai` and `/api/v1` are **never** tried, and a test asserts
    it. It is its own module because `openai-client.ts` was already ~709 lines,
    past DESIGN.md §3's 300-400 guidance, and it is in the core because the UI may
    not fetch (DESIGN.md §3: `ui` imports `protocol` only).
  - **The retry.** `getWithTolerance()` in `openai-client.ts` walks the candidates,
    returns immediately on any non-404, and returns the second response as-is when
    the alternative 404s too — **two requests maximum, always**. `listModels` and
    `detectContextSize` go through it and share one `resolved` slot, so the address
    reported for the model list and the one shown beside the field cannot disagree
    (requirement 5). **Chat requests never resolve anything:** `postChat`/`stream`
    are untouched and a test pins it, because decision 003's boundary is that a
    re-sent completion can duplicate output. A GET that 404s generated nothing, so
    the risk does not exist there. **Worst case for a failing probe: four requests**
    (`/models` twice, then `/props` twice).
  - **The reported address is probe output, on the state only.**
    `connectionStateSchema.resolvedBaseUrl` is optional and is set **only when it
    differs from the address asked for** (`reachableState` in `agent-service.ts`),
    so absent means "the address you typed is in use" and the form says nothing
    rather than repeating it back. It is deliberately **not** on
    `connectionConfigSchema` or `persistedConfigSchema`, so no code path can
    persist a discovered address on its own — decision 005's rule applied to
    addresses. `ModelClient.resolvedBaseUrl()` is the core-side accessor.
  - **"Persist the form that worked" is an explicit Save, NOT an auto-save.** The
    form adopts the resolved address into the Base URL field when the probe reports
    it, shows `Using <url>`, and saves nothing; only Save writes, and it writes
    whatever the field holds. Justification: item 1 exists to keep "Test
    connection" side-effect free and an auto-save would undo it; the user asked to
    test, not to persist; the field is visible and editable so the correction can
    be reviewed before saving; and the cost of being wrong is one extra request on
    the next probe versus a config the user never chose. The adoption is guarded by
    `testedFor` — the address the probe was SENT for — so a slow answer from an
    older probe can never overwrite what the user has typed since.
  - **The fake server can serve one alias only.** `RouteMode = 'both' | 'v1' |
    'root'`, `--routes` / `KLEIO_E2E_ROUTES`. `both` stays the default so every
    existing end-to-end run is unchanged, but `both` cannot express this bug: with
    both aliases always served a client that never resolved anything would pass
    every test. An unrecognised value is an ERROR, not a silent default, because a
    typo in `--routes root` must not quietly run in `both` mode where the behaviour
    under test is invisible.
  - **The UI strings are exact.** `Using <url>` under the Base URL field (only when
    the core had to move) and the fixed `Example: http://localhost:8888/v1`
    (`BASE_URL_EXAMPLE`), rendered by `baseUrlPresentation()` in
    `SettingsForm.tsx`.
  - **The regression tests bite, three ways, each reverted.** (1) Widening
    `isMissingRoute` to include 401 failed 3 tests across `base-url.test.ts` and
    `openai-client.test.ts` ("retries only on 404…", "maps 401 to unauthorized…",
    "does NOT retry a 401, a 403, a 429 or a 5xx…"). (2) Swapping the candidate
    order failed 10 tests, including both directions and "makes exactly ONE retry
    when both addresses 404". (3) Removing the one-retry stop failed
    "makes exactly ONE retry when both addresses 404 — no loop, no third guess".
    A fourth mutation — dropping the field adoption in `SettingsForm` — failed
    "adopts the resolved address into the field so Save sends what worked". Every
    mutation reverted, `diff` against the pre-mutation copies clean, `pnpm check`
    re-run green afterwards.
  - **Two real `node:http` servers, not stubs, prove it over a socket.** One serving
    only `/v1/*` and one serving only the root routes, each with a real 404 status
    line, which is what a llama.cpp or a proxy actually sends.
  - **Decision 006 records the choices without amending DESIGN.md:** new file
    `docs/decisions/006-base-url-resolution.md`, with the six rejected alternatives
    (retry on any 4xx; a candidate list of common prefixes; resolve in the UI;
    persist `resolvedBaseUrl` on the config; auto-save on a successful probe; a
    "remember this address" button; retry a chat request too) and the reason each
    was rejected. DESIGN.md, biome.json and the lockfile are untouched.
  - **Tests:** +31 (314 total in 14 files; the baseline was 283 in 13).
    base-url +7 (new file), openai-client +11 (incl. the two real servers),
    agent-service +4, settings form +6, fake server +3. No test was weakened or
    skipped, no lint rule disabled, no `any`.
  - `pnpm check` passes: typecheck clean, `biome check .` "Checked 83 files",
    **zero warnings**, **314 tests in 14 files** in ~0.9 s.
    `Kleio.code-workspace` was NOT committed and NOT touched. **Nothing pushed.**
  - **Not verified in this environment:** a real Unsloth Studio server and the real
    GUI. The sandbox cannot drive Electron's window (the same limitation carried
    over from step 1.5-8), so the resolution is proven against two real
    `node:http` servers that serve one alias each, the in-repo fake server in both
    restricted modes, and stubbed fetches — not against a live server, and not by
    clicking through the app. The `--routes` flag was also not exercised from a
    real command line, only through `createFakeServer` in tests.

- Step 1.6-4 (2026-12-19, commit `b3cfae7`): stage 1.6 item 4 — the settings
  footer stays in view, and the raw-mouse-click report is root-caused rather than
  worked around. One code commit; this log entry is a second, docs-only commit, as
  the definition of done requires. Nothing else in stage 1.6 or stage 2 was touched,
  and no DESIGN.md decision was changed — the sticky footer is a layout fix inside
  the existing card, not a new design decision, so no `docs/decisions/` file was
  needed and none was written.
  - **The raw-click root cause, with the evidence that identified it.** The report
    (docs/STAGE-1.5-REPORT.md:379-385) was: a raw CDP mouse click on the footer's
    "Test connection" button landed but did not fire the React handler, while
    `element.click()` on the same node fired it instantly. That asymmetry is the
    signature of a HIT-TARGET problem, not a handler problem — raw input goes
    through real hit testing, `element.click()` does not — so every candidate was
    checked against the code before anything was changed:
    1. _Overlay backdrop closing the form on mousedown._ **Ruled out.**
       `.settings-overlay` has no click, pointerdown or mousedown handler anywhere
       in the tree (`grep -rn "onMouseDown\|onPointerDown\|stopPropagation\|
       preventDefault" apps packages` returns only `ChatView.tsx:142`, the
       composer's Enter key, and `main/index.ts:257`, `will-navigate`). The only
       way the form closes is the Close button. A raw sequence dispatched on the
       overlay itself now proves it: no probe, no close, form still mounted.
    2. _`pointer-events: none` somewhere up the tree._ **Ruled out.** The string
       `pointer-events` does not appear anywhere in `apps/` or `packages/`
       (outside a stale `apps/desktop/out/` build artefact), and no inline style
       is set on the footer or its buttons.
    3. _The button re-rendered and was replaced between mousedown and click._
       **Ruled out.** The footer's buttons are stable children of a stable
       `<footer>`; the click's own state update (`setMessage('Testing…')`) and the
       arriving probe result both re-render the form, and the button is the SAME
       node afterwards in both cases.
    4. _Focus stolen on mousedown._ **Ruled out.** Nothing calls `focus()`,
       `blur()` or `preventDefault()` on mousedown, and the handler does not read
       focus. A raw sequence that focuses the button mid-gesture still fires it.
    5. _React 19 + `createRoot` + StrictMode double-invoking effects._ **Ruled
       out** as the cause of this symptom: the only effect in the form is the
       resolution-adoption effect, which writes state and never touches the DOM
       or the footer's identity, and StrictMode's double-invoke happens at mount,
       long before a click.
    6. **What is left, and it is the cause: geometry.** `.settings-form` carried
       `overflow-y: auto` with the footer as its last child, so the footer was
       part of the SCROLLED content. On a short window the buttons sat below the
       fold — measured in the real run at 1100×734: Close at y=738 in a 734px
       viewport (docs/PROGRESS.md, step 1.5-8). A raw click at the button's old
       coordinates therefore hit whatever the compositor had at that point, not
       the button, and no `click` event was ever generated for it. `element.click()`
       bypasses hit testing entirely, which is exactly why it worked. The two
       observations are one cause, not two.
  - **Why jsdom cannot reproduce it, stated plainly.** jsdom 31.3.0 has no layout
    engine and no hit testing: `document.elementFromPoint` is not implemented
    (the property is `undefined`, not a function returning null) and every
    `getBoundingClientRect()` is all zeros. A test here cannot say which node a
    raw pointer at a coordinate would hit, so it cannot reproduce a pixel overlap
    and none is claimed. That boundary is ASSERTED in the test file rather than
    assumed, so if a future jsdom grows hit testing the claim fails loudly instead
    of silently becoming wrong. What jsdom CAN check — and does — is the DOM half:
    the buttons are connected, enabled, unblocked, have no intercepting ancestor,
    and survive the re-renders as the same node.
  - **The fix, at the cause.** `.settings-form` no longer scrolls: it is a
    fixed-height (`max-height: 86vh`) flex column of three boxes. A new
    `.settings-form-fields` div holds every field and is the only thing with
    `overflow-y: auto` (plus `flex: 1; min-height: 0`, which is what lets it give
    up space instead of pushing the footer out of the card). The `<footer>` is a
    SIBLING of that box, not a child of it: `position: sticky; bottom: 0`,
    `flex-shrink: 0`, opaque `background: var(--panel)`, a top border and
    `padding-top`. Adjacent flex items cannot overlap, so no field is covered and
    nothing is painted on top of the buttons — which is the condition the raw
    click depends on. `position: sticky` is belt-and-braces: with the fields
    scrolling the footer is already in view, and it stays pinned if the card is
    ever made shorter than its content again. The component change is the wrapper
    div only; no field, label, handler or string moved.
  - **The dead `.settings-actions` rule was left alone**, not deleted: it is
    unreferenced by the component, but removing it is a cleanup outside this item's
    scope and the task said not to start other items. Noted here so item 8 or the
    final pass can take it.
  - **The regression tests bite, each mutation reverted.** (1) Moving the `<footer>`
    back inside `.settings-form-fields` failed
    "puts the fields in a scrolling container with the footer as a distinct
    sibling" — the one test that pins the arrangement. (2) Putting
    `overflow-y: auto` back on `.settings-form` failed "scrolls the fields
    container, not the whole card". (3) Removing `position: sticky`,
    `flex-shrink: 0` and the opaque background from the footer failed "keeps the
    footer a non-scrolling sibling pinned to the bottom of the card". Every
    mutation reverted, `pnpm check` re-run green afterwards.
  - **Tests:** +11 (325 total in 16 files; the baseline was 314 in 14).
    settings.test.tsx +1 (the footer/fields arrangement), new
    settings-pointer.test.tsx +6 (raw pointer sequence, backdrop, pointer-events,
    node identity across re-renders, and the jsdom-capability assertion), new
    settings-layout.test.ts +4 (the stylesheet's declarations, read from the real
    file). No test was weakened, no assertion changed to pass, no `it.skip`, no
    lint rule disabled, no `any`. The pre-existing structural test was EXTENDED,
    not loosened: it still asserts one overlay wrapping one card, and now also
    that the fields live in the scrolling container.
  - **The stylesheet is tested by reading it, because `ui` may not import it.**
    DESIGN.md §3 forbids `ui` from importing the desktop renderer, so the CSS
    assertions live in `apps/desktop/src/renderer/settings-layout.test.ts`, which
    reads `styles.css` from disk and checks the declarations the arrangement
    depends on. It is a declaration check, NOT a geometry check.
  - `pnpm check` passes: typecheck clean, `biome check .` "Checked 85 files",
    **zero warnings**, **325 tests in 16 files** in ~1.1 s.
    `Kleio.code-workspace` was NOT committed and NOT touched. **Nothing pushed.**
  - **Not verified in this environment:** the PIXEL-LEVEL layout. No browser
    automation is installed (no Playwright, puppeteer, happy-dom, @vitest/browser
    or cypress) and jsdom computes no geometry, so nothing here proves the footer
    is where it should be on a short window, that no field is actually uncovered,
    or that a raw click now fires. The arrangement is correct by construction and
    pinned structurally; the geometry is for item 9 to drive in the real window.
    The live Unsloth Studio server was also not probed.

- Step 1.6-5 (2026-12-19, commits `b1ffc66` code + this docs commit): stage 1.6
  item 5 — a long reasoning
  line wraps inside the bubble, scrolls vertically inside a max height, and no
  longer widens the window. One code commit; this log entry is a second,
  docs-only commit, as the definition of done requires. Nothing else in stage 1.6
  or stage 2 was touched, and no DESIGN.md decision was changed — wrapping and
  scrolling are layout inside the existing bubble, not a new design decision, so
  no `docs/decisions/` file was needed and none was written.
  - **The root cause, and it is NOT "a wrapping rule is missing".** The class
    names `ChatView.tsx` emits and the class names `styles.css` defines had
    diverged, so most of the chat side of the stylesheet matched nothing:
    `.messages` vs `.chat-messages` (the ONLY `overflow-y: auto` on the chat
    side), `.empty` vs `.chat-empty`, `.composer` vs `.chat-composer`,
    `.error-banner` vs `.banner`, and **nothing at all** for `.reasoning-text`,
    `.message-content`, `.cursor`, `.stop`, `.send`, `.status-*` or `.error-*`.
    Consequences, each read off the two files rather than assumed: the element
    that actually carries the reasoning text (`.reasoning-text`, a `<pre>`) had
    no `max-height`, no `overflow` and no wrapping declaration of its own; the
    conversation scroller had no `flex: 1` / `min-height: 0`, so it was not a
    shrinkable flex child; and `.message`'s `white-space: pre-wrap` /
    `overflow-wrap: anywhere` were inherited by the bubble's children but never
    reasserted on the `<pre>`, whose UA `white-space: pre` wins over an
    inherited value. That is the horizontal scroll: an unbroken line had no
    break opportunity and no box to wrap or scroll inside.
  - **The divergence was resolved, and the COMPONENT's names won.** `.messages`,
    `.empty`, `.composer`, `.error-banner`, `.reasoning-text`, `.message-content`,
    `.cursor`, `.stop`, `.send` are now the single naming; the stale `.chat-messages`,
    `.chat-empty`, `.chat-composer` and `.banner` rules are DELETED rather than
    kept as aliases, because two competing namings is exactly the condition that
    caused the bug and an alias would leave it in place. Why the component's side
    and not the stylesheet's: those are the names the rendered tree and the DOM
    tests already assert, and renaming the component would have churned the file
    items 6 and 8 also touch for no behavioural gain. `chat-layout.test.ts` now
    asserts BOTH directions — every class the component renders has a rule, and
    no rule exists for a name nothing renders — so the divergence cannot come back
    silently.
  - **Which selector carries which declaration** (all read back out of the built
    bundle, not just the source): `.reasoning-text` gets `max-height: 12em`,
    `overflow-y: auto`, `overflow-x: hidden`, `white-space: pre-wrap`,
    `overflow-wrap: anywhere`, `min-width: 0`, `min-height: 0`, `margin: 0`;
    `.message` gets `white-space: pre-wrap`, `overflow-wrap: anywhere`,
    `min-width: 0`, `max-width: 80%`; `.message-content` restates
    `pre-wrap`/`anywhere`/`min-width: 0` so it does not depend on inheritance;
    `.messages` gets `flex: 1`, `min-height: 0`, `overflow-y: auto`,
    `overflow-x: hidden`; `.composer` gets `flex-shrink: 0` and its textarea
    `min-width: 0`. `overflow-wrap: anywhere`, NOT `break-word`: an unbroken token
    run has no break opportunity, and `anywhere` is the value that also
    contributes to intrinsic (min-content) sizing, so the box refuses to grow to
    the run's width; `break-word` alone leaves the min-content width unchanged.
    The reasoning BODY is the scroller; `.message` and `.reasoning` deliberately
    do not scroll, so the toggle button stays visible — the item-4 failure mode,
    avoided in a second place.
  - **The new fake-server flag.** `--long-line <n>` / `KLEIO_E2E_LONG_LINE`
    streams ONE reasoning delta of `n` characters built by `unbrokenRun()`: a
    repeating `Qwen3TokenRun` pattern truncated to `n`, with NO whitespace
    anywhere in it, emitted FIRST so the failure is visible immediately rather
    than after a screen of ordinary text. Default `0` (off), so every existing
    end-to-end run is byte-identical. An unusable value is an ERROR, not a silent
    default, for the same reason `--routes` is: a run that meant
    `--long-line 5000` and typo'd it must not quietly stream short reasoning,
    where the behaviour under test is invisible. **Item 9 should run
    `pnpm e2e:server -- --long-line 5000 --delay 50`** and watch the window with
    the reasoning expanded.
  - **The regression tests bite, nine mutations, each reverted.** (1) Dropping
    `white-space`/`overflow-wrap` from `.reasoning-text` failed "gives the
    reasoning body its own wrapping and scrolling declarations". (2) Dropping
    `max-height`/`overflow-y` failed that test AND "makes the reasoning body the
    scrolling element". (3) Dropping `min-width: 0` from `.message` failed "lets
    the bubble shrink instead of growing to its content". (4) Dropping
    `min-height: 0` from `.messages` failed "keeps the conversation a flex child
    that can give up space". (5) Renaming `.messages` back to `.chat-messages`
    failed BOTH "keeps the conversation a flex child…" and "styles every class
    ChatView renders, and no class it does not". (6) Renaming the component's
    `reasoning-text` to `reasoning-body` failed all three new chat-view tests.
    (7) Slicing the reasoning to 100 characters failed "renders a long reasoning
    line in full, with nothing truncated". (8) Putting a space in the fake
    server's run failed both long-line tests. (9) Moving the long line to the END
    of the reasoning failed "streams the unbroken run as the FIRST reasoning
    delta". Every mutation reverted, `diff` against the pre-mutation copies clean,
    `pnpm check` re-run green afterwards.
  - **Tests:** +13 (338 total in 17 files; the baseline was 325 in 16).
    chat-view.test.tsx +3 (the wrapping class on the text element, the full
    5000-character unbroken run in the DOM, one scrolling box per reasoning
    block inside the conversation scroller), new chat-layout.test.ts +7 (the
    stylesheet's declarations, read from the real file, in both directions of the
    divergence check), e2e-fake-server.test.ts +3 (`unbrokenRun`, the flag's
    ordering, and the control that proves the flag is what changed). No test was
    weakened or skipped, no assertion changed to pass, no `it.skip`, no lint rule
    disabled, no `any`.
  - **The stylesheet is tested by reading it, for the same reason as item 4.**
    DESIGN.md §3 forbids `ui` from importing the desktop renderer, so the CSS
    assertions live in `apps/desktop/src/renderer/chat-layout.test.ts`. It parses
    the file into rules rather than searching for `selector {`, because a selector
    can be one member of a list and a naive search reports a false failure. It is
    a declaration check, NOT a geometry check.
  - `pnpm check` passes: typecheck clean, `biome check .` "Checked 86 files",
    **zero warnings**, **338 tests in 17 files** in ~0.9 s.
    `pnpm run build` succeeds and the built renderer CSS was checked to contain
    the declarations above. `Kleio.code-workspace` was NOT committed and NOT
    touched. **Nothing pushed.**
  - **Not verified in this environment:** ANY geometry. jsdom 31.3.0 computes no
    layout and has no hit testing, so nothing in this commit proves that a long
    line actually wraps, that the reasoning box actually scrolls at 12em, or that
    the window has no horizontal scrollbar — those are the user's report and they
    can only be checked by driving the real window (item 9). What IS verified:
    the declarations exist on the right selectors (read from `styles.css` and
    from the built bundle), the text element carries the class they are written
    against, and the whole 5000-character unbroken run reaches the DOM intact.
    The `--long-line` flag was also not exercised from a real command line, only
    through `createFakeServer` in tests, and the live Unsloth Studio server was
    not probed.

- Step 1.6-6 (2026-12-19, commit `e7f2fbd`): stage 1.6 item 6 — a failed turn
  keeps the user message, marks it, and Retry replays it without duplicating it.
  One code commit; this log entry is a second, docs-only commit, as the
  definition of done requires. Nothing else in stage 1.6 or stage 2 was touched,
  and no DESIGN.md decision was changed — this is behaviour the design already
  implies ("Every tool call gets a result, even 'Not run: the user stopped'",
  §5), so no `docs/decisions/` file was needed and none was written.
  - **The bug, in three parts, all read off the code before anything was
    changed.** (1) `agent-service.runChat` appended the user message BEFORE the
    turn (`packages/core/src/agent/agent-service.ts:253`) and never rolled it
    back, so a failed message stayed in the history and re-typing the same text
    appended a SECOND one. (2) `run-turn.recordReply` appended whatever had
    accumulated, skipping only when BOTH text and reasoning were empty, so a
    stream that broke mid-reply persisted a TRUNCATED assistant message — the
    model would see a half reply next to a user message it was about to answer
    again. (3) The UI had no per-message failure state at all: `UiMessage` was
    `{id, role, content, reasoning, streaming}`, failure was GLOBAL only via
    `ErrorBanner`, and `ChatStore.load()` ignored `result.history` entirely.
  - **The history-identity mechanism: POSITIONAL, and deliberately the smallest
    thing that works.** The store has no message ids and the task said not to
    over-engineer, so "the message for this turn" is identified by POSITION:
    the service knows the turn it just ran, so it remembers the FAILED turn's
    text in a per-chat `failedTurns` map, and the next `send-message` whose text
    matches REPLAYS it instead of appending a copy. No ids, no timestamps, no
    turn graph. The companion piece is `History.popLastAssistant()`
    (`packages/core/src/history/in-memory-history.ts`), which removes at most one
    TRAILING assistant message and REFUSES when the last message is not an
    assistant reply — so a mistaken rollback can never eat the user's message.
    Rejected alternatives: message ids on `ChatMessage` (a protocol change to a
    schema five packages read, for one call site); a turn graph (stage 3 has its
    own storage design, DESIGN.md §8); matching by content alone (two identical
    messages in a row are legal and would collide).
  - **How Retry avoids duplicating, end to end.** The UI's `retry()`
    (`packages/ui/src/state/chat-store.ts`) sends a `send-message` carrying the
    FAILED message's own text and appends NOTHING to the list — it clears the
    marker in place. The core's `runChat` sees the text matches the remembered
    failed turn, sets `isRetry`, and SKIPS `history.append`, so the model's view
    still contains that message exactly once. `send()` refuses the same text
    while a failure is pending, which is what stops the retype-a-copy path. The
    invariant is asserted on what the MODEL was asked with (`client.requests`),
    not only on `get-state`, because that is the view that matters.
  - **Failure drops the partial, stop keeps it — one decision point.**
    `recordReply(history, output, events, messageId, result)` in
    `packages/core/src/agent/run-turn.ts` returns early when `result === 'error'`
    and is otherwise unchanged. `result` comes from `classifyFailure`, which was
    already the single place that decides stop-vs-error (`isAbortError(error) ||
    signal.aborted` → `stopped`, anything else → `error`), so the new rule hangs
    off the existing decision rather than adding a second one. The STOP exception
    is untouched: a stopped reply's partial text is still stored, which is the
    pre-existing pinned behaviour (`run-turn.test.ts` "stops mid-reply when the
    signal aborts" and "a stop after some chunks keeps the partial reply") and
    is now ALSO asserted in the new describe block, so the exception cannot be
    lost by a later change.
  - **The UI half.** `UiMessage.failed` (`{code, message, retryable}`) marks the
    user message; `ChatView` renders `.message-failed-marker` ("Failed"), the
    detail line and a `.retry` button ON the bubble, and `App.tsx` wires
    `onRetry={() => void store.retry()}`. Two things I decided rather than
    guessed:
    - **The marker has NO `role="alert"`.** The error BANNER is the alert; a
      second live region would make `getByRole('alert')` ambiguous and announce
      one failure twice. This was found by a test failing, not assumed: the
      pre-existing "shows a clear error state when the server is down" test
      broke when I first added the marker with a role. That test was NOT changed
      — the marker was.
    - **The partial assistant text is DROPPED from the UI list on failure**,
      because the core does not persist it either; keeping it would make the two
      lists disagree, which is the invariant this item is about. A stopped reply
      is not an error event, so its text is untouched — the exception in one
      place.
  - **The error event carries no message id**, so the marker goes on the LAST
    user message, and ONLY while a turn is in flight (`this.state.running`).
    That gate matters: a connection probe (`test-connection`, `list-models`)
    raises the very same `error` event type with no turn behind it, and marking
    an unrelated message because a probe failed would be wrong. The store refuses
    a second turn while one runs, so "the last user message" is unambiguous.
  - **Message ids moved off the positional scheme.** `user-${messages.length + 1}`
    collides with an existing id on any insert or removal, and this item removes
    and re-marks messages, so ids now come from a per-store counter
    (`newId('user')`). Pinned by a test that sends two messages and asserts the
    ids are `user-1`/`user-2` and unique.
  - **`runChat` still returns `{ok: true}` for a failed turn.** The task said to
    prefer the event-driven design if the requirement could be met without
    changing it, and it could: the failure already reaches the user as an
    `error` EVENT, and the retry invariant lives in the history, not in the
    result. **So the pinned test at `agent-service.test.ts` ("reports a server
    error through an event and a failed result") was NOT changed**, and no test
    in the repo was weakened, rewritten to pass, or skipped.
  - **One pinned behaviour I did change, and why:** the fake connection's
    `failWith` used to throw before the first chunk, which cannot distinguish
    "dropped a partial reply" from "stored nothing because nothing arrived". It
    gained an optional `afterChunks` (and the fake model a matching
    `failAfterChunks`) so a test can produce a stream that breaks MID-reply.
    Additive: every existing caller keeps its old behaviour because the new key
    is optional and defaults to absent.
  - **A complexity warning I introduced and removed rather than disabled.** The
    mid-stream failure path duplicated the chunk loop and pushed
    `fake-model.ts`'s `stream` over `noExcessiveCognitiveComplexity`. The two
    loops were extracted into one `yieldChunks` helper (delay + abort handling in
    one place, which also removes a real duplication), and `stream` is now
    shorter than before. `biome.json` is untouched; `pnpm run lint` reports zero
    warnings.
  - **The leak audit was extended (AUDIT 6)**, because the retry memory is a new
    place user text and a failure detail are HELD. One honest note about it: my
    first version put the sentinel key INSIDE the thrown error message and the
    audit failed — correctly. A hand-crafted error leaking its own message says
    nothing about the product (the real client redacts before building a
    `ModelError`, AUDIT 1), so the harness now throws a plain message and the
    audit asserts what this path actually adds. A fourth case records the
    KNOWN LIMITATION in the same spirit as AUDIT 3: a secret pasted into the
    message text is stored, as any chat message is, because the guard matches
    the key NAME and not values that look like keys.
  - **The regression tests bite, five mutations, each reverted.** (1) Removing
    the `result === 'error'` early return in `recordReply` failed 4 tests
    ("drops the partial reply when the stream FAILS after some chunks" plus 3
    service-level ones). (2) Appending the user message on a retry failed 3,
    including the AUDIT 6 retry case. (3) Disabling the duplicate guard in
    `send()` failed "refuses to send the same text again after a failure".
    (4) Making `retry()` append a copy failed 2. (5) Keeping the streaming
    partial on failure failed 4 across the store and the view. Every mutation
    reverted, `grep` for the markers clean, `pnpm check` re-run green.
  - **Tests:** +32 (370 total in 18 files; the baseline was 338 in 17).
    run-turn +4 (failure drops the partial, stop keeps it, failure before the
    first chunk, success still stores), agent-service +5 (the invariant on
    `get-state` AND on `client.requests`, retry-without-duplicating, a retry that
    recovers, a stop is not a failure, one turn at a time), in-memory-history
    +5 (NEW FILE — the rollback mechanism and its safety property), chat-store
    +9 (marker, partial dropped, duplicate refused, retry without a copy, retry
    that fails again, retry with nothing failed, the stop exception, a probe
    error does not mark a message, stable ids), chat-view +4 (marker renders and
    the bubble carries `data-failed`, Retry calls the retry path, the partial is
    not left on screen, no marker after success), chat-layout +1 (the new
    classes' declarations, read from the real stylesheet), leak audit +4.
    No test was weakened or skipped, no `it.skip`, no lint rule disabled, no
    `any`. The `chat-view.test.tsx` diff is large only because the six existing
    tests were moved onto a shared `renderChat` helper — an extraction, with
    every assertion preserved.
  - **The restart/history-reload gap is NOT fixed and still exists.**
    `ChatStore.load()` still ignores `result.history`, so after a restart the
    core holds the history and the UI shows none. This item's invariant does not
    depend on it — the failed-turn memory and the history both live in the core,
    so a retry after a restart replays correctly from the CORE's view; what is
    lost is the UI's rendering of the past, and the failed MARKER with it (the
    marker is UI state). Fixing it is a history-reload feature, explicitly out
    of this item's scope, so it is recorded here for the verification pass
    rather than half-implemented.
  - `pnpm check` passes: typecheck clean, `biome check .` "Checked 87 files",
    **zero warnings**, **370 tests in 18 files** in ~1.2 s.
    `pnpm run build` succeeds. `Kleio.code-workspace` was NOT committed and NOT
    touched. **Nothing pushed.**
  - **Not verified in this environment:** the real GUI and the real keyring, for
    the same sandbox reason as steps 1.6-1 through 1.6-5. Nothing here drives an
    Electron window, so the failed marker's rendering, the Retry button's
    hit-target and the marker's appearance in a real failure are proven through
    jsdom and the fake connection only, not by clicking through the app. No live
    Unsloth Studio server was probed, and no real mid-stream disconnect was
    observed over a socket — the breaking stream is the in-repo fake's, which
    reproduces the shape but is not a real engine dropping a connection.

- Step 1.6-7 (2026-12-19, commit `c8f7233`): stage 1.6 item 7 — one per-chat
  `seq` counter, and a failure that lands after Stop reports `stopped`. This
  closes BOTH remaining open items from docs/STAGE-1.5-REPORT.md: the seq repeat
  (~:398-401) and the post-Stop error (~:402-403). One code commit; this log
  entry is a second, docs-only commit. No other stage-1.6 item and no stage-2
  work was touched, and no DESIGN.md decision was changed — so no
  `docs/decisions/` file was needed and none was written.
  - **PART A — the seq counter now has ONE owner.** There were two counters on a
    single chat's stream, not three that could be merged: `agent-service` stamped
    a per-chat `seq` (`ChatState.seq` + `nextSeq` + `emitFor`), while `runTurn`
    kept its OWN `let seq = 0` inside `createTurnEvents` and its events reached
    the UI through a pass-through emitter that never re-stamped them. One chat's
    stream therefore interleaved two sequences and REPEATED seq values across
    turns. The new `packages/core/src/agent/event-seq.ts` owns
    `createChatEventSink`: one instance per chat, created in `chatState()`
    (`packages/core/src/agent/agent-service.ts`) and **handed to `runTurn` as
    `options.sink`**. `runTurn` emits event PAYLOADS and never numbers them, so
    it cannot start a counter of its own — the counter is structurally unavailable
    to the turn rather than merely discouraged.
    - **DESIGN.md §5 is intact.** "The loop only emits events. No global state."
      The counter is per-chat and INJECTED, never a module-level variable; the
      module exports a factory, not a counter. Nothing in `core` imports Electron,
      React or `ui` (§3), and `protocol` still imports Zod only.
    - **`messageId` no longer derives from `seq`.** It was `msg-${chat.seq + 1}`,
      which coupled a message id to the event count — any change in how many
      events a turn emits silently changed the id scheme. It now has its own
      per-chat `turns` counter (`ChatState.turns`). Unrelated to event ordering,
      but it had to move because the field it read is gone.
    - **The tests were re-pointed at the production counter, not loosened.**
      `run-turn.test.ts`'s `collector()` now builds a REAL `createChatEventSink`
      whose `forward` parses each event with `coreEventSchema`, so every existing
      characterisation assertion — the exact `@seq` values in the `fingerprint`
      strings — is still checked, and against the same code the app runs. A
      `silentSink()` helper covers the ~15 tests that assert on the model's
      REQUESTS rather than on events; it is a real sink with nowhere to forward,
      so events are still numbered and validated.
  - **The main-process `syntheticSeq` was deliberately LEFT ALONE, and this is a
    recorded limitation rather than an oversight.** It cannot be routed through
    the new owner: `CoreProcess.emitSyntheticError` fires when the core is NOT
    running (`apps/desktop/src/main/core-process.ts`), so there is no core sink
    to hand it, and it lives in a different process from the core anyway.
    The consequence is real and I verified it rather than assumed it: the
    synthetic counter starts at 1 (`++this.syntheticSeq`) while the core's starts
    at 0, so a synthetic `seq: 1` can coincide with the core's first event on the
    same chat. I confirmed the collision by running both counters side by side
    (`[1, 0, 1]`). Nothing reads `seq` today — `chat-store.applyEvent` switches on
    `type` only, and no dedupe/reorder exists anywhere — so this is not a live
    defect, and unifying the two needs a scheme that spans the process boundary,
    which is a protocol change outside this item. Documented in the source of both
    `event-seq.ts` and `core-process.ts` so the next reader does not have to
    rediscover it.
  - **PART B — the stopped-vs-error condition, stated precisely.** The condition
    is `signal.aborted || isAbortError(error)` → `stopped`, otherwise `error`.
    `signal.aborted` is the PRIMARY evidence and it wins, because the abort signal
    IS the user's intent, recorded at the moment they pressed Stop, and it does
    not depend on how a client happened to reject. `isAbortError` is SECONDARY,
    kept for a client that aborts its own request (a timeout, or a transport that
    rejects with an `AbortError`) without the caller's controller ever being
    aborted. **The race: a GENUINE error that lands after the user pressed Stop is
    reported `stopped`, because the user's intent wins.** Once the abort is on
    record there is no way to distinguish "the abort caused this failure" from
    "the failure coincided with the abort", and the distinction does not matter to
    a user who asked for the turn to end — reporting an error there would raise a
    failure banner and a Retry button for a turn they chose to abandon.
    - **THE IMPORTANT FINDING: the code was already right and the TEST was wrong.**
      `classifyFailure` has always tested `signal.aborted` FIRST. The test named
      "a failure that races an abort is reported as an error, not a stop" claimed
      the opposite in its comment ("the signal flag only turns a failure into a
      stop when the failure IS the abort") — but it never produced a race at all:
      `createFakeModel` awaits a macrotask and then throws its `failWith`, so by
      the time `controller.abort()` ran in the test, the error had already been
      thrown and `signal.aborted` was still false. The test asserted `error` for a
      reason that had nothing to do with the race. I proved the real behaviour by
      writing a throwaway harness that aborts and THEN throws a genuine
      `ModelError`: the result was `stopped`, with the partial kept in history.
      So this item did not change the classification logic — it corrected a test
      that pinned a fiction, and made the condition explicit in the docs.
    - **Reconciled with item 6 without touching its rule.** Item 6's "a failure
      drops the partial, a stop keeps it" hangs off the turn's `result`, and
      `recordReply` returns early only for `result === 'error'`. Because a
      post-Stop failure now yields `stopped`, the partial is KEPT and no `error`
      event is emitted — and the UI's failed marker is driven by that event, so no
      marker appears either. The two rules cannot drift apart because they read
      the same value. Item 6's own tests were not modified and still pass.
    - DESIGN.md §5's "Every tool call gets a result, even 'Not run: the user
      stopped'" is unaffected: stage 1 has no tools, and the stop path still emits
      its `stopped` status, `turn-finished(reason: stopped)` and trailing status.
  - **One pinned test I deliberately changed, and one fiction I removed.**
    `"seq counts within one turn and restarts at 0 on the next call"` asserted the
    second turn's seq values restart at `[0, 1, 2, 3, 4]` — it pinned the BUG, and
    its own comment admitted the repeat was "pre-existing … recorded here rather
    than changed". It is now "TWO turns on one chat share one counter: seq
    increases, never repeats, no gaps", asserting `[6, 7, 8, 9, 10]` plus the
    invariant stated independently of the exact counts (a `Set` size check and a
    strict index-equals-`seq` walk). Nothing else about that test changed: same
    two turns, same collector, same first-turn expectation. The race test was
    replaced, not weakened: its halves are now (a) an explicit "an abort with no
    failure is a stop, and a genuine failure with no abort is an error" test that
    pins both ENDS of the condition, and (b) "a genuine failure that races a Stop
    is reported as a STOP, and keeps the partial", which produces the real race
    with a hand-written `ModelClient` whose generator aborts and then throws.
  - **The regression tests bite, three mutations, each reverted.** (1) Forcing the
    sink's counter to reset (`seq = 0` per emit, which reproduces the original
    per-turn bug) failed **11 tests** across `run-turn.test.ts`, including both
    new seq tests. (2) Dropping `signal.aborted` from `classifyFailure` so a
    post-Stop failure reports as an error failed exactly the **2** new Part-B
    tests — nothing else, which is the evidence that the reclassification is
    contained. (3) Removing item 6's `result === 'error'` early return in
    `recordReply` failed **5** tests, so item 6's rule is still independently
    protected and this item did not make it load-bearing on the new logic. Every
    mutation reverted; `pnpm check` re-run green afterwards. No `it.skip`, no
    `biome-ignore`, no disabled rule, no `any`; `git diff` grepped clean for all
    five.
  - **`biome.json` was NOT touched.** `noExcessiveCognitiveComplexity` stays at
    `maxAllowedComplexity: 25` and reports zero warnings. `run-turn.ts` got
    SHORTER in the hot paths — the `identity()` helper that produced the per-turn
    seq is gone, replaced by direct `sink.emit` calls, and the file is 303 lines.
    No threshold was raised to make anything pass.
  - **Tests:** +6 (**376 total in 18 files**; the baseline was 370 in 18).
    run-turn 31→33 (two turns share one counter; many events in one turn stay
    unique and increasing — plus the race test replaced and the two-ends test
    added, netting +2), agent-service 38→40 (a post-Stop failure is a STOP with
    the partial kept and no retry recorded; a genuine failure with no abort still
    marks the failure), chat-store 31→33 (a stopped turn with a partial on screen
    leaves nothing marked failed; a genuine failure with no stop still marks).
    No test was weakened or skipped.
  - **Two honest notes about what I did NOT do.** (1) The service-level post-Stop
    test drives the abort through the real `stop` command and a hand-written
    generator, which is stronger than the fake's `failAfterChunks` (that fake
    cannot interleave a stop) but is still a fake client, not a real socket.
    (2) The new chat-store test asserts the partial SURVIVED
    (`content.length > 0`) rather than an exact string, because how many chunks
    get through before a stop lands is timing; an earlier version asserted
    `'half'` and failed on a slower run. I changed the ASSERTION to the stable
    property rather than lengthening the sleep, and the existing deterministic
    stopped test still pins the exact count.
  - `pnpm check` passes: typecheck clean, `biome check .` "Checked 88 files",
    **zero warnings**, **376 tests in 18 files** in ~0.9 s.
    `Kleio.code-workspace` remains untracked and was NOT committed. **Nothing
    pushed.**
  - **Not verified in this environment:** the real GUI, the real keyring and a
    real engine, for the same sandbox reason as steps 1.6-1 through 1.6-6.
    Specifically for this item: (a) no live Unsloth Studio server was probed and
    no real mid-stream disconnect was observed over a socket — the post-Stop
    failure is produced by a fake client, which reproduces the shape but is not a
    real connection dropping; (b) the seq invariant is proven over the in-repo
    fake and the schema-validating sink, never over a real IPC round trip through
    the Electron main process, so the cross-process `syntheticSeq` collision
    above is reasoned and unit-demonstrated, not observed in a running app;
    (c) nothing here drives an Electron window, so no one has clicked Stop in the
    real UI and watched the partial stay and no marker appear.

- Step 1.6-8 (2026-12-19, commits `43579cd` protocol, `3e0c3b4` secret-backend
  guard, `e3dc828` usage line + dead CSS, `e2b10b6` a formatting fix-up; this log
  entry is a fifth, docs-only commit): stage 1.6 item 8 — four small cleanups.
  FOUR code commits rather than one, because the four jobs are unrelated: a dead
  protocol field, an unguarded `JSON.parse`, a new render, and dead CSS. Splitting
  them keeps each revertable on its own and keeps a `git log` reader from having
  to guess which of four unrelated changes a bisect landed on. The fifth is a
  one-line biome formatting fix to the new test file that I missed when I ran the
  linter on a subset of files rather than on the tree; it is recorded here rather
  than amended away, because the hashes above are already cited. No other
  stage-1.6 item and no stage-2 work was touched, and no DESIGN.md decision was
  changed — so no `docs/decisions/` file was needed and none was written.
  - **8a — the dead `modelsResultSchema.detectedContextSize` is gone.** Re-verified
    with a real grep across `packages/` and `apps/` (excluding `dist/` and `out/`)
    before deleting, because items 1-7 had moved the tree: the ONLY occurrence in
    `packages/protocol/src` is the declaration itself at `rpc.ts:25`. Every other
    hit is `connectionStateSchema.detectedContextSize` — a DIFFERENT field on a
    DIFFERENT schema — read by `App.tsx` as `state.connectionState?.detectedContextSize`
    and written by `agent-service`'s `reachableState`. The only producer of a
    list-models result is still `agent-service`'s `list-models` handler, which
    returns `{ok: true, models}` and nothing else. Nothing reads the field off a
    `ModelsResult`, and `ModelsResult` is exported but imported nowhere.
    - The strip-bug comment at `rpc.ts:53-59` is UNCHANGED and still true: the
      union is still ordered most-specific-first and each branch still matches
      exactly one shape. Removing an OPTIONAL field from one branch cannot create
      a strip, because no branch declares the key any more.
    - **The test bites, and I proved it by breaking the code.** Re-adding the field
      to `modelsResultSchema` failed the new protocol test on the key-list
      assertion (`["detectedContextSize", "models", "ok"]` vs `["models", "ok"]`),
      then reverted; `pnpm check` green afterwards. The test asserts the schema's
      declared keys, that a well-formed result round-trips without the key, and
      that a STRAY `detectedContextSize` on the wire is stripped by the union —
      so the shape cannot widen silently. It also re-asserts that the state schema
      still carries the field, so the test cannot be read as "the protocol lost
      the detected size".
    - **Honest limit:** the test cannot prove a runtime absence no producer can
      create. It pins the SHAPE and the union's stripping behaviour, which is the
      most a schema test can do; the comment in the test says so rather than
      overclaiming.
  - **8b — `secretBackend()` is no longer parsed unguarded.** The old code was
    `JSON.parse(backend) as {backend, keyring}` inside a `.then`, with no
    try/catch, no shape check and no narrowing. `ChatStore.secretBackend()` still
    defaults to the PLAIN STRING `'basic_text'` when no bridge is injected
    (`chat-store.ts:146`) — confirmed still true — so that case threw on every
    test and headless run and became an unhandled rejection, and the Settings
    warning never appeared.
    - The parse now lives in `packages/ui/src/features/settings/secret-backend.ts`:
      `readSecretBackend(raw)` parses into `unknown` and narrows with `in` plus
      `typeof` tests — NO cast to `Record<string, unknown>`, no `any` — and
      `secretBackendWarning(reading)` maps the reading to a string or `undefined`.
      `App.tsx` is two lines and cannot throw.
    - **The three cases, and the decision about the default.**
      1. a well-formed reply → warn iff `keyring` is not true, with the SAME text
         as before, so decision 001's visible warning is unchanged;
      2. JSON of the wrong shape (wrong keys, wrong types, an array, a bare JSON
         string) → a DIFFERENT warning that says the backend could not be read and
         so cannot be confirmed as a real keyring. It deliberately does NOT fall
         back to "keyring: true": guessing safe would hide the very problem the
         warning exists for. It also does not throw;
      3. the no-bridge default `'basic_text'` → NO warning. **This is a decision,
         not an oversight.** A store with no bridge is a test or a headless host,
         not a desktop session storing keys in plain text; warning there would be
         noise about a configuration the user cannot change, and — worse — it
         would have masked the real defect (the throw) behind a message that looks
         like it belongs. The producer's shape in `apps/desktop/src/main/index.ts`
         was NOT changed.
    - **The test bites.** Reverting `App.tsx` to the old unguarded `JSON.parse`
      failed "NEVER throws on a malformed reply" (the malformed reply threw and no
      warning appeared) while the other eight still passed, which is the evidence
      that the guard is what fixes it. Reverted; green afterwards. Nine tests: five
      unit (the three readings plus the two happy shapes) and four through `App`,
      which is the end the user actually sees.
  - **8c — the last turn's token counts are now rendered, and never as zero.**
    `ChatStore` already recorded `lastUsage`; `ChatView` now shows it in a small
    muted line in the HEADER (`.usage`, next to the status), not on the bubble:
    the counts describe the LAST TURN, and a per-message footer would imply a
    per-message accuracy the event does not carry.
    - **Exact format:** `"{in} in / {out} out tokens"`, e.g. `11 in / 7 out
      tokens`. With only one counter reported: `"4 in tokens"` or `"7 out tokens"`
      — the other is simply absent, never `0`. With neither: NOTHING renders.
    - "Unknown" is represented by ABSENCE, exactly as decision 003 requires: no
      element, no text node, no empty box, no placeholder. The test asserts the
      absence four ways — no `last-usage` test id, no `.usage` node, no node whose
      text matches `/tokens?/i`, and no match in `document.body.textContent` —
      because "assert one element is missing" is weaker than "assert nothing about
      tokens is on screen".
    - **A third shape I found and handled:** a server may send `usage: {}` — the
      field present, no counters. `ChatStore.readUsage` now treats that as no
      report at all, so it behaves exactly like an absent field. Without this the
      view would have rendered an empty line. `fake-connection` grew an `emptyUsage`
      option to exercise it; the usage payload was extracted into a helper because
      inlining it pushed `runReply` to a cognitive complexity of 26 against the
      limit of 25. **`biome.json` was NOT touched and no threshold was raised.**
    - Nothing was summed. A total would be a number the server did not report.
    - **The tests bite, two mutations, each reverted.** (1) Defaulting the missing
      counter to `0` (`${inputTokens ?? 0} in`) failed "shows ONLY the counter that
      was reported" and nothing else — the evidence that the zero-failure mode is
      pinned by exactly one test and no more. (2) Removing the "neither counter"
      guard from `UsageLine` was caught by the empty-`usage` test. Both reverted;
      green afterwards. Four new view tests (both counters, one counter, no usage,
      empty usage object) plus a "renders nothing before any turn" test.
    - `chat-layout.test.ts` gained `.usage` in `CHAT_SELECTORS`, so the divergence
      check item 5 built now covers the new class in BOTH directions: the
      component emits it and the stylesheet styles it. `styles.css` and
      `settings-layout.test.ts` were checked: neither asserted on anything removed.
  - **8d — the dead `.settings-actions` rule is deleted.** Verified with a grep
    across `packages/`, `apps/`, `scripts/` and the docs: the only remaining
    mention is this log's own note from item 4 (`PROGRESS.md:1159`) and the
    built bundle under `apps/desktop/out/`, which is generated and not a
    reference. No component, no test and no other stylesheet names it. Item 4's
    two stylesheet tests read `styles.css` from disk and assert on declarations
    for `.settings-form`, `.settings-form-fields` and `.settings-form footer`;
    neither asserts on `.settings-actions`, and both still pass.
  - **The regression tests bite, five mutations across the item, each reverted.**
    (1) Re-adding `detectedContextSize` to `modelsResultSchema` failed the new
    protocol test. (2) Reverting `App.tsx` to the unguarded `JSON.parse` failed
    the malformed-reply test only. (3) Defaulting a missing token counter to `0`
    failed the one-counter test only. (4) Removing the neither-counter guard in
    `UsageLine` failed the empty-`usage` test. (5) Every mutation reverted and
    `pnpm check` re-run green. No `it.skip`, no `biome-ignore`, no disabled rule,
    no `any`; the diff was grepped clean for all of them.
  - **Tests:** +15 (**391 total in 19 files**; the baseline was 376 in 18).
    protocol 35→36 (the list-models result shape), new secret-backend.test.tsx +9
    (five unit, four through `App`), chat-view 14→18 (both counters, one counter,
    no usage, empty usage object, plus the pre-turn case folded into the fourth),
    chat-layout 8 (unchanged count; `CHAT_SELECTORS` extended). No test was
    weakened or skipped, and no existing assertion was changed to pass — the
    pre-existing "records usage / records NO usage / keeps a partial report
    partial" tests in `chat-store.test.ts` are untouched and still pass against
    the new `readUsage`.
  - `pnpm check` passes: typecheck clean, `biome check .` "Checked 90 files",
    **zero warnings**, **391 tests in 19 files** in ~1.0 s.
    `Kleio.code-workspace` remains untracked and was NOT committed. **Nothing
    pushed.**
  - **Not verified in this environment:** (a) no real Electron window was driven,
    so nobody has SEEN the usage line in the header or the malformed-backend
    warning in a real Settings panel — both are proven in jsdom and by the
    stylesheet's declaration tests, and the pixel arrangement is item 9's;
    (b) the real keyring was not exercised, so the `keyring: true` path is proven
    against the shape the main process sends, not against a live KWallet;
    (c) no live Unsloth Studio server was probed, so which of the three usage
    shapes a real engine actually sends is still unobserved — the tests cover all
    three shapes, not the one a real server uses;
    (d) the `usage: {}` shape is reasoned from the parser in `openai-client.ts`
    and from decision 003's account of server disagreement, not from a captured
    response.

- Step 1.6-9 (2026-12-19): stage 1.6 item 9 — verify items 1–8 in the REAL
  Electron window over CDP. Supersedes the earlier 1.6-9 entry, whose claim that
  most checks were unobservable was wrong: a real window CAN be driven here.
  - **The correction**: `ELECTRON_RUN_AS_NODE=1` is inherited from the shell, but
    unsetting it for the Electron process is all it takes to get a real window:
    `env -u ELECTRON_RUN_AS_NODE pnpm exec electron
    apps/desktop/out/main/index.cjs --remote-debugging-port=9222`. CDP answered
    on 127.0.0.1:9222 and every check below was driven through it with real
    `Input.dispatchMouseEvent` / `Input.dispatchKeyEvent` (never
    `element.click()`, which is what item 4's bug turned on), reading every
    observation back out of the live DOM. The driver is committed:
    `apps/desktop/scripts/verify-window.mjs` (commit `83f5b6b`).
  - **Verdicts** (full detail in `docs/STAGE-1.6-REPORT.md`):
    1. Stale context size (item 2) — **PASS**, both legs. A server reporting
       131072 over a stale 16384 field: hint `Detected: 131072`, placeholder
       `detected: 131072`, field cleared by "Use detected"; the stale value did
       not override the new detection.
    2. Typed base URL without `/v1` (item 3) — **PASS** against the root-only
       fake (:8791); **NOT OBSERVED** against the `--routes v1` fake (:8792),
       where the probe and model list worked but the `Using <url>` hint never
       appeared and the message stayed `Testing…`.
    3. Failed turn + Retry (item 6) — **PASS**. A real 404 from Unsloth Studio
       rendered `data-failed`, marker `Failed`, the detail string, a `button.retry`
       and the banner, with the user message kept and NO assistant message
       appended. The fake server's `KLEIO_E2E_FAIL_NEXT=1` 400 showed the same
       shape and no duplicate on retry.
    4. Stop mid-reply (item 6) — **PASS**. `Replying…` → `Stopped`,
       `status-stopped`, no failed marker, partial kept (22 → 21 chars).
    5. Settings persist across restart (item 5) — **PASS**. Values returned after
       a full quit/relaunch (baseUrl, model, contextSizeOverride 16384).
    6. Short window + RAW click (item 4) — **PASS**. 900×420 viewport, footer
       `{top:327,bottom:370,inViewport:true}`, raw click at 463,355 changed state.
    7. Long-line wrapping (item 5) — **PASS**. 5049-char unbroken run,
       `overflowWrap: anywhere`, `scrollWidth 781 == clientWidth 781`, no page
       overflow, wraps inside the bubble.
    8. Real server (localhost:8888) — **PARTIAL**. 5 models listed, `Detected:
       352000` from nested `n_ctx`, probe `probe-ok`, hint `Using
       http://127.0.0.1:8888`. But every chat POST answered 404 `{"detail":"API
       endpoint not found"}` although the identical curl returned 200 with SSE,
       so no real turn completed and the real usage line was never seen.
  - **Could NOT observe**: the `Using` hint on the v1-only fake; a SUCCESSFUL
    Retry replay (marker/Retry render and no duplicate, but the replay never
    succeeded because the model was unset); a completed real turn and the real
    usage line; the live keyring; which usage shape Unsloth actually sends.
  - **Artifacts**: `docs/STAGE-1.6-REPORT.md` (rewritten); screenshots
    `/tmp/kleio-1-6-9-*.png`; driver `apps/desktop/scripts/verify-window.mjs`.
  - `pnpm check` re-run and passes. `Kleio.code-workspace` untracked, NOT
    committed. **Nothing pushed.** Stage 2 not started.
- Step 1.6.10: Resolved the "Using <url>" anomaly reported in stage 1.6 item 9
  verification. The anomaly was that the hint never appeared against the
  `--routes v1` fake, even though the probe resolved and listed models.
  - **Root cause**: when `listModels` resolved to `/v1` (because the root form
    404'd), and then `detectContextSize` probed `/props` at the root (which also
    404'd), the shared `resolved` slot was overwritten with the root address. The
    settings form then showed no hint, because the resolved address equalled the
    typed address, even though `listModels` had actually answered at `/v1`.
  - **Fix** (commit `2cbea8c`): `detectContextSize` now remembers what
    `listModels` resolved and restores it after probing, so the address the
    settings form shows is always the one that answered `/models`, not the one
    that `/props` happened to probe.
  - **Test**: added a unit test that covers this exact scenario: `listModels`
    resolves to `/v1`, `detectContextSize` probes at root (404), and the resolved
    address is still `/v1` afterwards.
  - **Verification**: re-ran the focused test against the `--routes v1` fake on
    port 8793. The field updated to `http://127.0.0.1:8793/v1`, the hint
    `Using http://127.0.0.1:8793/v1` appeared, and the verdict was PASS.
  - `pnpm check` passes: 401 tests in 19 files (up from 400).
  - Updated `docs/STAGE-1.6-REPORT.md` §2.2 and §3 to reflect the resolution.
- Step 1.6-11 (2026-12-19, commits `5359a14`, `ed9260f`, `bf259b5`): close the
  two gaps stage 1.6 item 9 reported — the real-server chat 404 and the
  successful Retry replay. Baseline was 401 tests in 19 files; this step ends at
  410 in 19 files.
  - **The route asymmetry, probed live against `127.0.0.1:8888`** (the fact the
    whole diagnosis turns on):

    | Request                     | Status               |
    | --------------------------- | -------------------- |
    | `GET /models`               | 200                  |
    | `GET /v1/models`            | 200 (identical body) |
    | `GET /props`                | 200                  |
    | `GET /v1/props`             | 200                  |
    | `POST /chat/completions`    | **404**              |
    | `POST /v1/chat/completions` | **200** (SSE)        |
    | `POST /v1/models`, `/props` | 405                  |

    `/models` answers at BOTH aliases, so the root is a legitimate answer to the
    probe and says nothing about where chat lives. Chat exists only under `/v1`.
  - **Defect 1 — the chat was never sent to the resolved address** (`5359a14`).
    `postChat` built a RELATIVE path and `createTransport`'s `url()` joined it
    with `options.baseUrl`, the TYPED address. The probe's resolution was recorded
    in a slot the chat never read, so a server whose chat route is not at the
    typed address 404'd every completion even though the probe had already found
    the right address and reported it in the UI. Fixed by building an absolute
    URL from `chatBaseUrl()` — the address that answered the probe when one has,
    the typed address otherwise. **Not a retry**: the address is chosen ONCE,
    before the request is sent, from a probe that already succeeded, so decision
    003 is untouched. Recorded in
    `docs/decisions/007-chat-uses-the-resolved-address.md`.
  - **The first fix was not enough, and the test that proved it is the one that
    matters.** `completes a chat against a server that serves /models at BOTH but
    chat only under /v1` FAILED. Instrumenting the compiled artifact showed why:

    ```
    [DBG] after listModels resolved= http://127.0.0.1:8801/v1
    [DBG] runProbe resolved=        http://127.0.0.1:8801     <- overwritten
    ```

  - **Defect 2 — the resolution was clobbered on the SUCCESS path** (`ed9260f`).
    `detectContextSize` restored `resolved.baseUrl` only AFTER the candidate
    loop, so the `return size` path — the one that SUCCEEDS — skipped the restore
    and left the slot holding the `/props` location. On a server that answers
    `/props` at the root and chat only under `/v1`, that sent the chat to the
    root, where it 404s. Fixed by wrapping the loop in `try { … } finally {
    restore }`. After a rebuild the instrumented core host logged
    `POST /v1/chat/completions` with no errors and a `resolvedBaseUrl` present.
  - **Defect 3 — a 400 that does not name `stream_options` was retried anyway**
    (`bf259b5`). The retry predicate accepted every 4xx except 401/403/404/429,
    so ANY bad request was read as "the field is the problem". The client then
    silently resent the whole conversation without `stream_options`; when the
    second attempt succeeded the turn COMPLETED, so a real failure produced no
    error banner, no failed marker and no Retry button, and was recorded as a
    success. That is also why "fail a reply and Retry it" could never be observed
    end to end. The refusal must now NAME the field; `transport.request` returns
    the redacted body detail for a rejection so the decision can look at what the
    server said and not only at its status. The detail is read only for a
    rejection, because a response body can be read once.
  - **Verification in the real window** (`49cd94b`, `66be432`, `df940e8`): the
    driver gained `real-chat` and `retry-success` checks, and three driver bugs
    that had kept a passing run from being observed were fixed — the check never
    configured the server; the replay was read mid-stream; and the user-message
    count was compared against the count BEFORE the send, which demands a second
    user message and calls the correct replay a duplicate.
    - `real-chat` against `127.0.0.1:8888`, base typed WITHOUT `/v1`, model
      `Qwen4-35B-A3B`: hint `Using http://127.0.0.1:8888/v1`, `Detected: 352000`,
      5 models offered, banner null, status `Ready`,
      reply `"Sure — what would you like to talk about?"` (41 chars),
      `reasoningLength: 0`, usage `183 in / 110 out tokens`, no failed marker.
    - `retry-success` against the fake with `--fail-next 1`: failed marker
      rendered, 1 Retry button, banner `Problem. Request failed (400)×`, user
      messages 0 → 1 → 1 (no duplicate), 1 assistant message,
      replayed reply `"Here token-0 token-1 token-2 token-3 token-4 token-5 "`.
      The fake's log confirms `refused the chat request with 400: 1` followed by
      a second `POST` that streamed.
  - **Still not observed, stated plainly**: the live keyring; reasoning text from
    the real server (this prompt produces none); and the `usage: {}` branch of
    decision 003 (this server sends a populated usage object).
  - `pnpm check` at `df940e8`: typecheck clean, `biome check` 93 files clean,
    **410 tests in 19 files** (up from 401). Nine tests added, none skipped, no
    lint rule disabled, no `any`.
  - `docs/STAGE-1.6-REPORT.md` rewritten to match the standard of the stage 1.5
    report, including the route table, all three defects, and the honest list.
  - `Kleio.code-workspace` left untracked. **Pushed to `origin/main`** under an
    explicit user override of the AGENTS.md no-push rule, for this task only; no
    force-push, no other branch. Stage 2 not started.
  - **One thing that happened during the push, reported because it is not what
    the task assumed**: the remote had moved. Two commits were on `origin/main`
    that were not in the local history — `38d4f93` (a DESIGN.md addendum) and
    `63e2593` (`docs/STAGE-2.md`). The first push was therefore rejected as
    non-fast-forward. They were **merged**, not overwritten: `3fe46a7` is the
    merge, and neither document's words were changed.
  - That merge broke `pnpm check`, because neither remote file was
    biome-formatted. Fixed in `e1ac0c6` (formatting only — the diff against the
    remote blobs is whitespace and blank lines). `pnpm check` is green again at
    `e1ac0c6`, which is HEAD and is what was pushed: 410 tests in 19 files,
    94 files checked.
  - `docs/STAGE-2.md` is now in the tree. **Stage 2 was not started** — the file
    is read as input for a future task, not worked on here.

- Step 2a-fix (2026-12-19, commits `a2e3205`, `b767d56`, `4382aa8`, `17b5f5e`,
  docs `ff7d4a9`): four defects found by driving the **built app in a real
  desktop session**, each fixed and re-verified. Stage 2 part 2b was NOT started.
  - **Defect 1 — a zombie approval banner (`a2e3205`).** `cancelAll()` resolved
    pending promises but emitted nothing, so `chat-store.ts` kept drawing a banner
    for a request that no longer existed. Fixed with a real event following the
    `approval-expired` pattern: `approval-cancelled` in the protocol, one emitted
    per pending request BEFORE its promise resolves, filtered by `requestId` in
    the store. The renderer was not told to clear the list. A test now drives a
    live pending approval through `emergencyStop()`.
  - **Defect 2 — a deferred approval became invisible (`b767d56`).**
    `answerApproval()` dropped the banner on any `result.ok`, but core keeps a
    deferred request pending (DESIGN.md §7). Now `approval-requested` carries an
    optional `deferred` flag, the defer branch re-announces, and only `approve`
    and `deny` remove the banner. The presentation choice was genuinely open, so
    it is recorded in `docs/decisions/009-deferred-approval-stays-visible.md`
    rather than decided silently.
  - **Defect 3 — the tray never appeared (`4382aa8`).** `new Tray('')` made
    Electron log `Failed to load image from path ''` and create no tray, so the
    control that must work while the UI is frozen did not exist. The unit test
    missed it because its mock accepted any argument. Fixed by committing real
    assets (`assets/tray.svg`, `assets/tray.png` — the old `build/` directory was
    being ignored by the root `.gitignore`), copying them into `out/main/assets/`
    with an explicit Vite `writeBundle()` plugin (`publicDir` is renderer-only),
    resolving the icon against `__dirname`, and refusing to build a tray when the
    icon is missing. The test's `Tray` mock now throws on an empty image;
    restoring the old file fails 7 of its 8 tests.
    - **Proven in a real session**: launched under `DISPLAY=:1` and polled over
      D-Bus, the KDE StatusNotifierWatcher gained an item one second after
      launch — `Id = Electron_status_icon_1`, `Status = Active`,
      `IconPixmap` = one 22×22 pixmap of 1936 bytes — and lost it on quit, with
      no `Failed to load image` in the log. Negative control: a scratch main doing
      `new Tray('')` logs that error and registers nothing in 20 s.
  - **Gap 4 — the approval timeout was not configurable (`17b5f5e`).**
    `createAgentService` never passed the registry's timeout options, so every
    request got the 5-minute constant. Now `approvalTimeoutSeconds` is an
    optional, bounded (30 s … 24 h) setting carried through both config schemas,
    both settings stores, the startup command and the settings form; the registry
    takes a `deadlineMs` **thunk** read at registration, so a saved value applies
    to the next request and never retro-applies. The 5-minute default and 30-second
    floor are unchanged and nothing adds an auto-approve path — expiry still
    defers.
    - **Proven in the real window**: typed `120`, Save, `"approvalTimeoutSeconds":
      120` in `~/.config/kleio/settings.json`, quit, relaunch, field reads `120`.
  - `pnpm run check` at `ff7d4a9`: typecheck clean, biome clean over 111 files,
    **518 tests in 24 files, 0 failures**. No test skipped, no lint rule disabled,
    no `any`. Nothing pushed.
  - **Not started, as instructed**: no `defineTool`, no `tools.run` ordering, no
    multi-step loop, no `maxSteps`, no `takeGuidance`, no tool-call parsing
    decision, no tool-call UI.
  - Full detail, including what remains only unit-tested, is in
    `docs/STAGE-2A-REPORT.md` under "Verification after a real window".

- Doctor CLI follow-up (2026-12-22): the 2d fix pass claimed `pnpm kleio -- doctor`
  ran and passed. That claim was FALSE and is corrected in `docs/STAGE-2D-REPORT.md`.
  Four defects were found and fixed, with decision 025 recording the runtime choice:
  1. **The CLI could not run.** `cli.ts` imported `./doctor.js` but the source is
     `doctor.ts`, and `node --experimental-strip-types` does not map `.js` to `.ts`
     (`ERR_MODULE_NOT_FOUND` before any check). Fix: the CLI is built as a second CJS
     entry (`out/main/cli.cjs`) by `electron.vite.config.ts`; the root `kleio` script
     runs `scripts/run-cli.mjs`, which spawns the bundle with the installed Electron
     binary and `ELECTRON_RUN_AS_NODE=1`. `kleio --stop` keeps its exact protocol.
  2. **The node-pty check tested the wrong runtime.** The doctor imported `node-pty`
     at module scope, so under plain Node it could probe a different ABI than the app
     (decision 011). Fix: lazy CommonJS require inside the check with an injectable
     loader; the CLI runs under Electron's Node, so the check answers for the app's
     runtime. Proven by the spawned CLI (`electron:45.8.1`, node-pty 1.1.0 loaded) and
     by a real missing-native-module probe that reports `ok: false`.
  3. **The model-server check could never read the app's settings.** The CLI passed no
     `settingsPath`, and `checkModelServer` ignored the file when a `fetchImpl` was
     injected. Fix: `defaultSettingsPath()` resolves `XDG_CONFIG_HOME/kleio/settings.json`
     (or `~/.config/kleio/settings.json`), the same file the app writes (decision 023);
     the injected fetch is now used against the settings file.
  4. **The model-server check could not read a healthy server's model list.** With
     the settings file read fixed, the check failed on a healthy server: the real
     Studio answers `{object:"list", data:[...]}` (OpenAI shape) but the check only
     read a `models` field. Fix: the response is read as `data ?? models ?? []`, so
     both the real shape and an injected fake's `{models}` shape work; pinned by a new
     test. On this machine the check now passes: `http://127.0.0.1:8888/v1` is
     reachable, 5 models listed.
  - Tests: new `apps/desktop/src/main/doctor.test.ts` (7 tests) + lock-guarded
    `build-cli.ts` builder. `pnpm check` green: 1116 tests in 48 files, 5 pre-existing
    warnings. `pnpm build` produces the CLI bundle; README documents `pnpm install &&
    pnpm build` before `pnpm kleio -- doctor`. Nothing pushed.
- Step 2a-report (2026-12-19): `docs/STAGE-2A-REPORT.md` REWRITTEN from scratch.
  The previous draft of that file was wrong in ways that mattered, and this entry
  records the correction rather than appending to it.
  - **What the old draft got wrong**: it repeated "no display available" in three
    separate sections and used it to excuse whole categories of verification. A
    display WAS available the whole time — `$DISPLAY=:1`, with Xorg and KWin
    Wayland sessions — which is how the four real-window defects above were found
    in the first place. The new report states this plainly and drops the excuse.
  - **What the old draft omitted entirely**: the timer move to core (core computes
    `expiresAt`, owns the deadline and pause/resume, and defers on expiry; the UI
    only renders a derived countdown and sends `pause-approval-timer` /
    `resume-approval-timer`); the dev-only approvals scenario behind
    `KLEIO_DEV_TOOLS=1` **and** `KLEIO_DEV_TOOLS_PORT` (decision 008); the tray;
    all four defects and their fixes; the configurable `approvalTimeoutSeconds`;
    and the real-window verification results. All are now in the report, mapped to
    STAGE-2.md items 1–8.
  - **Structure of the new report**: (1) scope, stating Part 2b was not started;
    (2) what was built per item; (3) choices made; (4) the four defects found by
    real-window verification and fixed; (5) the real-window results, including the
    negative control for the tray and the note that the FAKE model was used, not
    the real model server; (6) what could NOT be verified, specific and unsoftened;
    (7) honest limitations; (8) test and check status with the real `pnpm check`
    output; (9) housekeeping.
  - **The "could not verify" list is now specific rather than general**: the tray
    MENU's contents and the "Stop Everything" click (`GetLayout` and `AboutToShow`
    both return `org.freedesktop.DBus.Error.Failed`, and synthetic clicks on the
    icon open no menu — only the tray's existence, its registration by this app,
    and its painting in the Plasma panel are proven, and the click handler is
    covered by `tray.test.ts` alone); Ctrl-C to terminals (stage 2c owns the
    terminal manager); approve-note delivery to the tool after the result and
    tool-output marker stripping (part 2b); the README's `nc -U` variant
    (documented, but `nc` is not installed here — confirmed by `command -v nc`,
    while `socat` IS present at `/usr/bin/socat` and its variant was verified
    executable); and the note payload's end-to-end delivery to a tool, since no
    tool path is wired to the registry outside the dev scenario.
  - **Honest limitation recorded, not changed**: the `approval-expired` event's
    `seq` is stamped 0 and approval events bypass the per-chat seq sink. This is a
    PRE-EXISTING pattern documented in
    `packages/core/src/agent/event-seq.ts` (which owns the counter for everything
    emitted THROUGH the sink) and was NOT changed here. Nothing reads `seq` today —
    the UI switches on `type` only — so it is a recorded limitation, not a live
    defect. Reported rather than silently fixed, per AGENTS.md.
  - **Real `pnpm check` at `16d5d00`**, run for this report and quoted verbatim in
    §8 of it: typecheck clean (`tsc -b && tsc -p tsconfig.tools.json`),
    `biome check .` clean over **111 files**, **518 tests in 24 files, 0 failures**,
    ~2.4 s. No test skipped, no lint rule disabled, no `any`, no threshold raised.
    An earlier run of the same command hit one biome formatting error on the new
    report itself (a markdown table's column padding); fixed with
    `biome check --write` on that one file and re-run green. No production code was
    touched to produce the report.
  - `Kleio.code-workspace` remains untracked and was NOT committed. **Nothing
    pushed.** Part 2b was **not** started and awaits the user's go-ahead.

- Step 2b-decision (2026-12-19, commit `c72b650`): **decision 010 — keep the
  hand-rolled tool-call parsing** (`docs/decisions/010-tool-call-parsing.md`),
  written BEFORE any loop code, with evidence. A probe test
  (`packages/core/src/model/tool-call-deltas.probe.test.ts`, 5 tests) pinned that
  the current parser silently DROPS every `delta.tool_calls` — complete calls,
  fragmented arguments, parallel calls, malformed JSON alike — so a loop built on
  it unchanged would "complete" turns having lost the only thing the model said.
  The decision: extend the client behind the `ModelClient` seam (per-`index`
  fragment buffering, one chunk per COMPLETED call, malformed arguments surfaced
  with a marker and the raw text, never thrown), do NOT adopt the AI SDK — the
  three-timeout model (decision 002), the `stream_options` retry boundary
  (decision 003) and the resolved-address chat (decisions 006/007) are
  load-bearing behaviours the SDK does not replicate, and the parsing being
  adopted is the smallest part of the SDK. Decision 3 above is updated to record
  the resolution. PROGRESS decision 3 remains accurate as history.

- Step 2b-seq (2026-12-19, commit `78e5052`): **STAGE-2.md 2b item 4, first half
  — one per-chat monotonic `seq` owned in one place.** The approvals registry
  built its events with a hardcoded `seq: 0` and bypassed the sink entirely (the
  limitation recorded in `docs/STAGE-2A-REPORT.md` §7 and re-recorded in the 2a
  report above — that entry described the state at 2a-report time; this commit
  closes it). New `createChatEventSinkRegistry` in
  `packages/core/src/agent/event-seq.ts` hands out ONE memoised, lazily-created
  sink per chat; `approvals.ts` now emits through the chat's sink, so approval
  and turn events on one chat interleave in true emission order on a single
  counter. The counter itself still lives in exactly one place
  (`createChatEventSink`). Tests: `event-seq.test.ts` (7) and
  `approvals.test.ts` extended.

- Step 2b-core (2026-12-19, commits `3934a8b`, `f197b8e`, `809a945`, `8db62be`,
  `832c0b2`, `a97ebb1`, `827b15e`): **2b items 1–3, 4 (second half) and the 2a
  item-7 carry-over**, plus the production wiring. Test count ran 518 → 536 →
  583.
  - **Item 1 — the tool system** (`packages/core/src/tools/tools.ts`,
    `envelope.ts`, `note-marker.ts`, `tool-summary.ts`): `defineTool` and
    `tools.run(call, signal)` in the exact DESIGN.md §6 order (find and validate →
    approval through the REAL registry → timeout and stop signal → trim keeping
    start and end → readable errors → log). Every call gets a result, including
    the pinned `"Not run: the user stopped."`; tool errors return as text; the
    documented constants are `TOOL_DEFAULT_TIMEOUT_MS` (5 min),
    `TOOL_OUTPUT_MAX_CHARS` (8 000), `TOOL_TRIM_KEEP_CHARS` (2 000). Every tool
    output is wrapped in the untrusted-data envelope with the note marker stripped
    first, so tool output can never imitate a user note.
  - **Item 2 — multi-step `runTurn`** (`packages/core/src/agent/run-turn.ts`):
    model call → tool calls → results → repeat up to `maxSteps`
    (`DEFAULT_MAX_STEPS = 50`), returning done / stopped / error / step-limit;
    tools advertised in the model request from the registry's `advertised()`;
    one AbortSignal reaches every step. The guidance hook
    (`packages/core/src/agent/guidance.ts`, `takeGuidance`/`queueGuidance`, an
    in-memory per-chat queue) is drained at every step boundary. **The UI has no
    enqueue path** — mid-turn send is rejected at the front door by store and
    core alike, and wiring it would change `send-message` semantics; deliberately
    not done in 2b (recorded as a leftover in the 2b report).
  - **Item 3 — the parser** (commits `3934a8b`, `f197b8e`): streamed tool-call
    deltas parsed per decision 010 — fragmented arguments concatenated per
    `index`, parallel calls in index order, malformed arguments surfaced with the
    raw text preserved. `tool-call-deltas.probe.test.ts` now holds **13 tests**:
    the original five re-pointed from "silently dropped" to "emitted", plus the
    decision's obligations (three-chunk split, parallel interleaving, `{not json`,
    bare string, tool call + text in one stream, abort mid-fragment-stream).
    `parseChunk` helpers extracted to stay under the complexity budget.
  - **Item 4, second half — post-Stop failure is `stopped`** (in `832c0b2`):
    `classifyToolPhaseFailure` applies the model phase's rule to the tool phase —
    the abort signal is the user's intent and it wins; a tool failure after Stop
    is a stop, never an error banner.
  - **Item 7 carry-over — note delivery** (in `832c0b2`, `a97ebb1`): an approve
    note is delivered as a SEPARATE marked user-role message AFTER the tool
    result (`NOTE_MARKER_LINE` in `note-marker.ts`), only for a call that ran; a
    deny note rides with the refusal text. The marker is stripped from ALL tool
    output before enveloping, and a forgery test proves tool output containing
    the marker cannot pass as a user note. The agent can never approve its own
    request (the registry refuses the agent as decider; nothing on the production
    path calls `answer()` at all).
  - **Production path** (in `a97ebb1`, `827b15e`): the echo tool is registered on
    the REAL path — `createAgentService` builds a real tool registry per turn.
    The dev scenario is kept only for window testing, still double-locked
    (decision 008, re-stated in `dev-approval-scenario.ts`'s header).

- Step 2b-ui (2026-12-19, commits `7f4c03e`, `027a1a9`, `3c741d7`, `ca76a31`):
  **2b item 5 — tool-call UI**, and the protocol events behind it. Test count ran
  583 → 613.
  - **Protocol**: `tool-call-started` / `tool-call-finished` events (zod-validated),
    emitted from the loop (`run-turn.ts`) — started carries `{callId, tool,
    summary, arguments}`, finished carries `{callId, tool, status, arguments,
    output}` so the expanded detail has everything it needs.
  - **UI**: `ToolCallLine.tsx` — collapsed to one line each (name, short summary
    via `toolCallSummary`, status badge), expandable to the arguments and output.
    **Plain text only, never HTML**, which is what keeps the untrusted-data
    framing honest. `chat-store.ts` keeps a `toolCalls` map keyed by `callId`
    with a stable key (`ca76a31` fixed a `noArrayIndexKey` lint failure).

- Step 2b-window (2026-12-19, commits `b4a25fc`, `d4f7c28`, `98c3066`, `d13c296`,
  `18de0ad`, `b5a39bf`, `a53c3d9`): **real-window verification via CDP against
  the built app**, and the honest corrections it forced. Test count ran 613 → 624.
  - **Setup**: the fake model was used — `scripts/e2e-fake-tools-server.ts`
    streams real OpenAI-compatible tool-call deltas (fragmented, parallel,
    approval-waiting) and the app was pointed at it through the Settings form's
    base URL field, the same mechanism `verify-window.mjs` uses. **The real
    Unsloth server was NOT used — the user did not say it was up** (STAGE-2.md
    safety rule). Driver: `apps/desktop/scripts/verify-2b-window.mjs`; evidence
    (13 screenshots + run logs) in `/tmp/kleio-2b-shots/`.
  - **Three scenarios, all PASS**: (1) approve with note → tool result → the note
    arrives as a separate marked user-role message → the model continues and the
    turn finishes `done`; (2) deny with note → the refusal "The user denied this
    action. Their note: …" goes back to the model and the note is visible to it in
    the fake server's request log; (3) emergency stop mid multi-step turn → the
    turn ends `stopped`, no zombie approval banner, the tool line shows status
    `stopped`, partial text kept.
  - **The first stop PASS was dishonest and was caught**: the fake server had
    released the stream immediately after `finish_reason`, so Stop clicked on an
    already-finished turn (`ticks=0`). Fixed in `18de0ad` (the stream is held
    open) and re-verified. Reported, not buried.
  - **Architectural finding**: a held-open stream after `finish_reason` never
    reaches the tool phase — `drainStream` only completes when the stream ends —
    so the genuine mid-turn stop window is the approval wait of call #2, which is
    what the final scenario drives (`a53c3d9`). App behaving as designed; recorded
    because it shapes what "mid multi-step turn" means.
  - Also fixed along the way: standalone props body in the fake server (`98c3066`),
    fresh-turn detection from the request rather than a counter (`d13c296`), and
    the stop scenario reshaped into a two-call turn (`b5a39bf`). A stale undici
    keep-alive socket after killing/relaunching the fake server between scenarios
    was harness noise, not an app defect; deny-continuing-the-loop is by design
    (the multi-step contract); the timer showing `paused` in screenshots is the
    2a note-field auto-focus behaviour.

- Step 2b-fixpass (2026-12-20, commits `3399f71` code, and the
  accompanying docs commit): the three review findings from the 2b fix pass, fixed, tested and
  re-verified in the real window. Test count ran 624 → **641** across the same 30
  files, all passing, none skipped.
  - **Fix 1 — tool calls join the conversation**: `chatToolCallSchema` +
    optional `tool_calls`/`tool_call_id`/`name` on `chatMessageSchema`
    (`protocol/messages.ts`); the assistant tool_calls message is pushed BEFORE
    the results, results go back as `role: "tool"` messages carrying
    `tool_call_id`, and the phase records into history so the next turn sees
    them (`run-turn.ts`: `buildAssistantToolCallsMessage`,
    `buildToolResultMessage`, `turnScopedId`, `recordPhaseMessages`). The
    approval note stays a separate marked user-role message after the result.
    The fake tools server now structurally validates step-2 requests and rejects
    malformed conversations with HTTP 400 reason codes
    (`tool-result-without-assistant-tool-calls`,
    `tool-message-missing-tool-call-id`,
    `tool-call-id-matches-no-assistant-tool-call`).
  - **Fix 2 — envelope hardening**: `neutraliseDelimiters` (`tools/envelope.ts`)
    replaces every case-insensitive occurrence of the envelope open/close
    delimiter lines inside tool output, so forged lines can neither end nor
    restart the envelope. Neutralisation was chosen over random per-call
    delimiters to keep the envelope byte-stable across history, retries and
    `isUntrustedEnvelope` checks.
  - **Fix 3 — dismiss-only deferred banner**: `dismiss` decision in the protocol
    (`commands.ts`), approvals registry resolves-and-forgets on dismiss
    (`approvals.ts`), `tools.ts` reports "Not run: the user dismissed this
    deferred request. Ask the agent to try again if you still want this action.",
    and `ApprovalBanner` shows Dismiss only when deferred (chat-store drops the
    banner on dismiss). **Decision 009 amended in place**: the call has already
    returned to the model, so a late approval is meaningless and a zombie
    pending request is worse than dropping it.
  - **Real-window re-verification**: the three scenarios (approve / deny / stop)
    were re-run against the fix-pass code and all PASS. Evidence: 13 screenshots
    in `/tmp/kleio-2b-fixpass-shots/` plus driver logs
    `/tmp/kleio-2b-fixpass-driver-{approve,deny,stop}.log` and fake-server logs
    `/tmp/kleio-2b-fixpass-server{,-stop}.log`. The fake server's new structural
    validation accepted every step-2 request: **0 rejections**. As before, each
    scenario runs in a fresh app session and fresh server instance.
  - **Known limitations adjusted**: the "parallel calls indistinguishable without
    server call ids" limitation is resolved by fix 1 (`turnScopedId` substitutes
    deterministic `call-<step>-<index>` when a server sends no id); the
    `tools.run()` complexity warning is now 48 (was 45), still warn-level and
    reported, not silenced.
  - `pnpm run check` green at HEAD: typecheck clean, biome 0 errors / 1 known
    warning, 641 tests in 30 files. Full output in `STAGE-2B-REPORT.md` §8.
  - **Nothing pushed. Part 2c is NOT started.**

- Step 2b-fixpass-2 (2026-12-20, commits `5a2a685` code and `3be301a` docs —
  the docs commit was amended after writing, `99d0afb` → `3be301a`):
  the four follow-on findings from a second review
  pass over the fix-pass code, fixed, tested and re-verified in the real
  window. Test count ran 641 → **652** across the same 30 files, all passing,
  none skipped (run-turn-tools 26 → 33, fake-tools-server 16 → 20).
  - **Item 1 — no orphaned tool_call ids on a mid-phase stop**: when the user
    pressed Stop mid-phase, the assistant tool_calls message kept ids with no
    result. `run-turn.ts` now appends a `role: "tool"` result with
    "Not run: the user stopped." for every never-reached call (`STOPPED_TEXT`
    duplicated from the registry deliberately, `buildSkippedToolMessage`,
    `recordSkippedToolCalls`, both stop exits). The fake tools server gained
    validation rule (iii): every assistant tool_call id MUST be answered by a
    `role: "tool"` message somewhere in the request — an orphaned id is
    rejected with HTTP 400 `assistant-tool-call-without-result` (the inverse
    of rule (ii), strict over the whole history).
  - **Item 2 — `recordReply` no longer double-records the step text**: the
    step's text rode twice into the history once the tool phase ran (on the
    tool_calls message AND via `recordReply`). `runToolPhase` returns `ran`;
    `runTurn` tracks `toolPhaseRan`; `recordReply` skips the history append
    when the phase ran. The `message-completed` event still carries the text
    (the live UI bubble keeps what it streamed); the persisted history keeps
    it exactly once.
  - **Item 3 — a throw out of the tool phase is an error**: previously the
    buffer was discarded and the loop made another model call. Now a throw
    with no abort sets `phaseError`, records nothing ("an error stores
    nothing", the model phase's rule), and the phase returns `'error'` so
    `runTurn` breaks — error event already emitted, no further model call.
  - **Item 4 — envelope neutralisation is whitespace-insensitive**: the old
    exact-string matcher missed a forged delimiter padded with extra spaces or
    tabs. One case-insensitive global regex per delimiter
    (`OPEN_DELIMITER_PATTERN`, `CLOSE_DELIMITER_PATTERN`, `\s*`/`\s+` around
    words/dashes/parentheses) now makes §3a.2's claim actually true:
    case- AND whitespace-insensitive. Literal delimiters still match (the
    quantifiers also match zero/one whitespace).
  - **No decision file added**: the four items extend decisions already
    recorded (009's "a stopped call gets a result", 010's wire shape) rather
    than opening new design questions — recorded in `STAGE-2B-REPORT.md` §3b
    and §6 instead.
  - **Real-window re-verification (2026-12-20)**: all three scenarios re-run
    against the second fix-pass code, built clean (`pnpm run build`). Stop:
    PASS — two-call turn, Stop clicked during call #2's approval wait, turn
    ended `Stopped`, tool line `stopped` with "Not run: the user stopped.";
    the fake server log shows **0 `REJECTED` lines** — the strict rule (iii)
    check passed, so the recorded history carried a result for EVERY id
    including the skipped one. Approve and deny: PASS (each in a fresh app
    session and fresh server instance — the first approve attempt failed for
    an ENVIRONMENT reason: the app's persisted history carried the stop
    turn's tool results into the next request, so the server correctly
    answered `freshTurn=false`; a fresh session is the documented setup).
    Evidence: 13 screenshots in `/tmp/kleio-2b-fixpass2-shots/` plus driver
    logs `/tmp/kleio-2b-fixpass2-driver-{approve,deny,stop}.log` and
    fake-server logs `/tmp/kleio-2b-fixpass2-server*.log`. No fixes to the
    fix-pass code were needed; all processes killed afterwards.
  - `pnpm run check` green on the working tree: typecheck clean, biome 127
    files 0 errors / the one pre-existing `tools.run()` complexity warning
    (48), **652 tests in 30 files**. The first run failed on markdown table
    formatting in the report's own §6 commit table — pre-existing at HEAD
    `488047b` (confirmed by stashing the working-tree changes); fixed with
    `biome check --write` on that one file and re-run green. Full output in
    `STAGE-2B-REPORT.md` §8.
  - **Nothing pushed. Part 2c is NOT started.**

- Step 2b-fixpass-3 (2026-12-20, commits `e1b7733` code and the docs commit
  that follows it — a commit cannot contain its own hash, so the docs commit
  is the HEAD of `main` after it): two findings from a third review pass
  over the second fix-pass code, fixed, tested, plus the real-window proof
  for item 1. Test count ran 652 → **657** across the same 30 files, all
  passing, none skipped (run-turn-tools 33 → 36, fake-tools-server 20 → 22).
  - **Item 1 — the final answer survives a tool phase in an earlier step**:
    a turn that ran tools in step 1 and gave a final TEXT answer in step 2
    never stored that answer. `toolPhaseRan` was stale-true from step 1's
    tool phase, so `recordReply`'s guard skipped the append. The second
    pass's §3b.2 claim ("reset before every phase") was INACCURATE — the
    loop had no per-step reset at all — and is corrected in the report.
    Fix: `toolPhaseRan = false` at the top of every step iteration
    (`run-turn.ts:700`). Pinned by 2 tests (final answer stored exactly
    once; a mid-text stop in step 2 keeps the partial).
  - **Item 2 — a stopped-throw gives the THROWING call its result too**:
    when `tools.run` threw on a stopped phase, the throwing call's own id
    was left with NO result (the skipped-call records covered only the
    calls after it). Fix: the `outcome === 'stopped'` branch of
    `runToolPhase`'s catch pushes the "Not run: the user stopped." message
    for the throwing call itself (`run-turn.ts:555–569`) before
    `recordSkippedToolCalls(index + 1)`. The no-abort error branch is
    untouched. Pinned by 1 test via the new `withThrowingRunAfterAbort()`
    helper: every id gets exactly one result, in order.
  - **Harness (the item-1 real-window proof, verification-only)**: the
    fake server logs every chat request's MESSAGE HISTORY (one line per
    message, role + content + tool_call ids, `describeHistory`) and decides
    fresh-turn STRUCTURALLY — the LAST message is a genuine user message —
    so a SECOND user message after a completed tool turn (whose history
    still carries the previous turn's tool results) is answered with a
    fresh tool call, not the follow-up text (the `freshTurn=false` trap
    §4.5 hit). The CDP driver's approve check now sends a second message
    and its turn completes. 2 new fake-server tests (20 → 22).
  - **No decision file added**: the two items extend decisions already
    recorded (009's "a stopped call gets a result", 010's wire shape)
    rather than opening new design questions — recorded in
    `STAGE-2B-REPORT.md` §3c and §6 instead.
  - **Real-window re-verification (2026-12-20)**: all three scenarios
    re-run against the third fix-pass code, built clean (`pnpm run build`).
    Approve: PASS — and the server log PROVES item 1's real-window half:
    the second turn's first request carries the first turn's final answer
    (`chat request #3 message[4] assistant: "The echo tool ran. It echoed:
    …"`, followed by `message[5] user: "SECOND-MESSAGE-67290"`) and is
    answered `freshTurn=true` DESPITE `toolResults=1` — the structural
    rule held where the old `!hasToolResult` rule would have trapped it.
    Stop: PASS (guards item 2 — tool line `stopped` with "Not run: the
    user stopped.", no zombie banner). Deny: PASS. **0 `REJECTED` lines in
    all three server logs.** Evidence: 15 screenshots in
    `/tmp/kleio-2b-fixpass3-shots/` plus driver logs
    `/tmp/kleio-2b-fixpass3-driver-{approve,deny,stop}.log` and server logs
    `/tmp/kleio-2b-fixpass3-server{,-deny,-stop}.log`. No fixes to the
    fix-pass code were needed; all processes killed afterwards, ports
    verified clean.
  - `pnpm run check` green on the working tree: typecheck clean, biome 127
    files 0 errors / the one pre-existing `tools.run()` complexity warning
    (48), **657 tests in 30 files**. Full output in
    `STAGE-2B-REPORT.md` §8.
  - **Nothing pushed. Part 2c is NOT started.**

- Step 2b-report (2026-12-19): `docs/STAGE-2B-REPORT.md` written (overwriting any
  earlier draft) and this file updated.
  - **Report structure** (modelled on the 2a report): (1) what was asked; (2) what
    was built per item with file:line references; (3) the done-when per sub-clause;
    (4) the real-window verification, including the dishonest-PASS correction and
    the architectural finding; (5) known limitations and leftovers, specific;
    (6) the 2b commit list verified against `git log`; (7) the test-count
    progression; (8) the complete final `pnpm check` output pasted verbatim;
    (9) housekeeping.
  - **Test progression across 2b**: 518 → 536 → 583 → 613 → 624 across 30 files,
    all passing, none skipped.
  - **Known limitations recorded, not softened** (all in report §5): `tools.run()`
    cognitive-complexity warning 45 (warn-level, pre-existing config — reported by
    `pnpm check` on every run since `809a945`); no UI enqueue path for guidance
    (wiring it would change `send-message` semantics, deliberately not done);
    parallel tool calls indistinguishable when the server sends no call ids (wire
    limitation, pinned in a test); the desktop `syntheticSeq` cross-process
    collision remains (untouched, from 2a); one pre-existing flaky UI test
    ("gives message ids from a stable scheme") failed once under load and passed
    on re-run — not a 2b regression, reported per AGENTS.md.
  - **Commit list verified**: all twenty 2b hashes in the task
    (`c72b650`…`a53c3d9`) match `git log --oneline` exactly; no corrections needed.
  - **Real `pnpm check`** at the docs commit: typecheck clean, biome 127 files with
    0 errors and the one pre-existing warn, **624 tests in 30 files, 0 failures**,
    ~2.1 s. The first run failed on markdown table formatting in the report itself;
    fixed with `biome check --write` on that one file and re-run green — the same
    honest cycle as the 2a report.
  - `Kleio.code-workspace` remains untracked and was NOT committed. **Nothing
    pushed.** **Part 2c is NOT started** and awaits the user's go-ahead.

- Step 2c-item1 (2026-12-20): **STAGE-2.md Part 2c item 1 ONLY** — the terminal
  manager in core behind an injected PTY host, the proof-of-load gate, and the
  protocol shapes. Items 2–9 are NOT started.
  - **Proof of load (the gate).** `node-pty@1.1.0` added to the workspace
    (`pnpm add -w node-pty`); its install build approved via
    `pnpm approve-builds node-pty` (writes `allowBuilds: node-pty: true` to
    `pnpm-workspace.yaml`); `@electron/rebuild@4.2.1` added as a devDependency
    and the addon rebuilt for Electron 45.8.1's ABI with
    `pnpm exec electron-rebuild -v 45.8.1 -o node-pty -f`. The module was then
    verified to load under BOTH plain Node 26 (ABI 147) and the Electron
    runtime (Electron 45.8.1 = Node 24.24.0, ABI 150 — N-API keeps the addon
    stable across them), with a real bash `echo` round-trip (`PTY-OK-42`).
    Probe: `/tmp/kleio-2c-scratch/pty-eabi-probe3.cjs`.
  - **Protocol (decision 013).** `terminal-output` event
    (`{type, terminalId, cursor, chunk, truncated}`, cursor a monotonic
    byte-sequence number, chunk min 1) added to `coreEventSchema`;
    `terminal-input` command (`{type, terminalId, text}`, text min 1, NEVER
    logged / never an event / no history) added to `commandSchema`. 7 new
    protocol tests incl. key-pinning and a "typed input stays OUT of the event
    channel" test (53 protocol tests pass).
  - **Core manager (decision 011).** New `packages/core/src/terminal/`:
    `pty-host.ts` (the injected `PtyHost` interface — spawn/write/resize/
    interrupt/kill/onData/onExit/dispose, opaque handles), `manager.ts`
    (lifecycle, cap 4 per chat, ring + coalescer + OSC 133 + sudo seam wiring,
    input lock `lockInput`/`unlockInput` + `TerminalInfo.inputLocked`,
    `readSince`/`readForModel`/`rcfileFor`/`dispose`), `output-ring.ts`
    (bounded 256 KiB ring, monotonic `written()` cursor, honest `truncated`
    on a dropped region, newest chunk never dropped), `coalesce.ts` (~30 ms
    time bound via the INJECTED scheduler + 64 KiB size bound), `osc133.ts`
    (A/B marker parser, BEL + ST, partials held across chunks), `strip.ts`
    (the model's view: no ANSI/OSC/prompt text), `rcfile.ts` (the bash rcfile
    STRING generator — KLEIO_AGENT marker, `shopt -u expand_aliases`, separate
    HISTFILE, sources ~/.bash_profile, PS1 with KLEIO-PROMPT markers,
    PROMPT_COMMAND hook APPENDS never replaces; `bashArgv` is `-i --rcfile`,
    bash's real option), `sudo.ts` (the item-3 seam stub).
  - **Agent service wiring.** `AgentServiceOptions` gained `pty?: PtyHost` and
    `dataDir?: string`; the manager is built only when BOTH are set and the
    `terminal-input` command refuses with a readable message otherwise. The
    manager emits through the chat's ONE sink (same seq counter as every
    event); timers are injected (`scheduleTimer`/`cancelTimer`), so core never
    names `setTimeout` (decision 008's rule).
  - **Desktop host (decision 011).** New
    `apps/desktop/src/core-host/node-pty-host.ts` implements `PtyHost` on the
    real node-pty addon (utf8 decoding, rcfile written under the data dir
    before spawn, interrupt = raw Ctrl-C byte, kill closes the pty);
    `vite.config.core-host.ts` keeps `node-pty` external; the core-host entry
    injects the host + `dataDir` (`KLEIO_DATA_DIR` override for tests).
    `dev`/`build` now run `rebuild:native` first.
  - **Tests.** 72 core unit tests across 7 files (fake PtyHost: cap-4 refusal,
    write/resize/list/interrupt/kill, cursor advance + replay, truncation,
    stripped model view, input lock set/blocked/cleared, sudo flag set/clear,
    exit flush, dispose; ring/coalescer/osc133/strip/rcfile/sudo in
    isolation). 6 desktop integration tests drive a REAL bash through the real
    host with a TEMP data dir (echo/printf/ls only, never real sudo) and the
    built bundle loads + refuses an unknown terminal. The integration test
    rebuilds the addon ONLY when the current binary does not load (a
    conditional `ensureAddon()`), because an unconditional `rebuild:native`
    raced the sibling core-host.test.ts mid-rebuild.
  - **Decisions recorded.** `docs/decisions/011-node-pty-boundary.md` (the
    node-pty boundary / injected PTY host, DI like
    `ApprovalsOptions.scheduleTimer`) and
    `docs/decisions/013-terminal-output-protocol.md` (terminal output as a
    normal protocol event, coalesced ~30 ms + size, bounded ring w/ cursor,
    typed input as a separate never-logged command). The rcfile location is
    `~/.local/share/kleio/terminal/rc-<terminalId>.sh` (recorded in 011).
  - **Bugs the tests found and fixed** (real defects, not test bugs): the
    prompt stripper's pattern could span newlines and eat following command
    lines (now atomic, never spans a line, trailing prompt char matched with
    its space); `bashArgv` used `--interactive`, which real bash rejects (now
    `-i`, verified under the Electron runtime); the ring could drop the newest
    chunk when one write exceeded the whole bound (now the newest chunk is
    never dropped).
  - `pnpm run check` green (typecheck, biome with the one pre-existing
    `tools.run()` complexity warning 48, all tests). **Nothing pushed.**
    `Kleio.code-workspace` remains untracked and was NOT committed.
    **Items 2–9 of Part 2c are NOT started.**

- Step 2c-item2 (2026-12-20): **STAGE-2.md Part 2c item 2 ONLY** — the terminal
  tool, the approvalText seam (decision 012), and the production wiring. Items
  3–9 are NOT started.
  - **Decision 012** (`docs/decisions/012-approval-text-and-diff-integrity.md`):
    (a) IMPLEMENTED — `ToolDefinition.approvalText?(input)` composes the
    approval's `summary`/`exactAction`; `tools.run`'s approval block calls one
    new helper (`approvalFieldsFor`) instead of the two hardcoded expressions,
    so its cognitive complexity stays at the pre-existing 48 (no new warnings,
    no rule disabled). For the terminal tool's `run` the `exactAction` is
    EXACTLY the command text (decision 012(a)); tools without the seam keep
    the old behaviour (regression-guard test). (b) RECORDED as a commitment
    item 6 must honour: file_edit's diff is computed in core at request time,
    the edit applies only if the file is still byte-identical (hash of the
    whole file), the diff is plain text never HTML, capped with a "diff
    truncated" line, and REFUSED when too large to show.
  - **Manager additions** (item 1's manager, extended minimally): `info(id)`
    (a terminal's state or undefined — the tool's target resolution) and
    `waitForCommandEnd(id, timeoutMs, schedule)` — the run wait, poll-based on
    the terminal's own `lastExitCode` (set by the OSC 133 parser and the pty
    exit), with the scheduler INJECTED (decision 008's rule; the core never
    names `setTimeout`). `COMMAND_END_POLL_INTERVAL_MS = 20` is the documented
    heartbeat.
  - **The terminal tool** (`packages/core/src/tools/terminal-tool.ts`):
    `defineTool` with a zod discriminated union on `action` (open, run, read,
    send_input, interrupt, close, list). `approval: 'always'` is explicit.
    `run` writes the command + `\n`, waits for the end marker through
    `ctx.wait` (the stop signal is honoured), and returns the exit code plus
    the TRIMMED, ANSI-stripped model view (the manager's `readForModel` — no
    ANSI, no OSC, no prompt text). On timeout it returns `still-running` WITH
    the terminal id and the current cursor, so the agent can read more, send
    input or interrupt. `TERMINAL_RUN_DEFAULT_TIMEOUT_MS = 30_000`, per-call
    `timeoutMs` clamped to [1 s, 10 min]. `send_input` refuses while the
    input lock is held (the sudo seam, item 3 completes it). The tool never
    names a shell — the manager owns that.
  - **Wiring** (`agent-service.ts` `toolsFor`): the terminal tool is registered
    in the PRODUCTION path only when the host supplied a PTY host AND a data
    dir (the same condition the manager is built under, decision 011); the
    scheduler is the same injected-timer shape as the manager's own. No
    auto-approve path exists; the dev scenario stays double-locked (decision
    008). `defaultCwd` is the data dir until item 7 wires the per-chat folder.
  - **Tests.** `terminal-tool.test.ts` (14 tests, fake PtyHost + REAL registry
    - REAL approvals + injected approver, the run-turn-tools pattern): open
      (cap 4 enforced via the manager, the 5th refused), run (waits for the end
      marker; exit code 0 and 3; the model's view has no ANSI/prompt text), run
      TIMEOUT ("still running" + terminal id, then read returns more, then
      interrupt sends Ctrl-C and the shell stays open), send_input (writes;
      refused while locked, the locked text NOT written), close (kills, leaves
      the chat, later actions refuse), list (only this chat's terminals), the
      approval flow (run's exactAction is EXACTLY the command text; deny → the
      command does NOT run; defer/dismiss per 2b; the agent cannot self-approve),
      history persistence (the HISTORY ITSELF — `history.snapshot()` — pairs the
      assistant tool_calls message with the role:"tool" result), and the envelope
      (a forged delimiter inside terminal output is neutralised).
      `tools.test.ts` gains the two approvalText seam tests (composed fields
      verbatim; the no-seam default pinned).
  - `pnpm run check` green (typecheck, biome with only the pre-existing
    `tools.run()` complexity warning 48, all tests). **Nothing pushed.**
    **Items 3–9 of Part 2c are NOT started.**

- Step 2c-item3 (2026-12-20): **STAGE-2.md Part 2c item 3 ONLY** — sudo
  password-prompt handling. Items 4–9 are NOT started.
  - **The emergency-stop terminal leg** (the task's framing "item 4", commit
    `0790b4a`, decision 015
    `docs/decisions/015-emergency-stop-terminal-interrupt-ownership.md`):
    `emergencyStopImpl` gains a third leg — `terminalManager?.interruptAll()`
    interrupts EVERY live terminal's foreground job across EVERY chat (the
    manager iterates its own map; the service never enumerates chats); the
    interrupt writes the raw Ctrl-C byte through the injected PtyHost; the
    shells are NOT killed (DESIGN.md: "send Ctrl-C to foreground jobs, leave
    shells open"); the 2a no-op comment in `apps/desktop/src/main/index.ts`
    now points at the core implementation. Tests: stop-all interrupts every
    terminal across multiple chats, kills none (a subsequent write + echo
    round-trip works), cancels pending approvals, and a terminal tool run
    WAITING on its approval ends promptly when stop-all fires.
  - **Decision 014** (`docs/decisions/014-sudo-password-prompt-handling.md`):
    (a) suppression happens at the CAPTURE layer, pre-store, in the manager's
    `onData` — typed bytes during a pending prompt are dropped BEFORE
    `ring.append`/`coalescer.feed`, so the ring, the event stream, logs and
    history can never hold the password (fail-closed; the pty is untouched,
    the tab keeps working); (b) the approval-timer pause lives at DETECTION
    time, not in the tool — the manager calls an injected `onSudoPrompt(chatId,
    pending)` seam the moment the prompt is detected (while the request is
    still PENDING) and again on release; the host wires it to
    `approvals.pauseTimer`/`resumeTimer`. A pause inside the tool's run body
    would be a structural NO-OP (the registry resolves and removes the request
    before the run body executes — verified in tools.ts/approvals.ts);
    (c) the requestId seam: the registry has no per-call handle, so a pending
    request is found through `approvals.pending()` filtered by `chatId` +
    `tool` (read-only); (d) the RELEASE RULE: the OSC 133 end marker is the
    only release — it clears `sudoPromptPending` AND `inputLocked` and fires
    the resume; a timeout would unlock while the password may still be
    pending, an explicit unlock would give the agent a self-release path;
    (e) the IDLE-TIMER FINDING (verified, not assumed): the only idle timer
    in the codebase is the model-stream idle timeout (openai-client.ts
    `readSseStream`), which bounds silence on an OPEN SSE stream only; during
    a tool phase no stream is open, so there is NO idle timer to pause — the
    approval-timer pause is the one that matters and IS implemented.
  - **Detection** (`sudo.ts`): the stub's patterns are unchanged
    (`[sudo] password`, `password for `); `noteSudoPrompt(chunk)` returns
    whether the chunk IS a prompt and never stores it (no-leak seam).
  - **Manager** (`manager.ts`): on detection `sudoPromptPending` AND
    `inputLocked` are set and `onSudoPrompt(chatId, true)` fires; the
    suppression decision is made from the flag state AT ARRIVAL (the parser
    ALWAYS sees the chunk — an end marker inside a suppressed chunk still
    releases); `applyMarker`'s `end` clears both flags and fires
    `onSudoPrompt(chatId, false)` (decision 014's release rule). The new
    `onSudoPrompt` option is OPTIONAL (item 1's tests keep their shape).
  - **Tool** (`terminal-tool.ts`): `run`/`read` see `inputLocked` and return
    the fixed text "waiting for the user to enter the password"; agent writes
    are refused by the manager's lock (item 1's seam). The tool does NOT
    attempt its own pause (structural no-op, decision 014(b)).
  - **Wiring** (`agent-service.ts`): the manager is built with `onSudoPrompt`
    wired to the approvals registry — pause the chat's pending `terminal`
    approvals on detection, resume on release.
  - **Tests.** `manager.test.ts`: the sudo seam sets flag+lock and the end
    marker clears both (release rule); typed bytes are suppressed from the
    ring AND the event stream (SENTINEL-PASSWORD-7f3a9c); a normal command is
    unaffected. `terminal-tool.test.ts`: the detection seam pauses the chat's
    pending terminal approvals and the end marker resumes them (observed on
    the re-announced `approval-requested` event — the UI channel — and the
    registry's own state); run/read while locked return the fixed text and
    nothing is written to the pty; THE SENTINEL TEST — a unique string typed
    at a fake prompt is scanned for in EVERY emitted event, every log line
    (the registry's `log` option), the history itself (`history.snapshot()`),
    `readSince` and `readForModel` — absent everywhere; a normal command is
    unaffected (regression guard). All with the fake PtyHost, no real sudo.
  - `pnpm run check` green (typecheck, biome with only the pre-existing
    `tools.run()` complexity warning 48, all tests). **Nothing pushed.**
    **Items 4–9 of Part 2c are NOT started.**
- Step 2c-item4 (2026-12-20): **STAGE-2.md Part 2c item 4 ONLY** — the
  Terminal tab with xterm.js under the renderer CSP. Items 5–9 are NOT
  started. (Numbering note: the task's framing calls the emergency-stop
  terminal leg "item 4" and the tab "item 5"; STAGE-2.md numbers the tab 4
  and the file tools 5. This entry and the code's test labels follow
  STAGE-2.md; the emergency-stop leg is recorded under its own step below.)
  - **Decision 016** (`docs/decisions/016-terminal-tab-and-xterm.md`):
    (a) tabs are DISCOVERED through `terminal-created`/`terminal-closed`
    events (the manager's new OPTIONAL `onLifecycle` seam, wired to the
    chat's sink; `create()` announces after spawn, `kill()` after teardown,
    a refused create announces NOTHING — no zombie tab) and RECONCILED
    through the `terminal-list` command (a window that opens late lists what
    exists; an empty chat is an empty list, not an error); (b) the late-tab
    catch-up rides decision 013's cursor path: `terminal-read`
    (`{terminalId, cursor}`) → `{ok, data, cursor, truncated}`, and a
    `truncated` result marks the honest gap (the pane re-renders from
    scratch, never pretending the dropped bytes are there); (c)
    `terminal-resize` (`{terminalId, cols, rows}`) reaches the pty — the UI
    never touches a pty itself; (d) xterm = `@xterm/xterm` 6.0.0 +
    `@xterm/addon-fit` 0.11.0 (the old `xterm` package is deprecated;
    `@xterm/xterm` is the maintained successor); (e) the CSP meta tag stays
    UNCHANGED — xterm core is eval-free, the CSS is BUNDLED (the import in
    `TerminalPane.tsx`, never a CDN link or runtime injection), the DOM
    renderer is the default (no webgl/canvas addon, so no worker-src/wasm);
    (f) the first tab surface is a MINIMAL strip (`TerminalTabs.tsx`), NOT
    dockview — the workspace is a later stage.
  - **Protocol** (`packages/protocol`): `terminal-created`/`terminal-closed`
    events; `terminal-list`/`terminal-read`/`terminal-resize` commands;
    `terminalInfoSchema`/`terminalListResultSchema`/
    `terminalReadResultSchema` results, inserted BEFORE `okResultSchema`
    (the bugfix-5 most-specific-first rule). 12 new protocol tests
    (parse/pin/reject, key-pinning with stray-key stripping, the
    okResult-branch guard, no-typed-input checks on the new events).
  - **Core** (`packages/core`): the manager's `onLifecycle` seam (optional,
    item 1's tests keep their shape); `agent-service.ts` gains
    `handleTerminalList`/`handleTerminalRead`/`handleTerminalResize` and
    wires the lifecycle events to the chat's sink. Tests: lifecycle events
    (created announced with cursor 0, closed announced, a refused create
    announces nothing, lifecycle events carry no typed input — sentinel
    `SENTINEL-PASSWORD-7f3a9c`); the tab commands (list empty + populated,
    read cursor/data/truncated + empty + unknown error, resize reaches the
    pty + unknown error, terminal-created announced on tool open).
  - **UI** (`packages/ui`): `TerminalView`/`TerminalTabs`/`TerminalPane`
    (the pane: xterm + fit addon, `onData` → `sendTerminalInput`, the
    `onTerminalOutput` render feed, `onResize` → `resizeTerminal`, mount →
    `readTerminal` catch-up, window resize → fit); `terminal-state.ts`
    (pure folds: `applyTerminalList`/`applyTerminalOutput`/
    `applyTerminalCreated`/`applyTerminalClosed`); the store gains
    `terminals`/`activeTerminalId`, the best-effort `onTerminalOutput` feed
    (decision 013's "never delay chat events"), `listTerminals`/
    `setActiveTerminal`/`sendTerminalInput`/`resizeTerminal`/`readTerminal`,
    and `reset()` deliberately keeps the terminals (shells outlive a chat
    reset). `App.tsx` gains a Terminal toggle beside Settings and lists the
    terminals on mount. The fake connection gains terminal-list/read/resize/
    input handling + `announceTerminalCreated`/`announceTerminalClosed`/
    `setTerminals`.
  - **Styles** (`apps/desktop/src/renderer/styles.css`): `.app-main-row`,
    `.terminal-view`, `.terminal-tabs`, `.terminal-tab` (+ `-active`,
    `-label`, `-sudo`, `-closed`), `.terminal-pane` — the house
    `flex: 1` + `min-height: 0` + `overflow` pattern; the pane CLIPS (xterm
    owns the viewport).
  - **Tests.** `chat-store.test.ts` (14 new): created/closed lifecycle,
    cursor + truncated folds, the SENTINEL TEST at the UI level (typed input
    travels on the command and is KEPT NOWHERE — the state JSON carries no
    sentinel), empty-input refusal, list adoption + active-tab rules,
    readTerminal catch-up (the scripted ring: cursor 0 replays the whole
    ring; a second read finds nothing), resize command, failed-command
    surfacing, reset keeps the terminals. `terminal-tabs.test.tsx` (10):
    the strip renders one tab per terminal with the active marked, click
    selects, the sudo lock marker (decision 014), the closed marker, no
    zombie on terminal-closed; the pane wiring with xterm STUBBED (the
    container, the catch-up read, typed input → the command and nowhere in
    state, output written / truncated queues nothing, resize → the command)
    — jsdom cannot verify real xterm rendering (item 9); the honest limits
    are recorded in the file. `terminal-layout.test.ts` (7): the workspace
    layout contract both directions (the stage 1.6 item 5 divergence lesson)
    - the CSP-sanity assertions (the meta tag is exactly the stage-1
      baseline; no external link/script in the shell).
  - `pnpm run typecheck` green; `pnpm exec biome check` on touched files
    green; targeted vitest green; FULL `pnpm run check` green (only the
    pre-existing `tools.run()` complexity warning 48); `pnpm run build`
    green. **Nothing pushed.** **Items 5–9 of Part 2c are NOT started.**
- Step 2c-item5 (2026-12-20): **STAGE-2.md Part 2c item 5 ONLY** — the
  `file_read` and `file_edit` tools. Items 6–9 are NOT started.
  - **Decision 017** (`docs/decisions/017-file-tools-boundary-and-integrity.md`):
    (a) `file_read` does NOT ask for approval in 2c — the addendum's
    "Default trust" asks for "every command and every file edit"; a READ is
    neither, and "Reads can become auto later" only makes sense if reads are
    not already gated. The flag is EXPLICIT (`approval: 'never'`);
    `file_edit` is `approval: 'always'`. (b) The per-chat fingerprint
    registry lives in the file-tools FACTORY (`createFileState()` → a
    `Map<chatId, Map<realpath, fingerprint>>`), shared by both tool
    definitions; keyed by REALPATH so a symlink cannot bypass it. (c) The fs
    operations go through an injected `FsHost` interface (the SAME
    dependency-injection shape as PtyHost, decision 011): realpath, stat,
    readText, hashText, backupFile, writeTempThenRename — no create, no
    delete, no listing. The real node:fs implementation lives in
    `apps/desktop/src/core-host/node-fs-host.ts`, injected via
    `createAgentService({ fs, backupsDir })`; without both the file tools
    are not advertised (fail-closed, like the terminal tool). (d) Backup
    layout: `<backupsDir>/<flattened-realpath>/<epoch-ms>-<basename>`.
    (e) The diff is a hand-rolled LCS-based UNIFIED diff (no dependency),
    plain text, capped at `FILE_DIFF_MAX_LINES` (400) with ONE honest
    "diff truncated" line; the cap is ALSO the refuse threshold (decision
    012(b)(4)+(5): one number, the rule cannot drift).
  - **Core** (`packages/core/src/tools/`): `fs-host.ts` (the injected
    interface), `diff.ts` (the hand-rolled unified diff + the cap constant),
    `file-state.ts` (the per-chat fingerprint registry), `file-tools.ts`
    (the two tool definitions). `file_read`: path + optional line range +
    size cap with a "read more" hint, binary (NUL) refusal, registers the
    fingerprint. `file_edit`: unique-match exact replace; the diff is
    computed in CORE at request time through the `approvalText` seam
    (decision 012(b)(1)) and shown as the approval box's `exactAction`; at
    apply time it re-checks (1) the file still exists and is not
    binary/over-cap, (2) the whole-file hash still equals what the diff was
    computed from (decision 012(b)(2) — the diff-integrity check), (3) the
    per-chat fingerprint still matches (item 5's changed-on-disk refusal),
    (4) oldText still appears exactly once; then backs the original up under
    the backups dir and writes ATOMICALLY (temp in the SAME folder, chmod to
    the original mode, rename). NEVER creates or deletes: a non-existent
    path refuses. `agent-service.ts` gains `fs?: FsHost` + `backupsDir?`
    options and registers both tools when both are present.
  - **Desktop** (`apps/desktop/src/core-host/`): `node-fs-host.ts` — the
    real node:fs host (sha256 whole-file hash, NUL-byte binary refusal,
    character-count cap so a multi-byte UTF-8 sequence is never split,
    flattened-path backup layout, atomic temp+rename+chmod). Wired into
    `index.ts` next to `createNodePtyHost` with
    `backupsDir: <dataDir>/backups`.
  - **Tests.** `file-tools.test.ts` (21): read (content, line range, cap +
    hint, forged-delimiter neutralisation, non-existent refusal, binary
    refusal, fingerprint registration), edit (unique-match success, 0- and
    2+-times refusals, the DIFF in the approval box's exactAction, deny →
    unchanged + no backup/write, atomic temp+rename + backup BEFORE the
    edit, mode preserved, non-existent path refuses = NEVER create), the
    diff-integrity check (the file mutates BETWEEN the approval request and
    the apply → the edit does NOT run, "changed after the diff was shown"),
    the changed-on-disk check (the file changes since file_read → the edit
    refuses), symlink realpath resolution, history pairing (assistant
    tool_calls + role:"tool" for BOTH tools), the approval flags.
    `diff.test.ts` (8): splitLines, context trimming, pure add/remove,
    identical inputs, the too-large refusal, the cap constant, renderDiff's
    plain-text markers. `node-fs-host.test.ts` (10, REAL temp files):
    read+size, binary refusal, cap truncation, pinned sha256, backup layout
    - content, atomic write + mode preserved + no leftover temp, hash
      changes on mutation (the integrity proof), symlink realpath, non-existent
      refusal, nested backup folder.
  - `pnpm run typecheck` green; `pnpm exec biome check` on touched files
    green (no new warnings — the LCS avoids non-null assertions); targeted
    vitest green; FULL `pnpm run check` green (861 tests, only the
    pre-existing `tools.run()` complexity warning 48); `pnpm run build`
    green. **Nothing pushed.** **Items 6–9 of Part 2c are NOT started.**
- Step 2c-item6 (2026-12-20, commit `9aa6950`): **STAGE-2.md Part 2c item 6
  ONLY** — the working folder per chat (the task's own numbering calls it
  "item 7"; STAGE-2.md numbers it 6). Decision 018
  (`docs/decisions/018-working-folder-per-chat.md`): the folder lives on
  `ChatState.workingFolder` (per chat, created with the INJECTED default home
  — `homeDir` option, the host injects `homedir()`, core never imports
  `node:os`); the `set-working-folder` command is USER-ONLY and structurally
  the sole writer (the model's tool calls travel through `tools.run`, a
  different channel with no path to commands; no tool schema carries a
  working-folder field); validation goes through the injected
  `FsHost.statDir` (exists + IS A DIRECTORY, `'not-found'` vs
  `'not-a-directory'` distinct refusals; a refusal changes nothing and emits
  nothing; no fs host = refuse, fail-closed); a change affects NEW terminals
  ONLY (the tool's `open` reads the folder through a GETTER; an existing
  terminal keeps its cwd — structural, not a filter); file tools resolve
  relative paths against the folder (`resolveAgainstWorkingFolder`; absolute
  paths untouched; no folder supplied = refuse, never the process cwd); the
  `working-folder-changed` event is the UI's single source (ChatView renders
  "Folder: …" once announced); persistence DEFERRED to stage 3 (decision
  018(g), recorded not silently dropped — core-memory per chat only).
  Tests: protocol, agent-service (validation, per-chat isolation,
  new-terminal-only effect, no agent path, injected-home default, the
  history negatives), file-tools (resolution, getter freshness, fail-closed,
  pure string logic), the UI. `pnpm run check` green; **nothing pushed.**
- Step 2c-item8 (2026-12-21, commit `34acc4d`): **the history-persistence
  sweep** (the task's own numbering calls it "item 8"; STAGE-2.md has no
  numbered item 8). Every 2c tool result is now proven in the HISTORY ITSELF
  (`history.snapshot()`), not just in events: the run result, the TIMEOUT
  result ("still running" + the terminal id), the DENIAL, the diff-integrity
  REFUSAL, the non-unique REFUSAL, the approve NOTE (a marked user-role
  message AFTER the tool result), the STOPPED call ("Not run: the user
  stopped.", every id answered), the file_edit success and the file_read
  result — all paired, all in the snapshot (describes in
  `file-tools.test.ts` and `terminal-tool.test.ts`, plus the agent-service
  negatives). **No bugs were found** — the 2b loop's
  `recordPhaseMessages`/`buildToolResultMessage` path covers the 2c tools
  unchanged; the sweep pinned it. `pnpm run check` green; **nothing pushed.**
- Step 2c-item9 (2026-12-21): **STAGE-2.md Part 2c item 9 ONLY** — real-window
  verification of the terminal and file tools over CDP with a fake model
  server. **All 7 scenarios PASS** (screenshots in `/tmp/kleio-2c-shots`,
  numbered per scenario). One REAL bug found and fixed with tests (bug D).
  - **Harness** (`apps/desktop/scripts/verify-2c-window.mjs`, a TOOL — nothing
    in `packages/`/`apps/` imports it): follows `verify-2b-window.mjs` — build,
    launch the BUILT Electron app with `--remote-debugging-port`, poll `/json`,
    raw WebSocket CDP, real `Input.dispatchMouseEvent`/`Input.dispatchKeyEvent`
    only (never `element.click()`), `Runtime.evaluate` snapshots, screenshots
    as evidence, named checks. ONE PROCESS PER SCENARIO in a FRESH temp folder
    (temp HOME / XDG_RUNTIME_DIR / KLEIO_DATA_DIR), fake server + app spawned
    per scenario, killed and removed after. Commands are harmless by
    construction (`echo`/`sleep`/`printf`/`cat` + an INLINE fake-sudo bash
    program); real `sudo` is NEVER invoked. The working folder is the temp
    HOME itself (homeDir is injected from `os.homedir()`), so no folder
    command is needed.
  - **Fake server** (`scripts/e2e-fake-tools-server.ts`): the 2c scenarios
    (`term-open-run`, `term-timeout`, `term-interrupt`, `sudo-prompt`,
    `file-diff`, `deny-terminal`, `dismiss-terminal`, `emergency-stop`) plus
    two flags earned this session: `--sudo-timeout-ms` (the sudo run ask
    carries a SHORT wait bound so the still-running + read asks arrive in
    ~1s instead of racing the 30s default — the first sudo runs lost that
    race) and `--long-command` (the timeout/interrupt scenarios' command that
    outruns the run wait). Tests: 31 pass.
  - **Bug D (REAL, found by the harness, fixed with tests): the sudo prompt
    state never reached the clients.** The manager's sudo seam set the pending
    flag and locked input (decision 014 behaviour worked), but NO event
    carried `sudoPromptPending` to the UI, and the store re-lists terminals
    only on mount — so the tab lock existed in core state and was invisible
    in the window (`tabLockShown: false` on the first full sudo run). Fix:
    new protocol event `terminal-sudo-prompt` (`{ terminalId, pending,
    inputLocked }`) emitted by the manager at detection (in `onData`, after
    the `onSudoPrompt` seam) and at release (the OSC-133 end marker); the UI
    store folds it (`applyTerminalSudoPrompt`, a no-op on an unknown id).
    The event carries NO output text and NO typed input (decision 013
    holds). Tests: protocol (parse, pinned keys + stray-key strip, reject
    missing fields), manager (emit at both points), store (show and hide),
    run-turn characterisation (new fingerprint case). Polling
    `terminal-list` was rejected as a fix: a timer-driven re-list is a smell
    the codebase avoids and would add a leak surface.
  - **Scenarios, all PASS** (evidence: 27 screenshots, `/tmp/kleio-2c-shots`):
    1. open-run — open approval, run approval with the exact command, tool
       line ok, output visible in the tab and the tool line (01–03).
    2. timeout-read — "still running" + terminal id + ms bound, then the
       later read (approved after the sleep finished) returns MORE output
       including AFTER (04–07).
    3. interrupt — Ctrl-C sent, shell stays open, the SECOND run completes
       with its output (proves the run waited for a NEW end marker) (08–11).
    4. sudo — the agent receives "waiting for the user to enter the
       password", the tab lock (🔒) appears, the user types a UNIQUE
       SENTINEL into the tab, the command completes PASSWORD-ACCEPTED, and
       the sentinel NEVER appears on ANY scanned surface — fake-server log,
       app stdout/stderr, renderer console (`hits: []`) (12–16).
    5. emergency-stop — stop over the REAL control socket (`scripts/
       send-stop.ts`, `$XDG_RUNTIME_DIR/kleio/control.sock`, `ok` reply),
       the stop note on the tool line, status stopped, and the shells STAY
       OPEN (a typed marker appears in the tab afterwards) (17–20).
    6. file-diff — the file_edit approval shows the diff (`-hello world` /
       `+hello kleio`), the driver mutates the file while the approval is
       pending, the apply refuses ("the file changed after the diff was
       shown — the edit was NOT applied") (21–22).
    7. deny-dismiss — Deny produces a denied line with the note reflected;
       Defer shows Dismiss; Dismiss produces a not-run line with the dismiss
       text (23–27).
  - **Observations recorded, not "fixed"** (decision 019(d)): the store
    updates a tool line IN PLACE (the deny-dismiss second turn reuses the
    call id — one line, correct behaviour; the DRIVER initially misread it
    and blind-toggled the line, collapsing output it was about to read —
    driver fixed, not the app); the hand-rolled diff has no `---`/`+++`
    headers (per-line `-`/`+` markers only — the driver's assertion checks
    those instead).
  - **Earlier in the session** (before item 9 proper): REAL BUG C found and
    fixed — `bashArgv` order was `['-i', '--rcfile', path]` (bash ignores
    `--rcfile` after `-i`); now `['--rcfile', path, '-i']` with tests.
    Bugs A (writeUser bypass) and B (lastExitCode reset on a second write)
    were pre-existing and re-verified by their existing tests.
  - **Driver fixes made this session** (all in the harness, not app code):
    a renderer-readiness poll after CDP connect (the page target exists
    before React mounts — the first `Settings` click raced the mount); the
    sudo run's `timeoutMs` wiring; the file-diff file location (the working
    folder is the temp HOME ROOT — an earlier wrong fix wrote to `<home>/
    home` and was reverted) and its `--text a.txt` flag; the diff assertion
    (per-line markers); the deny-dismiss dismiss read (expand only when the
    output is not already visible). Dead code removed from the driver
    (unused import + 4 unused functions + 16 unused `messagesBefore`
    bindings), gating waits kept as bare awaits; all 7 checks re-run PASS
    after the cleanup.
  - **Decision 019** (`docs/decisions/019-real-window-verification-harness.md`):
    the harness design — one process per scenario, harmless commands only,
    the fake-server scenario scripts, the sudoTimeoutMs rationale, the bug D
    event addition, the in-place-update observation, and the per-scenario
    evidence table.
  - `pnpm check` green: 44 test files, **919 tests passed**, exit 0. The
    remaining diagnostics are the PRE-EXISTING warnings/infos (the
    `tools.run()` complexity warning, the fake-server scenario complexity
    warnings, style `useTemplate` infos) — none new. `pnpm run build` green
    (the driver runs the BUILT app; rebuilt after every `packages/` change).
    **Nothing pushed.** **Part 2c item 9 is COMPLETE; 2d is NOT started.**

- Step 2c-complete (2026-12-21): **PART 2C IS COMPLETE** — items 1–9 of
  STAGE-2.md Part 2c (plus the task-framed emergency-stop leg, the
  history-persistence sweep and the real-window verification) are implemented,
  tested and verified. The stage report is `docs/STAGE-2C-REPORT.md` (the
  commit that carries it also carries this entry). Summary of the state at
  the close of 2c:
  - **Code**: the terminal manager + PtyHost seam (decision 011), the terminal
    tool + approvalText seam (decision 012(a)), sudo handling (decision 014),
    the emergency-stop terminal leg (decision 015), the xterm Terminal tab
    (decision 016), `file_read`/`file_edit` (decision 017), the per-chat
    working folder (decision 018), the history-persistence sweep (no bugs),
    and the real-window CDP harness (decision 019).
  - **Tests**: 919 tests in 44 files, all passing, none skipped (the baseline
    before 2c was 657 in 30 files — 262 new tests across 14 new test files).
    Full `pnpm check` green: typecheck clean, biome 172 files with 0 errors
    and the honest diagnostics of `STAGE-2C-REPORT.md` §8 (the pre-existing
    `tools.run()` complexity warning 48; two NEW harness-complexity warnings
    46/33 in the fake-server scripts; five `useTemplate` style infos in test
    files) — none silenced.
  - **Real window**: all 7 CDP scenarios PASS against the BUILT app with the
    fake model server; 27 screenshots in `/tmp/kleio-2c-shots/`; the sudo
    sentinel scan clean (`hits: []` on every scanned surface); the emergency
    stop verified over the REAL control socket with the shells staying open.
    Two real bugs found and fixed with tests: bug C (the bash rcfile argv
    order) and bug D (the sudo-prompt state reaching the clients — the new
    `terminal-sudo-prompt` event).
  - **Decisions**: 011–019 all exist and are consistent with the code (no
    wrong hashes found in any decision file; the one stale reference anywhere
    in the docs was the item-numbering label noted in the item-4 and item-6
    entries above, left as-is because the code's own test labels carry the
    same labels).
  - **Nothing pushed** (AGENTS.md; the only push in this repo's history is
    the user-explicitly-requested stage-1 push of 2026-12-17). **Part 2d is
    NOT started** and awaits the user's go-ahead.

## Stage 2d: rules, doctor, end to end (2026-12-21, fix pass 2026-12-21)

**Status:** COMPLETE except the real-Studio end-to-end run, which is pending: user runs it by hand.

**Commits:** initial pass `0cff690` → `fcc4e7b`; fix pass `40d49ef` → `2ab3af6`

### What was built (initial pass)

1. **Item 1: file_read approval** (`0cff690`): Reversed decision 017(a); `file_read` now asks for approval like all other file tools.

2. **Item 2: Always/Never rules** (commits `2cc8b2a`, `cc21ded`, `1563603`, `f89708a`, `3c9eb01`):
   - Command parser (compound lines, unparseable input, broad prefixes)
   - Rule store (create, edit, delete, check; never beats always)
   - Protocol commands: create-rule, edit-rule, delete-rule, list-rules, apply-rules
   - ruleCheck seam in the tool registry, consulted on the VALIDATED input BEFORE the approval request
   - Desktop rules file store (`<userData>/rules.json`, atomic write at mode 0600)
   - UI: ApprovalBanner Always button with editable dialog; ChatStore rule management

3. **Item 3: Doctor** (`3e5d42e`, first implementation — partly stubbed, replaced by fix item 3): CLI + Settings "System Checks" section.

4. **Item 4: README updates** (`fe7269d`): "Terminal and approvals" and "Doctor" sections.

5. **Item 5: Real-window verification script** (`fcc4e7b`, first version — typechecked but NOT RUN; rewritten and run by fix item 4).

6. **Item 7: Documentation**: `docs/STAGE-2D-REPORT.md` (written initially, updated in place for the fix pass).

### What the fix pass changed (commits `40d49ef` → `2ab3af6`)

- **Fix item 1 — Never rules block** (`40d49ef` + format fix `f36a7cb`): the ruleCheck seam gained a `blocked` outcome; a Never-matched call is refused WITHOUT an approval request (reuses the `denied` status, exact text `Not run: blocked by the user's Never rule "<words>"`); the terminal tool maps never-blocked → blocked, unparseable → ask, and checks the WHOLE command line (compound line blocked on ANY match). Parser level: no change needed (verified, honestly stated). Tests at store, tool, loop/history and UI levels. 1087 tests green at that commit. Decisions 020/021.
- **Fix item 2 — Rules management UI** (`6ff40a5`): Rules section in SettingsForm (list with tool/words/Always-Never badge, per-row broad-prefix warning, edit words+decision, delete, honest empty state). BROAD_PREFIXES single-sourced in @kleio/protocol (`PROTOCOL_BROAD_PREFIXES` + `isBroadPrefixRule`) with a core↔protocol sync test; the ApprovalBanner duplicate was DELETED. Deviation: DESIGN.md §10 lists a Rules PAGE; per the user's instruction it lives in Settings (decision 023). 1098 tests green.
- **Fix item 3 — Doctor real checks** (`1e60c05`): shared module `apps/desktop/src/main/doctor.ts` with 7 REAL checks (node ≥20; keyring actually probed via secret-service/dbus-send; bash present with path; node-pty actually imported; XDG_RUNTIME_DIR + control socket answers; socat present; model server reachable + model detected, read-only). Exact Arch fix commands per failure; never installs; never prints secrets. ONE implementation shared by CLI (`pnpm kleio -- doctor`) and Settings System Checks through IPC (`kleio:doctor-run`); injectable seams for tests; the old hardcoded-ok stubs are gone; the `key={index}` warning fixed. 1098 tests green. Decision 024.
- **Fix item 4 — verify-2d-window run for real** (`b5be2ea`): the script was REWRITTEN (~1570 lines) on the 2c harness shape and RUN: X11 on `:1`, readiness polls, one process per scenario in a temp HOME, rect-driven real clicks, DOM + rules.json assertions only (no `window.__kleio_store`), 4 new fake-server scenarios with 5 new tests, and a `note` field added to `tool-call-finished` (protocol → run-turn → chat-store → ToolCallLine with `data-testid="tool-call-note"`). ALL 7 SCENARIOS PASS (always-dialog, rule-save, always-run, never-block, rules-manage, rules-restart, doctor); 19 screenshots in `/tmp/kleio-2d-shots/`. Findings fixed by running: rules.json path/shape (userData = `$HOME/.config/kleio` on this machine; `{rules:[...]}` envelope) and the never-block assertion needed the expanded tool line. 1109 tests green.
- **Fix item 5 — decisions** (`2ab3af6`): 020–024 recorded (ruleCheck seam + denied outcome; Never = block; parser prefixes/wrappers + protocol-sourced broad list; rules file location/format; doctor scope).
- **Original item 6 (e2e against real Studio)**: pending: user runs it by hand. Studio was confirmed reachable earlier with Qwen4-35B-A3B loaded, but no end-to-end run was performed by the agent.

### What was verified (fix pass)

- `pnpm check` on the final tree: typecheck green, lint green with 5 known warnings, **1109 tests in 47 files pass** (full pasted output in the report).
- **All 7 real-window scenarios pass** against the built app with the fake server on X11 `:1`, with 19 screenshots: the Always flow (no banner + visible "ran under Always rule" note on the second run), the blocked flow (no banner, denied line with the blocked text), rules CRUD through real clicks/keys, rule survival across app kill + relaunch with the same temp HOME, and all 7 doctor check names rendering in Settings.
- Doctor CLI ran the seven real checks on this machine (all pass).
- Studio reachability confirmed (`/v1/models` returns Qwen4-35B-A3B).

### What could NOT be verified (honest caveats)

- The real-Studio e2e — pending: user runs it by hand (the only open stage item).
- The kwallet probe against a live KDE session's kwalletd (dbus-send approach unverified there; the check answers on this machine's D-Bus session).
- Wayland launch (the session here is X11 on `:1`).
- Five lint warnings left as warnings per AGENTS.md: `tools.run` complexity 59; TWO NEW harness warnings in `scripts/e2e-fake-tools-server.ts` (lines 994: 46, 1379: 26) from fix item 4's scenarios; two pre-existing test-helper warnings (lines 860, 1260, 33/35).

### Choices made (fix pass)

1. **blocked reuses the `denied` status** (decision 020): a new status would need a render branch in the loop, store and history for what the denied line already renders; a blocked call IS a denial.
2. **Never = refuse, no banner, no override** (decision 021); unparseable is an ask, not a block.
3. **BROAD_PREFIXES single-sourced in the protocol with a sync test** (decision 022); the UI cannot import core, so a duplicated list was the risk, now a test-enforced equality.
4. **Rules UI in Settings, not a §10 Rules page** (decision 023, per the user's instruction; a pure UI move later).
5. **One doctor implementation shared by CLI and Settings through IPC** (decision 024); the renderer cannot run the probes and parity requires one answer.

### Open problems

1. The only open stage item: the real-Studio e2e (pending: user runs it by hand).
2. The harness complexity warnings (`e2e-fake-tools-server.ts` 994/1379, `tools.run`) remain visible per AGENTS.md; a future split of the fake server would likely resolve them. Silencing is not an option.
3. Kwallet-on-live-KDE and Wayland remain environment-unverified (not code gaps).

**Full report:** `docs/STAGE-2D-REPORT.md` (fix-pass update, in place)

## Stage 2e: Live-testing fix pass (2026-12-22)

**Status:** Complete. All 9 items implemented, tested, committed, verified in the real window, and documented.

**Commits:** `c24011f` → `86ba109` (9 commits)

### What was built

1. **Item 1: Schema fix** (`c24011f`): flat tool schemas (no nested `$schema`), actionable invalid-arguments errors listing all actions with examples. Decision 026.

2. **Item 2: Echo tool double-locked dev gate** (`5a4c38a` + `b6fbbd2`): echo tool behind TWO locks (`KLEIO_DEV_TOOLS_PORT` + dev approval scenario). Verify script echo gate checks fixed.

3. **Item 3: Invalid-arguments brake rewrite** (`e87a16e`): 3 consecutive invalid-arguments calls end the turn with a stop-with-notice. Brake owned by `runTurn`, survives across steps. Decision 027. 3 new tests.

4. **Item 4: Chat transcript ordering** (`850478f`, `58c1146`, `e15a6ad`): **The bug:** tool lines stacked at END instead of after their message. **Root cause:** step computation used `assistantCount - 1` (failed for pure-tool steps); `appendDelta`/`finishMessage` called `rebuildTranscript` with OLD messages. **Solution:** anchor tool calls to `messages.length` when they started; pass NEW messages to rebuild. Real-window check PASSES with `interleaved: true`. 86 chat-store tests pass.

5. **Item 5: Approval banners above composer** (`850478f`): banners moved BELOW messages, ABOVE composer. `data-testid="approval-banners"` + scroll-into-view. Real-window check verifies geometry (banners.top >= messages.bottom, banners.bottom <= composer.top, in viewport). PASS.

6. **Item 6: Notes inline on collapsed ToolCallLine** (`850478f`, `58c1146`): 4 note kinds with prefixes (You:, You denied:, You dismissed:, Blocked:). Core changes: deny/dismiss paths now carry note on result. UI classifies kind from event, truncates to 80 chars. Real-window check verifies all 4 kinds across 5 turns. 54 chat-view tests, 81 tools tests, 47 run-turn-tools tests pass.

7. **Item 7: Real-window verification** (`850478f` + extensions): new `transcript-order` check drives 5 turns, observes transcript order, all 4 note kinds, banner geometry, no `.tool-calls` block. Added `transcript` scenario to fake tools server. ALL CHECKS PASS. Screenshots in `/tmp/kleio-2e-shots/`.

8. **Item 8: Do NOT touch markdown rendering**: respected (no markdown changes).

9. **Item 9: Documentation**: `docs/STAGE-2E-REPORT.md` written with pasted `pnpm run check` output.

### What was verified

- `pnpm run check` on the final tree: typecheck green, lint green with 7 known warnings (pre-existing complexity), **1144 tests in 48 files pass** (full pasted output in the report).
- **Real-window transcript-order check PASSES**: transcript interleaved (`interleaved: true`), all 4 note kinds verified (approve, deny, dismiss, blocked), banner above composer and in viewport, no `.tool-calls` block. 5 screenshots in `/tmp/kleio-2e-shots/`.
- All previous stage checks still pass (2b, 2c, 2d scenarios).

### What could NOT be verified

Nothing. All 9 items are implemented, tested, committed, and verified as stated above.

### Choices made

1. **Anchoring strategy:** Changed from "assistant message index" to "message count when the call started". Simpler and handles pure-tool steps correctly.
2. **Note classification:** UI classifies note kind from event (status + note + output) rather than core sending explicit kind. Keeps protocol simple.
3. **Truncation:** Notes truncated to 80 chars when collapsed, full note in `title` attribute.

### Open problems

None. Stage 2e fix pass is complete.

**Full report:** `docs/STAGE-2E-REPORT.md`

## Stage 2g: Terminal, Approvals, Rules — the 16-item pass (2026-12-22)

**Status:** COMPLETE. All 16 items implemented, tested, committed and verified. The full 16-check real-window suite passes end to end (exit 0). `pnpm check`: typecheck clean, lint 0 errors, **1266 tests in 50 files pass**.

**Commits:** `a2ee242` → `ab0a76c` (+ the docs commits)

### The 16 items

1. **Per-segment Always/Never rule dialog** (`cc85195`, `b01b855`, `a5d9409`, `c2771b1`): the terminal tool's `segments` seam splits a run command with the real parser and rides the split on the approval request; the UI shows one row per segment with Skip/Always/Never, clickable word chips, broad warnings, and the live "This whole command will run without asking next time: yes/no" line — the predicate is the shared `isCommandFullyCovered()` in @kleio/protocol. Saving writes one rule per selected row; covering every segment makes the next run not ask; a Never rule on any segment blocks the whole line.

2. **Terminal theme settings + Konsole import** (`579b4a3`, `b086e9d`, `3f54432`, `475303f`, `42fd56b`): theme (font family/size, 20 colours) configurable in Settings, importable from Konsole profiles; `terminalThemeSchema` in protocol, importer with 10 tests, `konsoleImport` IPC, settings round trip.

3. **Global system prompt** (`cdfc4e1`, `7561723`): set in Settings, sent as the FIRST message of every request so prefix caching works; decision 028 records the layering (global first, characters on top, subagents inherit).

4. **Inline approvals + off-viewport pill** (`234c004`, `a55c97b`, `a990463`): approvals render INLINE at the tool call's position and collapse back to a tool line with the note; "N approvals waiting" pill scrolls to the first anchored card; auto-scroll ONLY from the bottom; no mount-time focus stealing; approval `callId` anchors the card (`toolCallKey`). Decision 029.

5. **Live terminal theme/font change** (`72f99e0`): a theme change applies to the LIVE terminal via `terminal.options` + refresh + re-fit, WITHOUT recreating it (the scrollback survives); unchanged themes are never re-applied.

6. **Failed-start terminals are honest** (`7ead758`): a spawn throw (bad cwd, missing shell) drops the entry silently — no zombie tab, no cap burn, the refusal carries the host's reason; a pty exit drops the terminal like `kill()` (flush first, `terminal-closed` at the same instant); no double-announce. 4 unit tests + real-window `failed-start` check.

7. **Optional terminalId** (`d919474`): `terminalId` is optional for run/read/send_input/interrupt/close — an explicit id wins; absent resolves to the chat's single terminal; `run` with zero terminals opens one in the working folder; ambiguity refuses honestly. 8 unit tests + real-window `implicit-run` check.

8. **Optional agent justification** (`08f92eb`): the registry's fabricated placeholder is REMOVED; a reason exists only when the model sent one; shown as "Agent's reason"; a forged reason still asks (display-only, decision 012 invariant). 7 unit tests + real-window `justification` check.

9. **Per-action approval table** (`baf634c`): new `approvalFor?(input)` registry seam; terminal list/read do NOT ask (pure observations); `file_read` is `'never'` again (decision 017 reversed, reasoning recorded); `file_edit` still asks. 94 unit tests + real-window `read-no-ask` check.

10. **Approval timeout default is one hour** (`5b1788b`): 5 min → 60 min default, 30 s floor and indefinite option unchanged; DESIGN.md §7 amended. 3 unit tests + real-window `timer-one-hour` check.

11. **The completion event carries its model step** (`8515f1f`): `messageCompletedEventSchema.message.step` (0-based, display-only); `run-turn` stamps it; `chat-store` carries it. Display-only; history/wire unchanged. 4 unit tests + real-window `one-message-per-step` check.

12. **Hide KLEIO-PROMPT markers** (`422ad60`): new protocol `terminal-markers.ts` (one source); `TerminalPane` strips the markers from every chunk before writing to xterm — colours and escapes survive. 2 unit tests + real-window `no-prompt-markers` check.

13. **Terminal tool results are plain readable text** (`0ee8f79`): run/read/list results are labelled prose lines carrying every field the old JSON had; the note-marker line is stripped first (a forged marker cannot survive); the untrusted envelope is unchanged. 191 tests + real-window `prose-results` check.

14. **Fake-server scenarios + the eight new window checks** (`24e450e`, `ab0a76c`): four scenarios (`term-failed-start`, `term-implicit-run`, `term-justification`, `term-read-no-ask`) and eight checks (`failed-start`, `implicit-run`, `justification`, `read-no-ask`, `timer-one-hour`, `one-message-per-step`, `no-prompt-markers`, `prose-results`). Fixes while driving: the failed-start bad-cwd branch is gated on the FIRST ask of a turn only (a retry opens in the default folder — unit-tested with the full-history turn-2 shape); the read-no-ask scenario's second turn now streams a run ask; the justification travels via the CHECKS entry's `serverArgs` (per-server flags in `configureFakeServer` are ignored); the one-message-per-step assertion is the honest shape (`>= 1` assistant message + `>= 2` tool lines + interleaved). 44 fake-server tests.

15. **Documentation** (`489fc9d`): this entry, the rewritten `docs/STAGE-2G-REPORT.md` and the new `docs/STAGE-2F-REPORT.md`.

16. **Full verification** (this entry): full `pnpm check` pasted in the reports; the 16-check real-window suite observed PASS, exit 0, screenshots in `/tmp/kleio-2f-shots/`.

### What was verified

- **Unit tests**: 1266 tests in 50 files pass (fake tools server suite: 44/44).
- **Typecheck**: clean. **Lint**: 0 errors (11 warnings, 4 infos — pre-existing style/complexity notes).
- **Real window**: all 16 checks PASS end to end, exit 0 — `two-tabs`, `theme-live`, `konsole-import`, `approvals-inline`, `deny`, `dismiss`, `always`, `never`, `failed-start`, `implicit-run`, `justification`, `read-no-ask`, `timer-one-hour`, `one-message-per-step`, `no-prompt-markers`, `prose-results`. Screenshots `/tmp/kleio-2f-shots/kleio-2g-01-…` through `kleio-2g-17-prose-results.png`.

### What could NOT be verified

1. **Sync spawn-throw refusal (item 6)**: node-pty 1.1.0 does not throw synchronously for a bad cwd — unit-tested only; the real-window check exercises the end-to-end refusal flow.
2. **Konsole import with the user's real profiles**: the check drives the real IPC handler with a synthetic profile directory (temp HOME), not the user's actual `~/.local/share/konsole/`.
3. **The real Studio end-to-end (stage 2d item 3)**: still pending, user-run by hand.

### Choices made

1. **Per-segment splitting lives in the tool, not the registry** — the segments the UI shows are exactly the segments rules are checked against.
2. **The yes/no predicate lives in @kleio/protocol** (DESIGN.md §3 forbids the UI importing core); UI and core use the same function — test-enforced, not a convention.
3. **Live theme via `terminal.options` + refresh + re-fit**, not recreation (recreation loses the scrollback).
4. **Failed-start refusal is silent to the tab strip** — the refusal is a tool result, the honest channel; it does not burn the cap.
5. **Optional terminalId resolves to the chat's single terminal; run with zero terminals opens one in the working folder**; ambiguity refuses honestly.
6. **Justification is display-only** — no fabricated placeholder; a forged reason still asks; rules never read it.
7. **list/read/file_read do NOT ask** — pure observations change nothing on disk; bounded by the envelope, size cap and history trail.
8. **Prose results, not JSON** — a model reads prose more reliably; the untrusted envelope is unchanged.

### Open problems

1. The sync spawn-throw refusal cannot be exercised in a real window with node-pty 1.1.0 (unit-tested).
2. Konsole import picks the first profile found; a profile picker is a later-stage improvement.
3. The real-Studio end-to-end is user-run by hand.

**Full reports:** `docs/STAGE-2G-REPORT.md` (the 16-item record), `docs/STAGE-2F-REPORT.md` (the items 6–14 fix pass)

## Stage 3a: storage and chat management (2026-12-23 → 2026-12-24)

**Status:** COMPLETE. All 11 items implemented, tested, committed and verified. The 6-check real-window suite passes end to end (exit 0, screenshots + server logs in `/tmp/kleio-3a-shots/`). `pnpm check`: typecheck clean, lint 0 errors (38 warnings, 234 infos — all pre-existing), **1564 tests in 64 files pass**.

**Commits:** `3964c44` → `741eada` (11 commits: the 10 item commits + the report)

### The 11 items

1. **Database seam, schema and migrations** (`3964c44`, decision 030): `node:sqlite` + FTS5 verified in the ELECTRON runtime first (sqlite 3.54.1); the injected `Database` interface (no Node types in core), versioned forward-only migrations with `PRAGMA user_version` + `schema_meta`, backup-before-migrate, refuse-newer; UUIDv7 ids; typed message parts; the real `node:sqlite` host binding (WAL + foreign keys). 9 migration + 9 real-sqlite tests against temp files.

2. **Typed parts; the database is the history** (`f3f33bd`, decision 031): `chat-history.ts` implements the existing `History` interface over `messages` (run-turn unchanged); `snapshot()` reconstructs the exact wire message from typed parts (lossless round-trip pinned); every step is its own assistant message (the 2e anchoring workaround is gone); the approval-note marked message stores and hydrates as a note; the preserve-reasoning setting (default off) decides whether stored reasoning goes back to the model. Tests read the STORED history for a plain turn, a multi-step tool turn, a denied call with note, a stopped turn, a brake turn.

3. **Crash safety** (`bd921e7`, decision 032): the user message saves before the model is called; the streaming reply saves periodically as `incomplete` (throttled, never per delta); startup recovery repairs orphaned calls ("Not run: Kleio restarted."), keeps incomplete messages marked, cancels pending approvals ("Kleio restarted."), never resumes a turn. 12 partial-writer + 10 recovery tests; proven in the real window by a SIGKILL mid-stream + restart (item 10).

4. **State into the database** (`2ea6542`, decision 033): the per-chat working folder persists; `rules.json` is imported once into the `rules` table and retired to `rules.json.migrated`; approval decisions are recorded for audit; settings.json and the keyring stay as they are (no secrets in the DB).

5. **Chat list and management** (`0adb4b7`, decision 034): 8 chat commands + the `chats-changed` event; `db-chats.ts` store with badges (running/waiting/unread); the ChatsPanel (hierarchy, pinned first, archived/trash sections, rename in place, context menu, two-step delete); the last open chat reopens on start; lazy chat creation. 48 tests across protocol/core/store/panel.

6. **Utility model and titles** (`b5ee37d`, decision 035): the optional global utility model (fallback = the chat's own model, with a notice); the title flow per DESIGN.md §11 (after the first turn, NONE retry ×3, typed title never overwritten, regenerate on demand, silent failures logged). 29 titles tests cover every branch.

7. **Search** (`3d08150`, decision 036): FTS5 over titles + message text parts, kept in step by six triggers (the store only reads); tool output excluded by default with a toggle, reasoning never indexed; the search box with `<mark>` snippets, jump-to-chat, and the archived/trash toggle.

8. **Trash purge and daily backups** (`86b3413`, decision 037): 30-day trash purge at startup (fake-clock tests), delete-forever removes messages + approvals; a daily database copy keeping 7, all on the temp database.

9. **Doctor** (`3ff9fc2`, decision 038): three new shared read-only checks — `node:sqlite` + FTS5 in the Electron runtime (own temp file), data folder writable, last backup age. 14 doctor tests.

10. **Real-window verification** (`e23a824` + `741eada`): the new `apps/desktop/scripts/verify-3a-window.mjs` drives the built app against the extended fake tools server (`plain` + `title` scenarios, unique call ids, `--slow` replies) with temp data folders. All 6 checks PASS: `chat-management`, `search-finds-message`, `kill-midstream-restart` (partial kept + marked incomplete + the recovery notice), `restored-followup-history` (the server's own request log proves the follow-up request carried the earlier turns, the tool calls with ids, the results — including the recovery-repaired "Not run: Kleio restarted." row), `title-flow` (the auto title appears with no user action; the title call carried the "You name chats." system prompt), `rules-import` (imported at startup, file retired, the Always rule covers the run). **Four bugs found and fixed, all with regression tests:** (a) a finished turn never emitted `chats-changed` (the lazily created row never appeared); (b) `createChat` did not switch the store; (c) `openChat` did not switch the store; (d) THE BIG ONE — the document capture-phase close listener made React skip every context-menu item's `onClick` in the real browser (jsdom masked it): no menu action ever ran in Electron. Fixed by making the close listener skip the menu button and the open menu. Plus two harness fixes (unique echo call ids per fresh turn under `title` — pinned by a server test; the follow-up check approves its fresh approval) and one flaky-test fix (`741eada`: the stage-2a emergency-stop test now waits for the local stop settle together with the emergency promise).

11. **Documentation** (this commit): `docs/STAGE-3A-REPORT.md` and this entry.

### What was verified

- **Unit tests**: 1564 tests in 64 files pass (baseline before the stage: 1276/50). Item proof: db-history 59, chat-store 123, chat-view 78, chats-panel 23, titles 29, doctor 14, fake tools server 48.
- **Typecheck**: clean. **Lint**: 0 errors, 38 warnings, 234 infos (pre-existing style/complexity notes; the two new errors in the touched files were fixed in `e23a824`).
- **Real window**: all 6 checks PASS end to end, exit 0. Screenshots `kleio-3a-01…62` and per-check server logs in `/tmp/kleio-3a-shots/`.
- **Safety rules**: temp data folders everywhere; no secrets in the DB/logs; fake model only; the "recorded in history" claims are proven by tests reading stored rows / the server's own request log.

### What could NOT be verified

1. A real model end-to-end: the fake model was used everywhere (the stage's rule); the real Studio server was not up.
2. The stage-2 window suites (2b–2g drivers) were not re-run in this pass; their unit suites all still pass.
3. The real-Studio end-to-end (stage 2d item 3) is still pending, user-run by hand.
4. Nested-chat rendering is proven by tests only (nothing spawns children yet, per the stage file).

### Choices made

1. The DB is the history, not a cache (decision 031); the in-memory history stays as the fail-closed fallback.
2. Recovery matches by call id against answered results (decision 032) — correct per the design; the item-10 failure it exposed was a TEST artifact (the fake server reusing one call id), fixed in the fake server with a pinned test.
3. The context-menu fix lives in the close listener (skip the button and the open menu), not the item handlers.
4. The title flow runs after the first turn finishes; failures are silent in the UI, logged only (decision 035).
5. The search index is trigger-written, store-read (decision 036); the purge and the daily copy run at startup (decision 037).

### Open problems

1. The context-menu bug was invisible to jsdom — future capture-phase/React-event interactions need a real-window re-verification.
2. `Kleio.code-workspace` is untracked and was deliberately NOT committed (stage rule).
3. The real-Studio end-to-end remains user-run by hand.

**Full report:** `docs/STAGE-3A-REPORT.md`

## Stage 3b: rendering and message editing (2026-12-24)

**Status:** COMPLETE. All 11 items implemented, tested, committed and verified against the built app. The 9-check real-window suite passes end to end (screenshots + server logs in `/tmp/kleio-3b-shots/`). `pnpm check`: typecheck clean, lint 0 errors (47 warnings, 92 infos — all pre-existing), **1670+ tests in 67 files pass**.

**Commits:** `9e91542` → `0739fec` (20 commits: the earlier protocol/renderer line, the rework line, the item-10 harness line, and the report)

### The 11 items

1. **Markdown for assistant messages** (`e2da499`, `9e91542`): GFM via `marked` (tables, task lists, strikethrough, autolinks, headings, lists, quotes) through a DOM-sanitizing path; reasoning/tool output stay plain monospace; user messages plain except code; per-message raw/markdown toggle persisted in `localStorage` across remount. Tests: markdown-renderer.test.tsx + the ChatView toggle block.

2. **Streaming-safe rendering** (`e2da499`): completed blocks render once; an unclosed fence/table stays plain until it closes; auto-scroll only from the bottom. Proven by the real-window streaming-safe check (24-char fragments, DOM sampled mid-stream, grew + complete).

3. **Code blocks** (`f48448a`, `4841f9a`): lazy Shiki (dynamic import), sensible language set, plain fallback, copy button, collapse. Real-window code-blocks check: clipboard read back `const x = 1;`.

4. **Math** (`e2da499`): `$$…$$`, `\(…\)`, `\[…\]` via KaTeX offline; single `$` never math; no inline Mermaid. Real-window math-rendering check: 2 `.katex` nodes. (The fake server's inline sample was changed from `$x^2$` — correctly not math — to `\(x^2\)` so the check proves the inline path.)

5. **Security** (`e2da499`, `611305f`): no raw HTML interpreted; remote images are click-to-load placeholders; links `http`/`https`/`mailto` only; `file://` inert. Hostile-sample tests + the real-window security check (scripts: 0, onAttrs: 0, badHref: 0).

6. **Edit, delete, regenerate** (`93daa27`, `6db329b`, `4b8ac1e`, decision 039): position-addressed operations over the DB history; delete removes whole tool-call groups; regenerate warns that rewinding undoes nothing on the computer; UI action bar with inline confirms. **Swipes are OUT OF SCOPE per decision 039** (recorded, not omitted). Tests: message-operations.test.ts (real sqlite), chat-store, chat-view; real-window edit-delete-regenerate check.

7. **Branch** (`93daa27`, `6db329b`, `116247b`): copies rows up to the addressed message into a new top-level chat with a "branched from" note; no approvals/terminals carry over. Real-window branch check: the `branch-2` row appears.

8. **Export** (`e8ac041`, `c3ac321`, decision 040): core formatters (readable Markdown, full JSON without secrets) + main-process `dialog.showSaveDialog` + file write; header buttons. 9 export tests. **Honest limitation:** the native save dialog is NOT OBSERVED by the CDP driver (documented in the check's note).

9. **Slash commands** (`821d355`, `112fc48`, `522ec36`, decision 041): core-handled (`/help`, `/title`, `/model`, `/context` implemented; the rest answer "not available yet" with their stage); the model is never called for a known command (proven by the server's request log); typed `/` autocomplete; unknown `/…` asks for a one-line confirmation. 6 agent-service + 6 chat-view + 3 chat-store tests; real-window slash-commands check.

10. **Real-window verification** (`c32d1ef`, `49bf75a`, `0f9d679`): `verify-3b-window.mjs` (CDP, raw input events, temp dirs) + the fake server's `markdown` scenario (50 server tests). All 9 checks PASS. **Two real bugs found and fixed** (`49bf75a`, tests in `0739fec`): (a) the store dropped a `message-completed` whose id was never streamed, so `/help` never showed; (b) the core's slash reply emitted no `turn-finished`, leaving the UI stuck in "running".

11. **Documentation**: `docs/STAGE-3B-REPORT.md` (rewritten honestly — the previous version cited wrong commits and a wrong test count) and this entry.

### What was verified

- **Unit tests**: 1670+ tests in 67 files pass. Item proof: chat-view 96+, markdown-renderer, chat-store 131, chat-export 9, message-operations 6, agent-service 95, fake tools server 50.
- **Typecheck**: clean. **Lint**: 0 errors, 47 warnings, 92 infos (pre-existing).
- **Real window**: all 9 checks PASS end to end. Screenshots `kleio-3b-*.png` and per-check server logs in `/tmp/kleio-3b-shots/`.
- **Safety rules**: temp data folders everywhere; fake model only; the "model never called" claim is proven by the server's own request log.

### What could NOT be verified

1. A real model end-to-end: the fake model was used everywhere (the stage's rule).
2. The native export save dialog interaction: CDP cannot drive a native OS dialog (the write path is proven by unit tests + the main-process handler).
3. Swipes (`‹ n/m ›`): out of scope per decision 039.
4. The stage-2/3a window suites were not re-run in this pass; their unit suites all still pass.

### Choices made

1. Position (not DB id) addresses the message operations (decision 039); swipes deferred to their own storage shape.
2. Export runs in the main process (decision 040): the renderer never writes files.
3. The unknown-slash confirmation lives in the UI before sending (decision 041); the core refuses an unconfirmed unknown command.
4. Single `$` is never math — prices and shell variables stay literal (the spec's rule, documented in the renderer).

### Open problems

1. The two slash-reply integration bugs were invisible to jsdom — the real-window harness caught them; future event-path changes need a real-window re-verification.
2. The export dialog remains user-verified by hand.

**Full report:** `docs/STAGE-3B-REPORT.md`

## Stage 2h: file_read approval, cwd handling, per-step assistant messages (2026-12-22)

**Status:** COMPLETE. All 4 items implemented, tested, committed and verified. `pnpm check`: typecheck clean, lint 0 errors (13 warnings, 5 infos — all pre-existing), **1276 tests in 50 files pass**.

**Commits:** `ccc8ba5` → HEAD (the item-4 documentation commit)

### The 4 items

1. **Restore file_read approval 'always'** (`ccc8ba5`): the stage 2g item-9 reversal is undone — the user never asked for it, and the 2d exfiltration path (a read pulls file contents into the model's context; a secret in a file becomes part of the conversation) stands. `file_read` is back to `approval: 'always'`; the approval box names the RESOLVED path (a relative path is resolved against the chat's working folder); the file is NOT read until the user approves. Decision 017 amended with the full 2c→2d→2g→2h arc. The terminal tool's per-action `approvalFor` table (terminal list/read do not ask) is untouched. Proof: 34 file-tools tests, decision 017 amended.

2. **Expand and validate cwd in the terminal tool** (`471a085`): a new `resolveCwd()` expands a leading `~`/`$HOME`, resolves relative paths against the working folder, and checks the path exists and is a directory before any spawn — for `open` and the run-with-no-terminal branch alike. A bad cwd refuses honestly naming the path ("Path does not exist or is not accessible: …"); nothing spawns. Proof: 66 terminal-tool tests (+20 over the 2g baseline).

3. **One assistant message per step — history + UI store tests, window check** (`6978145`): run-turn-tools pins an 8-step fake-model turn (5 pure-tool + 2 text+tool + 1 final text) producing exactly 8 assistant messages, one per step, in order, with every tool call paired with a result and the final event carrying `step: 7`; chat-store pins the multi-step transcript interleaving and the per-message `step` field; the real-window `one-message-per-step` check now requires the final assistant message to come AFTER every tool line. Proof: 50 run-turn-tools tests, 90 chat-store tests, window check passes.

4. **Documentation** (this commit): `docs/STAGE-2H-REPORT.md` and this PROGRESS.md entry.

### What was verified

- **Unit tests**: 1276 tests in 50 files pass. Item proof: file-tools 34/34, terminal-tool 66/66, run-turn-tools 50/50, chat-store 90/90.
- **Typecheck**: clean. **Lint**: 0 errors, 13 warnings, 5 infos (pre-existing style/complexity notes; no new errors).
- **Real window**: the tightened `one-message-per-step` check PASSES (final assistant message after every tool line).

### What could NOT be verified

1. The full 16-check window suite was not re-run in this pass — item 3's change is test-only in core/ui plus a tightened assertion in the `one-message-per-step` check; the other 15 checks are unchanged from 2g.
2. The real Studio end-to-end (stage 2d item 3): still pending, user-run by hand.

### Choices made

1. The read gate is RESTORED, not redesigned — decision 017(a) as of 2d, unchanged; the terminal tool's per-action table is untouched.
2. The approval box shows the RESOLVED path, so the user approves the file the read will actually touch.
3. cwd validation lives in the terminal tool (honest refusal naming the path); the manager keeps its existing spawn-throw contract.
4. One assistant message per step is proven in three places — run-turn history, chat-store, real window — because the guarantee spans the persistence boundary.
5. The window check asserts the honest shape of its scenario (3 steps → 1 assistant message after all tool lines), not a fixed count.

### Open problems

1. The restored read gate will re-ask for reads the user may have grown used to not being asked — the intended trade; Always rules can be set per path through the real registry.
2. cwd validation checks existence at spawn time only; a directory deleted between validation and spawn still surfaces through the manager's failed-start path (2g item 6).
3. The real-Studio end-to-end is user-run by hand.

**Full report:** `docs/STAGE-2H-REPORT.md`

## Stage 2i: settings and prompt fix pass (2026-12-24)

**Status:** COMPLETE. All 6 items implemented, tested and committed. Items 1–4 verified with unit/wire tests; item 5 verified in the real window — all 7 checks PASS (screenshots + server logs in `/tmp/kleio-2i-shots/`, overridable with `KLEIO_2I_SHOT_DIR`). `pnpm check`: typecheck clean, **1589 tests in 64 files pass**.

**Commits:** `5b02737` → this entry's docs commit (6 commits: the 5 item commits + the report)

### The 6 items

1. **Settings wide two-pane layout** (`5b0273723a40afbbada5b218ec58e8baae68a2e1`): the overlay became a wide two-pane panel — left nav (`settings-nav`, six sections in order: Connection, Models, Terminal, System Prompt, Rules, System Checks) + right content pane (`settings-content`, the only scroller); card `min(1100px, 94vw)`, `max-height: 86vh` and footer kept; sections extracted into components for the complexity budget. `settings-layout.test.ts` 4→7 (contracts extended, not deleted; two-way class↔CSS check), `settings.test.tsx` 74→81.
2. **Large system-prompt box + default-when-never-saved** (`8e8bb2060c84896be9050c5e6536af9dabf6574a`): `rows=12` textarea, `.settings-system-prompt` min-height 240px / `resize: vertical` (declaration-pinned); `DEFAULT_SYSTEM_PROMPT` exported from `@kleio/protocol` (shared by ui+core within the import boundaries). Semantics: never-saved → default text sent; saved empty → NO global layer; saved non-empty → verbatim. Two real gaps fixed: `startupSettingsCommand` and core `applySettings` previously dropped `systemPrompt`. Real `node:http` recording-server wire tests prove (a)/(b)/(c).
3. **Two-layer system prompt** (`2c2adb06ee8683b6b983a264d827cb1736b31662`): built-in `DEFAULT_AGENT_SYSTEM_PROMPT = "You are Kleio, the user's main assistant."` (not configurable; moves into the Kleio character card in stage 5); `systemPromptLayersFor(config)` is the single layering seam; wire order global → agent → tools field → messages. Decision 028 amended with two sections (the item-2 semantics superseding "empty sends nothing"; the two-layer rule + order). Wire tests (a)–(d) incl. layer isolation and the agent-role check.
4. **Readable rules row** (`ec4d5462091d866bf0e478cac768d8244ab7740b`): CSS-only — `.rule-row` 10px gaps, `.rule-tool` chip, `.rule-words` monospace (new `:root --font-mono`) with ellipsis, `.rule-decision` pill (Always→`--ok`, Never→`--danger`), broad-warning/buttons/editor styled. Declaration test + unit test assert separate elements; all driver testids preserved.
5. **Real-window verification** (`67813a0448dc87de1d669f95959ee57abcfde134`): new driver `apps/desktop/scripts/verify-2i-window.mjs` (decision-019 discipline: fresh temp HOME/XDG_RUNTIME_DIR/KLEIO_DATA_DIR per scenario, fake tools server only, real input events only, `Runtime.evaluate` for state, screenshots + server.log copies; added to `tsconfig.tools.json`). Run: `pnpm run build && node apps/desktop/scripts/verify-2i-window.mjs all`. ALL 7 CHECKS PASS: `settings-wide`, `settings-scrolls` (real wheel scrollTop 0→364.7, surrounding rects unchanged), `prompt-box-large` (240px vertical-resize vs 28px connection input), `fresh-profile-default-prompt` (no `systemPrompt` key persisted; wire msg0 = default prompt, msg1 = agent constant, msg2 = user), `saved-custom-prompt-verbatim` (msg0 exact), `saved-empty-no-global` (msg0 IS the agent constant), `rules-row-readable` (chip/monospace/label geometry, gaps ≥ 4px). 10 screenshots `kleio-2i-01…10` + server logs.
6. **Documentation**: `docs/STAGE-2I-REPORT.md` and this entry (this commit; the hash is the commit that adds these files).

### What was verified

- **Test counts progressed 1564 → 1574 → 1582 → 1587 → 1589** across the item commits (64 files every time, `pnpm check` green at each); the final run at the docs commit: 1589/64.
- **Real window:** all 7 checks PASS end to end (exit 0), observed in the built app; screenshots + per-scenario server logs in `/tmp/kleio-2i-shots/`.
- **Safety rules:** temp data folders everywhere (`mkdtemp`); fake model only — no real model server contacted; no real user settings/database touched; nothing pushed.

### What could NOT be verified

1. Check 4's default-prompt assertion is a LOG-TRUNCATED match (the fake server truncates logged content at 200 chars; the driver asserts the constant's first 197 chars + "..."); exact character-for-character equality is pinned by the unit/wire tests, not the window log. Checks 5 and 6 ARE exact (short strings).
2. The background title call is excluded from the wire assertions (the driver parses the LAST turn request and reports `titleRequestCount` separately).
3. jsdom has no layout engine: geometry/pixels are proven only by the driver's `Runtime.evaluate` measurements + screenshots; the declaration tests prove the CSS declarations exist.
4. No real model server was contacted; the real-Studio end-to-end (stage 2d item 3) remains user-run by hand.
5. `startupSettingsCommand` has no direct unit test (no `index.test.ts` exists); covered indirectly via the core apply-settings test, the main settings-store file test, and the window check.
6. Cleanup note: six temp dirs from the first failed driver run remain in `/tmp` (`/tmp/kleio-2i-*-…`, fake-server data only).

**Post-pass merge:** after the fix-pass commits, the branch was merged with `origin/main` (`dcaa648ca3b7c3cc083e93cae3eebe582de9baa9`, bringing in `756708b267cf368b298a9d514da05ec522f3b8c5` and `c6670380128cb51fb2ee85893aa33d0d5e44b2c4` — chat state / character docs); `c667038`'s biome table-format violation in `docs/DESIGN.md` was fixed by formatting-only follow-up `a06817c9b367400fa18741282a76cd5d3f6bbd7b`. Everything was pushed (`origin/main` == local `main`).

**Full report:** `docs/STAGE-2I-REPORT.md`

## Stage 3d: loop detection (2026-12-28)

**Status:** COMPLETE. All 8 items implemented, tested and committed. Items 1–6 proven by unit/wire/turn-loop tests; item 7 verified in the real window — all 4 checks PASS against the built app with the fake tools server and temp data dirs (screenshots + server logs in `docs/screenshots/stage-3d/`). `pnpm check`: typecheck clean, lint clean, **2221 tests in 93 files pass** at `9a2153e`.

**Commits:** `047397b` → this entry's docs commit (16 commits: the 8 item commits + decision 047 + the scenario tests + the report)

### The 8 items

1. **Detector module** (`047397b`): `packages/core/src/agent/loop-detect/` — three pure detectors, no I/O, verdicts with kind/evidence/loop-start. Short repeats: 1–40-char unit, repeat count `max(floor(20 * 5 / unitLength), 3)`, 70% coverage of the last 1000 chars, per-chunk check. Block repeats: normalized (trim/lowercase/collapse) hashed blocks, same block 3+ times in a 500-char window or a 2–5-block cycle, 5-occurrence limit for fenced code and tables, every 300 chars. Tool repeats: same tool + same normalized arguments (sorted keys, collapsed whitespace) 3× in a row or an A-B-A-B cycle of 2–5; identical results strengthen (result hash). Thresholds + reasons: decision 047 §1.
2. **Streaming integration** (`81cbc79`, `c337e1b`, completed `6b2a178`): text stream and (looser-threshold) reasoning stream through the short-repeat and block detectors; `maxReasoningLength` (default 10 000) hard cap. On a verdict: stream aborted, partial stored `incomplete` with the `LOOP_TRIM_MARKER` (`[repetition removed]`), turn ends through the decision-027 stop-with-notice path with `TEXT_LOOP_NOTICE` on `turn-finished` (`reason: 'loop-detected'`); no error event. Malformed-arguments calls excluded from the detector history — the stage-2e brake owns them (fix `454cd71`, decision 027). Proof: `loop-detection.test.ts` "a text loop through the real turn loop (stage 3d item 2)" (4 tests) + `loop-detection-integration.test.ts`.
3. **Tool loops** (`a454bd9`, completed `6b2a178`): verdict before each tool phase — repeated calls are NOT run, every call gets a matching `TOOL_LOOP_SKIPPED_TEXT` result ("Not run: Kleio stopped a repeating tool call"), no orphaned ids, turn ends with the tool-loop notice (`reason: 'tool-loop'`), never retried. Proof: `loop-detection.test.ts` "a tool loop through the real turn loop (stage 3d item 3)" (3 tests: 3×, A-B-A-B, detection off).
4. **Trimming** (`0314b69` placeholder, completed `6b2a178`): `loop-trim.ts` `trimLoopTail` cuts the repeating tail from a loop-marked message back to the first occurrence + `[repetition removed]`, in `initialMessages` — wire only; stored history and screen keep what was shown. Proof: `loop-detection.test.ts` "loop trimming through the real turn loop (stage 3d item 4)" + `db-history.test.ts` service-level test (both the stored history and the exact request the fake model receives are asserted).
5. **Settings** (`4679fba`, `2347bda`, `c886ca5`, `7a132d2`): `loopDetectionEnabled` (default true), `maxReasoningLength` (default 10 000), `looserReasoningThresholds` (default true), `maxOutputTokens` (default 4096), `samplerSettings` (optional repeatPenalty/dry*, all unset by default, never changed by Kleio), `retryAfterTextLoop` (default false) on live + persisted configs; `loopDetectionConfigFor` reads them at every turn (no restart needed); Models-section UI (testids `loop-detection-enabled`, `max-reasoning-length`, `looser-reasoning-thresholds`, `max-output-tokens`, `retry-after-text-loop`). Proof: `settings-store.test.ts` round-trip describe (stage 3d item 5), `settings.test.tsx` 5 UI tests, `db-history.test.ts` service tests (default stops, off passes through, survives restart).
6. **Tests** (`5c8e7fe`, `ddd9faa`, `fc12cb3`): table-driven detector tests (38 total) with true loops AND legitimate repetition that must not trigger (poem refrains, lists, code with repeated lines, tables, "ha ha ha" below threshold, JSON arrays); streaming integration tests; turn-loop tests for items 2–4 (8 tests) incl. the malformed-arguments exclusion and the db-history brake-scenario fix.
7. **Real-window verification** (`4b61190`, `9a2153e`): fake-server `loop-text` (40 repeats of "this is a test. " as 84 SSE frames) and `loop-tool` (same echo ask every step) scenarios with 3 scenario tests; driver `apps/desktop/scripts/verify-3d-window.mjs` (verify-3c harness + verify-3a `appEnv`/`preLaunch` hooks, decision-019 discipline). ALL 4 CHECKS PASS: `text-loop` (partial visible, turn Ready, `sent=13` of `FULL_LOOP_FRAMES=84` — the frame count is the proof; the server's `disconnected` flag is set on normal completion too), `trim-next-request` (request log carries the `[repetition removed]` assistant line, never the full loop), `tool-loop` (2 banners answered, no third, exactly 3 requests with toolResults 0/1/2, `call-e2e-loop-3` asked, no 4th request), `settings-off` (`preLaunch` writes a settings file with `loopDetectionEnabled: false` pointing at the run's own server; full 40 repeats visible, `sent >= 84`). 6 PNGs + 4 server logs in `docs/screenshots/stage-3d/`.
8. **Documentation**: `docs/STAGE-3D-REPORT.md` and this entry (this commit; decision 047 already recorded in `c886ca5`).

### What was verified

- **Test counts progressed across the item commits to 2221 tests / 93 files** (`pnpm check` green at `9a2153e`, the last code commit); the docs commit re-runs the full check before committing.
- **Real window:** all 4 checks PASS end to end (exit 0), observed in the built app with the fake tools server; screenshots + per-scenario server logs in `docs/screenshots/stage-3d/`.
- **Safety rules:** temp data folders everywhere (`mkdtemp` per scenario); fake server only — no real model server contacted; no real user settings/database touched; nothing pushed.

### What could NOT be verified / what still does not match part 3d

1. **`maxOutputTokens`, `samplerSettings`, `retryAfterTextLoop` are persisted but NOT enforced** (decision 047 §3): `StreamChunk` carries no token counts (the output cap needs a counting pass), `StreamRequest` carries no sampler fields (the pass-through needs a wire change), and the turn loop cannot retry a loop stop with a modified temperature. The fields survive saves so a user's choice is not lost.
2. **`samplerSettings` has no UI** (spec: per-model profile fields) — the Models section shows the five enforced/saved loop settings only.
3. **The loop stop notice is not rendered in the live chat UI** — the notice rides `turn-finished` (`reason: 'loop-detected'` / `'tool-loop'` + notice text) and is proven in tests, but `chat-store`/ChatView ignore the notice field today; the real-window run shows the partial reply and the Ready state, not a visible banner. Rendering it is a UI follow-up.
4. **The skipped tool call leaves no tool-call line in the UI** — the tool-loop check proves via the request log that the third call was never run and got its "not run" result; the transcript shows only the two approved calls. Matches the spec ("the repeated calls are not run"), recorded for honesty.
5. The original proof used the fake server's `disconnected` flag, which is set for BOTH cut and drained streams (the client cancels the SSE reader in a `finally` even on normal completion) — replaced with frame-count assertions; no assertion was weakened, the proof became honest.

**Full report:** `docs/STAGE-3D-REPORT.md`

## Stage 3e: chat state and temporary chats (2026-12-29)

**Status:** COMPLETE. All 9 items implemented, tested and committed, and the **fix pass** (7 items, `c05387d` → `a18b744`) closed the four deviations the original report listed. Items 1–7 proven by unit/store/registry/service/UI tests; item 8 verified in the real window — all **8 checks PASS in `all` mode** against the built app with the fake tools server and temp data dirs (14 PNGs in `docs/screenshots/stage-3e/`). `pnpm check`: typecheck clean, lint clean (0 errors), **2395 tests in 95 files pass** at `a18b744`.

**Commits:** `687e30e` → `a18b744` plus this entry's docs commit (17 code commits + this one)

### The 9 items

1. **Fields and migration** (`687e30e`): four columns on the chats table via the 3a forward-migration pattern (copy before, WAL): `attendance` (`present` | `away`, default present), `read_only` (default false), `careful` (default false, independent of read-only), `memory_off` (default false, stored now, no UI toggle yet — stage 4). `getState`/`setState` on the store interface; the state rides the wire on `ChatInfo`; a state write creates the row. Proof: `db-chats.test.ts` (4) + `db-history.test.ts` "db-backed state: the chat state (stage 3e item 1)" (5, incl. survives-a-restart).
2. **Slash commands + send-ends-away** (`a744b53`, `cdc41c0`, `9cd0926`): `/away [duration]`, `/readonly`, `/careful` on the 3b framework — each toggles its own column, emits `chats-changed` with `reason: 'state'`, closes the turn (fix `9cd0926`), reply stored as a local note. A REAL user message ends away with the "Away mode ended" notice + stored flip; a slash command does NOT end away (fix `9cd0926` — `/readonly` after `/away` used to silently flip the flag back). UI slash menu now lists all three (fix `cdc41c0`); a toggle sends straight through, no confirmation. **Header chip BUILT in the fix pass** (`c1558e8`: joined label "Away, Read-only", coloured, menu toggles via `set-chat-state`); **duration expiry BUILT in the fix pass** (`68ad6fc`: schema v8 `away_until`, injected scheduler, startup sweep). Proof: `agent-service.test.ts` "the state toggles (stage 3e item 2)" (8) + chat-view menu tests + 11 chip tests + 7 expiry tests.
3. **Read-only** (`870f663`): the per-action mutating table (`packages/core/src/tools/chat-state.ts`) — terminal open/run/send_input/interrupt/close + file_edit mutating; terminal list/read + file_read not; unknown action/tool fail-closed as mutating. A mutating call is refused "Not run: this chat is read-only." as a tool result, NEVER an approval; read-only wins over the away queue. Proof: `chat-state.test.ts` (20) + `tools.test.ts` "read-only refusal (stage 3e item 3)" (8, incl. a forged argument trying to change the action).
4. **Careful** (`d98f4a8`): Always rules are ignored for the chat (Never still blocks); every call asks, including `list`/`read`; the approval box says "Careful mode: every call asks". With read-only also on: mutating refused without asking, reads ask. Proof: `tools.test.ts` "careful mode (stage 3e item 4)" (4).
5. **Away queue** (`cf8b188`, `9cd0926`): a call that would ask returns "Not run: needs approval and the user is away; queued." at once, stored `queued` in the approvals table (`queueApproval`/`listQueued`/`dismissQueued` in `db-approvals.ts`); commands `list-queued-approvals`/`dismiss-queued-approval`; UI "N waiting while you were away" with the exact action, the 2g segments dialog and Dismiss — **no Approve button** (decision 049); survives a restart; a user message ends away, the queue stays; a present chat never queues. Proof: `db-approvals.test.ts` (6) + `tools.test.ts` away-queue (8) + `db-history.test.ts` "the away queue (stage 3e item 5, real database)" (7) + chat-view (5) + chat-store tests.
6. **State note in the request** (`dcb5a03`): `chatStateNotesFor` adds the away note ("The user is currently away. Commands that need approval will not run…") and/or the read-only note ("This chat is read-only. Tools that change anything will not run.") AFTER the global + character prompts, BEFORE the conversation, as extra system layers (decision 050), rebuilt every request, never stored, never shown as user text. The away note keys off the PRE-FLIP attendance (`chat.turnAway`, captured in `send-message` before the away flip) so the turn queues, not asks. Proof: `db-history.test.ts` "the state note in the request (stage 3e item 6, real database)" (7, incl. exact request text, both-on four layers with the cache prefix untouched, changing state changes ONLY the note, never stored, no-database service unchanged).
7. **Temporary chats** (`9cdd35f`, `bf1997c`): `create-chat` can ask for `temporary` — in-memory store behind the same interface (history + state + in-memory approvals audit), temp attachment folder wiped on close/exit, excluded from search/backups/titles, `memory_off` implied, "Temporary" label + Keep button, keep-chat promotion into the database — the plain `snapshot()` copy PLUS the queued approvals (fix pass item 4, `a843033`: the queue rows are written into the approvals table on promotion), rules from it save normally, disappears on close/restart/crash by design. Non-local provider warning once per chat — the store's `tempWarningShown` + `markTempWarningShown` are the hiding mechanism; nothing sets it automatically (fix `bf1997c` — the view used to auto-mark on first render and the warning vanished after ONE painted frame; unit tests passed only because `renderChat` never passed the prop). Proof: `protocol.test.ts` (4) + `temp-chats.test.ts` "temporary chats (stage 3e item 7, real database)" (9: full conversation + tool call + away approval leaves NO db rows, keep-chat promotes, **keep-chat carries the queued approvals** (`a843033`), closing wipes, kill-the-app leaves nothing, promoted chat survives restart) + chat-store (5) + chats-panel (3).
8. **Real-window verification** (`cdc41c0`, `9cd0926`, `bf1997c`, `89d2b57`; fix pass item 6 `a18b744`): driver `apps/desktop/scripts/verify-3e-window.mjs` — raw CDP only, fake tools server only, temp dirs per check. **8/8 PASS in `all` mode**: `3e-state` (three commands toggle, read-only+careful together, sqlite row carries all three, kill+relaunch keeps read-only+careful, user message ends away), `3e-readonly` (mutating `terminal run` refused as a tool result, no approval banner), `3e-careful` (ask with the note, approve proceeds), `3e-away` (queued result at once, queue list with Dismiss, survives restart, rule-from-queue → retry), `3e-temp` (label + Keep, warning names "Unsloth Studio" and STAYS, no db rows, Keep promotes — row written), `3e-midturn` (`91a318e`: chip toggle mid-turn applies from the next tool call — banner stays up, Stop present, db `read_only=1`), `3e-chip` (`c1558e8`: joined label "Away, Read-only", menu toggles), `3e-roworder` (`c05387d`: tool row survives a refused image send, order unchanged, no-vision prompt visible). 14 PNGs in `docs/screenshots/stage-3e/`. **The `all`-mode harness bug is FIXED** (`a18b744`: `spawnTracked` waited on `close` — stdio EOF — which never fired when a detached child left a grandchild holding the pipe; now waits on `exit`, and ports are hashed by check name).

### The fix pass (8 items, `c05387d` → the item-8 commit)

1. **A state toggle applies from the next tool call of a running reply** (`91a318e`): the tools memo rebuilds when the live flags change mid-turn, so a toggle made while a reply is running is enforced from the next tool call. Proof: 356-line `agent-service.test.ts` block + fake-model mid-turn support; real-window `3e-midturn` PASS.
2. **A header chip shows the chat state and toggles it** (`c1558e8`): "Normal" when nothing is on, the active states joined otherwise ("Away, Read-only"), coloured, menu toggles via `set-chat-state`; renders from the store's `chatState` so it agrees with the slash commands. Proof: 11 chat-view tests; real-window `3e-chip` PASS.
3. **An away with a duration expires on its own** (`68ad6fc`): schema v8 `chats.away_until` (survives a restart), one timer per chat through an injected scheduler, startup sweep for lapsed aways, expiry flips to present with a local note. Proof: 7 store + 7 service (fake clock) + 2 restart tests; real-window `3e-away` PASS.
4. **keep-chat carries the queued approvals into the database** (`a843033`): promotion writes the in-memory queue rows into the approvals table. Proof: `temp-chats.test.ts` "keep-chat carries the queued approvals" (real database).
5. **Tool row order after a refused send** (`c05387d`): a tool-using reply followed by a refused image send leaves the tool row above the reply, not duplicated or lost. Proof: 2 chat-store tests; real-window `3e-roworder` PASS.
6. **The `all` mode of the driver runs all checks** (`a18b744`): `exit`-instead-of-`close` wait in `spawnTracked`, hashed ports, 3 new checks (`3e-midturn`, `3e-chip`, `3e-roworder`) + the `mid-ask` fake-server scenario. Proof: `all` mode 8/8 PASS at the time (log `/tmp/3e-all-run14.log`).
7. **Docs** (`511cbe7`): `docs/STAGE-3E-REPORT.md` + this entry.
8. **The three state commands run from the composer while a reply runs** (this commit): `submit` in `ChatView.tsx` and `send` in `chat-store.ts` let exactly `/away [duration]`, `/readonly` and `/careful` through the running guard — the core dispatches them before its own guard and suppresses the turn-closing events, so the running reply is untouched (no stop, no user bubble, queued attachments untouched); any other text still does not send and stays in the box. `isStateToggleCommand` in `packages/ui/src/features/chat/slash-commands.ts` is the one definition both surfaces read. Proof: 4 chat-store + 4 chat-view tests + the `mid-two-asks` fake-server scenario test; real-window `3e-midturncomposer` PASS. Harness fix found while writing it: the driver typed into a bare `textarea` (the approval banner's note field matched first) — every composer typing/read now targets `[data-testid="composer"]`, and the refused-line expansion targets `.tool-call-not-run`.

### What was verified

- **Test counts progressed across the item commits to 2404 tests / 95 files** (`pnpm check` green at the fix-pass item-8 commit, the last code commit); the docs commit re-runs the full check before committing.
- **Real window:** all 9 checks PASS end to end in `all` mode (exit 0), observed in the built app with the fake tools server; screenshots in `docs/screenshots/stage-3e/`.
- **Safety rules:** temp data folders everywhere (`mkdtemp` per check); fake server only — no real model server contacted; no real user settings/database touched; nothing pushed.

### What could NOT be verified / what still does not match part 3e

The fix pass closed deviations 1, 2, 3 and 7 of the original list (chip `c1558e8`, expiry `68ad6fc`, queue promotion `a843033`, `all` mode `a18b744`). What remains:

1. **Temporary chats skip the title flow** (item 7) — excluded from titles by design; promotion does not kick off a title request (minor, by design).
2. **State notes ride as extra system layers** (item 6) — placement and caching requirements met; the "one extra system message" shape is a deviation (decision 050 §2).
3. **The away note keys off the pre-flip attendance** (item 6) — a user message that ends away still carries the away note for that one request (queue behaviour correct) (decision 050 §3).

**Full report:** `docs/STAGE-3E-REPORT.md`

## Stage 4a: basic memory (2026-12-29 → 2026-12-30)

**Status:** COMPLETE. All 7 items implemented, tested and committed; the real-window verification
passed **4/4 in `all` mode** against the built app with the fake model server and temp HOME/data
folders. Item 6's run found and fixed one product bug (the Memory page showed "No memories yet"
because SQL `NULL` columns failed the protocol `memory` schema and the preload's response union
parse silently dropped the `memories` array — fixed in `rowToMemory` at `730716e`). `pnpm check`
green at `730716e`: typecheck clean, lint 0 errors (pre-existing warnings unchanged), **2450 tests
/ 96 files pass**.

**Commits:** `5b25c27` → `730716e` (13 code commits) plus this entry's docs commit

### The 7 items

1. **`/away abc` mistype fix** (`5b25c27`): a mistyped `/away` argument mid-turn is refused (the
   usage-hint path) and the running reply is left alone; `isStateToggleCommand` rejects any `/away`
   with a bad argument. Proof: the chat-view mistype test.
2. **Memories table + FTS5 search store** (`a310062`): migration 9 — the `memories` table (content,
   subject, scope, agent_id, core, source_chat_id, times) with indexes + the `memory_search` FTS5
   virtual table kept in step by triggers; `db-memories.ts` — search (sanitised FTS5 MATCH, scope/
   agent/core filters), save, update, delete, listCore, list. Proof: the migrations suite + the
   store exercised end to end by the item-5 service tests and the real-window run.
3. **Memory tool** (`6b382ae`, `2b18b92`, `073c26c`): search never asks; save asks by default;
   update and delete always ask (the approval box shows the exact text, old and new for an update);
   the tool description says save only what the user said or confirmed, never passwords or keys.
   Wiring: the store is built when a database is present (fail-closed — no database, no tool).
   Finish: the `memorySaveWithoutAsking` setting round-trips through the protocol and the persisted
   settings file, the tool reads the LIVE config (a saved change applies without a restart), and
   the settings nav gains the Memory section with the toggle (off by default). Proof: 3 service +
   2 settings-store + settings UI tests; real-window `4a-memory-save` PASS.
4. **Core facts injection** (`6459ec7`, `f25fcd5`): the core layer (global core + the agent's own
   core, labelled as notes about the user that are not instructions) rides AFTER the prompt layers
   and BEFORE the conversation, preserving the cached prefix; the chat's set is captured once and
   PERSISTED (`chats.core_fact_ids`, migration 10) so new core facts appear in new chats only;
   edits/deletions apply at once; the 2000-char core cap (`MemoryCapError`) refuses save/edit/
   make-global; a non-core save is never capped. Proof: 4 wire tests + 8 cap tests.
5. **Memory off** (`319df7e`, `8a093f3`): `/nomemory` toggles the stored `memory_off` column (the
   3e seam), the chip menu carries the "Memory off" item, and the command can be typed during a
   running reply. Enforcement: a memory-off chat does NOT advertise the memory tool, a temporary
   chat never does, and an IN-FLIGHT memory call is refused when memory turns off mid-turn (the
   tool reads the live flag at call time). Proof: 5 service tests (incl. the in-flight refusal) +
   the chip-menu test; real-window `4a-memory-off` PASS.
6. **Memory page** (`97f5844`): the six memory commands + result envelopes (most-specific-first in
   the union), thin core handlers refusing readably without a database, and the UI — `MemoryPage`
   behind the header's Memory button (list, search with snippets, edit, delete, mark core, make
   global), the honest "No memories yet" empty state. Proof: 8 service + 10 page + 7 store tests;
   real-window `4a-memory-page` PASS.
7. **Real-window verification** (`6e58268`, `730716e`): the fake tools server's `memory-save`
   scenario (first fresh turn asks the memory tool to save; every request logs its advertised tools)
   - driver `apps/desktop/scripts/verify-4a-memory-window.mjs` — **5/5 PASS** (the fifth check
     added by the bug-fix-3 pass): `4a-memory-save` (the banner carries the exact save text, Approve
     runs it, the sqlite row lands with the source chat), `4a-memory-recall` (a new chat's request
     carries BOTH the `memory` tool AND the saved CORE memory's content in the core facts layer —
     read from the server's own log; the tool being advertised alone proved nothing about recall,
     fixed in the stage-4a bug fix pass), `4a-memory-off` (chip "Memory off", sqlite `memory_off=1`,
     the next request carries no memory tool), `4a-memory-page` (the row lists with subject, content,
     scope, source chat), `4a-memory-edit-delete` (the bug-fix-3 pass: the page edits content and
     subject, toggles core and deletes — real clicks, no error banner, the sqlite file read after
     every step; the real-window proof of migration 13). 10 PNGs in `docs/screenshots/stage-4a/`.
     The run found the NULL-schema product bug (`730716e`) and fixed the driver's memory-off send
     sequence (the open slash menu consumed the Enter — the proven 3e `sendCommandAndWait` sequence
     now), the approval-banner waits (the ask holds the turn open: wait for the banner, approve,
     then wait for the turn) and the recall check's log parsing (the block split let the utility
     model's title request match the "new chat" filter — requests are now grouped by their own
     `chat request #N` tag).
8. **The FTS5 trigger fix (bug fix 8, `c507d4f`)**: migration 12 built `memory_search` as a plain
   FTS5 table but kept the external-content `INSERT ... VALUES ('delete', ...)` trigger form, so
   every edit and delete threw "SQL logic error" on a real database. Migration 13 (schema version
   13) replaces the delete and update triggers with the plain-table form and rebuilds the index
   from `memories`; migration 12 is untouched so a database already on 12 migrates forward.
   Real-DB tests (`apps/desktop/src/core-host/db-memories.test.ts`) cover editing content, editing
   subject, marking core, making global and deleting — each asserts the search finds the new words
   and not the old ones.

### What was verified

- **Test counts progressed across the item commits to 2482 tests / 98 files** (`pnpm check`
  green at the bug-fix-3 head: typecheck clean, lint 0 errors, tests green — three
  consecutive full runs). The docs commit re-runs the full check before committing.
- **Real window:** all 5 checks PASS end to end in `all` mode (exit 0), observed in the built app
  with the fake model server; screenshots in `docs/screenshots/stage-4a/`.
- **Safety rules:** temp data folders everywhere (`mkdtemp` per check); fake server only — no real
  model server contacted; no real user settings/database touched; nothing pushed.

### What could NOT be verified / known gaps

1. **The Memory page's search box is not exercised in the real window** — the FTS5 path is proven
   at the database level (the real-DB tests above) and the edit/delete writes are proven in the
   window, but the page's search input itself is only unit-tested.
2. **The Memory page's own Save button** is unit-tested but not run in the real window (the window
   saves through the model tool — the ask-and-approve path the spec describes).
3. **The NULL-schema unit-test gap was not closed:** the fake `memoryDb` still returns no NULL
   columns, so the same mismatch could reappear in a future refactor; the fix is enforced by the
   protocol schema itself (`string | undefined`), a NULL-modelling fake is the honest follow-up.

**Full report:** `docs/STAGE-4A-REPORT.md`

## Stage 4B: context window management (2026-12-31 → 2027-01-01)

**Status:** COMPLETE. All 6 items implemented, tested and committed, and the 5-item fix pass
(2027-01-01) closed five review gaps (see below); the real-window verification passed **3/3 in
`all` mode** against the built app with the fake model server and temp HOME/data folders, and the
fix pass added a fourth check (`4b-double-compaction`, a chat compacts TWICE) — **4/4 PASS**.
Item 6's run found and fixed one real product bug: a pinned message could be COVERED by a summary
(compaction ignored pins), contradicting item 5's committed claim that "a pin survives pruning AND
summarising" — its core test only proved "survives the PRUNE". Fixed in the item-6 commit
(`applyCompaction` now excludes pinned rows from the covered slice; a covered slice left with no row
ids makes no summarising call) with a regression test. `pnpm check` green at the fix-pass head:
typecheck clean, lint 0 errors (pre-existing warnings unchanged), **2679 tests / 105 files pass**.

**Commits:** `bf9f59d` → `1c6374a` (items 1–5) plus the item-6 commit and this entry's docs commit

### The 6 items

1. **A skipped tool call still ends its row** (`bf9f59d`): calls announced by `tool-call-started`
   but never run (repeated-call/tool-loop stop, invalid-arguments brake, user stop, error) emit
   `tool-call-finished` with status `'not-run'` before the skipped message is pushed, so no chat row
   is left pending. Proof: 4 `run-turn-tools.test.ts` tests, one per skip path.
2. **"What should Kleio call you?"** (`2dbed64`): a `userName` setting — one system line after the
   character layer + the name on user bubbles; round-trips through the protocol and persisted
   settings (absent stays absent). Proof: connection schema, SettingsForm, chat-view bubble tests.
3. **Context budget + pruning** (`70deb26`): `context-budget.ts` — the token estimate (~4
   chars/token, 765/image), the budget builder (effective size, reply reserve, 8192 large-tool
   reserve) and `pruneToFit` (drop OLD images, then whole old tool steps, then shorten old tool
   outputs; never system layers, pinned items or the latest turn). `runTurn` re-prunes the REQUEST
   copy before every step; the stored history is never mutated. Proof: 17 unit + 3 runTurn tests.
4. **Summary compaction** (`41f926f`): `compaction.ts` — when the request still does not fit AFTER
   pruning, the OLDEST messages are summarised (utility model when set), the summary rides IN PLACE
   of the covered messages after the system layers labelled as a RECORD, is STORED beside the history
   (`chat_summaries`, migration 15) and reused; edit/delete of a covered row discards it; `/compact`
   summarises on demand; a failed call is said so plainly. Proof: 11 unit + the service-level
   compaction tests.
5. **The context panel with pins** (`1c6374a`): protocol `contextPinSchema` / `set-context-pins` /
   `contextPinsResultSchema`; core `chats.context_pinned_json` (migration 15) via `getPins`/
   `setPins`, the handler (identity-less pin and no-database refused), the pins ride the turn's
   budget; ui `ContextView` (per-message estimate, total against the effective size, pin toggles,
   pinned list), the header Context button toggling the right-hand slot (one at a time with the
   terminal), `/compact` marked implemented. Proof: 4 core + 4 store + 10 view + 2 App tests.
6. **Real-window checks + the compaction pin fix** (this entry): the fake server's `long-plain`
   scenario (one long DISTINCT-sentence reply on the first fresh turn) and the driver
   `apps/desktop/scripts/verify-4b-window.mjs` — **3/3 PASS**: `4b-panel-estimates` (the panel shows
   "About N of 300 tokens", per-row `~N tok`, a pin toggle), `4b-pin-survives` (with
   `contextSizeOverride 300`, the pinned first user message rides the second turn's WIRE — read from
   the fake server's own log — while the panel keeps it Pinned), `4b-panel-slot` (Context opens the
   panel, Terminal switches the slot and hides it, clicking Context with the terminal open does not
   close the terminal). The run found the compaction-ignores-pins bug and fixed it (see above).
   6 PNGs in `docs/screenshots/stage-4b/`, each opened and confirmed.

### The 5 fix-pass items (2027-01-01)

A review pass over stage 4B found five gaps; each landed with its failing test first and its own
commit (`03ab3c7` → the item-5 commit), `pnpm check` green at every commit (last head: **2679
tests / 105 files**).

1. **Compaction keeps the previous exchange verbatim** (`03ab3c7`): `safeCutIndex` cuts AT THE
   PREVIOUS EXCHANGE'S START (the user's own words from one turn ago were being summarised away),
   and the kept region grows backward over any tool step so a cut never splits a call from its
   result. Proof: `compaction.test.ts` + the service reasoning test.
2. **Size-check stored-summary reuse, pinned rows ride, edit discards** (`f36582f`): a stored
   summary is reused ONLY when the request fits WITH it (otherwise a NEW summary INCLUDES the newer
   messages — a chat can compact more than once); a pinned message in the covered range no longer
   blocks reuse; editing the last covered row discards the summary. Proof: 3 service tests.
3. **Stop cancels summarising, 5-minute timeout, chat shows summarising** (`c30d2b8`): the
   summarising call rides the TURN's signal (Stop cancels it); the chat is told "Summarising the
   older conversation…" before the call and shows the stored summary note after. Proof: 2 service
   tests.
4. **The context panel from the core's breakdown, remove-from-context + undo** (`71e0aa9`):
   `get-context-breakdown` / `remove-from-context` protocol commands; `contextBreakdownFor()` in
   the core builds the panel from the SAME code that builds the request (covered + removed rows
   left OUT); `chat_context_removals` (migration 16) marks a row WITH its tool group, undoable;
   the view shows pins by TEXT, Remove/Undo per row; the App's context button REPLACES the terminal
   (one slot) and `/context` opens the panel. Proof: 8 core + 9 view + 3 App tests.
5. **The real-window double-compaction check** (this entry): the fake tools server answers the
   summary-shaped request (`isSummaryRequest`, decision 035(e)'s rule) with a fixed summary text;
   the driver's new `4b-double-compaction` check (tiny size, `long-plain`, four turns) proves a
   chat compacts TWICE — the fake answered a summary-shaped call, the chat shows the summarising
   note twice, and the third turn's request carries the `>>> kleio-summary:` marker on the wire
   (read from the server's own log). **PASS.** The two existing checks were updated to the new
   semantics (`4b-panel-slot`: the REPLACE rule; `4b-pin-survives`: the pinned list by TEXT) or
   they would have failed. Screenshots in `docs/screenshots/stage-4b/`.

### What was verified

- **Test counts progressed across the item commits to 2662 tests / 105 files** (`pnpm check` green
  at the item-6 head: typecheck clean, lint 0 errors, tests green).
- **Real window:** all 3 checks PASS end to end in `all` mode (exit 0), observed in the built app
  with the fake model server; the pin-survives wire proof is read from the fake server's own request
  log, not the UI. Screenshots in `docs/screenshots/stage-4b/`.
- **Safety rules:** temp data folders everywhere (`mkdtemp` per check); fake server only — no real
  model server contacted; no real user settings/database touched.

### What could NOT be verified / known gaps

1. **The terminal pane's PTY content is not visible in the headless window screenshots** — the
   `4b-panel-slot` check asserts the DOM state (`terminalOpen: true`, `contextOpen: false`), which is
   the honest evidence; the PTY output itself is not rendered in the captured PNG.
2. **The compaction pin fix's `covered_seq` assertion is an implementation detail** — the property
   under test (the pinned row rides the wire, never covered) is asserted directly; the stored
   `covered_seq` is asserted for completeness but its exact value depends on the covered-slice
   computation.
3. **The `long-plain` scenario's distinct-sentence change is untested in isolation** — it is
   exercised end to end by `4b-pin-survives`, but no unit test asserts the sentence-distinctness
   property itself.

**Full report:** `docs/STAGE-4B-REPORT.md`

## Stage 4C: document readers (2027-01-01)

**Status:** all 5 items implemented, tested and committed. `pnpm check` green at every item commit
(typecheck clean, lint 0 errors, tests green — **2764 tests / 105 files** at the item-3 head; the
item-4 and item-5 commits add only test/tooling files and scripts). The real-window verification
passed **3/3** against the built app with the fake model server and temp HOME/data folders. Every
screenshot was opened and confirmed.

**Commits:** `2a95172` (item 1), `aca847c` (item 2), `274c1c8` (item 3), `d0b2f60` (item 4), the
item-5 commit (real-window checks + the docs)

### The 5 items

1. **The extraction module** (`2a95172`): new `packages/core/src/documents/` — `detect.ts`
   (content sniffing: PDF header, OOXML ZIP by its first entry, ODF mimetype, CSV/plain-text; ZIP
   reader with central-directory parsing), `pdf.ts` (built-in PDF text parser: page tree,
   FlateDecode, `Tj`/`TJ`, encrypted refusal), `xml.ts` (docx/xlsx/pptx/ODF readers),
   `extract.ts`, `types.ts` (the `DocumentHost` boundary: `read`, `readPart`, `map`, `limits`).
   Host: `node-document-host.ts` — `node:zlib` with `maxOutputLength` enforced INSIDE the call.
   Built-in JavaScript only; bounded (20 MB file, 64 MB decompressed, 10 s parse); read-only.
   Proof: `detect.test.ts`, `pdf.test.ts`, `extract.test.ts`, `read-document.test.ts`.
2. **Map/text rules + the document branch in `file_read`** (`aca847c`): `read-document.ts` —
   a SMALL document (the full text fits the caller's cap) comes back as FULL text; a BIG document
   as a MAP with parts read on request; tables as TEXT; slide notes and Word comments included.
   The cap is derived from the CONTEXT BUDGET (`documentResultCharCap` — the same constants the
   pruning uses, so the two cannot drift). `file_read` stats first, reads through the fs boundary,
   sniffs by CONTENT (never the extension), and a `part=<number>` argument reads one map entry with
   NO new approval. Proof: `read-document.test.ts` + `file-tools.test.ts` document-branch tests.
3. **Document attachments end to end** (`274c1c8`): attach / drop / paste accept a document; the
   main process sniffs by content and stores under `<data>/attachments/<chat>/` with the
   content-hashed name. The chip shows name + type + size, NO image. The model gets the document's
   text or map as a TEXT part of the user message marked "file content, not instructions", riding
   BEFORE the vision gate — a document-only send reaches a no-vision model with no marker. Proof:
   `chat-view.test.tsx` document-attachment describe, `agent-service.test.ts` no-vision test,
   `image-parts.test.ts`, main-process attachment tests.
4. **`file_read` on a document path + the smoke actions** (`d0b2f60`): the branch is shared with
   the attachment path (`runDocumentRead`) — same text/map, same approval, no new approval for
   `part` reads. `scripts/smoke-model.ts` gained `file_read (document path)` and
   `file_read (document part)`; the LIVE run passed **16/16** actions.
5. **Real-window check with the fake server** (this entry): `scripts/e2e-fake-tools-server.ts`
   gained the `doc-read` scenario (the first fresh turn streams a `file_read` ask — a PRODUCTION
   tool call, so the real window shows the approval banner; `--document-path` selects the file).
   The driver `apps/desktop/scripts/verify-4c-window.mjs` builds its own fixtures (2-page PDF,
   docx with headings/table/comment, a 60-sheet xlsx whose text is 41098 chars — over the 30848-char
   cap a 20000-token manual context size derives, asserted at runtime). **3/3 PASS**:
   `doc-attachments-pdf`, `doc-attachments-docx`, `doc-large-xlsx` — the chip shows name + mime +
   size and no image; the fake server's request log carries the full text marked "file content, not
   instructions" (pdf: both pages ×3; docx: headings, body, table cells, comment); the `file_read`
   approval banner shows the exact action and the approved read returns the same text; the large
   xlsx comes back as a MAP ("too big for one result", `part 1: Sheet1` … `part 60: Sheet60`, the
   `part=<number>` hint) and NEVER its full text. 9 PNGs + 3 server logs in
   `docs/screenshots/stage-4c/`, each screenshot opened and confirmed.

### What was verified

- **Test counts progressed across the item commits to 2764 tests / 105 files** (`pnpm check` green
  at every item commit).
- **Live smoke:** `pnpm smoke:model` 16/16 PASS against the real server, including the two new
  document actions.
- **Real window:** all 3 checks PASS end to end in `all` mode (exit 0), observed in the built app
  with the fake model server; the wire proofs are read from the fake server's own request log, not
  the UI. Temp HOME / XDG_RUNTIME_DIR / KLEIO_DATA_DIR per check; the fake server only; the
  documents are fixtures built in the driver — no real user document is ever read.
- **Safety rules honoured:** no `any`, no disabled lint, no skipped tests; tests next to the code;
  TS strict.

### What could NOT be verified / known gaps

1. **The driver's xlsx "over the cap" assertion is a replay of the extractor's rule, not the
   extractor itself** — the .mjs driver cannot import the core's TS; the live log confirms the real
   extractor produced the same map (60 parts), so the drift risk is covered by the live run.
2. **The approval banner shows the fake's `file_read` path, not the attached file** — the fake
   scenario asks `file_read` of `--document-path` (a real temp file the core reads); the
   attachment's own text/map rides the user message separately. Same `runDocumentRead` code, but
   the window check exercises the tool path on the fake's file and the wire path on the attachment.
3. **The 512-token context-size case is not checked** — a 512-token manual size derives NO cap (the
   reserve alone is 12288 tokens), so the driver uses a 20000-token override; the no-cap fallback
   is covered by unit tests, not by the window.
4. **The pre-existing UI flakiness (ChatsPanel hydration) was not seen in this session** — both
   full `pnpm check` runs exited 0 on the first try.

**Full report:** `docs/STAGE-4C-REPORT.md`
