# 031 — Typed message parts, the DB-backed history, and the preserve-reasoning setting

Stage 3a item 2. Read `docs/STAGE-3.md` item 2 and the DESIGN.md storage
addendum first.

## The decision

**A message row stores exactly what the model conversation contains, as
typed JSON parts, and the database IS the conversation history.**

- `packages/core/src/store/parts.ts` owns the part shapes: `text`,
  `reasoning`, `tool_call`, `tool_result` (call id, status, note, optional
  tool name), `approval_note`, `attachment_ref` (3c). `serialiseParts` /
  `parseParts` are the only codec; a row that does not parse is treated as
  empty, never throws (a malformed row must not break a chat).
- `packages/core/src/store/chat-history.ts` implements the existing
  `History` interface over the `messages` table, so `run-turn` does not
  change shape. `snapshot()` reconstructs the EXACT wire `ChatMessage` from
  the stored parts — lossless for every field the loop appends — so a
  request built from a DB history is identical to one built from an
  in-memory one.
- The in-memory history stays as the fail-closed fallback when the host
  supplies no database (the same shape as the pty/fs/rules conditions).

## Why typed parts instead of the wire message verbatim

The wire `ChatMessage` carries `tool_calls` / `tool_call_id` / `name` /
`content`, but NOT the metadata the row must carry: status, note, turn id,
step, usage, and (always) reasoning. Storing the wire message alone would
lose the derivation the transcript and the audit need. Storing typed parts
keeps both: the parts reconstruct the wire message byte-for-byte, and the
row's columns carry the rest. `snapshot()` is the proof of the lossless
round-trip (pinned by the core suite's round-trip tests).

## The reasoning field and the preserve-reasoning setting

Reasoning is NOT on the wire `ChatMessage` today, and the server shapes are
deliberately untouched (a field the model did not send must not start
riding every request). Instead:

- The wire `ChatMessage` gained an OPTIONAL `reasoning` field
  (`packages/protocol/src/messages.ts`), additive, and it only rides the
  wire when the per-model "preserve reasoning in history" profile setting
  is ON. Default OFF: the wire shape is exactly what it is today.
- The append meta path carries reasoning for an assistant message
  (`HistoryAppendMeta.reasoning`); the loop's `recordReply` hands it over.
  The reasoning part is ALWAYS stored (DESIGN.md storage addendum); the
  setting decides only whether it is SENT back.
- `createDbHistory` reads the setting through an injected
  `preserveReasoning()` getter at EVERY snapshot, so a saved change takes
  effect on the next request without restarting.
- `packages/core/src/store/model-profiles.ts` is the minimal slice:
  `preserveReasoningFor(profiles, model)` is fail-closed — an absent
  profile or an absent flag means OFF. The full capability-flag table is
  3c item 1.

## The tool-result classifier and the status mapping

A `tool` message's status/note are DERIVED from its output text by a pure,
deterministic classifier (`classifyToolOutput`, exported and pinned by the
core suite against every pattern the core itself emits). The output is
stored VERBATIM; the status/note on the part are metadata for display and
audit. Mapping onto the committed 5-value `ToolResultStatus`:

- envelope open line → `ok` (the tool RAN; output is data)
- `STOPPED_TEXT` → `stopped`
- dismissed / deferred / brake-skip → `not-run`
- Never-rule blocked line → `blocked`
- everything else (deny, invalid arguments, unknown tool, tool error) →
  `error`, with the note extracted from the `Their note:` suffix

The deny-vs-blocked distinction lives in the OUTPUT text; both map to
honest non-ok statuses and the round-trip is exact either way. The UI's
restored line (`restoredToolStatus` / `restoredToolNote` in the UI store)
mirrors the same patterns — the UI cannot import core (no workspace
dependency), so the one constant it needs, the note marker line, is
duplicated and pinned by a test that reads core's own constant.

## `ToolResultPart.name`

The loop always sets `name` on a tool result; the part gained an optional
`name` so the stored part round-trips it. Optional so a row written by an
older build still parses.

## The approval-note part

The marked user-role note message (note-marker.ts) is stored as an
`approval_note` part and rebuilt through `noteMessageBody`, so the marker
stays the FIRST line (the forged-leading-marker case round-trips exactly).
A user message that merely CONTAINS the marker text later on is a normal
user message — the marker only ever means "this is a note" as the first
line. On hydrate the UI renders it as a note entry, never a user bubble.

## UI scoping: restored vs live

Every model step is its OWN assistant message, so the transcript order is
simply `seq` for a RESTORED chat. The stage-2e anchoring rebuild
(`rebuildTranscriptFrom`) is UNTOUCHED for the LIVE event path — the
restored path replaces it, the live path keeps it (honest scoping: the
live path's tool lines still carry the event's summary/note fields, which
were never persisted; a restored line shows the raw arguments as its
digest and the output-derived status).

## Tests

- `packages/core/src/store/chat-history.test.ts`: the pure layer — the
  pinned classifier (every pattern), the parts round-trip (plain turn,
  tool pairing, note, forged leading marker, reasoning stored-but-not-sent
  by default, reasoning on wire when preserved, the meta columns, clear).
- `apps/desktop/src/core-host/db-history.test.ts`: the REAL `node:sqlite`
  end-to-end proof against temp files — the five stored-history scenarios
  (plain, multi-step tool with pairing and no orphan ids, denied call with
  note, stopped turn, brake turn), each asserted against BOTH the stored
  rows read with SQL and the wire messages the fake model received; plus
  reasoning storage, the fail-closed preserve default, and the lazy chat
  row.
- `packages/ui/src/state/chat-store.test.ts`: hydration from a stored
  history — plain turn, note entry, tool pairing, denied note, stopped,
  blocked, empty.

## What this does NOT do

- No crash-recovery yet (item 3): an `incomplete` row is stored and the UI
  can mark it, but startup recovery and the SIGKILL tests are item 3.
- No approvals/rules/working-folder tables yet (item 4): the schema has
  them; the service still writes those to their stage-2 stores.
- No chat list/management (item 5): `chats` rows are created lazily and
  the title stays the default until item 5/6.
