# 042 — Swipe candidates storage for assistant replies (stage 3b fix pass)

Stage 3b item 6 (STAGE-3.md): "Swipes on the latest reply only: regenerate stores another candidate, arrows `‹ n/m ›` switch, the model sees only the active one, and once the user sends the next message the others are discarded."

Decision 039 explicitly deferred swipes: "It does not implement swipes/candidates (a separate concern: storing multiple assistant candidates for the latest reply, showing `‹ n/m ›`, feeding only the active one to the model, discarding the rest when the user sends the next message). That needs its own storage shape and is tracked separately."

This decision defines the storage shape for swipe candidates and supersedes the deferral in 039.

## The problem

A swipe is a set of sibling assistant replies for the same user turn. The user can:

- Regenerate to create a new candidate
- Switch between candidates with arrows
- See only the active candidate in the model's context
- Have non-active candidates discarded when the next user message is sent

The storage must support:

1. Multiple candidates per turn
2. One active candidate per turn
3. Filtering out non-active candidates from model requests
4. Deleting non-active candidates when a new user message arrives
5. Only applying to turns that ran no tools (tool turns keep the existing "regenerate from here" flow)

## Options considered

1. **A separate `swipe_candidates` table** with foreign keys to messages. Clean separation, but adds a join to every history read and complicates the message-operations flow.

2. **A `candidates` JSON column on the messages table**. Each message row carries an array of candidate parts. Simple, but the active-candidate filtering happens at read time, and the array grows/shrinks with each swipe.

3. **A `parent_id` column on the messages table** pointing to the "turn group" each assistant reply belongs to. Each candidate is its own row; the active one is marked with an `is_active` boolean. History reads filter to `is_active = true`. New swipes insert a new row with `is_active = true` and set the previous active row to `is_active = false`. When a new user message arrives, delete all rows in the turn group except the active one.

## Decision

Use **option 3: `parent_id` and `is_active` columns on the messages table**.

### Schema changes

Add two columns to the `messages` table:

- `parent_id TEXT` — the id of the "turn group" this message belongs to. For a swipe candidate, this is the id of the first candidate in the group. For a normal message, this is NULL.
- `is_active INTEGER` — 1 for the active candidate, 0 for non-active candidates. NULL for normal messages (not part of a swipe group).

### Behavior

1. **Initial assistant reply**: stored with `parent_id = NULL`, `is_active = NULL`.

2. **First swipe (regenerate)**:
   - The existing reply becomes the first candidate in the group. Set its `parent_id` to a new UUID (the group id) and `is_active = 0`.
   - The new reply is inserted with `parent_id = <group id>` and `is_active = 1`.

3. **Second swipe (regenerate again)**:
   - The current active candidate's `is_active` is set to 0.
   - The new reply is inserted with `parent_id = <group id>` and `is_active = 1`.

4. **Switch candidate**:
   - Find the target candidate in the group (by index or by a `seq` offset).
   - Set its `is_active = 1`.
   - Set all other candidates in the group to `is_active = 0`.

5. **History snapshot for model requests**: filter to rows where `is_active IS NULL OR is_active = 1`. This ensures:
   - Normal messages (not part of a swipe group) are included.
   - The active candidate of a swipe group is included.
   - Non-active candidates are excluded.

6. **New user message arrives**: delete all rows in the current turn's swipe group except the active one. This cleans up the non-active candidates.

7. **Tool turns**: a turn that ran tool calls does not swipe. The "regenerate from here" button on such a turn keeps the existing flow (delete everything after the user message and re-run the turn). No `parent_id` or `is_active` is set on tool-turn replies.

### Why this shape

- **Simple queries**: filtering to active candidates is a single WHERE clause.
- **No joins**: the candidates are in the same table, so no foreign key joins.
- **Easy cleanup**: deleting non-active candidates is a single DELETE with a WHERE clause.
- **Extensible**: if a future stage needs more metadata per candidate (e.g. a "liked" flag), it can add columns without changing the core shape.

### What this does NOT do

- It does not change the existing "regenerate from here" flow for tool turns.
- It does not add a new UI component for swipes — that is a separate concern (the UI reads the active candidate and shows arrows if there are siblings).
- It does not implement the arrow UI or the swipe gesture — those are UI concerns.

## Tests

Tests will verify:

- Stored candidates after each operation (create, switch, regenerate, send next message).
- The model request contains only the active candidate.
- Restart mid-swipe keeps the candidates.
- Export contains only the active candidate.
- Search indexes only the active candidate.
