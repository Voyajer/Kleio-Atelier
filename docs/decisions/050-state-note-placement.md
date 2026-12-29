# 050 — The state note rides the request, rebuilt every turn (stage 3e)

## Status

Accepted — stage 3e item 6. Builds on the prompt-layer design (decisions
028, 035); supersedes nothing.

## Context

Stage 3e item 6: "Away and Read-only each add a short, plain-text system
note to the model request, placed after the global and character prompts and
before the recent messages (never at the very start, so it does not break
prefix caching). The note is rebuilt every request from the current state,
is not stored in history and is never shown as if the user wrote it."

## Decision

### 1. The notes are plain text, one per active state

- `chatStateNotesFor(state)` returns 0–2 notes: away → "The user is
  currently away. Commands that need approval will not run: they are queued
  for the user to review when they return."; read-only → "This chat is
  read-only. Tools that change anything will not run." No formatting, no
  user-attribution, no state that is not on. `undefined`/empty when nothing
  is on — the exact request shape before item 6 (a no-state chat sends the
  two-layer request unchanged).

### 2. The notes ride as extra system LAYERS (deviation, recorded)

- The spec says "placed after the global and character prompts and before
  the recent messages". The implementation appends each note as its own
  system message AFTER the two prompt layers and BEFORE the conversation
  (the `systemLayers` mechanism of `run-turn`), not as appended text inside
  the last system message. The placement requirement is met exactly (after
  the prompts, before the messages, never at the very start — prefix caching
  is untouched), but the SHAPE is one extra system message per note, not
  one message with extra text. Recorded here and in the report; a follow-up
  could merge them into the character layer if a future stage needs it.

### 3. The away note keys off the PRE-FLIP attendance

- `send-message` captures the chat state the TURN STARTS with
  (`turnState`/`turnRegistryAway`, decision recorded in the 3e item 8 fix)
  BEFORE the away flip, and the request path uses the captured attendance
  for the note (`chat.turnAway`). Consequence: a user message that ends
  away still carries the away note for that one request — the note describes
  the state the turn started with, which is the state the queue decision
  was made under (the turn queues, not asks). A request after the flip
  carries no away note (the state is present again).
- The read-only note keys off the live `readOnly` flag (it is not flipped
  by any message).

### 4. Rebuilt every request, never stored, never shown as user text

- The notes are computed in the request path from the CURRENT state on
  every request; they are never written to the history table and never
  rendered as a message. A stored history carries no note text (test:
  `db-history.test.ts` "the state note in the request (stage 3e item 6,
  real database)" — the note never appears in the stored messages).
- Changing state between turns changes ONLY the note: the request prefix
  (global + character + conversation) is byte-identical; only the note
  layers differ (test: same describe, "changing state between turns changes
  ONLY the note").

## Consequences

- Prefix caching is preserved for every chat state (the note sits after
  the cacheable prefix).
- The note is honest: it describes the state the turn runs under, and the
  model is told the commands will not run — matching the queue behaviour.
- Tests: `db-history.test.ts` "the state note in the request (stage 3e item
  6, real database)" (7 tests: exact two-layer shape before item 6, away
  placement, read-only note, both-on four layers with the cache prefix
  untouched, note-only change, rebuilt-never-stored, no-database service
  unchanged).

## Tests

- `apps/desktop/src/core-host/db-history.test.ts` "the state note in the
  request (stage 3e item 6, real database)" (7 tests).
- `apps/desktop/scripts/verify-3e-window.mjs` 3e-state/3e-readonly/3e-away
  checks observe the note-driven behaviour end to end (queued result text,
  refusal text).
