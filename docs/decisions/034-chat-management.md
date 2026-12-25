# 034 — Chat management: the list, the sections, the badges

Stage 3a item 5 (STAGE-3.md: "chat list/management: sidebar with hierarchy,
sections (active/archived/trash), badges (running/waiting/unread), rename,
pin; a new chat is created lazily (no empty chats saved)").

## Context

Stage 3a items 1–4 put chats, messages and approvals in the database
(decision 030/031), with crash safety and recovery (032) and rules in the
database (033). What is missing is the management surface: the user needs to
see their chats, move between them, rename them, pin the important ones,
archive the old ones, trash the dead ones — and the app needs to reopen the
last chat on start.

The stage file is explicit about one trap: "a new chat is created lazily (no
empty chats saved)". A `create-chat` command that immediately writes a row
would leave an empty chat for every click of "New chat" that the user never
types into.

## Decision

### (a) One id per command: the base `chatId` is the target

Every chat management command (`open-chat`, `rename-chat`, `pin-chat`,
`archive-chat`, `trash-chat`, `delete-chat`) carries exactly one `chatId`
(the command base schema's) and that IS the chat the command acts on. The
protocol never grew a second "target chat" key — a duplicate `chatId` key on
a command schema is a silent trap (the later key wins in object spread), and
two keys for one concept is two ways to be wrong.

The exception is `create-chat`, which must say WHICH chat is being created
without colliding with the base `chatId`: it carries `newChatId` (the id the
caller will use) plus the optional `parentId`/`title`. The base `chatId` on
create-chat is the anchor the session is currently on (the event sink routes
through it), not the target.

### (b) Creation writes NOTHING; the row appears on the first stored write

`create-chat` allocates an id and returns `{ok: true, chatId}`. It does not
touch the `chats` table. The row is created by the DB history's `ensureChat`
on the first append (stage 3a item 2) — so a chat the user creates and never
types into leaves no trace, exactly as STAGE-3.md requires. The test
"create-chat allocates an id and writes NO row" proves it by counting rows.

Consequence for the panel: a freshly created chat is NOT in `list-chats`
until it has content. The panel creates, switches the visible chat locally
(`activeChatId`), and the list catches up on the first `chats-changed`
event or the next `loadChats`.

### (c) `chats-changed` carries the FULL list, emitted on the about-chat's sink

The event is `{type: 'chats-changed', chats: ChatInfo[], changedChatId?,
reason}`. The list is always complete (the panel swaps it in without
re-reading; there is no "patch one entry" path to keep in sync). The `reason`
enum (created/renamed/pinned/archived/unarchived/trashed/restored/deleted/
badges/activity/opened) tells the UI what happened so it can react (a badge
flash, a section move) without diffing.

The event is emitted on the sink of the chat the change is ABOUT
(`sinks.sinkFor(aboutChatId)`) — the same routing rule every chat event
follows (decision 013/016 precedent). A change to chat B does not wake the
listeners of chat A.

### (d) Sections are rows, not queries: `section` column + `app_meta`

The `chats` table (migration 1) already carries `pinned`, `section`,
`parent_id`, `title`, `title_source`, `last_message_at`. The panel filters
by `section`; trash is a section, not a deletion — restore is `setTrashed
(false)` and the messages are untouched (proven by the "trash and restore"
test). Delete-forever is a real `DELETE` and relies on the FK cascade
(`ON DELETE CASCADE` on messages and approvals — migration 1) to remove the
chat's data in one statement; no manual cleanup loop that can half-fail.

The last-open chat and the per-chat "opened" marks live in a new `app_meta`
table (migration 2: `key TEXT PRIMARY KEY, value TEXT NOT NULL`), keyed
`last-open-chat` and `chat-opened:<id>`. The unread badge counts assistant
messages with `seq >` the chat's open mark. Values are TEXT; readers parse
with `Number()` — a raw string compare would silently count everything
(caught by the unread test during development).

### (e) Badges are computed by the core, painted by the panel

`running` = a live turn controller exists for that chat; `waiting` = a
pending approval names that chat; `unread` = assistant messages after the
open mark. All three are computed at list time AND re-emitted in
`chats-changed` — the panel never computes a badge itself, so the display
can never disagree with the core. The "moving between chats while a turn
runs elsewhere" test pins that both badges stay correct across a switch.

### (f) The UI store holds the list; every mutation is a command

`ChatStore` gained `chats` + `lastOpenChatId` and eight methods
(`loadChats`, `createChat`, `openChat`, `renameChat`, `pinChat`,
`archiveChat`, `trashChat`, `deleteChat`). Each sends the command and records
a failed result into `state.error` (the same banner path as a failed turn).
The `chats-changed` handler swaps `state.chats` wholesale. The store does NOT
swap the transcript on `openChat` — the caller (App) decides when the visible
chat changes, because the transcript swap is a UI concern (the core returns
the full get-state shape; wiring the swap into the store would entangle the
two).

### (g) The panel renders hierarchy, sections and the menu

`ChatsPanel` groups the flat list by `parentId` (children nested under their
parent, an orphan child renders at top level rather than disappearing),
renders active/archived/trash as sections, paints the three badges, supports
rename-in-place (double-click or menu; Enter commits, empty commits nothing,
a typed title is never overwritten — item 6), and a context menu with
pin/unpin, rename, archive/unarchive, trash/restore, and a two-step
"Delete forever" for the no-undo action. The empty state says "No chats yet"
honestly.

## Rejected alternatives

- **Patch-style events** (`{chatId, pinned: true}`): the UI would keep its
  own copy and drift from the core on any missed event. The full list is one
  small array; swapping it is always correct.
- **Writing the row at create time**: violates "no empty chats saved" and
  litters the list with abandoned clicks.
- **A `targetChatId` key on every command**: two keys for one concept; the
  duplicate-key trap alone disqualifies it.
- **Store-owned transcript swap on open**: the store would need to know
  about terminal tabs, working folders and recovery notices at open time —
  that is the get-state result's job, and App already owns the visible chat.

## Tests

- Protocol (7): all eight commands parse (create uses `newChatId`), the
  rename schema refuses an empty title, the three result schemas parse, the
  event parses, the union keeps the chat keys (no left-to-right stripping).
- Core/DB (15, `db-history.test.ts`): lazy create writes no row; list
  ordering (pinned first, then last activity, distinct seeded times);
  hierarchy via `parent_id`; rename stamps `title_source='user'` and refuses
  empty; archive/unarchive move sections; trash/restore keeps messages;
  delete-forever cascades messages+approvals; open-chat returns the full
  get-state shape and records last-open; a restart reads the last-open chat
  back; `chats-changed` carries the full list; unread counts replies after
  the open mark; running/waiting badges are per-chat; switching mid-turn
  keeps both badges correct; the no-database refusal is readable.
- UI store (11): the event swaps the list; every method sends the right
  command with the target as the base `chatId`; failures surface via
  `state.error`.
- Panel (15, `chats-panel.test.tsx`): rows + active highlight; "New chat"
  for an empty title; nesting indent; orphan child at top level; the three
  badges; sections; click-to-open; new-chat button; rename in place (commit
  - empty-refusal); context menu actions per section; two-step delete;
    honest empty state.

## What this does NOT do

- Titles (item 6): `title` stays empty until the title flow fills it; the
  panel shows "New chat" as the placeholder.
- Search (item 7), trash purge (item 8), doctor checks (item 9).
- Cross-chat global search or a chat archive view beyond the section list.

## Amendment (stage 3b fix pass item 5, 2026-12-25): the store DOES swap the transcript on open

The rule from Decision (f) — "The store does NOT swap the transcript on
`openChat` — the caller (App) decides when the visible chat changes" — and the
rejected alternative "Store-owned transcript swap on open" are SUPERSEDED by
the stage 3b fix pass item 5 (the "+ New" contract).

The carried-over gap: `ChatStore.openChat()` sent the `open-chat` command but
never hydrated the transcript, and `App.openChat` never called `load()`, so
switching chats left the OLD chat's transcript on screen. The user's report,
verbatim: "'+ New' appears to do nothing. It must switch to a visibly empty
chat (transcript, approvals, notices, terminal tabs of the old chat leave the
view and return when I switch back)…"

What changed:

- `ChatStore.openChat()` now calls `hydrateFromHistory(result.history,
  incomplete)` and sets the rest of the get-state shape (running, config,
  connectionState, models, probeStatus, recoveryNotice, workingFolder,
  swipeGroups, markdownToggles), then clears `draftChatId`. The store owns the
  swap; App no longer needs to call `load()`.
- `hydrateFromHistory` gained a `local_note` branch: a stored slash-command
  reply (role `local_note`) hydrates as a `UiMessage` with role `local_note`
  (matching the live `message-completed` path), NOT dropped and NOT a note
  transcript entry. This was a real store gap — the note vanished on reload.
- `ChatStore.createChat()` gained `clearVisibleChat()` (clears messages,
  toolCalls, transcript, pendingApprovals, terminals, activeTerminalId,
  workingFolder, recoveryNotice, swipeGroups, markdownToggles, lastUsage) and
  sets `draftChatId`, so "+ New" shows a visibly empty chat.
- `ChatStore.setDraftChat(chatId | undefined)` marks/clears the draft.

The rejected alternative's objection ("the store would need to know about
terminal tabs, working folders and recovery notices at open time") is answered:
those fields ARE part of the get-state result the core already returns, and the
store simply carries them. The swap is the store's job because the store owns
the visible chat's state; leaving it to App produced the bug.

Decision (b) is UNAFFECTED: creation still writes NOTHING; the draft row in
the panel is rendered from `state.draftChatId`, not from a database row. An
abandoned draft leaves no trace (proven by the SQL assertions in
`new-chat-draft.test.ts`).

Tests: the store-level proof is in `packages/ui/src/state/chat-store.test.ts`
(three new tests: hydration of user+assistant, hydration of `local_note`, and
the draft-marker clear). The end-to-end proof (real core over a temp sqlite
database, all seven clauses of item 5) is in
`apps/desktop/src/core-host/new-chat-draft.test.ts` (7 tests). The DOM proof
(composer focus, highlighted draft row) is in
`packages/ui/src/features/chat/new-chat.test.tsx` (6 tests).
