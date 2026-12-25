# 043 — Address messages by the stored row id, not by position (fix pass item 1)

Fix pass item 1 (user order): "address messages by the stored database row id,
not by position. Send the DB row id with EVERY message to the UI, on history
load AND on live events. Use it for edit, delete, regenerate, branch, swipe AND
the markdown toggle. Remove position addressing completely."

This decision **reverses decision 039**, which chose position addressing. It
predicted its own reversal:

> If a later stage needs durable cross-device message identity, the right fix is
> option 1 (expose the core id), and this decision should be revisited then — it
> is recorded so the trade-off is explicit rather than accidental.
> — docs/decisions/039-message-identity-for-edit-branch.md:60

That is what is happening. Option 1 of 039 ("Expose the DB row id (or `seq`)
through `get-state` and have the UI send it back") is what this decision takes.

## Numbering

The next free decision number is 043 (`docs/decisions/` ends at
`042-swipe-candidates-storage.md`). The only prior citation of "043" in the
tree was a CODE COMMENT —
`packages/ui/src/features/chat/ChatView.tsx:100`, "the `markdown_toggle`
column, decision 043" — which pointed at a decision that was never written (the
column actually arrived in fix pass item 3, migration v5, and was documented
nowhere; see 039's "does NOT do" list and the fix-pass report). That comment is
wrong today: the DB-backed toggle is not decision 043's subject, and 043's
subject IS the addressing of that toggle. The comment is corrected in the
implementation commit so it points at this file.

## The problem: three competing position-counting schemes

Position addressing does not have one definition in this codebase. It has
three, and they disagree. Every one of them is a count over a DIFFERENT row
population, so any chat whose rows are not exactly "the transcript messages"
gives them different answers.

**Scheme A — the UI's transcript count.**
`positionOfMessage()` at `packages/ui/src/features/chat/ChatView.tsx:357`
counts transcript entries with `kind === 'message'`. It therefore SKIPS
`tool-call` entries (which are not `kind === 'message'`) but DOES count
`local_note` rows — slash-command replies are appended to the transcript as
messages with role `local_note`, so they consume a position.

**Scheme B — the core's unfiltered row list.**
`listRows()` at `packages/core/src/store/message-operations.ts:27` is

```sql
SELECT id, seq, role, parts_json FROM messages WHERE chat_id = ? ORDER BY seq
```

with **no filter at all**. It counts tool rows, `local_note` rows and inactive
swipe candidates. `rowIdAtPosition()` at `:54` then indexes
`rows[position - 1]`.

**Scheme C — two counts in one file, disagreeing with each other.**
`rowIdAtPositionFor()` at `packages/core/src/agent/agent-service.ts:2733` and
`markdownTogglesFor()` at `:2769` also index the UNFILTERED row list
(`SELECT id FROM messages WHERE chat_id = ? ORDER BY seq`). But
`swipeGroupsFor()` at `:2469` is the ONE function that filters to
snapshot-visible rows — `role != 'local_note' AND (is_active IS NULL OR
is_active = 1)` — mirroring the snapshot SQL at
`packages/core/src/store/chat-history.ts:168`.

### Net effect

The UI sends a Scheme A number. Schemes B and C decode it as an index into a
different list. They agree only when a chat contains no tool call, no
`/help` note and no inactive swipe candidate — which is most chats, and none of
the ones that matter. On any other chat:

- `edit-message`, `delete-message`, `regenerate-from`, `branch-from` and
  `set-markdown-toggle` can act on the WRONG row — the row at UI-position _n_
  in the transcript is not the row at index _n-1_ of the unfiltered list.
- `delete-message` then DESTROYS MORE THAN ASKED: it deletes the resolved row
  and everything after it, so an off-by-k resolution destroys k extra real
  messages. This is data loss, not a display bug.
- `set-markdown-toggle` writes the column onto the wrong message, and
  `markdownTogglesFor` reads it back keyed by a third count.
- Commit `3dd0861` half-fixed this by making `swipeGroupsFor` filter, but it
  did so by making Scheme C's swipe half match the snapshot while leaving the
  toggle and the operation handlers on the unfiltered list. Three schemes
  became three-and-a-half, and the disagreement is now _inside_ one file.

A positional address is not an identity. It is a claim about what else is in
the table, recomputed on every read, by code that does not agree with itself.

## The decision

**Durable identity for a message is the stored database row id** — the UUIDv7 in
`messages.id`, minted by `newUuidv7` inside the core's insert path and already
present on every stored row. Every message-related operation is addressed by
that id. Position addressing is REMOVED.

### How the UI obtains the row id for every message

Two paths, and both must carry it:

1. **On history load.** `get-state` and `open-chat` carry, for every message in
   the transcript, the `rowId` — the stored `messages.id`. The transcript entry
   holds it for the life of the message, so a bubble rendered from a fresh load
   is addressable immediately.
2. **On every live event that introduces a message.** Any event that causes the
   UI to append or replace a message carries the row id with it, so a message
   that arrives mid-session is addressable the moment it appears, without a
   reload. A live event for a message that has no row yet (see below) carries no
   row id.

The id is written into the protocol message shape (so it is the same field
everywhere the UI reads a message), into the swipe-group candidates (a
candidate IS a row, so it is addressed by its row id), and into the live events
that carry messages.

### Messages with no row yet: not addressable, and that is the honest answer

An optimistic or echoed local message — the user's message before the core has
stored it, a streaming reply not yet flushed — has NO `messages.id` yet. The
rule is explicit:

> **A message with no row is not addressable for server operations.** The UI
> disables (or defers) edit / delete / regenerate / branch / swipe / toggle on
> such a message. It never invents a position to stand in for the missing id.

A disabled control on an unsaved message is honest: there is genuinely nothing
to edit yet. A guessed position would silently target a neighbour — the exact
failure this decision exists to remove.

### Operations keep their 039 semantics, with the target resolved by id

The group semantics decided in 039 and its addendum are UNCHANGED; only how the
target is _found_ changes:

- **edit / delete / regenerate** still act on WHOLE tool-call groups — a tool
  row is never orphaned from its call or its result.
- **branch-from** still copies rows up to and including the addressed message.
- **delete-message** still removes the addressed message and everything after
  it.

Because the target is now resolved by `messages.id` lookup rather than by index
into a filtered or unfiltered list, **the row-population filter no longer matters
for correctness.** Scheme A/B/C disagreement becomes impossible by
construction: there is nothing left to disagree about. This is the property
position addressing could not have, and it is why this is a reversal rather than
a patch.

### An unknown id is an error and changes nothing

This is the safety property that replaces "the index was in range". For every
row-id-addressed command:

- If the id does not resolve to a row **in this chat**, the command FAILS with a
  readable error naming the problem (an unknown id, not a silent no-op and not a
  fallback to a neighbour).
- The transaction ROLLS BACK. No rows change — not the addressed one, not its
  group, not anything after it.
- The UI does NOT mutate its optimistic state on a failed result. The
  transcript is unchanged, because nothing in storage changed.
- An id that belongs to a row in a DIFFERENT chat is treated as unknown: the
  command is scoped to the `chatId` on the request, and a row outside that scope
  is not a target.

"A command that cannot resolve its target changes nothing" is the invariant. A
partial application is a bug, and the test suite asserts it: an unknown id is an
error and leaves the stored rows byte-identical.

## Reconciliation with docs/DESIGN.md:364 (recorded, not silently changed)

`docs/DESIGN.md:364` says:

> A message row is exactly what the model conversation contains, with typed
> parts; one assistant message per model step.

Two shipped features already violate that sentence, and this decision does not
fix them — it records the tension, because AGENTS.md forbids changing a design
decision on my own:

- **`local_note` rows** (fix pass item 1) are stored in `messages` with role
  `local_note` and are NEVER sent to the model. They are not part of the model
  conversation, so they are not "exactly what the model conversation contains".
  The snapshot filter excludes them; the unfiltered row list does not. This is
  one of the two populations that made Schemes B and C disagree.
- **Inactive swipe candidates** (decision 042) are stored in `messages` with
  `is_active = 0` and are not what the model sees either. Same tension, other
  axis.

`messages` is therefore best read today as "the stored transcript", a superset
of "the model conversation", with filters (`role != 'local_note'`,
`is_active IS NULL OR is_active = 1`) marking the model-visible subset. DESIGN.md
was NOT edited by this fix pass. If a later stage wants the sentence to be true
again, the honest options are a `kind`/`purpose` column distinguishing
model-conversation rows from note rows, or moving notes and candidates out of
`messages` — both are storage-shape decisions for a later stage, not something
to decide here in passing.

## What supersedes what

- **Decision 039's position rule** (the `messageId` field means "the position /
  index the UI is pointing at", resolved by `ROW_NUMBER()` over `ORDER BY seq`)
  is SUPERSEDED. The `messageId` field on `edit-message`, `delete-message`,
  `regenerate-from`, `branch-from`, `swipe-regenerate`, `swipe-switch` and
  `set-markdown-toggle` now means **the stored row id**. Any residual positional
  field is deleted, not merely ignored.
- **Decision 039's group semantics are NOT superseded.** Whole-tool-call-group
  edit/delete/regenerate, branch-copies-up-to-and-including, delete-removes-this-
  and-everything-after: all still hold. Only the addressing changes.
- **Decision 042 (swipe candidates)** is unaffected in its storage shape. Its
  candidates carry and are addressed by their own row ids; `swipeGroupsFor` no
  longer needs to compute a position to match a group to a rendered reply, so
  the `3dd0861` position fix becomes unnecessary rather than wrong.
- **Decision 035 (utility model and titles)** is unaffected by this decision.
  Fix pass item 7 (amending 035) is handled SEPARATELY and is not part of item 1.

## Consequences

- The protocol gains a durable id on every message shape it sends to the UI, and
  on the swipe candidates. The UI stops computing positions.
- `packages/core/src/store/` gains a single row-id-addressed set of helpers;
  the positional indexing (`listRows`/`rowIdAtPosition` in `message-operations.ts`,
  `rowIdAtPositionFor` and the position walk in `markdownTogglesFor` in
  `agent-service.ts`) is deleted. `markdownTogglesFor` becomes keyed by row id.
- `ChatStoreState.markdownToggles` changes from `Record<number, boolean>` to a
  row-id-keyed map. `MessageBubble`, `MessageActions`, `SwipeControl` and
  `SwipeArrows` take the row id.
- Test ids change from position-based (`edit-message-<pos>`,
  `delete-message-<pos>`, `regenerate-message-<pos>`, `branch-message-<pos>`,
  `swipe-arrows-<pos>`, `swipe-prev-<pos>`, `swipe-next-<pos>`,
  `swipe-position-<pos>`, `swipe-regenerate-<pos>`) to row-id-based. Every
  consumer of those test ids is updated in the same change, including the
  real-window verification scripts.
- A message the UI has not yet had stored cannot be operated on. That is a
  visible, intended restriction, not a gap.
