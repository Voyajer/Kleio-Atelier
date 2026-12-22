# Decision 016: the terminal tab surface — lifecycle events, list/read/resize commands, xterm under the unchanged CSP (stage 2c item 4)

## Context

STAGE-2.md Part 2c item 4 requires a Terminal tab in the UI: the LIVE shell,
typed into by the user, with agent-opened terminals appearing as extra tabs.
Decisions 013/014/015 fixed the terminal's BACK end (the ring-buffer output
event, the never-logged input command, the sudo lock, the emergency-stop
interrupt). Item 4 is the front end, and it has to answer four questions:

1. **How does the UI learn which terminals exist?** The tab strip must show
   every live terminal of the chat, including ones the agent's tool opened
   after the window was already up. A "list on demand" answer races the
   events; an events-only answer loses terminals for a window that opens late.
2. **What protocol shapes are missing?** The manager holds the terminals; the
   UI needs to discover them, catch up a late tab, and resize the pty. None of
   those had a command.
3. **Which xterm package, and does it survive the renderer CSP?** The
   renderer's policy is `default-src 'self'; script-src 'self'; style-src
   'self' 'unsafe-inline'; img-src 'self' data:` — no CDN link, no eval, no
   worker. The old `xterm` package is deprecated and unmaintained.
4. **How much tab surface?** The full dockview workspace is a later stage;
   item 4 needs something honest and minimal now.

## Decision

**Terminal tabs are discovered through lifecycle events and reconciled through
a list command; a late tab catches up through the ring-buffer read command;
the pane is xterm.js (@xterm/xterm 6.0.0) with its CSS bundled, under the
UNCHANGED CSP; the first tab surface is a minimal strip, not dockview.**

- **Lifecycle events** ([`events.ts`](../../packages/protocol/src/events.ts)):
  `terminal-created` (`{ type, terminalId, cwd, cursor }`) and
  `terminal-closed` (`{ type, terminalId }`), both through the chat's ONE
  event sink (decision 013's construction — same seq counter, same validation,
  no special channel). The manager emits `created` after the spawn succeeds
  and `closed` after the teardown completes, so a tab can never outlive the
  terminal it shows (the zombie rule, same construction as
  `approval-cancelled`). A refused create announces NOTHING.
- **Commands** ([`commands.ts`](../../packages/protocol/src/commands.ts)):
  `terminal-list` (no payload beyond the base envelope), `terminal-read`
  (`{ terminalId, cursor }` — the late-tab catch-up, decision 013's cursor
  path) and `terminal-resize` (`{ terminalId, cols, rows }` — the pty follows
  the pane; the UI never touches a pty itself). Results:
  [`rpc.ts`](../../packages/protocol/src/rpc.ts) gains `terminalInfoSchema`
  (the manager's `TerminalInfo` field for field: id, chatId, cwd, running,
  lastExitCode, cursor, sudoPromptPending, inputLocked),
  `terminalListResultSchema` (`{ ok, terminals }` — an EMPTY list is the
  honest answer for a chat with no terminals, the "empty is not an error"
  rule) and `terminalReadResultSchema` (`{ ok, data, cursor, truncated }` —
  the raw bytes since the cursor, with decision 013's honest-gap flag). The
  new results sit BEFORE `okResultSchema` in the union (the bugfix-5
  most-specific-first rule).
- **xterm package**: `@xterm/xterm` 6.0.0 + `@xterm/addon-fit` 0.11.0. The
  old `xterm` package is deprecated and unmaintained; `@xterm/xterm` is its
  maintained successor (same API, scoped under the xterm.js org). The fit
  addon measures the pane so the pty follows the window.
- **CSP — the policy stays UNCHANGED**:
  - xterm core is eval-free (no `new Function` in the shipped code path), so
    `script-src 'self'` (no unsafe-eval) is satisfied;
  - the stylesheet is BUNDLED, never linked or runtime-injected:
    `TerminalPane.tsx` imports `@xterm/xterm/css/xterm.css`, which the
    bundler inlines into the app's stylesheet — the same source
    `style-src 'self' 'unsafe-inline'` already permits. A CDN `<link>` would
    be a second stylesheet source the CSP must then allow; a runtime-injected
    `<link>` would be the same problem in motion. The CSP-sanity test
    (`terminal-layout.test.ts`) pins the meta tag and the absence of any
    external link/script in the shell.
  - the DOM renderer is the CSP-safe default: no webgl/canvas addon, so no
    `worker-src`/`wasm` directive is needed. Nothing in the tab requires a
    new CSP directive, and none was added.
- **Tab surface**: a minimal strip (`TerminalTabs.tsx`) — one tab per live
  terminal, the active one marked, a lock marker while a sudo prompt is
  pending (decision 014), a "closed" marker until the core drops the terminal.
  The pane renders for the ACTIVE terminal only (a later stage can keep every
  terminal warm). The full dockview workspace is a later stage; item 4's
  surface is the honest minimum.
  
  **STAGE 2G ITEM 1 UPDATE**: Terminal tabs are now PERSISTENT. Every terminal
  keeps its xterm instance alive; switching tabs shows/hides the pane instead
  of destroying and recreating it. This fixes the bug where switching tabs
  blanked the pane because only the active terminal's xterm existed. A pane
  created for a terminal that already has output (opened in the background, or
  the window reloaded) replays the stored output from the ring buffer from
  cursor 0 first.
- **Typed input** (decision 013, unchanged): keystrokes go to
  `store.sendTerminalInput` → the `terminal-input` COMMAND → the pty. The
  store keeps NOTHING (no field, no listener, no queue); the sentinel test at
  the UI level (`chat-store.test.ts`) proves the state JSON carries no typed
  bytes. A password typed during a sudo prompt rides this path and the
  capture layer suppresses it (decision 014) — the UI path adds no leak.
- **Catch-up** (decision 013's late-attach path): the pane asks
  `store.readTerminal(terminalId)` on mount; the store sends `terminal-read`
  from the tab's rendered cursor and pushes the result's bytes into the
  render feed (the same feed a `terminal-output` event uses), so a late tab
  renders its history exactly like live output. A `truncated` result marks
  the honest gap: the tab's cursor jumps and the pane re-renders from
  scratch — never pretending the dropped bytes are there.
- **Reset keeps the terminals** (`chat-store.ts`): a chat reset clears the
  transcript, not the shells — DESIGN.md's addendum says shells stay open.

## Why not the alternatives

1. **List-only discovery (no lifecycle events).** Rejected: a terminal the
   agent opens after the window is up would never appear until the next
   manual list — the strip would silently miss the agent's work. The events
   are the discovery; the list is the reconciliation.
2. **Events-only discovery (no list command).** Rejected: a window that
   opens late has no way to learn what already exists; the ring-buffer
   catch-up would have nothing to catch up FROM. The list is the late-attach
   path for the tab strip itself.
3. **The old `xterm` package.** Rejected: deprecated and unmaintained (the
   npm page says so); `@xterm/xterm` is the same project's maintained
   successor. Choosing the dead package would be a supply-chain liability for
   no benefit.
4. **A CDN stylesheet for xterm.** Rejected: `style-src 'self'` forbids it,
   and a runtime-injected `<link>` would be a second stylesheet source the
   CSP must then allow. Bundling keeps one source, which the CSP already
   permits — and the CSP-sanity test pins it.
5. **The webgl/canvas renderer addon.** Rejected: it would need
   `worker-src`/`wasm` in the CSP (a policy change decision 016 forbids
   without a recorded reason) and buys nothing for a shell display. The DOM
   renderer is the default and the CSP-safe one.
6. **dockview now.** Rejected: the workspace is a later stage (STAGE-2.md
   Part 2c item 9 and beyond). A minimal strip is honest, testable and does
   not pre-empt the workspace's layout decisions.

## What this is NOT

- Not item 9 (the real-window verification): xterm's rendering needs a real
  DOM with layout; jsdom cannot verify it. The component tests STUB the
  Terminal class and assert the wiring (subscriptions, the input command,
  the output feed, the resize command); the real-window check belongs to
  item 9. The honest limits are recorded in
  `terminal-tabs.test.tsx`.
- Not the dockview workspace, the chat list, or the working folder: those are
  later items (6–9). Item 4 is the terminal tab ONLY.
- Not a change to the output protocol (decision 013), the sudo lock
  (decision 014) or the emergency stop (decision 015): the tab surface rides
  their seams unchanged.

## Consequences

- The protocol gains two events, three commands and three result shapes, all
  pinned by tests (`protocol.test.ts`: parse/pin/reject for each, key-pinning
  with stray-key stripping, the okResult-branch guard, and the decision-013
  no-typed-input checks on the new events).
- The manager gains an OPTIONAL `onLifecycle` seam (`manager.ts`), wired in
  `agent-service.ts` to the chat's sink; `create()` and `kill()` announce
  through it, and a refused create announces nothing (no zombie tab).
- The store gains `terminals`/`activeTerminalId` state, the
  `onTerminalOutput` render feed (best-effort, decoupled from the chat
  event flow — decision 013's "never delay chat events"), and the
  list/read/resize/input methods; `reset()` deliberately keeps the terminals.
- `packages/ui` gains `@xterm/xterm` + `@xterm/addon-fit` (commit 19195c5);
  the CSS import has a declaration file (`xterm-css.d.ts`) so the
  side-effect import type-checks under strict TS.
- The stylesheet gains the workspace classes
  (`.app-main-row`, `.terminal-view`, `.terminal-tabs`, `.terminal-tab*`,
  `.terminal-pane`), pinned both directions by
  `apps/desktop/src/renderer/terminal-layout.test.ts` (the stage 1.6 item 5
  divergence lesson), plus the CSP-sanity assertions on `index.html`.
- The fake connection gains terminal-list/read/resize/input handling and the
  `announceTerminalCreated`/`announceTerminalClosed`/`setTerminals` helpers,
  so UI tests can drive the whole surface without a real core.
