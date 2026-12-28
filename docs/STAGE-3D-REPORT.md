# Stage 3D Report: Loop Detection

**Date:** 2026-12-28
**Commit range:** `047397b` → `9a2153e` (16 commits) plus this docs commit
**Status:** All 8 items of part 3d are implemented, tested and committed. Real-window verification passed 4/4 against the built app with the fake tools server and temp data dirs. Decision 047 records the thresholds and the deferred enforcement; three spec settings (`maxOutputTokens`, `samplerSettings`, `retryAfterTextLoop`) are persisted but NOT enforced — see "What still does not match part 3d" below.

## What was built, per item

### Item 1 — Detector module (commit `047397b`)

- `packages/core/src/agent/loop-detect/`: three pure detectors, no I/O, fed text deltas and tool calls, returning `"ok"` or a verdict (kind, evidence, where the loop starts).
  - **Short repeats** (`short-repeat.ts`): a unit of 1–40 characters repeated back to back; required repeat count scaled by unit length (`max(floor(20 * 5 / unitLength), 3)`); 70% window coverage of the last 1000 characters; checked on every delta chunk.
  - **Block repeats** (`block-repeat.ts`): lines and paragraphs normalized (trim, lowercase, collapse whitespace), hashed; same block 3+ times in a 500-character window, or a cycle of 2–5 blocks; fenced code and tables use the higher 5-occurrence limit; checked every 300 characters (gate in the integration).
  - **Tool-call repeats** (`tool-repeat.ts`): same tool with same normalized arguments (sorted keys, collapsed whitespace) 3 times in a row, plus A-B-A-B cycles of length 2–5; identical results strengthen the verdict (result hash).
- Reasons for every threshold are recorded in `docs/decisions/047-loop-detection.md` §1 (commit `c886ca5`).

### Item 2 — Streaming integration (commits `81cbc79`, `c337e1b`, completed in `6b2a178`)

- `loop-detection-integration.ts` feeds the text stream and (with looser thresholds) the reasoning stream into the short-repeat and block detectors; `checkStreamingLoops` runs the verdict checks; `maxReasoningLength` (default 10 000) is a hard cap on accumulated reasoning characters per step.
- On a verdict (`6b2a178`): the stream is aborted mid-flight, the partial reply is stored `incomplete` with the `LOOP_TRIM_MARKER` (`[repetition removed]`) appended, and the turn ends through the decision-027 stop-with-notice path with `TEXT_LOOP_NOTICE` ("Stopped a repeating reply") on `turn-finished` (`reason: 'loop-detected'`). No error event — a loop stop is a notice, not a failure (decision 047 §4).
- Malformed-arguments tool calls are excluded from the detector history (fix `454cd71`): three identical malformed calls belong to the stage-2e invalid-arguments brake, which must win (decision 027).
- Proof: `packages/core/src/agent/loop-detection.test.ts` describe "a text loop through the real turn loop (stage 3d item 2)" — 4 tests: short repeat aborts with marker + notice; reasoning cap ends the same way; legitimate repetition finishes normally; detection OFF lets the looping reply through. Plus `loop-detection-integration.test.ts` (state, checkStreamingLoops, checkToolCallLoops, config defaults).

### Item 3 — Tool loops (commits `a454bd9`, completed in `6b2a178`)

- The tool-call detector runs before each tool phase (`checkToolCallLoops`). On a verdict the repeated calls are **not run**: every call in the step still gets a matching result (`TOOL_LOOP_SKIPPED_TEXT` — "Not run: Kleio stopped a repeating tool call"), no tool-call id is orphaned, and the turn ends with the tool-loop notice (`reason: 'tool-loop'`). A tool loop is never retried automatically.
- Proof: `loop-detection.test.ts` describe "a tool loop through the real turn loop (stage 3d item 3)" — 3 tests: three identical calls never run with matching skipped results; an A-B-A-B cycle across steps is caught; detection OFF runs the repeating calls and the turn completes normally.

### Item 4 — Keep the loop out of the next request (commits `0314b69` placeholder, completed in `6b2a178`)

- `loop-trim.ts`: `trimLoopTail` cuts the repeating tail from a loop-marked assistant message back to the first occurrence plus `[repetition removed]`. The trim happens in `initialMessages` (`run-turn.ts`) when the wire messages are built — **only the request carries the trim**; the stored history and the screen keep what was shown (decision 047 §5).
- Proof: `loop-detection.test.ts` describe "loop trimming through the real turn loop (stage 3d item 4)" — the next request trims the loop-marked tail while the stored history keeps the marker (asserted on both the stored history and the exact request the fake model receives). `apps/desktop/src/core-host/db-history.test.ts` proves the same at the service level over a real database.

