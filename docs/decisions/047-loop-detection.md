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

**UPDATE (loop-detection fixes):** The short-repeat and block-repeat
detectors are REPLACED by ONE suffix check (`suffix-repeat.ts`), used for
both the text and the reasoning stream. The old detectors and their
settings are deleted.

**Suffix repeat** (`suffix-repeat.ts`), over the last 16000 characters:

- For each period p from 1 to 4000: count backwards from the end while
  text[i] === text[i - p]. The match count plus p is the REPEATED LENGTH
  (the trailing run that is one unit of p, repeated).
- It is a loop when the repeated length is >= 4 * p AND >= 200 characters;
  > = 500 when the repeated unit has no letters or digits (a separator run
  like "-----").
- The verdict returns the START position of the repeat so the trim keeps
  exactly one copy of the unit.
- The integration runs it every 200 new characters per stream (the
  `SUFFIX_CHECK_INTERVAL` gate), not per chunk.

One check replaces both old detectors because it catches every case they
covered with one rule: a repeated unit of any length (1–4000 characters),
back-to-back at the end of the text, often enough to be a loop. A 190-character
paragraph repeated 6 times, a 75-character sentence repeated 10 times and a
3-line block after an introduction are all the same phenomenon — one unit
repeated — and the suffix rule flags all three.

**Tool-call repeats** (`tool-repeat.ts`):

- A new call is a loop only when the two calls immediately before it have
  the SAME name and DEEP-EQUAL arguments AND IDENTICAL results. A cycle is
  a loop only when it sits at the END of the history, the new call
  continues it, and every repeated position had identical results.
- Different results anywhere in the run mean progress, not a loop: a
  terminal read returning 10%, 50%, then a third read is never a loop.
- Arguments normalized: JSON with sorted keys, whitespace collapsed. Key
  order and formatting differences do not hide a loop.
- The detector judges the END of the history only. The pre-phase candidate
  check in `run-turn.ts` pairs the new (unrun) calls with no result, so
  the earlier positions' real results decide the verdict.
- Malformed-arguments calls are EXCLUDED from the detector history
  (`run-turn.ts` filters `call.malformedArguments !== true` at both push
  sites and in the candidate history). A malformed call has no arguments
  to normalise, so it has no identity the detector can honestly compare;
  three identical malformed calls are the invalid-arguments brake's case,
  and the brake must win (decision 027).

**Reasoning stream**:

- The suffix check runs on reasoning with the SAME rule as text (one
  detector, both streams).
- Hard cap: `maxReasoningLength` (default 100 000 characters). A reasoning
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
- The detectors are pure and cheap (the suffix check every 200 characters
  per stream, tool-repeat before each tool phase). Legitimate repetition
  (poem refrains, lists, code with repeated lines, a read that grows) does
  not trip them.
- The settings ride the live config and survive a restart. A saved change
  takes effect on the next turn without a restart.
- **Three fields are persisted but not enforced** (`maxOutputTokens`,
  `samplerSettings`, `retryAfterTextLoop`). The report will list them as
  mismatches. This is honest: the spec says "output and reasoning caps" and
  "passed through only when the user sets them", but the current stream and
  turn-loop shapes do not carry the information needed to enforce them.

## Tests

- `packages/core/src/agent/loop-detect/suffix-repeat.test.ts` — the suffix
  check: a 190-character paragraph ×6, a 75-character sentence ×10, a
  3-line block after an introduction, a long separator run (500 floor);
  and the must-NOT-stop cases (a 120-character separator alone, similar
  sections that differ, short repeats below the floors).
- `packages/core/src/agent/loop-detect/tool-repeat.test.ts` — same tool 3×
  in a row with identical results, A-B-A-B cycle with identical results,
  normalized arguments (sorted keys, collapsed whitespace, deep nesting),
  and the must-NOT-stop cases (a read with growing results, 14 similar
  functions, a cycle with differing results).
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
