# Decision 010: tool-call parsing — keep the hand-rolled client, extend it (stage 2b item 3)

## Context

STAGE-2.md Part 2b item 3 asks: use the Vercel AI SDK for tool-call parsing in
core's agent loop, or keep the hand-rolled `fetch` + SSE parsing in
`packages/core`? PROGRESS.md decision 3 records that stage 1 deliberately did
not use the AI SDK and that "the `ModelClient` interface is the seam the AI
SDK will sit behind in stage 2". DESIGN.md §5 names `streamText` with tools
that have no `execute`, and §2 lists "AI SDK with the OpenAI-compatible
provider" in the stack — so this is a recorded divergence from the stated
stack, not a free choice.

The evaluation was done against the REAL Unsloth Studio / llama.cpp
OpenAI-compatible tool-call format, not against a specification:

- **Streamed tool-call deltas.** The server sends tool calls as
  `delta.tool_calls` entries whose `arguments` arrive as PARTIAL JSON
  fragments across SSE chunks — `{"que`, `ry":"h`, `i"}` — not as one complete
  string. A parser that reads `arguments` per chunk sees unusable fragments;
  a correct parser must concatenate fragments per `index` and parse only at
  the end.
- **Parallel tool calls.** Multiple calls can be interleaved in one stream,
  distinguished only by their `index` field, with `id` and `name` typically
  present on the first fragment and `arguments` fragments following.
- **Invalid / malformed arguments.** llama.cpp-style servers are known to
  emit arguments that are not valid JSON, or that are valid JSON but not
  objects. STAGE-2.md item 1 requires invalid calls to be skipped CORRECTLY
  (every call still gets a result), so malformed arguments are a required
  case, not an edge case.
- **Server quirks are documented, not assumed.** Decisions 006 and 007 record
  what the real Unsloth Studio server actually does (asymmetric `/models` vs
  chat routes, withheld headers until the first token, `stream_options`
  disagreements). The fake server (`scripts/e2e-fake-server.ts`) reproduces
  the shapes this repo could verify; a real engine was not available for
  this decision, stated honestly below.

### What the current parser concretely does (evidence, not memory)

`packages/core/src/model/openai-client.ts` `chatChunkSchema` reads only
`delta.content`, `delta.reasoning` and `delta.reasoning_content`. Anything
else — including `delta.tool_calls` — is ignored, because the schema is
`.passthrough()` on the delta but `parseChunk` never looks at unknown keys.

A probe test was written and run for this decision:
`packages/core/src/model/tool-call-deltas.probe.test.ts` (5 tests, all pass).
It drives the real client over SSE bodies shaped like the real server's and
pins the current behaviour:

1. A complete `tool_calls` delta produces NO chunk, NO error — silently
   dropped.
2. `arguments` split across three SSE chunks are silently dropped.
3. Parallel tool calls interleaved by `index` are silently dropped.
4. Malformed arguments JSON are silently dropped like everything else.
5. A text delta in the same stream still works, proving the drops are
   specific to `tool_calls` and not a general parse failure.

So the current parser does not "handle tool calls badly" — it does not handle
them at all, and a loop built on it unchanged would "complete" turns having
silently lost the only thing the model said.

## Decision

**Keep the hand-rolled client behind the `ModelClient` seam, and extend it to
parse tool-call deltas. Do not adopt the AI SDK for this.**

Concretely, for the subtask that implements the 2b loop (items 1–2):

1. **Extend `StreamChunk`** (in `packages/core/src/model/client.ts`) with a
   tool-call chunk kind — e.g.
   `{ kind: 'tool-call', id: string, name: string, arguments: string }` —
   emitted ONCE PER COMPLETED CALL, with the fully concatenated `arguments`
   string. The per-fragment buffering lives inside `openai-client.ts`, keyed
   by the delta's `index`, so nothing downstream ever sees fragments.
   The exact shape is the loop implementer's call; the invariants are not:
   - fragments are concatenated per `index` across chunks;
   - a call is emitted only when it is complete (the stream ended, or a later
     delta for that `index` carried no more fragments and the call's
     `arguments` parse — or, for the malformed case, see 3);
   - parallel calls are distinguished by `index`, never by arrival order.

