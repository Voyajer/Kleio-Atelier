# 051 — The temporary chat store: in-memory behind the same interface (stage 3e)

## Status

Accepted — stage 3e item 7. Builds on the storage seam (decisions 030, 031,
034) and the attachments design (045); supersedes nothing.

## Context

Stage 3e item 7: "New temporary chat" in the chats panel. A temporary chat
never touches the database: its history uses an in-memory store behind the
same store interface from 3a, its attachments go to a temp folder wiped when
the chat closes or Kleio exits, it is excluded from search, backups, titles
and the recent list, its approvals audit is kept in memory only, and
`memory_off` is implied. Rules created from it are saved normally. It
disappears when closed, with a confirmation, and on restart or crash by
design. "Keep this chat" copies it into the database as a normal chat.

## Decision

### 1. In-memory store behind the same interface

- The temporary chat's history, state and approvals audit live in an
  in-memory store implementing the same `ChatStore`/`ApprovalQueue`
  interfaces the database-backed store does (`tempState(chatId)` +
  `createTemporaryApprovalQueue()` in `agent-service.ts`; the temp store is
  a plain map, not sqlite). Every read path (history hydration, state,
  queue list) goes through the same interface, so the rest of the app does
  not know or care that the chat is temporary.
- The chat id is allocated by the same allocator; the `temporary` flag rides
  the `create-chat` command and result (`packages/protocol`).

### 2. Exclusions and the implied memory_off

- A temporary chat is excluded from search, backups, titles and the recent
  list (it has no database row to find, back up or title); the title flow
  never runs for it (and promotion does not kick one off — recorded as a
  minor by-design deviation in the report).
- `memory_off` is implied: the chat neither reads nor writes memory (the
  column exists from item 1; the implied flag is set on the temp state).
- Attachments go to a temp folder wiped when the chat closes or Kleio exits
  (`temp-chats.test.ts` "closing a temporary chat wipes its attachments and
  leaves no trace").

### 3. The queue is NOT promoted by keep-chat (deviation, recorded)

- `keep-chat` promotes the chat by copying its plain in-memory `snapshot()`
  (history + state) into the database as a normal chat. The temporary
  chat's in-memory approvals QUEUE is NOT carried over — the promoted chat
  starts with an empty queue, and a queued approval of a temporary chat is
  lost on promotion (and on close, by design). Recorded here and in the
  report; a follow-up could copy the queue rows too.

### 4. Disappearance by design, promotion by request

- The chat disappears when closed (with a confirmation), on restart and on
  crash: no row, no files, nothing in the database file (test: "a fresh
  service over the same file finds NOTHING of an unclosed temporary chat
  (kill the app)" — the driver proves the same in the real window).
- "Keep this chat" is the only way in: it copies the snapshot into the
  database, the chat is stored from then on, and survives restarts (test:
  "a promoted chat survives a restart").

### 5. Rules belong to the user

- Always/Never rules created from a temporary chat (the 2g per-segment
  dialog, reused) are saved NORMALLY — they belong to the user, not the
  chat, and survive the chat's disappearance.

## Consequences

- The database file is the honest proof of "never touches the database":
  a full conversation with a tool call and an away approval leaves NO rows
  (test: "a temporary chat runs a full conversation with a tool call and an
  away approval; the db shows NO rows").
- The in-memory queue means an away temporary chat still queues (the
  behaviour is identical), but the queue is lost with the chat — recorded.
- Tests: `packages/protocol/src/protocol.test.ts` (4),
  `apps/desktop/src/core-host/temp-chats.test.ts` "temporary chats (stage
  3e item 7, real database)" (8), `packages/ui/src/state/chat-store.test.ts`
  "temporary chats (stage 3e item 7)" (5) + `chats-panel.test.tsx` (3).

## Tests

- `packages/protocol/src/protocol.test.ts` (4 temporary-chat tests).
- `apps/desktop/src/core-host/temp-chats.test.ts` (8 tests, incl. db
  emptiness, promotion, wipe-on-close, kill-the-app, promoted-restart).
- `packages/ui/src/state/chat-store.test.ts` (5) +
  `packages/ui/src/features/chat/chats-panel.test.tsx` (3).
- `apps/desktop/scripts/verify-3e-window.mjs` 3e-temp check (real window:
  label + Keep, warning names the provider and stays, no db rows, Keep
  promotes).
