# 035 — The utility model and the chat title flow

Stage 3a item 6 (STAGE-3.md: "utility model setting (small model for titles and
other background calls), titles: generated after the first turn, never
overwrites a typed title, regenerate action, silent failure with a fallback").

## Context

Stage 3a item 5 (decision 034) put the chat list, sections and badges in the
database, with `title` and `title_source` already on the `chats` row. What is
missing is the title itself: a chat row that says "New chat" forever. STAGE-3.md
asks for titles "generated after the first turn", a utility model for background
calls, a regenerate action, and the two invariants that make the feature honest:
a typed title is never overwritten, and a failed title call never surfaces as an
error in the chat.

The stage file is explicit about the traps: "recorded in history" claims need
tests that read stored history (not an in-memory echo), and "verify with the
fake model first" means the title flow must be testable end-to-end without a
real server.

## Decision

### (a) The utility model is an optional `{provider, model}` on the config

`ConnectionConfig.utilityModel` (live and persisted shapes alike) carries
`{provider: {id, name, type, baseUrl}, model}` — the same provider shape the
main config uses, minus the fields that are connection-level concerns (API key
is never a utility-model concern; the keyring key belongs to the main provider).
It is OPTIONAL: absent means background calls use the chat's own model. An
empty `model` string is refused by the schema (it is the absence of one, not a
model).

The settings form gained a "Utility model" section with two fields (base URL +
model id); both must be non-blank for the section to be saved, so a half-filled
section never becomes a broken config. Blank means "use the chat's own model".

### (b) The title flow is a background call, never a turn

After a turn finishes (`runChat` returns `done`), the service fires
`runTitleFlow(chatId)` — fire-and-forget, no event, no turn. The flow:

1. Guard: no chat store, no row, a TYPED title (`title_source='user'`), a
   non-empty stored title, or no first user message → do nothing.