2. **Malformed arguments are reported, never thrown and never guessed.** When
   the concatenated `arguments` do not parse as JSON, the client must still
   surface the call — with the raw text and a marker that parsing failed — so
   the loop can apply the DESIGN.md §6 / STAGE-2.md item 1 rule ("skip
   invalid calls correctly", "every tool call gets a result"). The client's
   job is to hand the loop the facts; the loop's job is the verdict. Throwing
   from the stream would take down a turn that otherwise succeeded, and
   silently dropping the call is the current bug.

3. **Test obligations (required even though the parser is new code):** the
   existing probe test stays, re-pointed from "current parser drops it" to
   "extended parser emits it". At minimum these cases get tests next to the
   code:
   - `{"query":"hi"}` split across three SSE chunks arrives as ONE complete
     call with `arguments` `{"query":"hi"}`;
   - two parallel calls interleaved by `index` arrive as two calls, each
     complete, in `index` order;
   - malformed arguments (`{not json`, or a bare string) surface as a call
     marked unparseable with the raw text preserved;
   - a stream with a tool call AND text deltas emits both, in order;
   - an abort mid-fragment-stream ends the stream quietly (no partial call
     emitted as complete) — one signal reaches everything (DESIGN.md §5).

4. **The `ModelClient` seam is kept.** `runTurn` keeps taking a `ModelClient`
   and keeps emitting through the injected `EventSeqSink`. Tool-call parsing
   is a client concern (it is wire format), not a loop concern (it is
   protocol semantics) — the same split the reasoning/content fix (step 1.5-5)
   already established.

## Why not the AI SDK — weighed honestly

The case FOR the SDK: DESIGN.md §5 names `streamText`; the SDK's
`@ai-sdk/openai` provider parses streamed tool-call deltas, handles parallel
calls and exposes `invalid` tool calls, so items 1–2 of 2b would have less
parsing code to write; PROGRESS.md decision 3 always anticipated it sitting
behind the seam.

The case AGAINST, which won:

- **The seam is already load-bearing, and the SDK does not sit behind it
  cleanly.** The AI SDK's entry point is `streamText`, which owns the request
  lifecycle. But this repo's client owns three behaviours the SDK does not
  replicate and that are pinned by tests and decisions: the three-timeout
  model (decision 002 — response-start = idle timeout, idle re-armed per
  chunk, probe timeout), the `stream_options` retry that is safe only because
  it happens before the first body byte (decision 003), and the base-URL
  resolution where the chat is sent to the address that ANSWERED the probe,
  chosen once (decisions 006, 007). Adopting `streamText` means re-expressing
  all three inside or around the SDK, or losing them. Re-expressing decision
  003's boundary inside a library's retry logic is exactly the kind of
  unverifiable-in-this-environment claim the stage reports keep flagging.
- **The parsing being adopted is the smallest part of the SDK.** The hard
  parts of 2b (the loop, `tools.run`, approvals, step limit, guidance) are
  loop code either way. The SDK would replace ~100 lines of delta parsing
  with a dependency that carries its own streaming, error-mapping and
  provider-version surface.
- **AGENTS.md warns library knowledge may be stale, and it is.** The registry
  serves `ai` 7.1.15 with `@ai-sdk/openai` 4.0.141 and a parallel `ai-v5`
  5.0.x / `ai-v6` 6.0.x line; DESIGN.md's "AI SDK with the OpenAI-compatible
  provider" predates all of that. Any adoption would be an installation and
  type-verification project of its own, mid-stage, for the parsing half only.
- **The real-server risk is symmetric.** Nothing in this environment could be
  verified against a live Unsloth Studio tool-call stream either way. The
  hand-rolled path at least fails LOUDLY in tests (the probe test above proves
  the current behaviour), and the extension is small enough to review in one
  sitting; an SDK integration whose retry/timeout behaviour we cannot observe
  against the real server is a larger unverifiable surface, not a smaller one.
- **Escape hatch kept.** The `ModelClient` interface stays the seam. If a
  later stage genuinely needs `streamText` (multi-provider, structured
  outputs), it can be adopted BEHIND `ModelClient` — or as a second client —
  without touching the loop, and this decision is then revisited with real
  evidence from a running server.

## Consequences

- `packages/core/src/model/client.ts` grows a tool-call chunk kind;
  `openai-client.ts` grows per-`index` fragment buffering and a completion
  rule. `runTurn`, the sink and every event schema are untouched by this
  decision.
- The loop implementer (2b items 1–2) owns: emitting a `tool-call`-shaped
  event or accumulating calls, applying the skip-invalid rule, and giving
  every call a result. This decision deliberately does not pick those shapes,
  because they are loop semantics, not wire format.
- The probe test becomes a permanent regression test with the obligations
  above; "silently dropped" is pinned as the OLD behaviour so the extension
  cannot regress to it unnoticed.
- DESIGN.md §2/§5's AI SDK mention stays a divergence from the built stack,
  recorded here (PROGRESS.md decision 3 remains accurate). The divergence is
  narrower than it looks: what 2b needs is delta parsing, and that is what is
  being kept and extended.
- **Not verified in this environment:** a live Unsloth Studio tool-call
  stream. The shapes encoded in the tests are the documented OpenAI-compatible
  streaming format plus what decisions 006/007 and the fake server recorded
  about the real server's behaviour; the first real end-to-end tool-call run
  (STAGE-2.md Part 2d item 3, if the user brings the server up) is the actual
  verification, and this decision should be re-checked against it.
