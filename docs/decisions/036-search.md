# 036 — Search: the FTS5 index, the triggers, and the snippet contract

Stage 3a item 7 (STAGE-3.md: "full text search over saved chats and messages,
FTS5 index kept in step by triggers, tool output excluded by default, reasoning
never indexed").

## Context

Stage 3a items 2–5 put the conversations in the database (`messages`, `chats`,
typed `parts_json`). What is missing is the ability to FIND anything in them.
STAGE-3.md asks for full text search over saved chats and messages, with the
index kept in step by triggers, tool output excluded by default, and reasoning
never indexed. The stage safety rules apply: tests use temp data folders only,
and a "recorded in history" claim needs a test that reads stored history.

## Decision

### (a) The index is FTS5, kept in step by triggers (migration 3)

`chat_search` and `message_search` are FTS5 virtual tables. Six triggers keep
them in step with `chats` and `messages`:

- `chats_ai` / `chats_ad` / `chats_au` — insert, delete, update-of-title on
  `chats` sync the title index;
- `messages_ai` / `messages_ad` / `messages_au` — insert, delete,
  update-of-parts_json on `messages` sync the message index.

The search store (`packages/core/src/store/db-search.ts`) NEVER writes the
index — it only reads (`MATCH` + join). The index is the single source, the
triggers are the single writer.

### (b) What is indexed — the stage's own rule

- Chat TITLES: always (the `chats.title` column).
- Message TEXT parts: always — user and assistant text (the trigger indexes
  only parts with `kind = 'text'`).
- Tool output: EXCLUDED by default. The `includeToolOutput` toggle adds it back
  as a separate scan over the stored `parts_json` (`LIKE '%"tool_result"%'` +
  a marker snippet in TypeScript) — the honest fallback for a toggle that is
  off by default and used rarely.
- Reasoning: NEVER indexed (the trigger only matches `kind = 'text'`; a
  reasoning part has no text kind).

### (c) The query is sanitised as a phrase

`sanitiseQuery` wraps the trimmed query in double quotes and doubles any
embedded quote (FTS5's escape for a literal quote inside a phrase). FTS5 query
syntax (`"`, `*`, `NEAR`, column filters) is therefore searched as TEXT, never
as a query expression. An empty query matches nothing — the honest "nothing to
find", never an error.

### (d) The snippet is built in TypeScript, NOT by `snippet()` — the build's own limit

The bundled SQLite (3.54.1, verified identical in plain Node 26 and Electron's
Node 24) has a broken FTS5 external-content path:

- `snippet()` on an external-content table (`content='chats'` /
  `content='messages'`) fails with "SQL logic error" — always, with or without
  `ORDER BY rank`, with any column index;
- the `'rebuild'` command fails with "no such column: T.text";
- PLAIN (contentless) tables reject the `'delete'` command entirely ("SQL
  logic error" on every shape), so they cannot be kept in step by triggers;
- external-content tables accept the `'delete'` command and `MATCH`, and the
  trigger sync works end to end (verified: insert, rename, delete, cascade).

External-content tables are therefore the only shape where MATCH, the delete
command and the trigger sync all work. The index is used for MATCH only; the
snippet is built in TypeScript from the joined row's text with the SAME
`[marker]` + `…` contract `snippet()` would have produced (`markRange` /
`textSnippet` / `toolResultSnippet` / `markSnippet` in db-search.ts). No
`ORDER BY rank` anywhere — with the snippet gone from SQL there is nothing to
conflict with, and relevance ordering is not part of the stage's ask.

### (e) The command is `search`; the result carries hits

`{type: 'search', query, includeToolOutput?, includeArchived?, limit?}` →
`{ok: true, hits: SearchHit[]}` where a hit is `{chatId, messageId?, chatTitle,
snippet, kind: 'title' | 'message'}`. The `chatId` is the jump target; the
`messageId` is the message to scroll to (absent for a title hit). An empty
`hits` array is the honest "nothing found". The section filter (archived /
trashed) is applied in the store (the index has no section column; the row
does), and `includeArchived` widens it.

### (f) The UI: the panel owns the box, the store owns the result

`ChatsPanel` gained a search box (draft + two toggles + Search button, Enter
runs). The result lives in `ChatStoreState.searchResults` — the store sends
the command and swaps the result in; the panel never filters. Snippets render
as TEXT with `<mark>` around the marked span (`dangerouslySetInnerHTML` is
forbidden — the markers are the only markup). Clicking a hit opens its chat
through the same `openChat` path.

## Rejected alternatives

- **`snippet()` on the index.** Would be the natural choice, but the build's
  FTS5 rejects it on external-content tables (verified with isolation probes:
  plain tables work for snippet but break the delete command; external tables
  work for delete/MATCH but break snippet and column reads). The TypeScript
  snippet is the honest fallback that keeps one index shape.
- **Plain (contentless) FTS5 tables.** `snippet()` works on them, but the
  `'delete'` command is rejected in every shape tested (exact text, wrong
  text, NULL, rowid-only, via trigger) — they cannot be kept in step.
- **Rebuilding the index on every write.** The triggers already do this; a
  rebuild would duplicate the logic and risk drift.
- **Indexing tool output in the trigger.** Would put tool output in the default
  results, against the stage's own rule. The separate `LIKE` scan behind the
  toggle keeps the default honest.

## Tests

- `packages/core/src/store/db-search.test.ts` — pure query sanitisation
  (phrase wrap, trim, quote escape, empty, FTS5-syntax defusal).
- `apps/desktop/src/core-host/db-search.test.ts` — the store over a REAL
  migrated temp database: title + message hits with snippets, index stays in
  step with a rename and a delete, tool output excluded by default and
  included when toggled, archived excluded by default and included when
  toggled, empty query honest, FTS5 syntax searched as text, limit caps hits.
- `apps/desktop/src/core-host/db-history.test.ts` — the `search` command over
  the real service: a stored message found by its text, the chat found by its
  title once the title flow stored one, empty query honest, no-database
  refusal.
- `packages/protocol/src/protocol.test.ts` — the command and result schemas
  (toggles optional, limit bounds, hits kept out of the okResult branch).
- `packages/ui/src/features/chat/chats-panel.test.tsx` — the search box runs a
  search on Enter and on the button, shows hits with the snippet text, the
  toggles ride the command, clicking a hit opens its chat, no box without a
  handler.
- `packages/ui/src/state/chat-store.test.ts` — the `search` method sends the
  command with the query and toggles, stores an empty result as the honest
  empty list, surfaces a failed search.

## What this does NOT do

- No relevance ranking (no `ORDER BY rank` — see (d)).
- No highlighting of multiple matches in one snippet (one marked span, the
  first match).
- No message-level jump scrolling beyond `messageId` (the view can use it when
  it lands).
