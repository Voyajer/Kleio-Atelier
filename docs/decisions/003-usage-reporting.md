# Decision 003: usage reporting — `stream_options`, the retry boundary, and absent vs zero (stage 1.5 item 6)

## Context

DESIGN.md §4 says: "Store provider, model, tokens and price on each reply.
Unknown is shown as unknown, not zero." The client asked servers for nothing
beyond `model`, `messages`, `stream` and (optionally) `temperature`, so no
token counts ever arrived and `turn-finished.usage` was always absent.

The requirement is to send `stream_options: { include_usage: true }` on chat
requests, handle servers that reject it by retrying once without it, and pass
usage through to `turn-finished`.

The difficulty is that OpenAI-compatible servers disagree about that field:

- OpenAI and vLLM accept it and send a final `usage` chunk;
- llama.cpp's `server` has historically ignored unknown fields, so the request
  succeeds but no usage is reported;
- some front-ends and proxies answer `400 unknown field` and would fail every
  turn if the field were sent unconditionally.

Nothing in the repo could be verified against a real llama.cpp, vLLM or Unsloth
Studio server in this environment, so the retry has to be justified on safety
grounds rather than on observed behaviour.

## Decision

1. **`stream_options: { include_usage: true }` is sent on every chat request.**
   Not configurable, not probed. It is a request for optional extra data; a
   server that ignores it simply reports nothing, and a server that refuses it
   is handled by the retry below. Probing for support would cost a round trip
   per connection change and would still not tell us whether a given server
   reports usage on streams.

2. **Retry exactly once, without the field, and only on a narrow status set.**
   `isUsageRejection(status)` is true for `4xx` EXCEPT `401`, `403`, `404` and
   `429`. Reasoning for each exclusion:
   - `401`/`403`: the key was refused. Dropping `stream_options` cannot change
     that, so a retry would only double a request that must fail.
   - `404`: a missing route or model. Again not about the field.
   - `429`: the server said it is busy or still loading. Retrying immediately
     hammers exactly the server that asked us to wait.
   - `5xx`: a server failure, not a rejection of the field. The error already
     carries `retryable: true`, which is the UI's cue to try again.
   - `2xx`: the server accepted the request. It may ignore the field and send
     no usage; regenerating the reply to find out would be wasteful.

   What is left is `400` and the other unassigned 4xx — the statuses a
   strict-but-honest server uses for "I do not understand this field".

3. **The retry can never duplicate output, because it happens before any byte
   is read.** The retry decision is made from the response STATUS, before
   `readSseStream` is entered and before a single chunk is yielded. Once a
   body has started streaming, the response is accepted unconditionally and no
   retry path exists at all. This is the property that makes the whole thing
   safe, and it is why the retry is not implemented as "catch an error and
   try again": an error raised mid-body is not retryable, by construction.

4. **No retry on abort or timeout.** A caller abort rejects `transport.request`
   before any status exists (there is nothing to decide on), and a timeout is
   reported as `server-slow` from inside `request`. Neither reaches the retry
   branch, so a user's Stop and a busy server are both honoured immediately.
   This composes with decision 002: the second attempt is a genuinely fresh
   request that re-arms both the response-start wait and the idle timer from
   scratch, rather than inheriting the first attempt's elapsed time.

5. **Usage is read from three wire shapes.** Servers put the counts in
   different places, so `parseChunk` recognises:
   - a chunk with `choices: []` carrying `usage` (OpenAI, vLLM) — this required
     making `choices` optional in `chatChunkSchema`, since such a chunk has no
     `choices` key at all and the previous schema rejected it;
   - `usage` as a sibling of `choices` on the last content chunk;
   - a JSON object appended to the `[DONE]` marker (`data: [DONE] {...}`).

6. **Absent stays absent.** `readUsage` returns `undefined` when the wire sent
   no `usage` object or one with neither counter, so `turn-finished.usage` is
   simply not present. Nothing anywhere substitutes `0`.

## Consequences

- **`transport.request` now resolves with `{ response, status }` instead of
  throwing on a non-ok response.** This was necessary for the caller to see a
  `400` at all. Error mapping is unchanged: every call site that used to throw
  now calls `transport.toError(response)` explicitly, so the codes, messages
  and `retryable` flags the UI depends on are the same. `/models` and `/props`
  behave exactly as before.
- **The UI does not render usage yet.** `ChatStore` records it as `lastUsage`
  (message id plus the two counters, each optionally absent) so the data is
  available to the milestone that shows tokens and costs, and three tests pin
  that it is recorded, that nothing is recorded when the server reports
  nothing, and that a partial report stays partial. `ChatView` shows no token
  counts. The event therefore carries data the UI does not display; that is
  deliberate and recorded here rather than left implicit.
- **`[DONE] {json}` usage is parsed but not delivered end to end.** The
  terminal `[DONE]` line ends the stream immediately, so the generator returns
  before a usage object carried _after_ the marker can be returned to the
  caller. Wiring that up would mean changing when the stream is considered
  over, which is a behaviour change to code item 5 just stabilised; it is not
  done here. The parser's behaviour is pinned by a test that documents the
  limit honestly, and the two shapes that DO work end to end (a usage-only
  chunk before `[DONE]`, and usage on the last content chunk) are both tested
  through `runTurn`. No known server relies on the third shape.
- **`run-turn.ts` was not touched.** Its pre-existing cognitive-complexity
  warning (30 against a limit of 25) is item 7's work. The usage passthrough
  needed no change there: `runTurn` already spread `step.value` into
  `turn-finished` when present, and item 5's array change did not disturb it —
  verified by the new end-to-end tests rather than assumed.
- **Not verified in this environment:** real llama.cpp, vLLM and Unsloth
  Studio behaviour with `stream_options` — whether each ignores it, accepts
  it, or answers `400`, and which shape each uses for the usage object. The
  tests cover the three shapes and the retry against a local `node:http`
  server, not against a real engine.
