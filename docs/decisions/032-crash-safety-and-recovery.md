# 032 — Crash safety: partial saves, startup recovery, restart notices

Stage 3a item 3. Implements STAGE-3.md item 3: the user message is saved
before the model is called (done in item 2), a streaming reply is saved
periodically as an `incomplete` message, and after a hard kill the next
start repairs the conversation and shows what happened.

## Context

A turn writes rows to the `messages` table as it goes (item 2), but only at
two points: the user message before the model call, and the assistant reply
when the turn ends. A SIGKILL between those two points loses the reply so
far. The stage spec asks for at least one save every 2 seconds or 2 KB,
throttled, never per delta, and for a startup recovery that repairs the
conversation instead of leaving dangling tool calls or a fake "running" state.

## Decision (a): partial rows and the throttle

A `createPartialWriter` (core `store/partial-writer.ts`) accumulates the
streaming text and reasoning and writes the in-progress assistant message as
an `incomplete` row. The throttle: the first feed always writes; after that
a write happens only when at least `intervalMs` (default 2000) elapsed since
the last write OR at least `minBytes` (default 2048) accumulated since it.
The writer never writes per delta — the check runs per chunk but the write
is gated. The clock and both thresholds are injected; tests drive them with
a fake clock.

## Decision (b): row identity — (chat, turn_id, step)

The in-progress reply is ONE row, not one row per flush. Its identity is
`(chat_id, turn_id, step)` — the same identity the final reply row uses.
The DB history implements the optional `upsertPartial(message, meta)` and
`clearPartial()` methods:

- `upsertPartial` UPDATEs the existing `incomplete` assistant row with the
  same (turn, step) when one exists, else INSERTs it. `seq` is assigned only
  on INSERT, so a row keeps its transcript position across flushes.
- `clearPartial` DELETEs the (turn, step) `incomplete` row — used when a
  turn ends in `error` (the pinned "an error stores nothing" rule: a partial
  must not survive an error turn).
- The final append PROMOTES: when `append` is called for an assistant
  message with a meta that matches an existing `incomplete` row's identity,
  the row is UPDATEd in place (parts, status → complete, usage) instead of a
  second row being inserted. This is what keeps the pinned "exactly one
  assistant message per step" invariant true across the partial path: the
  partial row IS the final row, promoted.

The in-memory history implements both methods as no-ops: memory dies with
the process, so there is nothing to recover and nothing to promote.

## Decision (c): the tool-phase partial

When a step asks for tool calls, `runToolPhase` calls `writer.adopt(message)`
before running any tool: the assistant tool_calls message becomes the
in-progress row (status `incomplete`). If the process dies mid-tool, that row
is already in the database and recovery can pair its calls. The phase end
records the buffered messages EXACTLY AS BEFORE — the full buffer, including
the assistant tool_calls message. On the DB path the append of that first
message PROMOTES the adopted row in place (one row, `seq` kept), so the row
count and the pinned "one assistant message per step" tests are unchanged;
on the in-memory path the append is a plain append, exactly as today. A
phase that ends in `error` clears the partial (the phase records nothing, so
the partial must not survive either).

## Decision (d): startup recovery

`store/recovery.ts` runs at service creation when a database is present
(`recoverAllChats`) and per chat (`recoverChat`, exported for tests):

- Every assistant `tool_call` part in the chat with no matching `tool_result`
  part anywhere in the chat gets a new `role: "tool"` row with the text
  `Not run: Kleio restarted.` (the recovery text, classified `not-run` by the
  pinned classifier). This repairs the conversation so the next request has
  no orphaned call ids — the same invariant stage 2b fix 1 established for
  live stops.
- `incomplete` assistant rows STAY `incomplete` — they are real content the
  user saw being written. The UI marks them (decision 031's restored path
  plus the new `incomplete` flag on the state result).
- Running turns are NOT resumed. The chat comes back idle. The service keeps
  a per-chat recovery notice and reports it through `get-state`
  (`recovery` field) and through a `status` event with `detail` on the chat's
  sink when the chat is first opened after a restart.
- Terminals are gone: structural. The terminal manager is in-memory
  (`agent-service.ts`), so nothing survives a restart; pinned by a test that
  a restarted service has no terminals for a chat that had them.
- The working folder remains: `chats.working_folder` is read into the chat
  state when the database is present, and `set-working-folder` writes it.

## Decision (e): pending approvals

The approvals registry is in-memory and its pending map dies with the
process. Item 3 persists only what recovery needs: a pending request is
written to the `approvals` table as `decision = 'pending'` when it is
requested, and updated to its real decision (`approve`/`deny`/`dismiss`/
`defer` + note) when it resolves. The table's `decision` column has no CHECK
constraint (migration 1, `migrations.ts:113`), so the sentinel values
`pending` and `cancelled` need no schema change. Recovery updates every
`pending` row to `decision = 'cancelled'`, `note = 'Kleio restarted.'` —
the waiting turn is gone, so the request can never be answered; the tool
call itself is repaired by the orphan rule above. The full audit record
(request, justification, decision, note, who/when) is item 4's scope; this
is the crash-safety slice of it, recorded here so item 4 extends rather
than re-decides.

## Decision (f): the incomplete flag on the wire

`chatMessageSchema` is the model wire shape; adding a field to it would
send a non-OpenAI field to the server on every request. Instead,
`stateResultSchema` gains optional result-level fields:

- `incomplete: number[]` — the indices into `history` of the messages whose
  stored row is `incomplete`.
- `recovery?: string` — the per-chat recovery notice, present once after a
  restart that found something to repair or an incomplete message.

The UI store marks those messages (`UiMessage.incomplete`) and renders a
marker on the bubble; `restoredToolStatus` gains the restart-text pattern
(mirrored, pinned by a test that reads the core's own constant, the same
pattern as the note marker line).

## Tests

- Core unit: the partial writer's throttle (fake clock: never per delta,
  the 2 s gate, the 2 KB gate, the first-feed write, adopt/clear/wrote),
  the DB history's upsert/promote/clear SQL (RecordingDatabase extended
  with the new statements), the classifier's restart text, recovery's SQL
  over the fake database.
- Real `node:sqlite` (apps/desktop): a mid-stream kill (abandon a hanging
  turn, reopen the database, assert the incomplete row is there and the
  reply is marked incomplete after recovery), a mid-tool kill (abandon a
  tool run, assert the orphan gets the restart result row), a mid-approval
  kill (abandon a pending approval, assert the approvals row is cancelled
  and the tool call is repaired), and the working-folder persistence.
- The real SIGKILL process test: a child process running the core host
  against a temp database, killed mid-stream with SIGKILL, restarted; the
  restart asserts the partial row survived and recovery ran. This follows
  the decision-019 harness shape (one process per scenario, fresh temp
  folders).
- UI: hydration marks the incomplete indices and the restart status; the
  notice renders.

## What this does NOT do

- It does not resume turns, re-run tools, or replay approvals.
- It does not persist the approvals audit fully (item 4).
- It does not move rules.json (item 4).
