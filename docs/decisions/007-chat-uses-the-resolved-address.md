# Decision 007: the chat request uses the address the probe resolved (stage 1.6, chat 404)

## Context

Against a real Unsloth Studio server every chat POST answered
`404 {"detail":"API endpoint not found"}`, while the same request from `curl`
returned 200 with an SSE stream. The app had already resolved the base URL and
was showing `Using http://127.0.0.1:8888`, so the settings form looked healthy.

The routes were probed directly and are asymmetric:

| Request                     | Result                                        |
| --------------------------- | --------------------------------------------- |
| `GET  /models`              | 200                                           |
| `GET  /v1/models`           | 200 (same body)                               |
| `GET  /props`               | 200                                           |
| `GET  /v1/props`            | 200                                           |
| `POST /chat/completions`    | **404** `{"detail":"API endpoint not found"}` |
| `POST /v1/chat/completions` | **200**, SSE stream                           |

`/models` is answered at BOTH aliases; chat is served ONLY under `/v1`. So the
root is a legitimate answer for the model-list probe and says **nothing** about
where a completion lives.

Two separate defects followed from that, and both had to be fixed:

1. **The chat never used the resolution at all.** `postChat` built its URL from
   `options.baseUrl` — the address the user typed — while `listModels` and
   `detectContextSize` went through `getWithTolerance` and recorded the address
   that answered. A base typed without `/v1` therefore probed successfully at
   `/v1` and then posted the completion to the root, which 404s. Item 3
   deliberately did not retry a chat on a 404 (decision 003), so nothing covered
   it: the turn failed every time. Reproduced before the fix — the server saw
   `GET /models`, `GET /v1/models`, then `POST /chat/completions`.

2. **The resolution itself pointed at the wrong alias when both answered.**
   `baseUrlCandidates` tried the TYPED address first. On a server that answers
   `/models` at both aliases, the typed root wins, is recorded as the address
   that answered, and is reported to the user as `Using <root>` — which is a
   correct answer to the question asked and the wrong address for a completion.
   Fixing only (1) does not help here: the chat would faithfully use the root and
   still 404. Verified before the fix — typing the root resolved to the root.

## Decision

1. **The chat request is built from the address that ANSWERED the probe, and the
   address is chosen ONCE, before the request is sent.**
   - `openai-client.ts`: `postChat` builds an absolute URL from
     `resolved.baseUrl ?? options.baseUrl`. `resolved` is the same slot
     `getWithTolerance` writes and `resolvedBaseUrl()` reads, so the chat, the
     model list and the "Using `<url>`" line cannot disagree.
   - `agent-service.ts`: a chat client is built fresh per turn, so it cannot
     inherit a client instance's slot. `resolvedFor` is a `Map<askedFor, resolved>`
     written by a SUCCESSFUL probe and read by `clientFor`. Keying it by the
     address it was resolved from means a probe of an unsaved draft can never
     redirect chat at a server the user has not saved.

   `undefined` (nothing probed yet) falls back to the typed address, so a client
   that was never probed behaves exactly as before.

2. **Decision 003 is not bent.** This is not a retry. A retry re-sends a request
   after a response; this chooses an address before any request is made, from a
   probe that already succeeded. A chat that 404s AT the resolved address is
   still never re-sent — pinned by
   `openai-client.test.ts`: _"chooses the chat address ONCE and never re-sends
   the chat at another"_, which asserts exactly one chat POST. The
   `stream_options` retry remains the only re-send the client makes, and it still
   only fires before the first body byte.

3. **`/v1` is tried FIRST when the user typed no suffix.** `baseUrlCandidates`
   returns `[alternative, typed]` instead of `[typed, alternative]` when the two
   differ. The typed address is still tried, and still wins when `/v1` 404s, so a
   root-only server (plain llama.cpp, the e2e fake's `--routes root`) keeps
   working — pinned by _"still chats at the ROOT for a server that serves only
   root routes"_. The list is still two long at most and still only ever contains
   `/v1` and the typed address; no new paths are guessed.

   This changes decision 006's candidate ORDER, not its rule. Decision 006 §1's
   "one retry, one suffix, nothing else" is intact: two addresses maximum, `/v1`
   the only suffix, 404 the only trigger.

4. **A failed probe never overwrites a good resolution.** `resolvedFor` is only
   written when `listModels` succeeded. A failed probe proves nothing about where
   a server lives, and keeping the last good answer is safer than clearing it.

## Alternatives considered and rejected

- **Retry the chat once on a 404 when the base was auto-resolved.** Rejected.
  It is the one thing decision 003 exists to prevent, and it is unnecessary: the
  address is knowable before the request is sent, so there is no failure to
  recover from. A retry would also mask the real defect behind a second request.
- **Always prefer `<base>/v1` when the user typed no suffix, without probing.**
  Rejected. It is a guess, and it breaks root-only servers, which decision 006
  explicitly supports. The order change in (3) is safe precisely because it is
  still backed by a probe that can 404 and fall back.
- **Probe `/chat/completions` with an OPTIONS or HEAD request to find the real
  chat route.** Rejected. It invents a probe the servers do not document, and a
  server that answers it inconsistently would send the app somewhere worse.
- **Persist `resolvedBaseUrl` into the config so the chat inherits it across
  restarts.** Rejected, for decision 005's reason: a probe's discovery must not
  become a user's saved choice. `resolvedFor` is in-memory only.

## Consequences

- A chat against a real server whose chat lives under `/v1` now completes, with
  the reasoning, text and usage the server sends. Verified through
  `createAgentService` against a fake server shaped exactly like the real one.
- The worst case for a probe is unchanged at four requests (two per location).
- Existing tests that asserted the OLD candidate order were updated; the ones
  that assert the RULE (two addresses maximum, `/v1` only, 404 only) were not.
- **Not verified:** a real Unsloth Studio turn driven through the built Electron
  window. See `docs/STAGE-1.6-REPORT.md` for what was and was not observed.
