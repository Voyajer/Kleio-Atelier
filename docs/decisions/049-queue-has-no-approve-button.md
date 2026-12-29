# 049 — The away queue has no approve button (stage 3e)

## Status

Accepted — stage 3e item 5. Builds on the approvals design (decisions 009,
029, 032); supersedes nothing.

## Context

Stage 3e item 5: a call that would ask for approval in an away chat does not
wait — it returns immediately and the request is kept in a queue for that
chat. The spec: "The queue shows in the chat as a list ... and a Dismiss
button. There is deliberately no Approve button: approving does not resume
anything. The user can create an Always rule from a queued request and then
tell the agent in chat to try again, which makes a fresh request."

## Decision

### 1. No Approve button, and why

- A queued approval is a DEAD request: its turn is gone (the call returned
  the queued result and the agent continued), so there is nothing to
  resume. An Approve button would imply resumption that cannot happen — a
  lie in the UI.
- What the user CAN do from a queued request: Dismiss it (drops the entry),
  or create an Always/Never rule from its segments (the 2g per-segment
  dialog, reused verbatim) and then tell the agent in chat to try again —
  the retry is a FRESH request, which the rules decide. This keeps the
  rules as the only source of "run without asking" and the queue as a
  review list, not a resumption surface.

### 2. The queue is a stored list, not a pending banner

- Queued requests live in the approvals table with status `queued`
  (`queueApproval`/`listQueued`/`dismissQueued` in `db-approvals.ts`), so
  they survive a restart. They are NOT the pending-approval banner: a
  queued request has no timer, no pause/resume, and no answer command —
  `answer-approval` on a queued id is refused (the request is not pending).
- The UI renders the queue as "N waiting while you were away" with the
  exact action, the segments + Always/Never dialog, and Dismiss
  (`QueuedApprovals` in ChatView); the store keeps the list
  (`queuedApprovals`) with `dismiss-queued-approval`.

### 3. Read-only wins over the queue

- A mutating call in an away chat is REFUSED by read-only, never queued
  (read-only is a stricter restriction than away; refusing is stronger
  than deferring). A call that would not ask (an Always-covered or a
  never-asking `list`) runs even in an away chat — the queue is only for
  calls that WOULD ask.

## Consequences

- The queue cannot be used to "approve later" — the user's only path to
  running a queued action is a rule + a fresh request, which the rules and
  the approval path already govern.
- The queue survives restarts and shows after one; a user message ends away
  and the queue stays (the requests are still unreviewed).
- Tests: `db-approvals.test.ts` "the away queue (stage 3e item 5)" (6),
  `tools.test.ts` "the away queue (stage 3e item 5)" (8, incl. read-only
  wins and the no-queue-store fallback), `db-history.test.ts` "the away
  queue (stage 3e item 5, real database)" (7, incl. restart survival),
  `chat-view.test.tsx` "the away queue (stage 3e item 5)" (5, incl. the
  justification labelled as the agent claim and the segments dialog).

## Tests

- `packages/core/src/store/db-approvals.test.ts` (6 tests).
- `packages/core/src/tools/tools.test.ts` "the away queue (stage 3e item 5)"
  (8 tests).
- `apps/desktop/src/core-host/db-history.test.ts` "the away queue (stage 3e
  item 5, real database)" (7 tests).
- `packages/ui/src/features/chat/chat-view.test.tsx` "the away queue (stage
  3e item 5)" (5 tests) + `chat-store.test.ts` (store list/dismiss).