### Item 5 — Settings (commits `4679fba`, `2347bda`, `c886ca5`, `7a132d2`)

- Protocol (`4679fba`): `loopDetectionEnabled` (default true), `maxReasoningLength` (default 10 000), `maxOutputTokens` (default 4096), `looserReasoningThresholds` (default true), `samplerSettings` (optional `repeatPenalty`, `dryMultiplier`, `dryBase`, `dryAllowedLength` — all unset by default, never changed by Kleio), `retryAfterTextLoop` (default false) on the live and persisted connection configs.
- Service (`2347bda`): `loopDetectionConfigFor` in `agent-service.ts` reads them at every turn, so a saved change takes effect on the next turn without a restart; the persisted copy round-trips every field through the settings file.
- UI (`7a132d2`): Models section fields with testids `loop-detection-enabled`, `max-reasoning-length`, `looser-reasoning-thresholds`, `max-output-tokens`, `retry-after-text-loop`.
- Decision 047 (`c886ca5`) records the thresholds and the reasons, and honestly declares the three deferred-enforcement fields (see the mismatch list).
- Proof: `settings-store.test.ts` describe "loop detection settings round-trip (stage 3d item 5)" — carry into the live config, survive a restart, absent stays absent; `settings.test.tsx` describe "loop detection settings (stage 3d item 5)" — 5 UI tests; `db-history.test.ts` service-level tests — default config stops a looping reply with the notice, `set-connection` with `loopDetectionEnabled: false` lets it through, settings survive a restart.

### Item 6 — Tests (commits `5c8e7fe`, `ddd9faa`, `fc12cb3`)

- Table-driven detector tests (`5c8e7fe`): `short-repeat.test.ts` (12), `block-repeat.test.ts` (12), `tool-repeat.test.ts` (14) — each with "true loops that should be detected" and "legitimate repetition that should NOT trigger" tables (poem refrains, lists with similar items, code with repeated lines, tables, "ha ha ha" below threshold, JSON arrays, A-B-A-B alternation that must not trip).
- Streaming integration tests (`ddd9faa`): `loop-detection-integration.test.ts` — state creation, text/reasoning loop verdicts, tool-call verdicts, config defaults.
- Turn-loop tests (`fc12cb3`): the 8 tests above (items 2–4) plus the malformed-arguments exclusion and the db-history brake-scenario fix (three distinct malformed texts so the brake, not a detector repeat, owns that case).

### Item 7 — Real-window verification (commits `4b61190`, `9a2153e`)

- Fake-server scenarios (`4b61190`): `loop-text` streams `LOOP_TEXT_UNIT` ("this is a test. ") ×40 as 84 SSE frames (role frame + 2 fragments per repeat + stop + usage + [DONE]) for every chat request; `loop-tool` streams `call-e2e-loop-N` echo asks on a sequence counter so every step asks the same call. Proof: `scripts/e2e-fake-tools-server.test.ts` — describe "the loop-text scenario (stage 3d item 7)" (2 tests, incl. "the scripted loop is long enough to trip the short-repeat detector rule") and "the loop-tool scenario (stage 3d item 7)" (1 test).
- Driver (`9a2153e`): `apps/desktop/scripts/verify-3d-window.mjs` — raw CDP input only, fake server only, temp HOME/XDG/data dirs per scenario (verify-3c harness + verify-3a `appEnv`/`preLaunch` hooks). **4/4 checks PASS** against the built app:
  1. **text-loop** — the loop-text stream is cut mid-reply: the partial stays visible (occurrences 1..39 of the unit), the turn ends Ready, and the server log shows `sent=13` of `FULL_LOOP_FRAMES=84`. The frame count is the proof: the client's SSE reader cancels on normal completion too, so the server's `disconnected` flag cannot tell a cut from a drained stream (this discovery is baked into the driver comments).
  2. **trim-next-request** — the second message's request log shows the assistant line ending in `[repetition removed]` and never the full loop.
  3. **tool-loop** — two approval banners answered, no third banner, turn ends Ready; the server log shows exactly three chat requests (toolResults 0/1/2), `call-e2e-loop-3` asked, and no fourth request. The skipped call leaves no tool-call line in the UI (tool lines `["ok","ok"]`) — the request log is the proof the third call was never run.
  4. **settings-off** — `preLaunch` writes a settings file with `loopDetectionEnabled: false` pointing at the run's own fake server; the full 40 repeats are visible (`sent >= 84`), the turn ends Ready, and the request reached this server (not a stale one).
