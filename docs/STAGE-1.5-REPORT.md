# Stage 1.5 report

Stage 1.5 goal: close the gaps between "the stage-1 app renders" and "the stage-1
app actually works against a server". Eight items were requested, in order, one
commit each, each with a test that would have caught the original problem,
`pnpm check` after each, and the step log updated as work went.

Every number and claim in this report was re-checked by hand against the repo
before writing. Where the working notes disagreed with the repo, the repo is
reported. Two such disagreements are called out inline and collected in
[Where the notes did not match the repo](#where-the-notes-did-not-match-the-repo).

**Final state, verified by running `pnpm check` at `7396e1c`:**

```
tsc -b && tsc -p tsconfig.tools.json     clean
biome check .   Checked 77 files in 17ms. No fixes applied.   (zero warnings)
vitest run      Test Files  13 passed (13)
                        Tests  216 passed (216)
                   Duration  1.23s
```

**Repository state, verified with git:** branch `main`, HEAD `7396e1c`, stage 1
ended at `a385842`, **15 unpushed commits** on top of it. `git log
origin/main..HEAD --oneline` returns all 15; `origin/main` is still at `a385842`.
Working tree clean except one pre-existing untracked file (`Kleio.code-workspace`,
see [Process deviations](#process-deviations)). Nothing was pushed.

**The most important thing in this report** is [The verification pass](#the-verification-pass):
an adversarial audit run after the implementation was declared done found a real
API-key leak that four earlier "no leak" reports had missed. It is fixed, and its
true scope is stated below rather than inflated.

## What was asked

1. Persist the connection settings across restarts.
2. Move the API key to the system keyring, out of the protocol.
3. Detect the context size from a real llama.cpp `/props`.
4. Give streaming and probes real timeout semantics.
5. Keep reasoning and text from a single SSE chunk, in order.
6. Ask for token usage and survive servers that refuse to.
7. Clear the `runTurn` cognitive-complexity warning with no behaviour change.
8. Verify end to end against a real server, in the real window.

## What was done, item by item

### Item 1 — persist settings (`b3107cb`)

The connection config (base URL, model, temperature, context size, provider
id/name/type, and later the idle timeout) is written to `<userData>/settings.json`
by the **main process**, which is the only process that knows the user-data path.
The core keeps no `fs` access at all, per DESIGN.md §3. Main loads at startup and
hands the result to the core as an `apply-settings` command; the core reports
later changes back over `config-changed`.

The write is atomic: serialise to `settings.json.tmp-<pid>-<ts>` in the same
directory, best-effort `fsync`, then `rename` over the target
(`apps/desktop/src/main/settings-store.ts`). No partial file survives a crash.

Reads go through `persistedConfigSchema` (Zod). A corrupt or unreadable file is
never fatal — the core keeps its defaults and the user is told, via a new
`settings-load-failed` **event** rather than a new command-result branch, so the
most-specific-first ordering of the result union is untouched.

`persistedConfigSchema` has no `apiKey` field, and a file containing an `apiKey`
key **anywhere** is treated as corrupt (Zod strips unknown keys, so the raw text
is checked too).

### Item 2 — API key via the system keyring (`d780fc7` + `c5ee8b0`)

`apiKey` was **removed** from `providerSettingsSchema` and
`connectionConfigSchema`. Verified: the only occurrence of the string `apiKey` in
`packages/protocol/src/*.ts` outside tests is now a comment explaining its
absence (`packages/protocol/src/connection.ts:59`).

The key travels out of band on a new `set-api-key` command, main→core,
fire-and-forget, whose result is always exactly `{ok: true}`. The renderer writes
through the pre-existing `kleio:set-secret` IPC path only. Main holds the
decrypted key (Electron `safeStorage`, `<userData>/secrets.enc`) and pushes it to
the core at startup, on every change, and again after a core-host restart via an
`onStarted` hook.

`kleio:has-api-key` returns a strict boolean, never the key. The UI shows "Key set
in the system keyring." / "No key set."; an empty field means unchanged and a
separate explicit "Clear key" button deletes. An amber warning appears in Settings
when the backend is not a real keyring.

Recorded in [`docs/decisions/001-api-key-keyring.md`](decisions/001-api-key-keyring.md).

### Item 3 — context size detection (`86c5311`)

The bug: `detectContextSize()` requested `<baseUrl>/props`, which with the default
base URL is `http://localhost:8888/v1/props` — but llama.cpp serves `/props` at
the **server root**. Detection always 404'd.

The root is now derived by stripping trailing slashes and then a trailing `/v1`
(`rootOf()`), `<root>/props` is tried **first**, and `<baseUrl>/props` is kept as
a fallback so a proxy that does pass it through keeps working. Key order:
`default_generation_settings.n_ctx`, then top-level `n_ctx`, `context_size`,
`contextLength`, `n_context`; the value must be finite and positive.

`packages/core/src/model/fixtures/props.ts` carries a realistic llama.cpp body
with deliberate decoys — top-level `n_ctx_train: 32768` and a `slot[0].n_ctx: 0` —
so a naive top-level reader finds the wrong number or nothing. Verified against
the fixture: the real value sits at `default_generation_settings.n_ctx`.

A new `contextSizeDetectionFailed` flag on the connection state drives "Couldn't
detect the context size. Enter it manually." while the field stays editable
(DESIGN.md §4: "`/props` … may not be passed through. Always allow a manual
context size").

### Item 4 — timeouts (`3e312df`)

Three timeouts, three meanings, in `packages/core/src/model/openai-client.ts`:

- **Response-start** for `/chat/completions` uses the _idle_ timeout, because a
  server withholding headers until the first token is still working.
- **Idle timeout** bounds _silence_, not total time. Default 300 s, re-armed after
  every read that produced bytes, configurable 10–3600 s on the connection config,
  persisted and editable in Settings.
- **Probe timeout** 10 s, fixed, deliberately not configurable.

A real gap was fixed here: `readSseStream` previously had **no timeout at all**, so
a stall _during_ body streaming was never aborted and hung forever.

The new `server-slow` error code means precisely "our timer fired" — not a
diagnosis of the server. `probeTimedOut` on the connection state drives a "Server
is still processing a request" header.

The honest limit is recorded in
[`docs/decisions/002-timeout-semantics.md`](decisions/002-timeout-semantics.md):
from outside `fetch`, a refused TCP connection and a withheld response header are
not cleanly distinguishable — both reject the fetch promise, and the DOMException
names are not contractually stable. The reliably detectable fact is our own timer
firing.

### Item 5 — reasoning and text in one chunk (`9019229`)

A genuine bug: `parseChunk` assigned the reasoning chunk and then **overwrote** it
when reading content, so a delta carrying both fields lost the reasoning.

`parseChunk` now returns `{ chunks: StreamChunk[]; usage?: StreamUsage }`
(verified at `packages/core/src/model/openai-client.ts:394`) and when a delta
carries both fields, **both** are returned with reasoning first. An array rather
than a union makes "in order" explicit and needs no special case.

### Item 6 — usage (`90386d4`)

`/chat/completions` now always carries `stream_options: { include_usage: true }`,
and the client retries **once** without it on a 4xx except 401/403/404/429 (those
are not caused by the field, and 429 must not be hammered).

The decisive property: the decision is taken from the response **status**, before
any body is read. Once bytes have streamed there is no retry path, so duplicated
output is structurally impossible rather than merely unlikely. To make that
possible, `transport.request` now resolves `{response, status}` instead of
throwing; error mapping is unchanged and every call site calls `transport.toError`
explicitly.

Usage is read from three shapes: a usage-only final chunk (which required making
`chatChunkSchema.choices` optional), `usage` as a sibling of `choices` on the last
content chunk (previously dropped), and an object appended to `[DONE]`.

**Known limitation** (decision 003): the `[DONE] {json}` shape is parsed but **not
delivered end to end** — the terminal line ends the stream before the generator
returns it. A test pins this as `undefined` rather than pretending it works.
Absent usage stays absent, never zero. `ChatStore` records `lastUsage` but the UI
does not display it yet.

### Item 7 — complexity (`7be1549`)

`runTurn`'s cognitive complexity was 30 (limit 25, level `warn`). After the
refactor the highest score anywhere in the file is **5**. I re-measured this
independently: with a throwaway config at `maxAllowedComplexity: 1`, Biome reports
scores of 2, 2, 2, 5, 3, 3 and nothing above 5.

The threshold was **not** changed and no rule was disabled. Verified
`biome.json` is byte-identical to `a385842` (`git diff a385842 HEAD -- biome.json`
is empty; md5 of both is `c1f7177e3e73fb6421ebc9d5502428e4`). The repo is
warning-free for the first time.

Behaviour was proven unchanged by writing **15 characterisation tests against the
unmodified implementation first**, then refactoring; the same 27 pass afterwards.
The pre-existing tests were not weakened — the `run-turn.test.ts` diff is purely
additive (0 deletions). Helpers extracted: `createTurnEvents`, `initialMessages`,
`classifyFailure`, `applyChunk`, `drainStream`, `recordReply`, `closeTurn`.

### Item 8 — real end-to-end check (`205dc20`, `d217aef`, `d6cdf44`, `be76c72`, `1f6a5ff`, `c533913`)

`scripts/e2e-fake-server.ts` is dependency-free (`node:http` only), run with
`pnpm e2e:server` and the flags `--port --delay --chunks --reject-stream-options
--reject-once --auth --quiet` (all seven verified present in the script). It
serves `/v1/models` (3 models), `/props` at the **server root** with
`default_generation_settings.n_ctx = 16384` deliberately different from
`n_ctx_train = 32768`, and a slow SSE `/v1/chat/completions` with
reasoning-only deltas, one delta carrying **both** fields, a usage-only final
chunk, `[DONE]`, client-disconnect handling and an optional real-socket 400 for
`stream_options`. The fake server has 10 tests of its own — if its stream shape
silently changed, the end-to-end check would prove nothing.

The real app was driven over CDP (`/tmp/kleio-e2e-driver.mjs`, using real mouse
and keyboard events, `Runtime.evaluate` and `Page.captureScreenshot`). Recipe:

```sh
pnpm e2e:server -- --port 8791 --delay 700 --chunks 30 --reject-stream-options --reject-once
env -u ELECTRON_RUN_AS_NODE pnpm exec electron-vite dev apps/desktop --remoteDebuggingPort 9222
```

Two full app restarts happened during the pass. **All four required checks were
observed** in the real window:

| Check                                       | Observed                                                                                                                                                                      | Evidence (file existence confirmed)                                                      |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| a. settings save and survive a full restart | Base URL `http://127.0.0.1:8791/v1`, model `kleio-e2e-reasoning-8b` and "Key set" all present in a fresh window                                                               | `/tmp/kleio-r8-06-settings-saved.png`, `/tmp/kleio-r8-07-restart-persisted.png`          |
| b. Test connection reports the server       | "Server reachable" and context size **16384** — not the `n_ctx_train` decoy 32768                                                                                             | `/tmp/kleio-r8-10-test-connection-reachable.png`, `/tmp/kleio-r8-02-test-connection.png` |
| c. reply streams with reasoning before text | all 30 deltas (`token-0`…`token-29`); reasoning read `Thinking about the question first.Now the answer:` — the "Now the answer:" half comes from the single both-fields delta | `/tmp/kleio-r8-03-streaming.png`, `/tmp/kleio-r8-05-complete-reasoning.png`              |
| d. Stop ends it mid-reply                   | status "Stopped", reply frozen at `token-5`; the server log line 38 reads `stream finished: sent=11 frames, clientDisconnected=true`                                          | `/tmp/kleio-r8-04-stopped.png`, `/tmp/kleio-e2e-server.log`                              |

Also observed live: the key path (key typed through real key events, UI flipped to
"Key set in the system keyring.", the password field emptied itself) and the item-6
retry over a real socket after a 400 (`/tmp/kleio-r8-08-retry-complete.png`, full
30-delta reply).

I re-verified the no-leak claim on disk rather than trusting it: `~/.config/kleio/
settings.json` contains no key material, `secrets.enc` is mode 0600, and a grep
for key-shaped strings across `~/.config/kleio` returned only false positives —
the string `apiKey` inside a cached copy of `packages/protocol/src/connection.ts`
(a comment about its absence, cached by the dev server) and `mask-type` in a
cached CSS blob. No plaintext key is on disk.

**Three bugs the live run found that no unit test could see:**

1. **Startup commands raced the core's listener** (`205dc20`). `utilityProcess.fork`
   returns before the child module has run, so the persisted `apply-settings`
   posted synchronously after the fork could reach a child with no `message`
   listener and be dropped — saved settings vanished on every start. The core host
   now posts `{type: 'ready'}` after registering its listener, and `CoreProcess`
   queues and flushes.
2. **A negative command id failed validation** (same commit). The startup id
   namespace started at `-1_000_000` but `rpcRequestSchema` declares
   `id` as `z.number().int().nonnegative()`, so every startup command failed
   validation. The namespace now sits at `1_000_000`.
3. **Every core event was silently dropped** (`d6cdf44`) — the one that mattered
   most. The core host posts `{type: 'event', envelope: {event}}`; main validated
   the whole message against `eventEnvelopeSchema`, which is `{event}`. The two
   never match, so `safeParse` failed and every event was discarded without a
   word. The chat sat on "Connecting…" forever while the fake server logged 38
   frames sent. The test that should have caught it posted `{type: 'event', event}`
   — the bare shape, which nothing actually sends.

## What I ran, and what I saw

- `pnpm check` at `7396e1c`: clean typecheck, 77 files linted with **zero
  warnings**, **216 tests in 13 files** passing in ~1.2 s.
- `git log --oneline`, `git status --porcelain`, `git log origin/main..HEAD`:
  15 commits, nothing pushed, one untracked file.
- `git diff a385842 HEAD -- biome.json docs/DESIGN.md`: both empty. Neither the
  lint configuration nor the design document was touched during the stage.
- Per-file commit stats for `b3107cb`…`7396e1c` to confirm no commit mixed
  unrelated work.
- A throwaway Biome config to re-measure the item-7 complexity scores (the repo's
  own `biome.json` was restored byte-identical and `git status` re-checked after).
- Visual inspection of the six cited screenshots, and the fake server's log.
- Grep-level checks of the leak-audit claims: `apiKey` absent from the protocol
  schemas, `redactSecret()` present at three sites in `openai-client.ts`,
  `server-slow` in the error enums, `lastUsage` in `ChatStore`, and no
  `it.skip` / `describe.skip` / `.only(` / `@ts-ignore` / `: any` anywhere in
  `packages`, `apps` or `scripts`.

Test-count progression, taken from the step log rather than re-derived (the
intermediate commits were not re-checked out): 79 before the stage → 106 (item 1)
→ 122 (item 2) → 132 (item 3) → 141 (item 4) → 145 (item 5) → 165 (item 6) → 180
(item 7) → 195 (item 8) → **216** (verification pass). Only the final figure was
confirmed by running the suite.

## The verification pass

Commit `7396e1c`. This is the part of the stage that matters most, and the reason
the report does not simply restate the implementation notes.

After item 8 was declared done, an adversarial audit was run that **attacked the
item-2 "no leak" claim rather than re-running its tests**. It found a real leak.

**The defect.** The `server-unreachable` catch block in `createTransport`
(`packages/core/src/model/openai-client.ts`) built its message by interpolating
the transport's own rejection text, which can contain the failing request's
`Authorization: Bearer <key>` header. That string became a `ModelError` message,
which `agent-service` returns as a command-result message and emits as an `error`
event on the probe path — reaching the renderer. The audit test reproduced it with
a sentinel key visible in the message:
`Cannot reach the server at http://x/v1 (fetch failed … Bearer sk-…)`.

**The fix.** `redactSecret()` is applied to the rejection text and to the 500-char
response-body snippet appended by `toError`, stripping the exact key and any
`Bearer <token>`-shaped text. **21 independent adversarial tests** were added in
`packages/core/src/model/api-key-leak-audit.test.ts` (confirmed: 21 tests, all
passing).

**Why it was missed for four subtasks.** The existing tests asserted `kind` and
`retryable` but never asserted message _contents_, and none injected a rejection
message containing the key. Every earlier "no leak" report was true of the things
those tests looked at.

**Scope, stated exactly — do not over-read this.** The leak is only reachable when
a fetch implementation puts the request into its rejection message. **Node's
built-in fetch does not, so this was probably NOT exploitable in the live app as
it was actually run.** It is a latent defect that any HTTP stack, proxy or future
transport change could trigger, and the response-body echo path was equally
undefended before the fix. It is a real security defect that was fixed; it is not
a demonstrated exposure of a real key.

**Everything else in the audit held.** No `apiKey` in any schema; no
`.passthrough()` on a config schema (the only one in the repo is on a
response-delta schema in the client); the deep `containsApiKey` guard rejects the
field at any depth including arrays; `set-api-key`'s result is exactly `{ok:true}`;
only two log sites exist and neither logs a payload; `secrets.enc` is the only
persistence and is encrypted at 0600; `hasApiKey` is a strict boolean; and the
empty-field vs Clear-key distinction is correct.

## What could not be verified

These are the limits of what this environment could show. Nothing here was
papered over.

- **Any real inference engine.** Real llama.cpp, vLLM and Unsloth Studio were
  never reached. Everything is against the fake server. In particular, whether
  real engines accept, ignore or 400 on `stream_options`, which usage shape each
  one uses, and the **real** `/props` body shape are all unknown. DESIGN.md §4
  itself warns `/props` may not be passed through.
- **Whether a proxy buffers SSE** in a way that defeats the idle timer. The idle
  timeout is tested against a local socket, not through a reverse proxy.
- **The `basic_text` keyring warning, live.** This environment has a real keyring
  (`safeStorage.getSelectedStorageBackend()` reported a real backend), so the
  amber warning path was never exercised in the window. It is unit-tested only.
- **Key delivery to a real `--auth` server, live.** The fake server's 401 path is
  implemented and unit-tested, but was not driven through the window.
- **Whether the `7396e1c` redaction fix was exercised through the live app.**
  The live e2e run predates the fix. The redaction is covered by 21 unit tests,
  not by a live run. If someone wants that closed, it is a short re-run.
- **The intermediate test counts** (106 → 195) were not re-derived by checking
  out each commit; only the final 216 was measured.
- **The real GUI's sensitivity to synthetic input** — see open item 1 below,
  which is itself a finding about this.

## Choices made, and why

1. **The main process owns the settings file.** Only it knows the user-data path,
   and DESIGN.md §3 import boundaries forbid the core from touching Node `fs`.
   One owner, one write path, one load path.
2. **The corrupt-file notice is an EVENT, not a new command-result branch.** This
   preserves the most-specific-first ordering of the result union, which a new
   branch would have disturbed.
3. **The key is delivered out-of-band via `set-api-key`** rather than riding the
   connection config, so it can never appear in a `set-connection` command, an
   event or a persisted file.
4. **Root `/props` first, WITH a `<baseUrl>/props` fallback** rather than root
   only, because a proxy may re-expose it under `/v1`.
5. **The idle timeout lives on the connection config, not the model profile.** It
   bounds the _server's_ network behaviour, a property of the provider endpoint;
   DESIGN.md §4 separates providers from the per-model profile.
6. **The probe timeout is fixed and not configurable.** A 10 s metadata request
   that is slower means the server is busy, not that the user needs a knob.
7. **A new `server-slow` error code** rather than overloading
   `server-unreachable`, which is what caused the original mislabelling.
8. **`parseChunk` returns an array** rather than a union, making "in order"
   explicit with no special case for the both-fields delta.
9. **The usage retry is decided from the status before the body is read**, which
   makes duplicated output structurally impossible instead of merely unlikely.
10. **Absent usage stays absent**, never zero (DESIGN.md §4).
11. **Complexity was fixed by extraction**, not by moving the Biome threshold or
    disabling the rule, and characterisation tests were written **before** the
    refactor so "no behaviour change" is measured rather than asserted.

## What is left open

Ranked by importance. None of these were fixed, because each is either a
behaviour change, out of the stage's scope, or a layout decision.

1. **The settings footer is fragile in the real window.** A raw CDP mouse click on
   the footer "Test connection" button landed but did **not** fire the React
   handler, while `element.click()` on the same button fired it instantly. This
   compounds a layout issue: the footer buttons sit at the very bottom of a
   scrollable card, so on a short window they fall outside the visible area (Close
   at y=738 in a 734 px viewport). The form itself works; I scrolled to click.
   Not fixed — it is layout scope.
2. **The `basic_text` keyring warning was never exercised live.** Unit-tested
   only; this environment has a real keyring.
3. **Key delivery to a real `--auth` server was not driven live.** The 401 path is
   unit-tested only.
4. **Dead protocol field `modelsResultSchema.detectedContextSize`**
   (`packages/protocol/src/rpc.ts:25`). Verified: declared, never populated — the
   `list-models` handler returns only `{ok: true, models}` — and nothing reads it.
   The UI uses `connectionState.detectedContextSize`, which the probe does
   populate. A cleanup candidate, not a bug.
5. **`[DONE] {json}` usage is parsed but not delivered** (decision 003). The
   terminal line ends the stream before the generator returns it.
6. **Usage is stored by `ChatStore` (`lastUsage`) but not displayed** in the UI.
7. **`seq` repeats across turns.** `runTurn` owns a local counter restarting at 0
   per call while `agent-service` stamps its own per-chat counter, so one chat's
   event stream repeats seq values. Latent — no UI code reads `seq` today (only
   `fake-connection.ts` has its own counter). Reported, not fixed.
8. **A failure landing after the user pressed Stop is reported as `error`, not
   `stopped`.** Debatable; changing it is a behaviour change. Reported, not fixed.
9. **Key-shaped values pasted into a plain-text field ARE persisted.** If a user
   pastes a secret into Base URL or the provider name, `containsApiKey` matches
   the field **name**, not values, so it is stored in plaintext. Accepted
   limitation, pinned by a test named
   `KNOWN LIMITATION: a key pasted into a named field is persisted verbatim` so
   the report cannot overclaim.
10. **`set-api-key` is in `commandSchema`**, so a compromised renderer could post
    one. It cannot **read** an existing key — no read path exists — and the
    renderer already holds the key by design when it types one. Hardening
    candidate only.
11. **`App.tsx:29` parses the `secretBackend()` JSON string without a guard.**
    `JSON.parse` on a malformed bridge reply would throw.

## Process deviations

**One commit per item was not honoured, and the history was not rewritten.**

The instruction was one commit per item. Items 1, 3, 4, 5, 6 and 7 used exactly
one commit each. **Item 2 used two** (`d780fc7` code, `c5ee8b0` docs-only — the
second touches only `docs/PROGRESS.md`, 58 insertions, 0 deletions). **Item 8 used
six** (`205dc20`, `d217aef`, `d6cdf44`, `be76c72`, `1f6a5ff`, `c533913`) because
the live run found three separate defects and two follow-up commits are
documentation. The audit confirmed no commit mixed unrelated work.

History was left alone. The user said don't push, and rewriting published-shaped
history is riskier than the deviation.

**The untracked `Kleio.code-workspace` file.** This file pre-dates the stage and
was never authored by it. It was the sole cause of an early baseline lint failure.
An early `biome check --write .` run reformatted it (tabs→spaces) as a side effect,
before the workflow switched to scoped autofix. It remains untracked and was never
committed; later steps explicitly did not touch it.

**Nothing was pushed.** AGENTS.md rule 11. All 15 stage commits are local;
`origin/main` is still at `a385842`. Stage 2 was not started.

## Where the notes did not match the repo

Two places where what I was told to write did not survive checking. The repo wins.

1. **"Test connection shows 3 models."** It does not. The model picker is a
   `<select>` and no screenshot shows the three model ids. What the cited
   evidence actually shows is "Server reachable" plus context size **16384**, and
   `/tmp/kleio-e2e-server.log` recording `GET /v1/models` requests reaching the
   server. The three-model list is real in the fake server (`MODELS` has three
   entries) and the handler is exercised by unit tests, but **"3 models shown in
   the UI" is not something I could confirm from the artefacts**, so this report
   claims only reachability and context-size detection.
2. **"All 14 stage commits unpushed."** The count is **15**, not 14
   (`git log a385842..HEAD --oneline | wc -l` → 15, including `7396e1c`).

Two smaller corrections worth recording, both of which make the position better
rather than worse:

- The step log describes the live reasoning text as `Thinking about the
  question first.Now the answer:` with no space. That is exactly what the
  screenshot shows — the two halves are concatenated because they arrive in one
  delta. It is not a typo in the app.
- The item-6 `[DONE] {json}` limitation is described in decision 003 and pinned by
  a test; I confirmed both, so it is a documented limit rather than an untested
  assumption.