2. Ask the model for a title. The request is a single system + single user
   message (the `titleStreamRequest` shape), no tools, a 15 s timeout of its
   own (never the chat's idle timeout — a slow title must not hang a turn).
3. The answer is classified: an empty or `NONE` answer (case-insensitive,
   stripped of surrounding quotes) means "no title yet". A real answer is the
   first line, trimmed.
4. `NONE` three times (`TITLE_MAX_TRIES`) → give up and store the FALLBACK:
   the first line of the first user message, capped at 40 characters with an
   ellipsis. A chat always ends up with SOME title once it has content.
5. The title is written with `setAutoTitle` — an UPDATE guarded by
   `title_source='auto'`. The guard IS the "never overwrite a typed title"
   invariant: a typed title is a different code path (rename stamps
   `title_source='user'`) and the auto path can never touch it. The row is the
   persistent source of truth; the flow reads it fresh every time.
6. A success emits `chats-changed` (reason `renamed`) on the chat's own sink,
   so the panel swaps the list and the new title appears.

### (c) Failure is silent in the UI, loud in the log

A failed title call (network error, timeout, malformed answer) produces NO
error event and NO banner — the chat's turn already succeeded; a missing title
is not a failure of the user's work. The failure is reported through
`options.onLog` (the core-host log) so it is diagnosable, and the row simply
stays empty. The try count (`TitleState`) lives in memory per chat session: a
restart resets it, which is honest — the flow tries again from scratch rather
than remembering a stale "3 tries" for a chat the process no longer knows.

### (d) Regenerate clears, then re-runs

`regenerate-title` (the new command) refuses with a readable message when
there is no database or the chat has a TYPED title (the user's title is never
regenerated away). Otherwise it clears the stored title (direct
`UPDATE chats SET title = ''`), resets the in-memory try state, and re-runs the
flow. The result carries the new title when one was produced.

### (e) The fake model routes utility calls by request shape

`createFakeModel` gained `utilitySteps`. A request with exactly two messages
(system + user) and no tools IS the title request shape; those calls consume
`utilitySteps` (falling back to `steps`, last step repeating). This is what
makes "utility model routes to its own model" and "regenerate yields a NEW
title" testable without a real server: the test scripts two steps and asserts
the second title.

## Rejected alternatives

- **A title event channel**: the title is a property of the chat row, and
  `chats-changed` already carries the full list. A separate event would be a
  second way to learn the title, free to drift.
- **Overwriting on regenerate regardless of title_source**: the typed title is
  the user's work; a background call must never erase it. The refusal is the
  feature.
- **Persisting the try count**: a restart would inherit a stale "3 tries" and
  never title a chat that was mid-flow. In-memory is the honest scope.
- **Reusing the chat's idle timeout for the title call**: a slow title model
  would hang the user's next turn. The title call owns its own 15 s budget.

## Tests

- Titles unit (29, `titles.test.ts`): every pure function (prompt text, user
  text cap, fallback cap, classify NONE/quotes/first-line, readTitleText
  empty/whitespace), the fold state machine (ok settles, 3 tries settle),
  `requestTitle` with a fake model (answer, NONE, failure, empty chunks,
  hang+abort seam), and the 15 s constant.
- DB chat store (4, `db-chats.test.ts`): `setAutoTitle` sets an auto title and
  leaves `title_source='auto'`; refuses a typed title (returns false, row
  unchanged); missing row and lazy chat both false.
- Settings (4, `settings-store.test.ts`): the utility model round-trips
  through `toConnectionConfig`, is written to the persisted shape, omitted when
  unset, survives `serialiseSettings`.
- Protocol (5, `protocol.test.ts`): `regenerate-title` parses; `utilityModel`
  parses on live and persisted configs; optional; empty model refused;
  persisted round trip.
- DB-backed flow (9, `db-history.test.ts`): a real title is stored as auto and
  announced as renamed; first NONE leaves the row empty; NONE×3 stores the
  fallback (40 chars + ellipsis, NOT 41); a typed title wins; a failed call is
  silent in the UI and logged via onLog; regenerate yields the second scripted
  title then refuses for a typed title; the utility model routes the call to
  its own provider+model (asserted on the fake model's recorded requests);
  without a utility model the call uses the chat's own model; regenerate
  without a database refuses readably.
- UI (7): the store's `regenerateTitle` sends the command and surfaces a
  failure; the panel's menu offers "Regenerate title" for an active chat; the
  settings form renders the utility section, fills saved values, keeps blanks
  blank, and `draftToConfig` drops a half-filled section.

## Amendment (stage 3b fix pass item 7, 2026-12-25): the explicit command may replace a typed title

Decision (d)'s typed-title REFUSAL and Decision (c)'s TOTAL UI SILENCE are
superseded by explicit user order (fix pass item 7):

- **The explicit `regenerate-title` command REPLACES a typed title.** The UI
  asks "Replace your typed title?" first (decision 041's confirmation
  pattern — the panel's inline alertdialog, like the two-step delete-confirm
  and the view's `slash-confirm`); on confirmation the core clears the title
  (`UPDATE chats SET title = ''`), resets the in-memory try state, and
  re-stamps the row `title_source = 'auto'` before re-running the flow. The
  regenerated title therefore lands as an **auto** title: it is
  machine-generated, and 'auto' keeps every later path honest — a subsequent
  user rename can take it back to 'user' and win forever, and a NONE×3 after
  the regenerate can still land the 40-character fallback instead of
  dead-ending on a 'user' stamp over an empty string. The refusals for
  non-typed conditions (no database, no such chat) are unchanged.
- **What is NOT superseded:** the AUTOMATIC flow's never-overwrite invariant.
  `setAutoTitle` stays guarded by `title_source='auto'` and `runTitleFlow`
  keeps its `titleSource === 'user'` early return, so the background flow
  still never fights a typed title (proven by the "typed title WINS" test and
  the new "the AUTOMATIC flow never overwrites a typed title, NONE×3 or real
  answer" test in `db-history.test.ts`).
- **A failure of the explicit command is a QUIET INLINE NOTICE, not the red
  error banner.** The store records the refusal message in
  `state.titleNotice`; the view renders it as a muted, non-blocking,
  dismissible notice with the stable testid `title-failure-notice` (near the
  title, inline in the chat view). The log stays loud through the core's
  `options.onLog`, exactly as (c) requires for the background flow.

## What this does NOT do

- Search (item 7), trash purge (item 8), doctor checks (item 9).
- A real (non-fake) model's title quality: the flow is tested against the fake
  model's scripted answers; the prompt text is unit-tested, the answer quality
  is the model's business.
- Titles for archived/trashed chats (they keep whatever they had).
