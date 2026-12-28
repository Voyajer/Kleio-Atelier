# 047 — Loop detection thresholds, settings, and deferred enforcement (stage 3d)

## Status

Accepted — stage 3d items 1–5. Supersedes nothing; extends the
repeated-invalid-arguments brake (decision 027) with the same
stop-with-notice path.

## Context

Local models sometimes loop: a word or short string repeated, a paragraph
repeated, or the same tool call again and again. Stage 3d requires local
detection in the core, a visible stop, and keeping the loop out of the next
request. The detectors are pure functions in
`packages/core/src/agent/loop-detect/`; the integration lives in
`packages/core/src/agent/loop-detection-integration.ts` and is wired into
the turn loop (`run-turn.ts`) and the service config
(`agent-service.ts`).

## Decision

### 1. Detector thresholds (with reasons)

**Short repeats** (`short-repeat.ts`):

- Unit length: 1–40 characters. Below 1 is noise (a single character is not
  a loop); above 40 the block detector's job.
- Base repeat count: 20 for tiny units, scaled down by unit length
  (`max(floor(20 * 5 / unitLength), 3)`). A 1-character unit needs ~100
  repeats to be honest; a 40-character unit needs 3. The floor of 3 keeps
  the detector honest for long units without tripping on legitimate
  repetition (a poem refrain, a list with similar items).
- Window coverage: 70% of the recent window (last 1000 characters). A loop
  must dominate the recent text, not just appear once in it. This keeps
  "ha ha ha" in a short string below threshold and lets a model that
  repeats a phrase once mid-reply continue normally.
- Checked on every delta chunk (cheap: one slice-and-compare per unit
  length).

**Block repeats** (`block-repeat.ts`):

- Same block 3+ times in a window (500 characters), or a cycle of 2–5
  blocks repeating. Three is the minimum that is not a coincidence; two
  could be a deliberate echo. Cycles of 2–5 catch A-B-A-B and longer
  alternations without false-positiving on a normal Q&A exchange.
- Blocks normalized: trim, lowercase, collapse whitespace, then hashed.
  Tiny formatting differences do not hide a loop.
- Fenced code and tables use a higher threshold (5 occurrences) because
  code and tables legitimately repeat lines and rows.
- Checked every 300 characters, not per token (the `BLOCK_CHECK_INTERVAL`
  gate in the integration), because hashing and block splitting are more
  expensive than the short-repeat check.

**Tool-call repeats** (`tool-repeat.ts`):

- Same tool with same normalized arguments 3 times in a row, or an A-B-A-B
  cycle (cycle length 2–5). Three in a row is the same rule as the brake
  (decision 027); the cycle catches alternation across steps.
- Arguments normalized: JSON with sorted keys, whitespace collapsed. Key
  order and formatting differences do not hide a loop.
- Results participate: identical results strengthen the verdict (the
  detector records a result hash). A call that was skipped with the
  "not run" text still carries a result, so a repeat of a skipped call is
  still caught.
- Malformed-arguments calls are EXCLUDED from the detector history
  (`run-turn.ts` filters `call.malformedArguments !== true` at both push
  sites and in the candidate history). A malformed call has no arguments
  to normalise, so it has no identity the detector can honestly compare;
  three identical malformed calls are the invalid-arguments brake's case,
  and the brake must win (decision 027).

**Reasoning stream**:

- Looser thresholds: the short-repeat detector runs on reasoning, but a
  verdict only fires when the evidence unit is ≥ 12 characters
  (`REASONING_MIN_UNIT`). Reasoning legitimately re-reads and re-states
  short phrases ("wait, let me reconsider", "the user said", etc.), so the
  tiny-unit detector would false-positive on it.
- Hard cap: `maxReasoningLength` (default 10 000 characters). A reasoning
  stream over the cap aborts the step with the same stop-with-notice path
  as a text loop. The cap is a length bound, not a repeat check.

### 2. Settings (stage 3d item 5)

The live `ConnectionConfig` and the persisted config carry (all optional,
all `undefined` = "the user has not said", core default applies):

- `loopDetectionEnabled` (boolean, default `true`). Master on/off. When
  `false`, every detector returns `ok` and the turn runs normally.
- `maxReasoningLength` (integer > 0, default 10 000). Hard cap on
  accumulated reasoning characters per step.
- `looserReasoningThresholds` (boolean, default `true`). Whether the
  reasoning stream uses the ≥ 12-character minimum unit.
- `maxOutputTokens` (integer > 0, default 4096). **PERSISTED BUT NOT YET
  ENFORCED** — see §3.
- `samplerSettings` (optional object: `repeatPenalty`, `dryMultiplier`,
  `dryBase`, `dryAllowedLength`). **PERSISTED BUT NOT YET ENFORCED** — see
  §3. All unset by default and never changed by Kleio, since penalties hurt
  reasoning and tool use; they are passed through only when the user sets
  them.
- `retryAfterTextLoop` (boolean, default `false`). Optional "retry once
  after a text loop with a small temperature increase". **PERSISTED BUT NOT
  YET ENFORCED** — see §3. Off by default; never for tool loops.

The settings ride the live config through `set-connection` (the app's save
path) and survive a restart because the persisted fields go through the
settings file and `connectionConfigFromPersisted`. The service reads them
at every turn (`loopDetectionConfigFor` in `agent-service.ts`), so a saved
change takes effect on the next turn without a restart.

### 3. Deferred enforcement: `maxOutputTokens`, `samplerSettings`, `retryAfterTextLoop`

These three fields are declared in the protocol schemas and persisted, but
**not yet consumed by any detector or the turn loop**. The reasons:

