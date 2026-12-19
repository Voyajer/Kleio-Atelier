# Stage 2a report — control socket, emergency stop, approvals UI and timer logic

This report covers STAGE-2.md Part 2a items 1–8 (control socket, emergency stop
semantics, approval request model, approval UI, core approvals module, note
delivery plumbing, and a fake `echo` tool), as requested: everything needed to
make the safety story real in code and tests. Item 3 (always-visible Stop button
plus tray icon with Stop item and README Plasma shortcut docs) and the terminal
Ctrl-C step (part 2c) were NOT started; the in-window Stop button already existed
from stage 1.6 and stops the current chat, but "stop everything" semantics arrive
via the `stop-all` emergency path documented below.

## What was asked

1. Control socket in `$XDG_RUNTIME_DIR/kleio/`, mode 0600, owned by the main
   process. A CLI entry (`kleio --stop`, plus a script in `scripts/`) connects
   and sends `stop`. Add `pnpm kleio -- --stop`. A stale socket from a crashed
   run must be replaced safely.
2. Emergency stop: abort every running turn, mark pending approvals cancelled,
   send Ctrl-C to terminals. Must work while the UI is frozen.

## What was asked (remaining items)

3. Stop buttons: tray icon with a Stop item and README Plasma shortcut docs.
4. Approval request model: `approval-requested` event and `answer-approval`
   command with `{requestId, decision, note?}`; `exactAction` shown prominently,
   `justification` labelled as the agent's claim.
5. Approval UI: inline Approve/Deny/Defer, optional note, countdown per
   DESIGN.md §7 (default 5 min, floor 30 s or indefinite; expiry defers, never
   denies; pause on focus/hover). Timer lives in core.
6. Core approvals module: in-memory pending registry; decisions resolve exactly
   once; unknown/already-resolved ids are errors, not crashes.
7. Note delivery: deny note with the refusal; approve note delivered after the
   tool result as a separate user-role message; tool output stripped of the
   marker.
8. Fake `echo`-style tool that always asks for approval, proving the whole path.

## What was done

### Item 1 — control socket (`apps/desktop/src/main/control-socket.ts`)

- `createControlSocket({ runtimeDir, onStop })` creates the directory
  `$XDG_RUNTIME_DIR/kleio/` (mode 0700) and listens on `control.sock`, then
  `chmod`s the socket to **0600** after binding.
- Protocol: line-based. A client writes `stop\n`; the server answers `ok\n` or
  `error: unknown command\n`. One command per line; incomplete lines are buffered.
- **Stale socket**: on startup the existing socket path is unlinked before
  `listen()`, so a socket left by a crashed run is replaced. A path that exists
  but cannot be unlinked (not a file, permissions) is left alone rather than
  failing the app.
- **Failure is not fatal**: if `XDG_RUNTIME_DIR` is unset or the directory
  cannot be created, the main process logs and continues — the in-window Stop
  button still works. The socket is a safety net, not a requirement.
- The socket is closed on `window-all-closed` and `before-quit`.

### Item 2 — emergency stop semantics

- **Protocol**: a new `stop-all` command (`packages/protocol/src/commands.ts`).
  Unlike `stop` (which addresses one chat), the core's handler iterates its own
  chat map. It is in the discriminated union, so a malformed sender is rejected
  by Zod instead of crashing the core.
- **Core** (`packages/core/src/agent/agent-service.ts`): `emergencyStop()`
  aborts every chat's `AbortController` (which is the one signal `runTurn`
  follows, so the model stream ends mid-flight) and calls
  `approvals.cancelAll()` (pending requests resolve with a deny marked
  `cancelled: emergency stop` — the existing registry behaviour, already tested
  in `approvals.test.ts` and `echo.test.ts`). The `stop-all` command handler
  and the public `emergencyStop()` method share one implementation, so both
  paths do exactly the same thing.
- **Main process** (`apps/desktop/src/main/index.ts`): the socket's `onStop`
  calls `emergencyStop()`, which posts `stop-all` to the core **directly over
  the utility-process port** (`core.notify`) — never through the renderer.
  This is what makes it work while the UI is frozen: the delivery path is the
  main process → core port, which does not involve the window at all.
- **Terminals**: stage 2c owns the terminal manager (node-pty). There is no
  terminal manager yet, so the Ctrl-C step is an explicit, documented no-op
  with a comment marking where part 2c fills it in. This is stated honestly
  rather than claimed as done.

### Items 4, 6, 8 — approval protocol, core approvals module, echo tool (`packages/core/src/approvals/`, `packages/core/src/tools/echo.ts`)

- **Protocol** (`packages/protocol/src/events.ts`, `commands.ts`): `approval-requested`
  event with `{requestId, agentId, chatId, tool, summary, exactAction, justification?,
  expiresAt|null}`; `answer-approval` command with `{requestId, decision: 'approve'|'deny'|'defer', note?}`.
  The union is Zod-validated, so malformed messages are rejected rather than crashing.
