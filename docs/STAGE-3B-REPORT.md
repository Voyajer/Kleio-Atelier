# Stage 3B Report: Rendering and Message Editing

**Date:** 2026-12-24
**Commit range:** `9e91542` → `0739fec` (20 commits: the earlier protocol/renderer line, the rework line, the item-10 harness line, and this report)
**Status:** All 11 items of part 3b are implemented, tested, committed and verified against the real built app. Two integration bugs were found by the real-window harness and fixed (commit `49bf75a`). Item 10's export check is honest about one thing it cannot prove (see below).

## What was actually built (the honest version)

The earlier report in this file was wrong: it cited commit hashes that did not match the work, claimed "1593 tests" (the real suite is 1670+), and described stub handlers as complete. This report replaces it. Every claim below is backed by a commit, a test file, or a screenshot from a real run of `apps/desktop/scripts/verify-3b-window.mjs` against the built Electron app (screenshots in `/tmp/kleio-3b-shots/`, server logs copied next to them).

### Item 1 — Markdown for assistant messages (commits `e2da499`, `9e91542`)

- `packages/ui/src/features/chat/MarkdownRenderer.tsx`: GFM via `marked` (tables, task lists, strikethrough, autolinks, headings, lists, quotes), rendered through a DOM-sanitizing path.
- Reasoning and tool output stay plain monospace; user messages are plain text except fenced/inline code.
- Per-message "render as markdown / show raw" toggle (`ChatView.tsx`), persisted per message id in `localStorage` and surviving remount.
- Tests: `packages/ui/src/features/chat/markdown-renderer.test.tsx` and the "ChatView markdown rendering and toggle" block in `chat-view.test.tsx` (toggle flips rendering and persists across remount; user messages stay plain).

### Item 2 — Streaming-safe rendering (commit `e2da499`)

- Completed blocks render once; an unclosed fence or table stays plain until it closes (the renderer splits into blocks and only re-renders changed ones).
- Scroll position: auto-scroll only while the reader is at the bottom (stage 2g item 3 mechanism, reused).
- Test: the "streaming-safe" real-window check streams the markdown scenario in 24-char fragments and samples the DOM mid-stream (`samples: [97,217,190,...]`, grew: true, complete: true).

### Item 3 — Code blocks (commits `f48448a`, `4841f9a`)

- `packages/ui/src/features/chat/code-highlighter.ts`: lazy Shiki (the full bundle is dynamically imported), a sensible language set, plain-text fallback when a language cannot be loaded.
- Copy button and collapse for long blocks (`MarkdownRenderer.tsx`).
- Tests: `markdown-renderer.test.tsx` (copy writes the code, collapse toggles); real-window "code-blocks" check: copy button clicked, clipboard read back `const x = 1;` (PASS, screenshot `kleio-3b-code-blocks.png`).

### Item 4 — Math (commit `e2da499`)

- `$$…$$` (block) and `\(…\)` / `\[…\]` (inline) render via KaTeX, offline. Single `$` is never math (prices, shell variables) — this is deliberate and documented in the renderer.
- No inline Mermaid: it stays a code block.
- Test: real-window "math-rendering" check: 2 `.katex` nodes (one block, one inline), PASS, screenshot `kleio-3b-math-rendering.png`. NOTE: the fake server's sample originally used `$x^2$` for the inline case, which is correctly NOT math; the sample was changed to `\(x^2\)` so the check proves the inline path (commit `c32d1ef`).

### Item 5 — Security of rendered content (commits `e2da499`, `611305f`)

- No raw HTML from the model is interpreted: the renderer builds the DOM through a sanitizing path; script tags, event handlers and `javascript:`/`data:` links never reach the DOM.
- Remote images render as click-to-load placeholders, never as `img` until clicked.
- Links open `http`/`https`/`mailto` only; `file://` and local paths show as inert text.
- Tests: `markdown-renderer.test.tsx` hostile-sample block (script tags, event handlers, `javascript:`, `data:` URLs, escaped code blocks) and the ChatView "hostile markdown never produces script, event handlers or javascript: links" test.
- Real-window "security" check: typed `<script>alert(1)</script> [x](javascript:alert(2)) [y](data:text/html,hi) <img src=x onerror=alert(3)>`; result scripts: 0, onAttrs: 0, badHref: 0 (PASS, screenshot `kleio-3b-security.png`).

### Item 6 — Edit, delete, regenerate (commits `93daa27`, `6db329b`, `4b8ac1e`)

- Core: `packages/core/src/store/message-operations.ts` — `edit-message` replaces the addressed row and deletes every row after it; `delete-message` deletes the addressed row and everything after it, removing WHOLE tool-call groups so no call or result is orphaned; `regenerate-from` is delete-then-rerun. Addressing is by message POSITION (decision 039), not by a DB id the UI never sees.
- UI: per-message action bar (`ChatView.tsx` `MessageActions`): Edit (user messages, inline form), Delete (inline confirm), Regenerate (last assistant only, with the rewind warning "This does NOT undo anything a later turn did on the computer"), Branch.
- Store: `chat-store.ts` `editMessage`/`deleteMessage`/`regenerateFrom`/`branchFrom(position)`; a refused operation surfaces via `state.error` and does NOT reload.
- Tests: `apps/desktop/src/core-host/message-operations.test.ts` (6 tests against REAL sqlite), `chat-store.test.ts` "message operations" block (5 tests), `chat-view.test.tsx` "message actions" block (5 tests); real-window "edit-delete-regenerate" check (PASS, screenshots `kleio-3b-edit-*.png`).
- **Swipes (`‹ n/m ›`) are OUT OF SCOPE** — decision 039 "What this does NOT do" records that swipes/candidates need their own storage shape and are tracked separately. This is a deliberate, recorded scope decision, not an omission.

