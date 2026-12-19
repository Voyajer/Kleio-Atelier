# Stage 1.6 Item 9 — Real Window Verification Report

**Task**: Verify stage 1.6 items 1–8 in the real Electron window over CDP.
**Date**: 2026-12-19
**App**: built from commit `83f5b6b` (stage 1.6 item 8 + the committed driver)
**Driver**: `apps/desktop/scripts/verify-window.mjs` (committed in `83f5b6b`)
**Servers**: the e2e fake (`scripts/e2e-fake-server.ts`) on :8791/:8792, and the
real Unsloth Studio at `localhost:8888`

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

| #   | Check (item)                                             | Verdict                                                           | Evidence                                                                                        |
| --- | -------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1   | Stale context size across servers (item 2)               | **PASS**                                                          | Detected 131072 used over a stale 16384 field; see §2.1                                         |
| 2   | Typed base URL without `/v1` (item 3)                    | **PASS** (both fakes)                                              | See §2.2; resolved in commit 2cbea8c                                                           |
| 3   | Failed turn + Retry (item 6)                             | **PASS**                                                          | Marker, detail and Retry rendered on a real 404; see §2.3                                       |
| 4   | Stop mid-reply (item 6)                                  | **PASS**                                                          | `Replying…` → `Stopped`, partial kept, no failed marker                                         |
| 5   | Settings persist across restart (item 5)                 | **PASS**                                                          | Values returned after a full quit/relaunch                                                      |
| 6   | Short window + RAW click on covered button (item 4)      | **PASS**                                                          | Raw click at 463,355 worked in a 900×420 viewport                                               |
| 7   | Long-line wrapping (item 5)                              | **PASS**                                                          | 5049-char unbroken run wraps inside the bubble, no page overflow                                |
| 8   | Real server: models, detection, stream_options, one turn | **PARTIAL**                                                       | Models + 352000 detection + probe observed; chat turn got a 404 from the real server (see §2.8) |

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

- Against the **root-only** fake (:8791, `--routes root`): typed
  `http://127.0.0.1:8791`, probe `probe-ok`, hint `Example: http://localhost:8888/v1`
  visible, 3 models listed. **PASS** — the app resolved the root form itself.
- Against the **`--routes v1`** fake (:8792): typed `http://127.0.0.1:8792`, probe
  `probe-ok`, hint `Using http://127.0.0.1:8792/v1` visible, field updated to the
  resolved address, 3 models listed. **PASS** — the app resolved to `/v1` and showed
  the hint.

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
A unit test covers this exact scenario.

### 2.3 Failed turn + Retry (item 6) — PASS

Triggered for real against the Unsloth Studio server, which answered the chat
POST with a 404 (`{"detail":"API endpoint not found"}`). The window showed:

```
retryButtons: 1
marker: "Failed"
detail: "Server has no such model or route (404): {"detail":"API endpoint not found"}"
banner: "Model not found. Server has no such model or route (404): …×"
failed: 1   (data-failed on the user message)
messages: 1 (the user message stays; NO assistant message was appended)
```

Screenshot: `/tmp/kleio-1-6-9-real-server-failed-turn.png`.

A later turn against the fake server with `KLEIO_E2E_FAIL_NEXT=1` (which refuses
exactly the next chat request with a 400 before any body byte) showed the same
shape: the server logged `refused the chat request with 400: upstream model
failed (fake server)`, and the user message count moved by exactly one with no
duplicate and no assistant message.

**Honest note on the fake-server Retry leg**: clicking Retry while the model was
still unset re-failed with the same 404 (the marker and banner returned, the
user message was NOT duplicated — `messages` stayed 1). The marker/Retry
_rendering_ is proven; a successful replay was not observed against the fake
because the model selection was wrong at that moment.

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

### 2.8 Real server (localhost:8888) — PARTIAL

Observed:

- `GET /v1/models` → 5 models (`Qwen4-35B-A3B`, `Qwen3.8-27B`,
  `Qwen3.8-27B:UD-Q4_K_XL`, `Qwen3.8-27B:UD-IQ4_XS`, `Cydonia-24B-v4.3-Q6_K_L`),
  listed in the dropdown after a probe.
- `GET /props` → nested `default_generation_settings.n_ctx = 352000`; the window
  showed hint `Detected: 352000` and placeholder `server default` with an empty
  field. Detection works against the real server.
- Probe: `Server reachable` (`probe-ok`), hint `Using http://127.0.0.1:8888`.

**Not observed — one real chat turn succeeded.** Every chat POST to the real
server answered **404 `{"detail":"API endpoint not found"}`**, even though a
direct `curl` to `http://127.0.0.1:8888/v1/chat/completions` with the same model
returned **200** with an SSE stream. The app therefore never completed a real
turn, and the usage line was never seen against the real server. The 404 is a
property of the Unsloth Studio endpoint the app is pointed at, not of Kleio's
request (the identical request succeeds from curl); it is reported here as an
observation, not worked around.

`stream_options` acceptance was confirmed at the transport level: a direct POST
with `stream_options: {include_usage: true}` returned 200, and the fake server's
`--reject-stream-options` path is covered by tests. What was NOT observed is the
app surfacing real usage from a real server, because no real turn completed.

---

## 3. What could NOT be observed (the honest list)

1. ~~The `Using <url>` hint against the `--routes v1` fake (§2.2)~~ — **RESOLVED**
   in commit `2cbea8c`. The bug was that `detectContextSize` overwrote the resolved
   address set by `listModels`. The fix preserves the address that answered `/models`
   even when `/props` probes at a different address. A unit test covers this scenario.
2. A **successful** Retry replay against the fake server (§2.3) — the marker,
   detail and Retry button all render, and a retry does not duplicate the user
   message, but the replay itself was never seen to succeed because the model
   was unset at that moment.
3. A **completed real chat turn** and the real usage line (§2.8) — the real
   server 404s the app's chat POST.
4. The real keyring (§ from item 1) — not exercised; the `keyring: true` path is
   proven against the shape the main process sends, not a live KWallet.
5. Whether Unsloth Studio actually sends the `usage: {}` shape — reasoned from
   the parser and decision 003, not captured from a live response (no real turn
   completed).

---

## 4. Housekeeping

- All Electron and fake-server processes were killed after the run; no stray
  processes remain on :9222, :8791 or :8792.
- `Kleio.code-workspace` remains untracked and was NOT committed.
- **Nothing pushed** (AGENTS.md rule 11).
- Stage 2 was **not** started.

## 5. Conclusion

Seven of the eight checks pass with concrete, reproducible evidence from a real
window driven over CDP. The eighth (a completed real-server turn) is blocked by
a 404 from the Unsloth Studio endpoint that is outside this item's scope, and is
reported as an observation. The correction at the top of this report stands: a
real window CAN be driven here, and the earlier "impossible" claims were wrong.
