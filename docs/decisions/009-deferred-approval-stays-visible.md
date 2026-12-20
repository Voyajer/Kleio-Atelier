# Decision 009: a deferred approval stays visible, and Dismiss drops it (stage 2a defect 2; stage 2b fix 3)

## Context

Stage 2a built the approval banner with three buttons — Approve, Deny, Defer —
and the core's registry with a `defer` decision that **does not resolve** the
request (DESIGN.md §7: "Expiry **defers**, never denies"; the defer path in
[`answer()`](../../packages/core/src/approvals/approvals.ts) returns a resolution
and leaves the request in the pending map).

The UI disagreed with the core. `answerApproval()` in
[`chat-store.ts`](../../packages/ui/src/state/chat-store.ts) dropped the banner
on ANY `ok` result, so clicking Defer made the banner disappear while the core
kept the request pending. The consequence is safety-relevant and asymmetric: a
deferred action the user **can** see is merely untidy, a deferred action the user
**cannot** see is worse than one they can — it is a pending permission request
nobody is looking at, with no way to re-answer it.

The real-window verification found this by clicking Defer: the banner went away
and never came back.

## What DESIGN.md already settles

- §7: "Expiry **defers**, never denies." Deferral is the safe direction; denial
  is not a thing the timer may do.
- §7: "Late approval wakes the agent; an identical reissued call runs without
  asking again." A late approval must still be possible, which presupposes the
  request is still there to approve.
- §7: the approval box shows the exact action first and prominently, then the
  agent's justification. Nothing in §7 says a deferral hides any of that.

So the core's behaviour is right and the UI was wrong. Aligning the UI to the
core is not a design change; it is what the design already says.

## The one genuinely open question, and the choice made

DESIGN.md does not say what a deferred request should LOOK like. Two readings:

1. **Keep the same banner, marked as deferred.** The request is still pending,
   so it is still shown as pending, with a note that the user deferred it and
   that Approve/Deny are still available.
2. **Move it to a separate "deferred" list** away from the chat, re-entering the
   chat when re-answered.

**Chosen: (1).** Reasons:

- It is the smaller change and the one that cannot lose the request: the banner
  is rendered from `pendingApprovals`, which is exactly the set the core still
  holds, so the two cannot drift.
- A separate list would need its own protocol surface (a "deferred" event or a
  state query), its own store slice and its own place in the layout — new
  machinery for a state the core already represents as "pending".
- It keeps the safety property visible: the user sees, in the chat, that a
  permission request is still outstanding.

Recorded here rather than decided silently because `AGENTS.md` forbids changing
a design decision on one's own, and the presentation of a deferred approval is
close enough to a design question to be worth writing down.

## What was implemented

- **Protocol** (`approvalRequestedEventSchema`): an optional `deferred` boolean.
  Optional, so an older sender keeps its meaning. Absent means false.
- **Protocol** (`answerApprovalCommandSchema`): a `dismiss` decision (stage 2b
  fix 3). It is not a permission decision — the request was already deferred, so
  dismissing drops it rather than approving or denying anything.
- **Core** (`approvals.ts`): a `defer` records `deferred: true` on the request
  the core still holds and re-emits that request's own `approval-requested`
  event — the SAME channel a pause/resume announcement already travels. No new
  event type, so no new client contract, and the re-emit is what tells a client
  "still pending, and you deferred it".
- **Core** (`approvals.ts`, stage 2b fix 3): `dismiss` resolves the caller with a
  "not run" outcome and forgets the request, so no late approval can ever land
  and no zombie pending request survives. Expiry now resolves the caller with
  `defer` AND keeps the request pending as a deferred, caller-settled record
  (timer disarmed) — approve/deny/defer are refused on it, and only `dismiss`
  may act, dropping the record.
- **UI store** (`chat-store.ts`): `answerApproval()` no longer drops the banner
  for `defer`; it drops it for `approve`, `deny` and `dismiss`, which the core
  resolves and forgets at that instant. `approval-expired` no longer drops the
  banner: the core keeps the request pending as deferred and re-announces it,
  which switches the banner to the Dismiss-only state. A re-emit updates the
  deadline, the pause state and the deferral flag in place.
- **Banner** (`ApprovalBanner.tsx`): a deferred request shows a **Dismiss button
  only** — no Approve, no Deny, no Defer — plus a note telling the user to ask
  the agent to try again if they still want the action. The response-note field
  is hidden (there is no decision left to annotate). `data-deferred` on the
  fieldset is the hook the tests and any CSS key off.

## What this is NOT

- It is **not** a way to make an approval disappear while it is still answerable.
  A request that is still being considered keeps its Approve/Deny/Defer buttons.
  A banner is removed only when the core no longer holds the request: `approve`,
  `deny`, `dismiss` (the user drops a deferred request), or an emergency stop
  (`approval-cancelled`). Expiry no longer removes a banner — it defers, and the
  request stays visible as a deferred record the user can dismiss.
- It is **not** an auto-approve or a skip. Dismissing a deferred request grants
  nothing; it only drops the request so a late approval can never land. The agent
  still cannot decide its own request.
- It does **not** change the timer. Expiry still defers on the core's own
  schedule and never denies; the deferred request keeps its (now disarmed)
  deadline as a record.

## Consequences

- A deferred request accumulates re-announcements: one per deferral. That is the
  same cost a pause/resume already pays, and it is what keeps clients honest
  without a new event type.
- The `deferred` flag is a DISPLAY fact. It never resolves a request, never
  grants anything and is never read by a permission rule.
- A deferred request whose caller already resolved (expiry) is a RECORD, not a
  permission: approve/deny/defer are refused on it, and only `dismiss` drops it.
  This is what makes "dismiss after expiry" meaningful — the core still holds the
  record, so dismissing it actually removes something.
- Tests: the registry proves the re-emit, that a user deferral leaves the caller
  waiting, that expiry keeps a caller-settled record, and that `dismiss` drops it
  (`approvals.test.ts`); the tool registry proves a dismissed call reports "not
  run" and never runs (`tools.test.ts`); the store proves the banner survives a
  defer, that `approval-expired` no longer drops it, and that `dismiss` drops it
  (`chat-store.test.ts`); the view proves the deferred banner shows Dismiss only
  (`chat-view.test.tsx`). None of these were exercised in a real window at the
  time of writing.