- Evidence: 6 PNGs + 4 server logs in `docs/screenshots/stage-3d/` (`kleio-3d-*.png`, `kleio-3d-*-server.log`).
- **Root cause found and fixed by the run:** the original proof used the fake server's `disconnected` flag, which is set for both cut and drained streams (the client cancels the reader in a `finally` on normal completion). Replaced with frame-count assertions in both affected checks; no assertion was weakened, the proof became honest.

### Item 8 — Documentation (this commit)

- This report and the `docs/PROGRESS.md` update (status block + Stage 3d entry). Thresholds and reasons were already recorded in `docs/decisions/047-loop-detection.md` (`c886ca5`).

## Commit table

| #   | Item                     | Commits                                    | Proof                                                                |
| --- | ------------------------ | ------------------------------------------ | -------------------------------------------------------------------- |
| 1   | Detector module          | `047397b`                                  | 38 table-driven detector tests (`5c8e7fe`)                           |
| 2   | Streaming integration    | `81cbc79`, `c337e1b`, `454cd71`, `6b2a178` | 4 turn-loop tests + integration tests                                |
| 3   | Tool loops               | `a454bd9`, `6b2a178`                       | 3 turn-loop tests (3×, A-B-A-B, off)                                 |
| 4   | Trimming                 | `0314b69`, `6b2a178`                       | turn-loop trim test + db-history service test                        |
| 5   | Settings                 | `4679fba`, `2347bda`, `c886ca5`, `7a132d2` | round-trip tests, 5 UI tests, db-history service tests, decision 047 |
| 6   | Tests                    | `5c8e7fe`, `ddd9faa`, `fc12cb3`            | 38 detector + integration + 8 turn-loop tests                        |
| 7   | Real-window verification | `4b61190`, `9a2153e`                       | 3 scenario tests; driver 4/4 PASS, 6 PNGs + 4 logs                   |
| 8   | Documentation            | this commit                                | this report + PROGRESS.md                                            |

## Test results (honest)

`pnpm check` at the last code commit (`9a2153e`, before this docs commit):

- **typecheck:** PASS (`tsc -b && tsc -p tsconfig.tools.json`, clean).
- **lint:** PASS (`biome check .`, 0 errors).
- **tests:** PASS — **2221 tests / 93 files**, no failures, no skipped tests.

The docs commit re-runs the full `pnpm check` before committing (result recorded in the commit message).

## Safety

- All tests and the window run used the fake tools server and temp HOME/XDG_RUNTIME_DIR/`KLEIO_DATA_DIR` dirs (`mkdtemp` per scenario). The real database, settings, rules and backups were never touched.
- The settings-off check writes a settings file only inside the scenario's own temp home.
- No secrets in logs or the database; nothing pushed.

## What still does not match part 3d

1. **`maxOutputTokens` is persisted but not enforced.** The spec (item 2) asks for "output and reasoning caps"; the output cap requires counting tokens as they stream, which the current `StreamChunk` shape does not carry. A character-based approximation would be dishonest. Deferred per decision 047 §3 — mismatch recorded there and here.
2. **`samplerSettings` has no UI and is not passed through.** The spec (item 5) puts the per-model sampler fields in the model profile, passed through only when the user sets them. The fields are declared and persisted, but `StreamRequest` carries no sampler fields, so there is nothing to pass through yet (decision 047 §3). No UI fields were added for them (the Models section shows the five enforced/saved loop settings only).
3. **`retryAfterTextLoop` is persisted but not enforced.** The retry needs a second turn attempt with a modified temperature; the current turn loop ends a loop stop (the user must send a new message). Deferred per decision 047 §3.
4. **The loop stop notice is not rendered in the live chat UI.** The notice rides `turn-finished` (`reason: 'loop-detected'` / `'tool-loop'` plus the notice text) and is proven in the tests, but `chat-store` / ChatView ignore the notice field today, so the real-window run shows the partial reply and the Ready state, not a visible "Stopped a repeating reply" banner. The stored marker (`[repetition removed]`) IS visible in the message. Rendering the notice is a UI follow-up.
5. **The skipped tool call leaves no tool-call line in the UI.** The tool-loop check proves via the request log that the third call was never run and got its "not run" result; the UI transcript only shows the two approved calls. This matches the spec ("the repeated calls are not run"), but it is worth recording that the proof is the log, not a visible line.

## What 3d deliberately did NOT do

- No automatic retry with a sampler penalty anywhere (spec: "no automatic retry with a penalty").
- No enforcement of the three deferred fields — persisted, not consumed (decision 047 §3).
- No token counting anywhere (item 2's output cap deferred for the reason above).
- No changes to the invalid-arguments brake (decision 027) — malformed calls stay its case; the tool-loop detector explicitly excludes them.
