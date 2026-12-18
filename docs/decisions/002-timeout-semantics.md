# Decision 002: timeout semantics for streaming and probes (stage 1.5 item 4)

## Context

The OpenAI-compatible client had a single 120 s timer per request
(`OpenAiClientOptions.timeoutMs`), armed before `fetch()` and cleared when the
response headers resolved. Two consequences followed:

1. A streaming chat request whose response headers are withheld until the first
   token — which is what llama.cpp does while it digests a very long prompt —
   was aborted at 120 s and reported as `server-unreachable`. With a 200k-token
   prompt at ~400 tokens/s the server can legitimately need ~8 minutes before
   the first byte, so this mislabelled a working server as broken.
2. A stall _during_ body streaming was not covered by any timer at all:
   `readSseStream` read the body with no timeout, so a server that started a
   reply and then went silent hung forever.

The probes (`/models`, `/props`) shared the same 120 s timer. They answer
near-instantly on a reachable server, so a slow answer there means the server
is busy, not that it is slow to start — and a hung probe would freeze the
settings UI.

DESIGN.md §5 says "One AbortSignal reaches everything". Any timeout design must
compose with the caller's signal, not replace it.

## Decision

1. **Three distinct timeouts, each with its own meaning.**
   - **Response-start timeout (streaming):** the wait for the response headers
     of a `/chat/completions` request uses the _idle_ timeout, not a short one.
     A server that withholds headers until the first token is still working.
   - **Idle timeout (streaming):** bounds _silence_, not total time. Default
     300 s. The timer is armed before the first read and **re-armed after every
     read that produced bytes**, so a slow-but-progressing reply is never cut
     off; only genuine silence aborts. Rationale: 200k tokens at ~400 tokens/s
     is ~8 minutes of _work_, but 300 s of _silence_ during that work is a
     stall, not progress.
   - **Probe timeout (`/models`, `/props`):** 10 s, fixed. These are metadata
     requests; anything slower means the server is busy. Deliberately **not**
     user-configurable — it is a property of the probe, not a preference.

2. **The setting lives on the connection config, not the model profile.**
   `idleTimeoutSeconds` was added to `connectionConfigSchema` and
   `persistedConfigSchema` (`packages/protocol/src/connection.ts`), so it
   persists to `<userData>/settings.json` like the other connection settings
   and is edited in `SettingsForm.tsx`. Justification: the timeout bounds the
   _server's_ network behaviour, which is a property of the provider endpoint,
   not of one model (DESIGN.md §4 separates "providers" from "model profile";
   the profile holds context size, sampling and prices — per-model tuning).
   Bounds: integer, 10–3600 s (`IDLE_TIMEOUT_MIN_SECONDS` /
   `IDLE_TIMEOUT_MAX_SECONDS`); out-of-range values are rejected by the schema
   rather than clamped, so a bad file is reported instead of silently defaulted.

3. **A new error code, `server-slow`, rather than reusing `server-unreachable`.**
   `errorCodeSchema` (events) and the failure-result code enum (rpc) gained
   `server-slow`. The three failure modes are genuinely different for the user:
   - `server-unreachable`: the connection was refused or never established.
   - `server-slow`: the server was reached but did not start (or stopped
     sending) within the timeout — it may well still be processing.
   - `model-loading`: the server said so with a 429.
     Reusing `server-unreachable` for all three would reproduce exactly the
     reported bug. The code is additive: both enums are closed but appending a
     member does not change the ordering of the command-result union, and every
     exhaustive mapper over error codes was checked (`agent-service.ts` probe and
     list-models, `run-turn.ts`, `ChatView.tsx` label chain, `chat-store.ts`).
     `ChatView` now labels `server-slow` "Server is still working".

4. **Connection state carries `probeTimedOut`.** A probe that timed out sets
   `probeTimedOut: true` on `connectionStateSchema` so the settings header can
   say "Server is still processing a request" instead of "Server not reached
   yet". Chosen over a new `status` enum value because the status enum
   describes the _turn_ lifecycle and a timeout is a failure of the current
   turn, not a new phase.

5. **The caller's signal still wins.** Both timeouts abort an _internal_
   `AbortController` that is chained to the caller's signal
   (`signal.addEventListener('abort', …)`), exactly as the old code did. A
   user-initiated abort still produces a quiet `AbortError`, never
   `server-slow`. The internal flag (`timedOut` / `stalled`) is what tells the
   two apart.

## Consequences

- **Honesty about detectability.** From outside `fetch`, a refused TCP
  connection and a withheld response header are _not_ cleanly distinguishable:
  both surface as a rejected `fetch()` promise, and the DOMException names are
  not contractually stable across engines. What this implementation _can_
  detect reliably is **our own timer firing** — that is a local fact, not a
  guess about the server. So `server-slow` means "we gave up waiting", which is
  exactly the distinction the user needs, while a genuine refusal still maps to
  `server-unreachable` because no timer of ours fired. A server that accepts
  the connection and then sends nothing is reported as `server-slow`; a server
  that refuses the connection is reported as `server-unreachable`. That is the
  best the fetch API allows, and it is stated plainly here rather than
  overclaimed.
- `readSseStream` grew an idle-timeout parameter and a helper
  (`readWithIdleTimeout`) that races `reader.read()` against the idle signal.
  A `ReadableStreamReadRequest` cannot be cancelled directly, so the losing
  promise is left to settle on its own and the reader is cancelled in the
  generator's `finally`.
- `readSseStream`'s cognitive complexity would have exceeded the lint budget,
  so per-line parsing moved into a small `consumeLine` helper. This is a
  refactor for complexity, not a behaviour change.
- `fake-connection.ts`'s `send()` likewise exceeded the budget after the new
  field was added; the `apply-settings` branch was extracted into
  `applySettingsCommand`. Again, no behaviour change.
- Tests: a real `node:http` server on an ephemeral port covers the delayed
  first byte (headers withheld 150 ms) for both the chat route and `/props`,
  plus a stubbed fetch whose body goes silent mid-stream for the reset rule.
  Timeouts in the tests are tens of milliseconds, so the suite stays fast.
