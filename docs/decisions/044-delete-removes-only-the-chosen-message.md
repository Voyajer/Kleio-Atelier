# 044 — Delete removes only the chosen message; "Delete from here" is separate

Part A of the stage-3 follow-up (user order): "'Delete' removes only the chosen
message; every message before and after it stays. If the chosen message is part
of a tool step (an assistant message with tool calls, its tool results and
approval notes), remove that whole step and nothing else, so no call or result
is orphaned. Deleting a swiped reply removes all of its candidates. Deleting
does not undo anything on the computer; if the deleted step ran commands or
edited files, the confirmation says so. 'Delete from here' is a separate menu
action with its own confirmation, doing what Delete does today. Edit and
regenerate keep their current behaviour."

This decision CHANGES the group semantics that decision 039 established and
decision 043 carried forward ("delete-message still removes the addressed
message and everything after it"). Only DELETE changes; edit and regenerate
keep 039's truncation semantics unchanged, as ordered. Addressing stays by the
stored row id (decision 043) throughout.

## The two operations

### `delete-message` — remove ONE message (one tool step)

- The addressed row is removed. Messages before and after it STAY.
- If the addressed row sits inside a tool step — a `tool_call` part, a
  `tool_result` part, or an `approval_note` part that references one of those
  call ids — the whole step is removed: the row itself plus every row in the
  chat whose parts reference any call id present on the removed rows. One
  iteration to a fixpoint is enough (call ids are minted per call, so no chain
  forms), but the walk is written as a fixpoint anyway so a future part kind
  that links steps cannot split a group.
- If the addressed row is a swipe candidate (has a `parent_id`, decision 042),
  ALL candidates of that group are removed: deleting a swiped reply deletes
  the reply with all of its candidates, because a surviving sibling would be
  an orphan candidate with no group to belong to.
- An unknown id is still an error and changes nothing (decision 043's
  invariant): the id must resolve to a row of THIS chat or nothing is written.
- Deleting does NOT undo anything on the computer. When the removed rows carry
  tool calls, the confirmation must say so (the wording is the view's job; the
  core reports `removedToolCalls: true` so the view can word it honestly).

### `delete-from-here` — remove the message and everything after it

A NEW command (`delete-from-here`, addressed by row id) that does exactly what
`delete-message` did before this decision: remove the addressed row and every
row after it, expanded forward over tool groups so no call or result is
orphaned (`expandDeletionToToolGroups`, unchanged from 039/043). It gets its
own menu action and its own confirmation ("Delete this message and everything
after it?" plus the tool-call warning when later rows ran tools).

Edit (`edit-message`) and regenerate (`regenerate-from`) are UNCHANGED: they
still discard everything after the addressed message (039's semantics, kept
because the user ordered it).

## Why the tool-step rule is a set of call ids, not a seq window

A tool step's rows are not contiguous by construction: an approval note, a
tool result and the call can interleave with other rows of the same turn, and
a swipe candidate can sit anywhere. The identity of a step is the set of call
ids its parts carry; removing "the whole step" is removing every row that
references any of those ids. This is the same principle 039 used for
truncation (never orphan a call from its result), applied to a hole in the
middle of the transcript instead of a cut at its end.

`local_note` rows and inactive swipe candidates participate in this rule only
through the call-id walk (they can reference call ids); they are never
otherwise special-cased.

## Consequences

- `deleteMessageById` changes meaning: it now removes ONE message (plus its
  step / swipe group). The old truncate-to-cut behaviour moves to a new
  `deleteFromHereById` function and a new protocol command, so no caller
  silently changes behaviour.
- The protocol gains `delete-from-here` (row-id addressed, same error rules).
- The UI gains a second action ("Delete from here") with its own confirmation;
  the existing "Delete" confirmation text changes to the single-message
  wording and carries the "does not undo anything on the computer" note when
  the removed rows ran tools.
- Decision 043's row-id addressing and unknown-id invariant are unchanged and
  still govern every command.
- Decision 039's group semantics for edit and regenerate are unchanged.
- Stage 3c (attachments): deleting a message removes the attachment files only
  it referenced; deleting a chat forever removes all of them. That rule builds
  on this decision's "remove exactly the addressed rows" shape and is
  implemented with 3c, not here.

## Tests

- Delete at the start / middle / end of a plain conversation: only the
  addressed row goes; the rest of the stored rows are byte-identical.
- Delete inside a tool step: the call row, its result row(s) and the approval
  note go together; neighbouring turns are untouched; no stored row references
  a call id that no longer exists (no orphan).
- Delete a swiped reply: every candidate of the group goes.
- `delete-from-here` keeps the old truncate semantics including the forward
  tool-group expansion.
- The next model request after each deletion is valid: deleting can leave two
  user or two assistant messages in a row, or a chat starting with an
  assistant message; the request builder merges adjacent same-role messages
  and drops orphan tool results, WITHOUT changing stored rows or the UI view.
  Tests read the stored rows before/after AND assert the exact request the
  fake server receives.
