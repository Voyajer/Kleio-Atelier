# 039 — Message identity for edit, delete, regenerate and branch (stage 3b)

Stage 3b items 6 and 7 (STAGE-3.md: "Edit, delete, regenerate … Swipes on the
latest reply only … Branch. 'Branch from here' copies messages up to that
point into a new chat"). The protocol commands added for these (`edit-message`,
`delete-message`, `regenerate-from`, `branch-from`) each carry a `messageId`.

## The problem

The UI (`packages/ui/src/state/chat-store.ts`) mints its OWN message ids when
it hydrates or appends a message — `this.newId('user')`, `this.newId('assistant')`
(see `hydrateFromHistory`, `appendDelta`, `send`). These ids are ephemeral: they
exist only in the renderer's store, they are regenerated on every `get-state`
reload, and they have NO relationship to the `messages.id` column the core
writes (a UUIDv7 from `newUuidv7`, generated inside
`createDbHistory.insertMessage`).

So a `messageId` that arrives at the core from the UI cannot be resolved to a
row by looking it up in the `messages` table — the two id spaces do not meet.
This is a real gap between the protocol schema (which assumes a shared id) and
the storage layer (which never exposes its row ids to the UI).

## Options considered

1. **Expose the DB row id (or `seq`) through `get-state` and have the UI send
   it back.** Most faithful to "messageId", but it changes the `get-state`
   result shape and every hydration path, and the UI would have to track the
   core id per message. Larger blast radius.
2. **Send the message POSITION (index in the transcript).** The transcript is
   already an ordered list in both the store and the DB (`ORDER BY seq`). The
   UI knows the index of every bubble it renders. Position is stable for a
   loaded chat and needs no new id plumbing. The downside: position is not a
   durable identity — if the chat changes on another device the index shifts.
   For a single-user desktop app with one writer, that is acceptable for this
   stage.
3. **Map UI id -> core id via a side table.** Rejected: a whole new table and
   migration to solve a problem the transcript order already solves.

## Decision

Use **position (`seq`)** as the addressing mechanism for the stage-3b message
operations, and record it here so the `messageId` field in the existing schemas
is understood as "the position/index the UI is pointing at", not a DB primary
key. Concretely:

- The core resolves a target by the message's ORDER index within the chat
  (`ROW_NUMBER()` over `ORDER BY seq`), not by a `messages.id` lookup.
- `edit-message` replaces the parts of the addressed row and DELETES every row
  with a greater `seq` (the spec: "any subsequent messages are discarded").
- `delete-message` deletes the addressed row and every row after it, and
  removes WHOLE tool-call groups so no call or result is orphaned (the spec:
  "deleting removes whole tool call groups").
- `regenerate-from` is `delete-message` semantics followed by re-running the
  turn from the addressed user message; it discards later messages after a
  confirmation and warns when a later turn ran commands or edited files
  (rewinding does not undo anything on the computer).
- `branch-from` copies every row with `seq <=` the addressed row into the new
  chat row, without approvals or terminals.

If a later stage needs durable cross-device message identity, the right fix is
option 1 (expose the core id), and this decision should be revisited then — it
is recorded so the trade-off is explicit rather than accidental.

## What this does NOT do

- It does not implement swipes/candidates (a separate concern: storing multiple
  assistant candidates for the latest reply, showing `‹ n/m ›`, feeding only the
  active one to the model, discarding the rest when the user sends the next
  message). That needs its own storage shape and is tracked separately.
- It does not change the `get-state` result shape or the UI id scheme.

## Amendment (fix pass item 1, 2026-12-25): the position rule is superseded

The addressing rule in Decision above — "use **position (`seq`)** as the
addressing mechanism … the core resolves a target by the message's ORDER index
within the chat (`ROW_NUMBER()` over `ORDER BY seq`)" — is SUPERSEDED by
decision 043 (`docs/decisions/043-message-addressing-by-row-id.md`).

Durable identity is now the stored database row id (`messages.id`, the UUIDv7).
The core sends the row id with every message to the UI, on history load AND on
every live event that introduces a message, and every message operation
(`edit-message`, `delete-message`, `regenerate-from`, `branch-from`,
`swipe-regenerate`, `swipe-switch`, `set-markdown-toggle`) is addressed by that
id. Position addressing is REMOVED, not merely supplemented. This is exactly
option 1 of the "Options considered" section above, which the closing paragraph
of Decision predicted ("if a later stage needs durable cross-device message
identity, the right fix is option 1 (expose the core id), and this decision
should be revisited then").

What is NOT superseded: the group semantics recorded in the bullet list of
Decision above still hold — `edit-message` replaces the addressed row's parts and
discards later rows, `delete-message` removes whole tool-call groups so no call
or result is orphaned, `regenerate-from` is delete-then-re-run with its
confirmation and its "rewinding does not undo anything on the computer" warning,
and `branch-from` copies rows up to and including the addressed one. Only the way
the target is FOUND changes: a `messages.id` lookup instead of an index into a
row list. Decision 043 records why the positional schemes had to go (three
competing counts over different row populations, so delete could destroy more
than asked) and defines the unknown-id rule (the command fails, the transaction
rolls back, no rows change, the UI keeps its optimistic state).

The original text above is left intact as the record of what was decided at
stage 3b and why.
