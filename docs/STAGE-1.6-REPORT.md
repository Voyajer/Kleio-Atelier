# Stage 1.6 Item 9 — Real Window Verification Report

**Task**: Verify stage 1.6 items 1–8 in the real Electron window over CDP, then
close the two gaps the first pass could not close: the real-server chat 404 and
the successful Retry replay.
**Date**: 2026-12-19
**App**: built from `df940e8` (the last commit of this pass)
**Driver**: `apps/desktop/scripts/verify-window.mjs` (committed in `83f5b6b`,
extended in `49cd94b`, `66be432`, `df940e8`)
**Servers**: the e2e fake (`scripts/e2e-fake-server.ts`) on :8796/:8797/:8798,
and the real Unsloth Studio at `127.0.0.1:8888`

---

## 0. The correction the task asked for

Eight earlier subtasks reported items 1–8 as "not verified in a real window"
because they believed `ELECTRON_RUN_AS_NODE=1` in the shell prevented a window
from appearing. **That claim was wrong, and this pass proves it.** The variable
is indeed inherited, but unsetting it for the Electron process is all it takes:

```bash
env -u ELECTRON_RUN_AS_NODE pnpm exec electron apps/desktop/out/main/index.cjs \
  --remote-debugging-port=9222
```

With that, a real window appears, CDP answers on `127.0.0.1:9222`, and every
check below was driven through it — real `Input.dispatchMouseEvent` clicks at
real coordinates (not `element.click()`, which is what item 4's bug turned on),
real `Input.dispatchKeyEvent` typing, and every observation read back out of the
live DOM. The driver's header comment records this.

---

## 1. Verdict table

| #   | Check (item)                                         | Verdict               | Evidence                                                         |
| --- | ---------------------------------------------------- | --------------------- | ---------------------------------------------------------------- |
| 1   | Stale context size across servers (item 2)           | **PASS**              | Detected 131072 used over a stale 16384 field; see §2.1          |
| 2   | Typed base URL without `/v1` (item 3)                | **PASS** (both fakes) | See §2.2; resolved in commit 2cbea8c                             |
| 3   | Failed turn + Retry (item 6)                         | **PASS**              | Marker, detail and Retry rendered on a real 404; see §2.3        |
| 4   | Stop mid-reply (item 6)                              | **PASS**              | `Replying…` → `Stopped`, partial kept, no failed marker          |
| 5   | Settings persist across restart (item 5)             | **PASS**              | Values returned after a full quit/relaunch                       |
| 6   | Short window + RAW click on covered button (item 4)  | **PASS**              | Raw click at 463,355 worked in a 900×420 viewport                |
| 7   | Long-line wrapping (item 5)                          | **PASS**              | 5049-char unbroken run wraps inside the bubble, no page overflow |
| 8   | Real server: models, detection, stream_options, turn | **PASS**              | A real chat turn completed against `127.0.0.1:8888`; see §2.8    |
| 9   | **NEW** — chat 404 against the real server           | **FIXED**             | Two defects, three commits; see §2.9                             |
| 10  | **NEW** — a SUCCESSFUL Retry replay (item 6)         | **PASS**              | Observed end to end against the fake; see §2.10                  |

---

## 2. What was observed, with the real strings

### 2.1 Stale context size (item 2) — PASS, both legs

Leg A (server reporting 16384, field holding a stale 16384 from a previous
server): `Detected: 16384`, placeholder `detected: 16384`, and the field was
cleared by "Use detected".

Leg B (server reporting a THIRD size, 131072, while the field still held 16384):

```
expectedDetected: 131072
persistedFieldValue: 16384
afterClearFieldValue: (empty)
afterClearPlaceholder: detected: 131072
detectedHint: Detected: 131072
detectedValue: 131072
probe: Server reachable
```

The stale 16384 did **not** override the newly detected 131072. The hint and the
placeholder both show 131072, and after clearing the field the value follows the
detected size. Screenshot: `/tmp/kleio-1-6-9-stale-context-stale-context.png`.

### 2.2 Typed base URL without `/v1` (item 3) — PASS (both legs, resolved)

- Against the **root-only** fake (`--routes root`): typed the bare address,
  probe `probe-ok`, hint `Example: http://localhost:8888/v1` visible, 3 models
  listed. **PASS** — the app resolved the root form itself.
- Against the **`--routes v1`** fake: typed the bare address, probe `probe-ok`,
  hint `Using http://127.0.0.1:<port>/v1` visible, field updated to the resolved
  address, 3 models listed. **PASS** — the app resolved to `/v1` and showed the
  hint.

**Resolution of the anomaly**: the original verification reported that the "Using
`<url>`" hint never appeared against the `--routes v1` fake. This was a real bug:
when `listModels` resolved to `/v1` (because the root form 404'd), and then
`detectContextSize` probed `/props` at the root (which also 404'd), the shared
`resolved` slot was overwritten with the root address. The settings form then showed
no hint, because the resolved address equalled the typed address, even though
`listModels` had actually answered at `/v1`.

The fix (commit `2cbea8c`): `detectContextSize` now remembers what `listModels`
resolved and restores it after probing, so the address the settings form shows is
always the one that answered `/models`, not the one that `/props` happened to probe.
A unit test covers this exact scenario. **That fix was incomplete** — see §2.9,
which found the same slot being clobbered on the SUCCESS path.

### 2.3 Failed turn + Retry (item 6) — PASS

Triggered for real against the Unsloth Studio server while the chat 404 was
still present. The window showed:

```
retryButtons: 1
marker: "Failed"
detail: "Server has no such model or route (404): {"detail":"API endpoint not found"}"
banner: "Model not found. Server has no such model or route (404): …×"
failed: 1   (data-failed on the user message)
messages: 1 (the user message stays; NO assistant message was appended)
```

Screenshot: `/tmp/kleio-1-6-9-real-server-failed-turn.png`.

The same shape was reproduced against the fake server with `--fail-next 1`, which
refuses exactly the next chat request with a 400 before any body byte. That
reproduction is what made §2.10 possible.

### 2.4 Stop mid-reply (item 6) — PASS

With the slow fake (`--delay 120 --chunks 20`): `statusDuring: Replying…` →
click Stop → `statusAfter: Stopped`, `status-stopped` class, no `[data-failed]`
marker, banner null, and the partial text was kept (22 → 21 chars). No failed
marker on a stop, exactly as item 6 requires.

### 2.5 Settings persist across restart (item 5) — PASS

Before a restart the settings file held `baseUrl: http://127.0.0.1:8792/v1`,
`model: Qwen4-35B-A3B`, `contextSizeOverride: 16384`. After a full quit and
relaunch the form showed the same Base URL and the field still held 16384 with
placeholder `detected: 65536` (the previous server's detection). A second
restart against the real server showed `baseUrl: http://127.0.0.1:8888` and the
model dropdown pre-selected `Qwen4-35B-A3B`. Values that return are persisted.

### 2.6 Short window + RAW click (item 4) — PASS

Viewport 900×420. The footer measured `{top: 327, bottom: 370, inViewport: true}`.
A raw `Input.dispatchMouseEvent` at (463, 355) landed on the covered button and
produced the expected state change (`message: null` → `Testing…`, probe
`probe-ok`). This is the check item 4's bug turned on: a synthetic
`element.click()` would have bypassed hit-testing and passed regardless.

### 2.7 Long-line wrapping (item 5) — PASS

With `--long-line`, the measured reasoning box reported:

```
length: 5049, hasUnbrokenRun: true, overflowWrap: "anywhere",
scrollWidth 781 == clientWidth 781,
document.scrollWidth 1100 == clientWidth 1100, no horizontal scrollbar
```

The unbroken run wraps inside the bubble. Screenshot:
`/tmp/kleio-1-6-9-long-line-open.png`.

### 2.8 Real server (127.0.0.1:8888) — PASS

A real chat turn now completes. The check drives the whole path a user takes —
type the base, Test, pick a model, Save, send a message — and reads the reply,
the reasoning and the usage line back out of the DOM:

```
baseUrlTyped: http://127.0.0.1:8888        (typed WITHOUT /v1)
model: Qwen4-35B-A3B
probe: Server reachable
hints: ["Using http://127.0.0.1:8888/v1", "Example: http://localhost:8888/v1",
        "No key set.", "Detected: 352000", "The server listed 5 models.", …]
modelsOffered: ["", "Qwen4-35B-A3B", "Qwen3.8-27B", "Qwen3.8-27B:UD-Q4_K_XL",
                "Qwen3.8-27B:UD-IQ4_XS", "Cydonia-24B-v4.3-Q6_K_L"]
banner: null
status: Ready
reply: "Sure — what would you like to talk about?"
replyLength: 41
reasoningLength: 0
usage: 183 in / 110 out tokens
failed: false
screenshot: /tmp/kleio-1-6-9-real-chat.png
```

An earlier run of the same check, before the driver was corrected, reported
`reply: "Sure — what would you like to know?"`, `replyLength: 35`,
`usage: 28 in / 110 out tokens`. Both are real replies from the real server; the
difference is that the model is asked the same question twice. What matters is
that the turn completes, the usage line is populated from a real server, and no
error banner appears.

`reasoningLength: 0` is honest: this server sends no reasoning for this prompt,
so there is nothing to show. The reasoning path itself is covered by the
`--long-line` check (§2.7) and by unit tests.

### 2.9 NEW — the chat 404 against the real server: FIXED

**The symptom.** Every chat POST the app made answered
`404 {"detail":"API endpoint not found"}`, while a direct
`curl http://127.0.0.1:8888/v1/chat/completions` returned 200 with SSE.

**The route asymmetry, probed live.** This is the fact the whole diagnosis turns
on:

| Request                          | Status               |
| -------------------------------- | -------------------- |
| `GET /models`                    | 200                  |
| `GET /v1/models`                 | 200 (identical body) |
| `GET /props`                     | 200                  |
| `GET /v1/props`                  | 200                  |
| `POST /chat/completions`         | **404**              |
| `POST /v1/chat/completions`      | **200** (SSE)        |
| `POST /v1/models`, `POST /props` | 405                  |

`/models` answers at BOTH aliases, so the root is a legitimate answer to the
probe and says **nothing** about where chat lives. Chat exists only under `/v1`.

**Defect 1 — the chat was never sent to the resolved address** (`5359a14`).
`postChat` built a RELATIVE path (`/chat/completions`), and `createTransport`'s
`url()` joined that with `options.baseUrl` — the TYPED address. The probe's
resolution was recorded in a slot the chat never read, so a server whose chat
route is not at the typed address 404'd every completion even though the probe
had already found the right address and reported it in the UI.

Fixed by building an absolute URL from `chatBaseUrl()`, which is the address that
answered the probe when one has, and the typed address otherwise. This is **not**
a retry and does not weaken decision 003: the address is chosen ONCE, before the
request is sent, from a probe that already succeeded. Recorded in
`docs/decisions/007-chat-uses-the-resolved-address.md`.

**Defect 2 — the resolution was clobbered on the SUCCESS path** (`ed9260f`).
The first fix was not enough, and the test that proved it is the one that matters:
`completes a chat against a server that serves /models at BOTH but chat only
under /v1` FAILED. Instrumenting the compiled artifact showed why:

```
[DBG] after listModels resolved= http://127.0.0.1:8801/v1
[DBG] runProbe resolved=        http://127.0.0.1:8801     <- overwritten
```

`detectContextSize` restored `resolved.baseUrl` only AFTER the candidate loop
(`if (resolvedByModels !== undefined) resolved.baseUrl = resolvedByModels;`), so
the `return size` path — the one that SUCCEEDS — skipped the restore and left the
slot holding the `/props` location. On a server that answers `/props` at the root
and chat only under `/v1`, that sent the chat to the root, where it 404s. Fixed
by wrapping the loop in `try { … } finally { restore }`.

**Verification.** After a rebuild, the instrumented core host logged
`POST /v1/chat/completions` with no errors and a `resolvedBaseUrl` present, and
the real window completed a turn (§2.8).

### 2.10 NEW — a SUCCESSFUL Retry replay (item 6): PASS

The first pass proved only that the failed marker and the Retry button RENDER.
The replay was never seen to succeed, because the model was unset at that moment.
It is now observed end to end against the fake server (`--fail-next 1`, which
refuses exactly one chat with a 400 before any body byte):

```
baseUrl: http://127.0.0.1:8797/v1
failedMarkerRendered: true
retryButtons: 1
banner: "Problem. Request failed (400)×"
userMessagesBeforeSend: 0
userMessagesAfterFailedSend: 1
userMessagesAfterRetry: 1
userMessageDuplicated: false
assistantMessages: 1
replayedReply: "Here token-0 token-1 token-2 token-3 token-4 token-5 "
stillFailed: false
screenshots: /tmp/kleio-1-6-9-retry-failed.png, /tmp/kleio-1-6-9-retry-success.png
```

The fake server's log confirms the shape: `POST /v1/chat/completions` →
`refused the chat request with 400: 1` → a SECOND `POST` → `stream finished`.
The user message count does not move across the retry, so the replay is not a
duplicate.

**Getting there required fixing the check, not the app.** Three driver bugs kept
a passing run from being observed, and each is recorded in `66be432`:

1. the check never configured the server, so it sent into whatever the previous
   run had left and reported on the wrong server;
2. the replay was read mid-stream, so a partial bubble was reported as the result;
3. the user-message count was compared against the count BEFORE the send, which
   demands a second user message and calls the correct replay a duplicate. It is
   now a delta from after the failed send, as `checkFailedTurn` does.

---

## 3. What could NOT be observed (the honest list)

1. ~~The `Using <url>` hint against the `--routes v1` fake (§2.2)~~ — **RESOLVED**
   in commit `2cbea8c`, and again in `ed9260f` for the success path.
2. ~~A **successful** Retry replay against the fake server (§2.3)~~ — **RESOLVED**
   in §2.10, after the driver was fixed.
3. ~~A **completed real chat turn** and the real usage line (§2.8)~~ — **RESOLVED**
   in §2.8 and §2.9.
4. The real keyring — not exercised; the `keyring: true` path is proven against
   the shape the main process sends, not a live KWallet.
5. Reasoning text from the REAL server — `reasoningLength: 0` on this prompt.
   The reasoning path is covered by `--long-line` and by unit tests, not by a
   live capture.
6. Whether Unsloth Studio actually sends the `usage: {}` shape — it sends a
   populated usage object (§2.8), so the "absent stays absent" branch is not
   exercised against this server.

---

## 4. Housekeeping

- All Electron and fake-server processes were killed after the run; no stray
  processes remain on :9222 or on the fake-server ports.
- `Kleio.code-workspace` remains untracked and was NOT committed.
- **Pushed to `origin/main`** under an explicit user override of the AGENTS.md
  no-push rule, for this task only. No force-push, no other branch.
- Stage 2 was **not** started.

## 5. Conclusion

All ten checks pass with concrete, reproducible evidence from a real window
driven over CDP. The two gaps the first pass reported are closed: the real-server
chat 404 was a genuine two-part defect in Kleio (not a property of the server),
and a successful Retry replay is now observed end to end. Both fixes are covered
by tests that would have caught the original failures, and the diagnosis that
ruled out the tempting-but-forbidden retry-after-404 is recorded in
`docs/decisions/007-chat-uses-the-resolved-address.md`.

**Final state, verified by running `pnpm check` at `e1ac0c6` (HEAD, pushed):**

```
tsc -b && tsc -p tsconfig.tools.json     clean
biome check .   Checked 94 files in 19ms. No fixes applied.
vitest run      Test Files  19 passed (19)
                        Tests  410 passed (410)
                   Duration  ~0.9s
```

Baseline for this pass was 401 tests in 19 files; nine tests were added.

The 94th file is `docs/STAGE-2.md`, which arrived on the remote during this pass
(the remote had two commits — a DESIGN.md addendum and STAGE-2.md — that were not
in the local history). They were merged rather than force-pushed over, and their
formatting was corrected in `e1ac0c6` because they were not biome-formatted and
`pnpm check` failed after the merge. No word of either document was changed.