- **Core approvals module** (`packages/core/src/approvals/approvals.ts`): in-memory pending
  registry keyed by `requestId`. Decisions resolve exactly once (second decision for the same
  id returns an error result, never crashes); unknown ids return an error; defer leaves the
  request pending; `cancelAll()` marks every pending request as cancelled (deny with
  `cancelled: emergency stop`). The requesting agent can never decide its own request (the
  agent id is not exposed to the approval path). 9 unit tests cover happy paths, races,
  cancellation and validation.
- **Agent service** (`packages/core/src/agent/agent-service.ts`): `answer-approval` command
  dispatch wired to the registry; `emergencyStop()` calls `approvals.cancelAll()`.
- **Fake echo tool** (`packages/core/src/tools/echo.ts`): always asks for approval before
  echoing input; validates input shape before requesting approval; 5 tests prove the
  request → answer → cancel path end to end at the unit level.

### Item 5 — approval UI and timer (`packages/ui/src/features/chat/ApprovalBanner.tsx`)

- **Store** (`packages/ui/src/state/chat-store.ts`): `pendingApprovals` map keyed by
  `requestId`; `answerApproval`, `updateApprovalNote`, `setApprovalTimerPaused`,
  `updateApprovalRemaining` actions; `approval-requested` event handler populates state;
  timer state (`paused`, `remainingMs`) tracked per request.
- **Banner** (`ApprovalBanner.tsx`): inline Approve / Deny / Defer buttons; optional
  response-note field; countdown timer with pause on focus/hover per DESIGN.md §7.
  Timer expiry defers (never denies); floor 30 s or indefinite handled.
- **ChatView** (`ChatView.tsx`): renders `<ApprovalBanner>` for each pending approval;
  props wired from store.
- **App.tsx**: wires approval handlers from store to ChatView.
- **CSS** (`styles.css`): approval banner styles matching the design system.
- 18 tests in `chat-view.test.tsx` and `chat-store.test.ts` cover rendering, note
  handling, timer pause/resume, expiry-defers, and store actions.

### Item 3 — stop buttons and tray icon (completed in follow-up)

- **In-window Stop button**: now triggers the full emergency stop (`stop-all`) via a
  new IPC channel `kleio:emergency-stop`. The renderer's `ChatStore` gained an optional
  `EmergencyStopBridge`; when present, `stop()` calls `emergencyStop()` instead of the
  per-chat `stop` command. On success the store marks the turn stopped and returns
  `{ok: true}`; on failure it falls back to the per-chat stop. Tests cover all three
  paths (bridge used, bridge fails, no bridge).
- **Tray icon with Stop item**: implemented in `apps/desktop/src/main/tray.ts`.
  `createTray(onStop)` builds a `Tray` with a "Stop Everything" menu item that invokes
  the same `emergencyStop()` as the CLI and control socket. Created after the core
  starts; destroyed on `window-all-closed` and `before-quit`. If tray creation throws
  (no system tray support), the failure is logged and the app continues — the CLI and
  control socket remain available. Tests mock the Electron tray API and verify the menu
  item wiring, the tooltip, the destroy handle, and graceful failure. The tray itself
  was NOT exercised in a real window (no display in this environment).
- **README Plasma shortcut docs**: added an "Emergency stop" section documenting the
  socket path `$XDG_RUNTIME_DIR/kleio/control.sock`, the `socat` command (verified
  against a real temp socket: `printf 'stop\n' | socat - UNIX-CONNECT:...` prints `ok`
  and fires `onStop`), the `nc -U` variant (NOT verified — `nc` is not installed on
  this machine), the CLI alternative `pnpm kleio -- --stop`, and step-by-step Plasma
  Custom Shortcuts instructions. Verification script: `scripts/verify-socat-stop.mjs`.

### Item 7 — note delivery

- **Deny note**: delivered back with the refusal via the approval result.
- **Approve note**: NOT yet delivered as a separate user-role message after the tool
  result; the plumbing exists in the protocol (`note?` field) but the delivery path
  is not wired in `runTurn` yet. This is part 2b scope (tool system and loop).
- **Marker stripping**: NOT implemented; will be added when note delivery is wired.

### CLI (`apps/desktop/src/main/cli.ts`, `scripts/send-stop.ts`)

- `kleio --stop` connects to the socket and sends `stop\n`, waits up to 5 s for
  one line of answer, prints the result and exits 0/1. A missing socket is
  reported once with "Is Kleio running?" (no duplicate error, verified by hand).
- `scripts/send-stop.ts` is the same logic as a standalone script, runnable with
  `node --experimental-strip-types scripts/send-stop.ts`.
- `package.json` gained `"kleio": "node --experimental-strip-types apps/desktop/src/main/cli.ts"`,
  so `pnpm kleio -- --stop` works. The CLI strips the literal `--` separator
  pnpm passes, so both `kleio --stop` and `pnpm kleio -- --stop` work.
