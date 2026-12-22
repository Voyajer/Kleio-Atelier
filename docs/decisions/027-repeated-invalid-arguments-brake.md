# 027 — The repeated-invalid-arguments brake

Date: 2026-12-22
Status: Accepted

## Context

Live testing (stage 2e item 3) found a model that kept sending invalid tool
arguments across several steps of one turn. Each call failed validation, the
loop gave the model a readable error, and the model asked again — forever.
The turn ran to the step limit (50 model calls) with the user watching a
stuck loop and nothing but per-call error lines.

The old brake counted invalid-arguments results per phase inside one step
(`runToolPhase` held a local counter) and, when it tripped, ended the turn
with an **error event** carrying the `bad-request` code. That was wrong in
three ways:

1. The count did not survive across steps, so a model that alternated
   invalid calls over several steps never tripped it.
2. A stuck model is not a request failure: an `error` event (and a
   `bad-request` code) tells the UI something went wrong with the request,
   which is misleading — the request was fine, the model was stuck.
3. The error path dropped the tool phase's buffered messages, orphaning the
   tool_call ids of the calls the phase never recorded (the exact class of
   bug stage 2b fix 1 closed for stops).

## Decision

### (a) One brake per turn, counted across steps

`runTurn` owns a single `InvalidArgsBrake` (a per-tool consecutive
invalid-arguments counter, `Map<string, number>`) and hands it to every tool
phase, so the count survives ACROSS steps within one turn. `MAX_CONSECUTIVE_INVALID_ARGS`
is 3.

### (b) Any other result resets the count

`record(toolName, status)` clears ALL counts on any non-invalid-arguments
result (a success, a denial, a different tool's outcome). The model moving
on is evidence it is not stuck on this tool; a success between two invalid
calls must not trip the brake (pinned by the reset test).

### (c) The turn ends as a normal stop-with-notice

At the third consecutive invalid-arguments result for one tool the turn ends
as `turn-finished` with `reason: 'invalid-arguments-brake'` and the visible
`notice` field (`INVALID_ARGS_BRAKE_NOTICE` in `run-turn.ts`):

> Stopped after 3 consecutive invalid tool arguments. The model may be stuck;
> try rephrasing the request or starting a new turn.

It is NOT an error event, NOT a `bad-request` code, NOT a thrown failure —
the protocol schema (`turnFinishedEventSchema`) gained the enum value and
the optional `notice` field for exactly this. The notice is a plain status
string the UI renders like any other notice; it is not a message and not a
failure.

### (d) No orphaned tool_call ids

The brake's turn is recorded like a stop's, not like an error's:

- the call that tripped the brake keeps its own invalid-arguments result
  (the registry's readable text),
- every call AFTER it in that step's assistant tool_calls message gets a
  `role: "tool"` result with `BRAKE_SKIPPED_TEXT`
  ("Not run: stopped after repeated invalid arguments."),
- the whole buffered phase is appended to the history, so the next turn's
  request sees the assistant tool_calls message and one result per id —
  pinned by a test that reads `history.snapshot()` and asserts every asked
  id has exactly one tool message and vice versa.

### (e) The step text is not double-recorded

The brake's step text rides on the recorded assistant tool_calls message
(`toolPhaseRan` is true), so `recordReply` does not append it a second time
— the same rule stage 2b fix 2 established for stopped turns.

## Consequences

- A stuck model now ends the turn after 3 steps with a visible explanation
  instead of burning the step limit.
- The UI can render the notice without special-casing an error: `turn-finished`
  is the only event, and `reason === 'invalid-arguments-brake'` plus
  `notice` is the whole story.
- The protocol event schema is backward compatible: `notice` is optional and
  absent on every ordinary ending.
- `runToolPhase` grew by the brake check (complexity warning raised from 26
  to 31, still `warn` level in biome.json, tolerated like the other 6
  pre-existing warnings). The refactor to split the phase further is left
  for a later pass.