### Item 7 — Branch (commits `93daa27`, `6db329b`, `116247b`)

- Core: `branch-from` copies every row with `seq <=` the addressed row into a new top-level chat with a "branched from" note; no approvals or terminals carry over.
- UI: Branch button on every message.
- Tests: message-operations.test.ts, chat-store.test.ts, chat-view.test.tsx; real-window "branch" check: a second chat row `branch-2` appears after the branch (PASS, screenshots `kleio-3b-branch-*.png`).

### Item 8 — Export (commits `e8ac041`, `c3ac321`)

- Core: `packages/core/src/store/chat-export.ts` — `formatChatMarkdown` (roles, tool calls/results collapsed to a short form), `formatChatJson` (full stored structure, no secrets), `formatChatExport`.
- Main process: `IPC.exportChat` channel; `exportChat()` in `apps/desktop/src/main/index.ts` gets state, formats, shows `dialog.showSaveDialog`, writes the file (decision 040). Preload `exportChat(chatId, format)`; renderer bridge `createExportBridge`; header buttons `export-md` / `export-json`.
- Tests: `chat-export.test.ts` (9 tests); real-window "export" check: both buttons exist and are wired (PASS, screenshot `kleio-3b-export-buttons.png`).
- **Honest limitation:** the native save dialog and the file write are NOT OBSERVED by the driver — a native OS dialog cannot be driven over CDP. The write path is proven by the unit tests and the main-process handler, not by the window run. The check records this as PASS-with-note, and the note says exactly that.

### Item 9 — Slash commands (commits `821d355`, `112fc48`, `522ec36`)

- Core: `packages/core/src/agent/slash-commands.ts` — typed registry, `parseSlashCommand`, `dispatchSlashCommand`; wired into `send-message` so a known command is handled by the core and the model is NEVER called (`/help`, `/title`, `/model`, `/context` implemented; `/recap`, `/compact`, `/agents`, `/add`, `/remove`, `/tasks`, `/timers` answer "not available yet" with their stage). An unknown `/…` returns a marker the UI confirms before sending.
- UI: `packages/ui/src/features/chat/slash-commands.ts` (display mirror), ChatView autocomplete (`/` shows matching commands, arrow/Enter/Tab/Escape) and the one-line confirmation for unknown commands (decision 041).
- Tests: `agent-service.test.ts` "slash commands handled by the core" block (6 tests, including "the fake model's request log is empty for /help" and "a turn-finished event follows the completion"); `chat-view.test.tsx` "slash commands" block (6 tests); `chat-store.test.ts` "slash-command reply" block (3 tests).
- Real-window "slash-commands" check: menu shows 11 commands, /help answered (server log carries NO chat request for it — `serverLogHadChatRequest: false`), unknown `/frobnicate` asks for confirmation (PASS, screenshots `kleio-3b-slash-*.png`).

### Item 10 — Real-window verification (commits `c32d1ef`, `49bf75a`, `0f9d679`)

- `apps/desktop/scripts/verify-3b-window.mjs`: CDP-over-WebSocket driver, raw input events only, per-scenario temp HOME/XDG dirs, the fake tools server with a new `markdown` scenario. 9 checks, all PASS in the final run:
  - markdown-rendering, streaming-safe, code-blocks, math-rendering, security (scenario `markdown`)
  - edit-delete-regenerate, branch, export, slash-commands (scenario `plain`)
- `scripts/e2e-fake-tools-server.ts`: the `markdown` scenario streams a reply carrying a heading, list, table, ts fence, inline math, block math and a link in 24-char fragments (50 server tests pass).
- The run found and fixed TWO REAL BUGS (commit `49bf75a`):
  1. `chat-store.finishMessage` dropped a `message-completed` whose id was never streamed — the slash-command reply path emits exactly that, so `/help` never showed. Fixed: append unknown-id completions (user/assistant roles only).
  2. The core's slash reply emitted `message-completed` + `status: idle` but NO `turn-finished`, so the UI's `running` flag (set by `send()` before the command) never cleared and the app stayed stuck in "running". Fixed: emit `turn-finished` after the slash reply.
     Both fixes have tests (commit `0739fec`).

### Item 11 — This report and PROGRESS.md

- This file, rewritten honestly. `docs/PROGRESS.md` updated in place.

## What was run, what passed, what could not be verified

- `pnpm typecheck`: clean.
- `pnpm run lint`: exits 0 (47 pre-existing warnings, 92 infos — none introduced by 3b).
- `pnpm run test`: 67 files, 1670+ tests, all passing (the 3b-specific files: chat-view 96+, markdown-renderer, chat-store 131, chat-export 9, message-operations 6, agent-service 95, fake-tools-server 50).
- Real-window run: 9/9 PASS (the export dialog itself NOT OBSERVED, as documented above).
- NOT verified: the native save dialog interaction (CDP cannot drive it); swipes (out of scope per decision 039); a real Studio server (the fake model was used throughout, as the stage requires).

## Decisions recorded

- `docs/decisions/039-message-identity-for-edit-branch.md` — position addressing for the message operations; swipes explicitly out of scope.
- `docs/decisions/040-export-through-main-process.md` — export goes through the main process (save dialog + file write), not the renderer.
- `docs/decisions/041-slash-command-confirmation.md` — the one-line confirmation for unknown `/…` before it is sent as text.