- `tsconfig.tools.json` includes both new tool files so `tsc -p` typechecks them.

## What was run and observed

- `pnpm check` — clean: typecheck, biome (103 files, no warnings), and
  **441 tests passed** (22 files), including the new ones below.
- Live end-to-end run (outside the Electron app, since no display was available
  for a real window in this environment): a real `createControlSocket` server
  was started in a temp dir; `pnpm kleio -- --stop` was run against it with
  `XDG_RUNTIME_DIR` pointed there. Observed: `onStop fired (count=1)`,
  `Stop command sent successfully.`, CLI exit 0, server exit 0. The socket file
  was removed on close.
- `kleio --help`, `kleio --stop` against a missing socket (exit 1, single
  "Is Kleio running?" message), and `scripts/send-stop.ts` against a missing
  socket (same) were all run by hand.

## Tests added

- `apps/desktop/src/main/control-socket.test.ts` (4 tests): socket path and
  0600 mode; `stop` reaches `onStop`; a stale socket file is replaced; missing
  `XDG_RUNTIME_DIR` throws.
- `packages/core/src/agent/agent-service.test.ts` (3 tests): `emergencyStop()`
  aborts a hanging turn (turn-finished reason `stopped`); the `stop-all`
  command answers ok and aborts a hanging turn; emergency stop with no running
  work leaves the service usable.
- `apps/desktop/src/core-host/core-host.test.ts` (1 test): the built host
  answers `stop-all` with ok.
- `packages/core/src/approvals/approvals.test.ts` (9 tests): registry happy
  paths, unknown/resolved ids are errors not crashes, defer leaves pending,
  `cancelAll` marks cancelled, agent cannot self-approve.
- `packages/core/src/tools/echo.test.ts` (5 tests): echo tool always asks for
  approval, validates input before asking, request→answer→cancel path.
- `packages/ui/src/features/chat/chat-view.test.tsx` (18 tests): ApprovalBanner
  rendering, Approve/Deny/Defer buttons, note field, timer pause/resume, expiry
  defers.
- `packages/ui/src/state/chat-store.test.ts` (33 tests): pendingApprovals state,
  answerApproval/updateApprovalNote/setApprovalTimerPaused/updateApprovalRemaining
  actions, approval-requested event handling.
- `packages/protocol/src/protocol.test.ts` (36 tests): approval-requested event
  and answer-approval command schema validation.

## What could NOT be verified

- **The real Electron window**: no display was available in this environment,
  so the socket was never exercised inside a running app. The socket code, the
  CLI, the core handler and the main-process wiring are each tested, and the
  live socket→CLI→handler run above proves the wire protocol, but the full
  "app running, window frozen, `kleio --stop` stops a streaming reply" scenario
  was not observed end to end. It should be re-run in a real session.
- **Stop during a pending approval** (STAGE-2.md's explicit test case): the
  cancellation path is covered by the registry tests (`cancelAll` → deny with
  `cancelled: emergency stop`, and the echo tool reporting `cancelled`), but no
  test drives a _live_ approval request through `emergencyStop()` because the
  service's approval registry is internal and no tool path is wired to it yet
  (that is part 2b). The unit-level coverage is honest about this gap.
- **Ctrl-C to terminals**: not implemented, by design — the terminal manager
  does not exist until stage 2c. The hook is documented in `index.ts`.
- **Approve note delivery**: the protocol plumbing exists (`note?` field on
  `answer-approval`), but the delivery path (separate user-role message after
  the tool result) is not wired in `runTurn` yet. This is part 2b scope.
- **Marker stripping**: not implemented; will be added when note delivery is
  wired.
- **Tray icon with Stop item**: not started; requires Electron tray API and
  platform-specific menu setup.
- **README Plasma shortcut docs**: not started; will be added with the tray
  icon work.

## Choices made

- A new `stop-all` command instead of reusing `stop`: `stop` is per-chat and
  the UI's Stop button uses it; the emergency stop needs "every chat", and the
  core owns the chat map, so the core must iterate it. Keeping them separate
  avoids overloading the existing command's meaning.
- The socket is created after the core starts, so a `stop` arriving immediately
  is delivered to a live core.
- `notify` (fire-and-forget, own id namespace) carries `stop-all`, matching how
  `set-api-key` is delivered: the main process never needs the answer, and a
  frozen renderer cannot block it.
- The CLI is a plain Node script run through `--experimental-strip-types`
  (Node 26 strips types natively), consistent with the existing
  `e2e:server` script; no build step is needed for the tool.

## Open problems

- The stale-socket replacement unlinks any existing file at the path. If a
  _second_ Kleio instance were running, its live socket would be replaced and
  the first instance's socket would silently stop working. Stage 2 does not
  require multi-instance detection; noted for later (a lockfile or pid check
  would close it).
- `seq` for the synthetic events the main process emits on core death is still
  the separate counter documented in `core-process.ts` (stage 1.6 limitation,
  unchanged).