- **`maxOutputTokens`**: the spec (stage 3d item 2) says "output and
  reasoning caps", but the output cap requires counting tokens as they
  stream, which the current `StreamChunk` shape does not carry (it carries
  text deltas, not token counts). A character-based approximation would be
  dishonest (token lengths vary by language and model). The field is
  persisted so a user's saved choice survives, but enforcement is deferred
  until the stream carries token counts or a separate counting pass is
  added. **Mismatch to note in the report.**

- **`samplerSettings`**: the spec says "passed through only when the user
  sets them", but the current `StreamRequest` shape does not carry sampler
  fields (it carries `messages`, `model`, `temperature`, `tools`). Adding
  them requires a protocol change and a client change (the OpenAI client
  would need to map them to the server's sampler parameters). The fields
  are persisted so a user's saved choice survives, but the pass-through is
  deferred until the wire shape carries them. **Mismatch to note in the
  report.**

- **`retryAfterTextLoop`**: the spec says "off by default; never for tool
  loops", but the retry path requires a second turn attempt with a modified
  temperature, which the current turn loop does not support (a loop stop
  ends the turn; the user must send a new message). Implementing the retry
  requires a new turn-loop state (remember the failed attempt, re-run with
  a higher temperature, store the second attempt's result). The field is
  persisted so a user's saved choice survives, but the retry is deferred
  until the turn loop supports it. **Mismatch to note in the report.**

These are honest mismatches between the spec and the implementation. The
fields are persisted (so a user's choice is not lost) but not enforced.
The report (`docs/STAGE-3D-REPORT.md`) will list them under "anything
still not matching part 3d".

### 4. Stop-with-notice path (reuse of decision 027)

A loop verdict (text, reasoning, or tool) ends the turn with the same
stop-with-notice path as the repeated-invalid-arguments brake:

- The stream is aborted (the generator is closed, so no further chunks are
  delivered).
- The partial reply is stored `incomplete` with the loop marker
  (`LOOP_TRIM_MARKER`) appended, so the trim knows which tail to cut and
  the history shows the reply was cut short by a loop, not by a stop.
- The turn ends with `turn-finished` carrying `reason: 'loop-detected'` or
  `'tool-loop'` and the visible notice (`TEXT_LOOP_NOTICE` or
  `TOOL_LOOP_NOTICE`).
- No error event: a loop stop is a notice, not a failure.

The tool-loop path is stricter: the repeated calls are NOT run at all.
Every call of the step still gets a result ("Not run: Kleio stopped a
repeating tool call"), the phase is recorded so no tool_call id is
orphaned, and the turn ends with the tool-loop notice. A tool loop is never
retried automatically.

### 5. Trim: keep the loop out of the next request (stage 3d item 4)

When history is sent back to the model, the repeating tail is cut from a
loop-marked message (keep the first occurrence plus a short marker such
as `[repetition removed]`). The stored history and the screen keep what was
shown; only the request carries the trim. The trim happens in
`initialMessages` (`run-turn.ts`), which reads the loop marker and cuts the
tail before building the wire messages.

## Consequences

- A looping reply is stopped, the partial is visible, and the next request
  does not carry the loop. The user sees the notice and can send a new
  message.
- The detectors are pure and cheap (short-repeat on every chunk, block
  every 300 characters, tool-repeat before each tool phase). Legitimate
  repetition (poem refrains, lists, code with repeated lines) does not
  trip them.
- The settings ride the live config and survive a restart. A saved change
  takes effect on the next turn without a restart.
- **Three fields are persisted but not enforced** (`maxOutputTokens`,
  `samplerSettings`, `retryAfterTextLoop`). The report will list them as
  mismatches. This is honest: the spec says "output and reasoning caps" and
  "passed through only when the user sets them", but the current stream and
  turn-loop shapes do not carry the information needed to enforce them.

## Tests

- `packages/core/src/agent/loop-detect/short-repeat.test.ts` — table-driven
  detector tests: true loops (1-char unit ×100, 15-char unit ×40), legitimate
  repetition below threshold (poem refrain, "ha ha ha" in a short string).
- `packages/core/src/agent/loop-detect/block-repeat.test.ts` — same block
  3+ times, cycle of 2–5 blocks, fenced code and tables use higher limits.
- `packages/core/src/agent/loop-detect/tool-repeat.test.ts` — same tool 3×
  in a row, A-B-A-B cycle, normalized arguments (sorted keys, collapsed
  whitespace), identical results strengthen the verdict.
- `packages/core/src/agent/loop-detection.test.ts` — streaming integration:
  text loop aborts with the notice and marker, reasoning cap ends the turn,
  legitimate repetition does not trip, detection OFF lets the loop through,
  tool loop 3× no-run with paired ids, A-B-A-B cycle, trimming via the next
  request.
- `packages/core/src/settings/settings-store.test.ts` — loop detection
  settings round-trip: carry into the live config, survive a restart,
  absent stays absent.
- `apps/desktop/src/core-host/db-history.test.ts` — end-to-end at the
  service level: default config stops a looping reply with the notice;
  `set-connection` with `loopDetectionEnabled: false` lets the same looping
  reply through; the settings survive a restart (a second service over the
  same db reads them from the config payload).

**UPDATE (stage 3d fix pass):** The UI fields for `maxOutputTokens` and
`retryAfterTextLoop` have been REMOVED from the Settings form. These
settings are still persisted in the config file for backwards compatibility,
but they are no longer exposed in the UI because they are not enforced.
Users cannot set them through the interface. The `samplerSettings` field
never had UI fields. This reduces confusion about what the settings do.
