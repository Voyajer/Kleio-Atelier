# Decision 029: inline approval cards, the "N approvals waiting" pill, and scroll behaviour (stage 2g item 3)

## Context

Stage 2e item 5 moved approval banners above the composer so they stayed
visible while the transcript scrolled. Stage 2g item 5 moved the approval card
INLINE into the transcript at the tool call's position — the card now sits
next to the tool call it belongs to, which is where the user's eye already is.
That placement change created four concrete problems the fix pass had to settle:

1. **An approval that arrives off-screen is invisible.** The card renders in
   the transcript, but if the user has scrolled up to read earlier output, a
   new approval below the fold gives no signal. The previous banner-above-
   composer placement solved this by accident (the composer never scrolls);
   the inline placement needs a deliberate answer.
2. **Auto-scroll fights the reader.** With the card inline, the transcript's
   auto-scroll-to-bottom (which follows streamed content) can yank a user who
   is reading backwards down to the new card — losing their place exactly when
   they need to see context to decide.
3. **Focus stealing.** The banner used to focus its note field on mount, so
   the user could type immediately. With inline cards appearing mid-transcript,
   that focus jump interrupts whatever the user is doing (typing a message,
   reading the terminal). The old behaviour also fought the new placement: an
   approval that appeared while the user was composing a message stole their
   draft's focus.
4. **The banner decision in the docs needs amending.** Decision 009 (and the
   stage-2e banner position) assumed banners above the composer. The inline
   placement supersedes that; the docs must say so rather than contradict it.

## Decision (a): an "N approvals waiting" pill, shown ALWAYS while approvals are pending

A small button sits above the composer (`data-testid="approvals-pill"`),
rendered whenever `state.pendingApprovals.length > 0`. It reads
"1 approval waiting" / "N approvals waiting" and clicking it scrolls to the
first waiting approval's inline card.

The pill is shown whenever ANY approval is pending — an honest superset of
"only when the card is off-screen". The alternative (detecting whether the
card is currently in the viewport and hiding the pill when it is) would
require layout-dependent measurement: scroll position, element offsets,
resize observers. That machinery is fragile in a renderer whose transcript
height changes with every streamed token, and it would make the pill's
visibility depend on scroll state the user is actively changing. The always-
shown pill is simpler, never lies, and duplicates nothing confusingly: a
card that is already visible is still visible, and the pill is a secondary
entry point, not a replacement.

The pill counts EVERY pending approval, including ones with no tool-call
link (the dev-approval scenario, or a sender that predates the `callId`
field). Those render the banner above the composer as before; they have no
inline card to scroll to, and the pill still says how many are waiting.

## Decision (b): auto-scroll follows the stream ONLY from the bottom

The transcript's auto-scroll-to-bottom now fires only while the user is
already at (or within 24px of) the bottom of the scroller. A user scrolled up
is reading, and a new token or a new approval card must not drag them down.
The at-bottom flag is updated from SCROLL EVENTS (the user's own scrolls and
the component's own programmatic scrolls alike), so a scroll the component
made does not flip the flag against itself and a scroll the user made is
respected. This replaces the stage-2e behaviour where every content change
pinned the view to the bottom.

## Decision (c): no focus stealing

The approval card does NOT take focus when it appears. The mount-time
`noteRef.current?.focus()` effect is removed. An approval is a question the
USER must answer, and yanking focus out of a message being typed or a
terminal being read is exactly the disruption the inline placement is meant
to avoid. The note field is still reachable by clicking it, and focusing it
sends the pause command like any other focus (the hover/focus pause of the
approval timer is unchanged — decision 014's timer semantics still hold).

## Decision (d): the approval's call id travels on the request

For the pill to scroll to the right card, the approval must be linked to its
tool call. The link travels the real path:

- `ToolCall` carries the server's call id (`call.id`).
- `tools.run` passes `callId: call.id` on `approvals.request()` (when the id
  is non-empty).
- The approvals registry carries `callId` onto the `PendingApproval` and
  emits it on the `approval-requested` event (`callId: z.string().optional()`).
- The chat store matches the event's `callId` against the tool-call lines
  (same id, same tool) and records the line's transcript position as
  `toolCallKey` on the pending approval. No match (no call id, or no line —
  the dev scenario) stays unanchored and falls back to the banner area.

The link is pure display data: it never decides anything, never resolves the
request, and an absent link changes nothing but the card's position.

## What supersedes what

- **Stage 2e item 5 (banners above the composer)** is superseded for anchored
  approvals: the card renders INLINE at the tool call's position. The banner
  area above the composer remains for unanchored approvals only.
- **Decision 009 (deferred approval stays visible)** is unaffected in its
  core claim (the core owns the deadline and defers on its own schedule);
  the banner's POSITION is what changes, and this decision records that.
- **The stage-2e banner-scrollIntoView effect** (scroll the page to the
  banner when it appears) is replaced: a new approval no longer moves the
  viewport on its own. The pill is the only entry point to scrolling.

## Consequences

- The transcript's auto-scroll no longer pins to the bottom on every token;
  a reader scrolled up stays put. This is the intended behaviour change.
- A test environment without `scrollIntoView` (jsdom) is guarded: the pill's
  scroll is a no-op when the method is absent, so the component never throws.
- The pill's scroll target is the FIRST ANCHORED pending approval's card,
  found by scanning the transcript for the first tool-call entry whose key
  matches a pending approval. Unanchored approvals are skipped (they have no
  card; their banner needs no scrolling).
- The `callId` field on `approval-requested` is optional, so an existing
  sender that does not set it keeps its meaning (banner above the composer).
