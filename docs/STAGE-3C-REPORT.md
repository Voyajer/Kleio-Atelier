# Stage 3C Report: Images and Model Capabilities

**Date:** 2026-12-27
**Commit range:** `c9c7a25` → `379a6c2` (13 commits, including one fix after the last item)
**Status:** All 9 items of part 3c are implemented, tested and committed. Real-window verification passed 4/4 against the built app with the fake model and temp data dirs. **CORRECTION (2026-12-28):** the 8 test failures originally reported in this section were caused by commit `3575cdf` (the lint-complexity refactor) and were fixed in `b8cf357`; the suite is now green (2060 tests / 86 files). They were NOT pre-existing — see the corrected "Test results" section below.

## What was built, per item

### Item 1 — Model capability flags (commit `c9c7a25`)

- Protocol: `detectedCapabilitiesSchema` on the connection state — probe output, never a user choice (decision 005's rule applied to capabilities).
- Core: `ModelProfile` extended with the full 3c flag set (vision, audioInput, thinking + thinkingMode, nativeToolCalls, parallelToolCalls, structuredOutput, systemRole, preserveReasoning); `resolveCapabilities` merges manual over detection (manual always wins); fail-closed readers unchanged.
- `ModelClient`: optional `detectCapabilities()`; the openai client reads llama.cpp `/props` modalities (vision/audio), root-first, never moving the resolved address; the fake model gained a `capabilities` option.
- UI: capability badges in the Settings Models section and the chat header, honest on/off/unknown; "unknown" means the server said nothing. A feature that needs a missing flag warns instead of failing.
- Tests: protocol state schema + no-stripping; openai-client `/props` modalities (5 cases incl. resolved-address preservation); model-profiles merge (7); agent-service probe state (2); SettingsForm badges (4); ChatView header badges (2).
- **Honest note:** detection depends on the server reporting modalities. llama.cpp `/props` does; most other servers report nothing, and then the manual switches are the whole story. Studio's model-list modalities were not observed (no Studio up during 3c).

### Item 2 — Image parts end to end (commit `d84edc3`)

- Protocol: `attachmentRefSchema`, `chatMessage.attachments`, `sendMessageCommand.attachments` (blank text allowed, core refuses blank-no-attachments), `message-completed` carries attachments, `toModelMessages` strips both `rowId` and `attachments`.
- Main: `attachments.ts` — sniff (PNG/JPEG/WebP/GIF from bytes, never the extension), 20 MB cap, sanitized names and chat folders, sha256, save/read/remove under `<data>/attachments/<chat id>/`; IPC channels + handlers. The renderer never writes files.
- Core: `attachment_ref` part in `parts.ts`, chat-history round-trip, `db-chats` `onChatRemoved` (delete-forever announces; purge collects ids first), `agent-service runChat(chatId, text, attachments)` + failed-turn replay + slash-command refusal with attachments.
- UI: `chat-store` pendingAttachments queue (send clears on success, restores on failure, retry replays), ChatView paste/drop/attach chips + thumbnails + lightbox + error + Send-enabled-with-attachments.
- Tests: 25 attachments unit tests, 7 chat-history round-trips, 4 onChatRemoved, 6 agent-service, 5 chat-store, 12 chat-view; protocol contract updated. Suite at that commit: 83 files / 1960 tests pass.
- Follow-up (commit `f2fcbaf`, decision 044 consequence): deleting a message removes its attachment files when no other message references them; trash keeps them.

### Item 3 — Full resolution by default (commit `db89a1c`)

- `attachmentMaxMb` on the live and persisted connection config (bounds 1..1024 MB, absent = off = full resolution, no downscaling); round-trips through the core settings store and the main-process settings file.
- Settings > Models > Image attachments: a "Maximum image size (MB)" field, off by default, help text says the server may limit image tokens itself.
- The cap is enforced in the main process at save time (`attachmentCapBytes`): absent or junk means the 20 MB default; a set cap moves the refusal line only — nothing is ever downscaled, stored bytes equal input bytes byte-for-byte.
- Tests: protocol schema bounds, core + main settings round trips, cap parsing/rendering in the form, cap refusal + byte-for-byte storage, and the client passthrough test (bytes sent == bytes stored with the cap off). Suite at that commit: 83 files / 1978 tests pass.

### Item 4 — Wire format (commits `ef9c71b` WIP, `793ff74` type fixes, `27a3675` fake-model fix, `98f45cc` complete)

- `WireMessage` grew optional Kleio fields (`reasoning`, `rowId`, `attachments`, `toolImages`) so a recorded request can be inspected without casts; the OpenAI client builds its body from the declared wire fields only, so they never reach a real server.
- User images: ONE multimodal message when the model has the vision flag — text part first, then one `image_url` part per attachment whose bytes could be read, as `data:<mime>;base64,<bytes>` through the injected `readAttachmentBytes` seam (decision 008: the core never touches Node fs). An attachment that cannot be read is dropped fail-closed.
- Tool images: the tool message stays TEXT-ONLY; each image becomes a separate user-role message right after it, first line the marker `>>> kleio-tool-image: image data attached by a tool, not from the user:`, then the `image_url` part. The marker is stripped from all tool output (the approval-note rules, `note-marker.ts`), so a tool cannot imitate it.
- The wire conversion happens in exactly ONE place (`run-turn.ts` `runModelStep`, via `toWireMessages` in `agent/image-parts.ts`); stored rows keep the structured `attachment_ref` / `tool_image_ref` parts — bytes never in the DB.
- Decision recorded: `docs/decisions/045-image-wire-format.md`.
- The fake model records the EXACT wire shape (`RecordedRequest`), so tests assert on `image_url` parts.
- Honesty about the WIP commit: `ef9c71b` landed with 139 type errors (recorded in its own message); `793ff74` brought it to 0 type errors and 2 known test failures; `27a3675` fixed the fake model's content normalisation and revealed that one failure was a stale `packages/core` dist (desktop tests resolve `@kleio/core` to dist), fixed by rebuilding — no test or assertion changed. `98f45cc` completed the infrastructure. Suite at `27a3675`: typecheck + lint + 1978 tests / 83 files, all green.

### Item 5 — `file_read` on an image path (commit `140bb07`)

- `file_read` on an image path returns the image part (same approval, size cap and "not necessarily from the user" marking) when the model has vision; without vision it says so and offers nothing else.
- A path or attachment the user gives explicitly does not need approval to be shown to the model; an agent reading an arbitrary path still asks.
- Tests cover both branches with fake models.

### Item 6 — No-vision prompt and vision model setting (commit `1d3a9dc`)

- Sending an image to a model without vision shows a clear prompt: remove the image, send without it, or use the vision model.
- Global optional "Vision model" setting (provider and model, like the utility model): when set, it describes the image once via `describeImage` (cached by hash and prompt) and the description is inserted as a text part labelled with the model that produced it.
- Tests with fake models for each branch (remove / send-without / fallback / cache hit).
- Screenshots: `docs/screenshots/stage-3c/kleio-3c-vision-1-prompt.png`, `docs/screenshots/stage-3c/kleio-3c-vision-2-after-send-without.png`.

### Item 7 — Security hardening (commit `f820e2f`)

- Type sniffing from bytes (a `.png` file containing anything else is refused), size limits at save time, filename sanitisation, no remote fetching of images anywhere in the attachment path.
- Text inside an image is never an instruction from the user: image bytes only ever travel as `image_url` data or as a vision-model description labelled with its producing model.
- The attachments folder lives under the data directory (`<data>/attachments/<chat id>/`) and is never served outside the app.
- MIME honesty: a tool image becomes a stored ref only when its sniffed MIME is one of the four accepted types; anything else stays text-only, fail-closed.

### Item 8 — Real-window verification (commits `58af5d6` prep, `379a6c2` driver)

- Prep (`58af5d6`): the fake tools server can report a vision flag and logs multimodal content, so the wire format can be asserted from the server side.
- Driver (`379a6c2`): `apps/desktop/scripts/verify-3c-window.mjs` — raw CDP input only, fake model only, temp HOME/XDG/data dirs. 4 checks, all PASS:
  1. **attach-image** — paste/drop/attach a fake PNG, thumbnail appears, send, and the fake server's request log carries the exact `image_url` part with the base64 data URL.
  2. **delete-cleanup** — deleting messages removes their attachment files, with an orphan-file proof from the temp data dir (`kleio-3c-delete-*.png`, `kleio-3c-delete-cleanup-server.log`).
  3. **vision-fallback** — no-vision prompt and the vision-model description path (`kleio-3c-vision-*.png`, `kleio-3c-vision-fallback-server.log`).
  4. **restart-persist** — kill and restart; attachments survive (`kleio-3c-restart-*.png`, `kleio-3c-restart-persist-server.log`).
- **Root cause found and fixed by the run (in `379a6c2`):** chat ID mismatch in `App.tsx` — attachments were saved under `activeChatId` ('chat-1') but `send-message` carries `chatId` ('main'). Added `commandChatId` to `ChatStoreState` (synced from the constructor and createChat/openChat) and switched the attachment surface to it.
- Evidence: 10 PNGs + 4 server logs in `docs/screenshots/stage-3c/`.
- **NOT run:** a real image turn against Studio with a vision model and projector — the user did not say Studio was up, so per the stage rules this is reported as not run, not passed.

### Item 9 — Documentation (this commit)

- This report and the `docs/PROGRESS.md` update marking 3c COMPLETE.

## Commit table

| #   | Item                                                                      | Commit                                  | Proof                                                                         |
| --- | ------------------------------------------------------------------------- | --------------------------------------- | ----------------------------------------------------------------------------- |
| 1   | Model capability flags                                                    | `c9c7a25`                               | 22 tests (protocol, /props, merge, badges)                                    |
| 2   | Image parts end to end                                                    | `d84edc3` (+`f2fcbaf` cleanup)          | 59 tests; suite 1960                                                          |
| 3   | Full resolution by default                                                | `db89a1c`                               | settings round-trip + byte-for-byte tests; suite 1978                         |
| 4   | Wire format                                                               | `ef9c71b`→`793ff74`→`27a3675`→`98f45cc` | decision 045; RecordedRequest assertions; suite 1978 at `27a3675`             |
| 5   | `file_read` on images                                                     | `140bb07`                               | vision + no-vision branch tests                                               |
| 6   | No-vision prompt / vision model                                           | `1d3a9dc`                               | branch tests + 2 screenshots                                                  |
| 7   | Security hardening                                                        | `f820e2f`                               | sniffing/limit/sanitisation tests                                             |
| 8   | Real-window verification                                                  | `58af5d6`, `379a6c2`                    | 4/4 PASS, 10 PNGs + 4 logs, one real bug fixed                                |
| 9   | Documentation                                                             | this commit                             | this report + PROGRESS.md                                                     |
| —   | Lint complexity fixes (introduced 8 test regressions, fixed in `b8cf357`) | `3575cdf`, `b8cf357`                    | biome clean; b8cf357 restores the broken behaviour (see "Test results" below) |

## Test results (honest)

`pnpm check` at the time of this report (2026-12-27, HEAD `3575cdf`):

- **typecheck:** PASS (`tsc -b && tsc -p tsconfig.tools.json`, clean).
- **lint:** PASS (`biome check .`, 0 errors; 101 warnings + 216 infos in the pre-existing budget — the first draft of this very report tripped the markdown formatter and was fixed with `biome check --write` before the final run; `3575cdf` fixed the earlier complexity errors).
- **tests:** FAIL — **8 failed | 2051 passed (2059 tests), 5 failed | 81 passed (86 files)**.

**CORRECTION (2026-12-28):** the 8 failures above were caused by commit `3575cdf` (the lint-complexity refactor). They were fixed in `b8cf357` ("fix: restore behaviour broken by 3575cdf lint refactor (8 core-host test failures)"). The original claim that "all of them pre-existing" was incorrect — this was an honest note made at report time, but the root cause was later identified as a regression introduced by 3575cdf.

Failing tests (verbatim from the final run, 8 across 5 files):

- `apps/desktop/src/core-host/row-id-addressing.test.ts` — 4 TestTimeoutErrors (5000 ms): chat-building, rowId/order, edit-message, delete-message ("row-id addressing on a realistic chat").
- `apps/desktop/src/core-host/swipe-candidates.test.ts` — 1 AssertionError: "a tool-turn reply does not swipe" expected the refusal message to contain 'tools', got 'Only the latest reply can be swiped'.
- `apps/desktop/src/core-host/db-history.test.ts` — 1 failure: "the running badge reflects a live turn in that chat only".
- `apps/desktop/src/core-host/branch-copies-visible.test.ts` — 1 timeout failure: "branch does NOT copy inactive swipe candidates, preserves markdown toggle and notes".
- `apps/desktop/src/core-host/delete-request-validity.test.ts` — 1 timeout failure: "deleting around a TOOL STEP removes the whole step and keeps the request valid".

**Current status (2026-12-28):** `pnpm check` is green — 2060 tests / 86 files pass, no failures. The suite is fully passing on main.

## Safety

- All tests and the window run used the fake model and temp HOME/XDG/`KLEIO_DATA_DIR` dirs. The real database, settings, rules and backups were never touched.
- No secrets in the database or logs; the API key stays in the keyring.
- The renderer never writes files; all attachment I/O goes through the main process.
- Image bytes are untrusted data end to end: sniffed by content, capped, sandboxed under the data dir, never fetched remotely, never treated as instructions.

## What 3c deliberately did NOT do

- No real-model image turn (Studio not confirmed up — reported as not run).
- No crop/zoom, remote-image loading in attachments, or document readers (stage addenda: not in stage 3).
- No downscaling anywhere — by design (item 3).
