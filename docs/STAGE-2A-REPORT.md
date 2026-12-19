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

> **Superseded in part.** The first two bullets below were written before a
> display was available. Both have since been closed by the work documented in
> "Verification after a real window" below: the tray now appears in a real KDE
> session (observed over D-Bus, with a negative control), and a live pending
> approval is now driven through `emergencyStop()` by a test. They are kept
> because they record what was true when this section was written.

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

## Verification after a real window (four fixes)

The report above was written without a display. A real desktop session was
available afterwards, and driving the built app found four things that the unit
tests could not see. Each was fixed, committed separately, and re-verified.

### Defect 1 — a zombie approval banner survived an emergency stop (`a2e3205`)

`approvals.cancelAll()` resolved every pending promise but emitted nothing, so
`packages/ui/src/state/chat-store.ts` had no event to act on and kept drawing
the banner for a request that no longer existed. The renderer was **not** told
to clear the list: the fix is a real event, following the existing
`approval-expired` pattern.

- `packages/protocol/src/events.ts`: `approvalCancelledEventSchema`
  (`type: 'approval-cancelled'`, carrying the request's own fields) and the
  `ApprovalCancelledEvent` type.
- `packages/core/src/approvals/approvals.ts`: an `emitCancelled(request)`
  helper; `cancelAll()` emits one event per pending request **before**
  resolving its promise, so the UI cannot observe a resolved-but-uncancelled
  state.
- `packages/ui/src/state/chat-store.ts`: `case 'approval-cancelled'` in
  `applyEvent`, filtered by `requestId` so one cancelled request cannot drop
  another's banner.

Proven by: `approvals.test.ts` (one event per pending request, none when
nothing is pending, none for an already-answered request), `chat-store.test.ts`
(the banner is dropped and a _later_ request is left alone; two concurrent
requests, one cancelled), `protocol.test.ts` (the event parses and requires its
request fields), and `agent-service.test.ts` — which drives a **live** pending
approval through `emergencyStop()`, closing the gap the section above called
out. `run-turn.test.ts`'s event-fingerprint switch handles the new event so a
characterisation test cannot silently ignore it.

### Defect 2 — a deferred approval became invisible (`b767d56`)

`answerApproval()` removed the banner on any `result.ok`, but core keeps a
deferred request pending (DESIGN.md §7): the user deferred it, and it then
vanished from the screen with no way back.

- `packages/protocol/src/events.ts`: optional `deferred` flag on
  `approval-requested`, so a re-announcement is distinguishable from a first one.
- `packages/core/src/approvals/approvals.ts`: `PendingApproval.deferred`; the
  `defer` branch of `answer()` sets it and calls `announce(entry)`, which
  re-emits `approval-requested`.
- `packages/ui/src/state/chat-store.ts`: `PendingApprovalUi.deferred`, and
  `answerApproval()` restructured so **only** `approve` and `deny` remove the
  banner. A deferred request stays on screen and can be answered again.
- `packages/ui/src/features/chat/ApprovalBanner.tsx`: a `.approval-deferred`
  state, `data-deferred`, and a `<p className="approval-deferred-note"
  data-testid="approval-deferred-note">` so the state is observable, not just
  coloured.
- `apps/desktop/src/renderer/styles.css`: `--deferred: #e0af68` and the rules
  that use it.

The presentation choice was genuinely open, so it is recorded rather than
decided silently: `docs/decisions/009-deferred-approval-stays-visible.md`.

Proven by: `approvals.test.ts` (the request is still pending after a defer, and
a second `approval-requested` is emitted), `chat-store.test.ts` (the banner
survives a defer and the command is still sent; it is dropped on approve and on
deny, as before; a refused answer keeps it), `chat-view.test.tsx` (the banner
is visible and re-answerable after a defer, and no deferral note appears while
the request is still being considered).

### Defect 3 — the tray never appeared (`4382aa8`)

`apps/desktop/src/main/tray.ts` called `new Tray('')`. Electron logged
`Failed to load image from path ''` and created **no tray**, so the one control
that is supposed to work while the UI is frozen silently did not exist. The
unit test could not catch it because its mock accepted any constructor
argument.

- Committed assets: `apps/desktop/assets/tray.svg` (a 22×22 stop-sign octagon;
  the file's comment block records how to regenerate the PNG) and
  `apps/desktop/assets/tray.png`. The old `apps/desktop/build/` directory was
  removed because the root `.gitignore` line `build/` was ignoring it, so the
  icon would never have shipped.
- `apps/desktop/electron.vite.config.ts`: a `copyShippedAssets()` Vite plugin
  that copies `apps/desktop/assets/*` into `out/main/assets/` in its
  `writeBundle()` hook. `publicDir` is only honoured by the renderer build and
  `MainBuildOptions` has no `copy`, so an explicit plugin was the only route
  that works for the main bundle.
- `apps/desktop/src/main/tray.ts`: `TRAY_ICON_PATH = join('assets', 'tray.png')`
  resolved against `__dirname` — the bundle's own directory — so the answer does
  not depend on the working directory. A missing icon is **logged and refuses
  to build a tray**; `new Tray('')` is gone.
- `apps/desktop/src/main/tray.test.ts`: the `Tray` mock now records the image it
  was given and **throws** on a non-string or empty one, mirroring what Electron
  actually does.

Proven three ways:

1. **The strengthened test catches the old defect.** Restoring
   `git show 4382aa8^:apps/desktop/src/main/tray.ts` makes **7 of the 8** tray
   tests fail; with the committed file all 8 pass.
2. **The build ships the icon.** After `pnpm run build`,
   `find apps/desktop/out/main -type f` lists `assets/tray.png`,
   `assets/tray.svg`, `index.cjs`.
3. **The real desktop shows the tray.** The built app was launched with
   `env -u ELECTRON_RUN_AS_NODE … electron apps/desktop/out/main/index.cjs`
   under `DISPLAY=:1`, and the KDE `StatusNotifierWatcher` was polled over D-Bus.
   One second after launch a new item appeared — `Id = Electron_status_icon_1`,
   `Status = Active`, `Category = ApplicationStatus`, `Menu =
   /com/canonical/dbusmenu`, and `IconPixmap` carrying **one 22×22 pixmap of
   1936 bytes** — and it disappeared when the app quit. The app log contains no
   `Failed to load image` and no `tray icon not found` line.
   **Negative control:** a scratch Electron main doing exactly what the old code
   did (`new Tray('')`) logs `Error: Failed to load image from path ''` and
   registers **no** item within 20 s. So the probe discriminates; the tray is
   not some other application's.

What is still **not** proven for the tray: the menu's contents were never read
back. Electron exports its menu at `/com/canonical/dbusmenu` but `GetLayout`
answers `org.freedesktop.DBus.Error.Failed`, so "Stop Everything" was observed
to exist as a menu object, not as a labelled item. `Activate(0, 0)` on the item
returned without error, but that is a click on the icon, not on the menu entry.
The click handler itself is covered by `tray.test.ts`
(`invokes the stop callback when the menu item is clicked`), and the emergency
path it calls is covered end to end elsewhere.

### Gap 4 — the approval timeout was not configurable (`17b5f5e`)

`DEFAULT_TIMEOUT_MS` (5 min) and `DEFAULT_MIN_TIMEOUT_MS` (30 s) were options to
`createApprovals()`, but `createAgentService` never passed them, so every
request got the compile-time constant and the user had no way to change it.

- `packages/protocol/src/connection.ts`: `APPROVAL_TIMEOUT_MIN_SECONDS = 30`,
  `APPROVAL_TIMEOUT_MAX_SECONDS = 86_400`, `APPROVAL_TIMEOUT_DEFAULT_SECONDS =
  300`, and an optional `approvalTimeoutSeconds` on both
  `connectionConfigSchema` and `persistedConfigSchema`, bounded 30 s … 24 h.
  Absent means "no preference", which is how the five-minute default survives.
- `packages/core/src/approvals/approvals.ts`: `ApprovalsOptions.deadlineMs` is
  now a **thunk**, read at registration. A saved setting therefore takes effect
  on the next request and never retro-applies to one already pending.
- `packages/core/src/agent/agent-service.ts`: reads `config.approvalTimeoutSeconds`
  into that thunk; exposes `pendingApprovals()` so a shell can see what is
  waiting.
- Both settings stores carry the field in both directions
  (`packages/core/src/settings/settings-store.ts`,
  `apps/desktop/src/main/settings-store.ts`), as does
  `apps/desktop/src/main/index.ts`'s startup command and
  `packages/ui/src/connection/fake-connection.ts`.
- `packages/ui/src/features/settings/SettingsForm.tsx`: an
  "Approval deadline (seconds)" field with its bounds in the hint. A blank,
  fractional or out-of-bounds value is **dropped**, never clamped silently.

The five-minute default and the 30-second floor are unchanged, and **no code
path now exists that approves on the user's behalf**: a deadline that passes
still DEFERS the request (decision 009), never denies it and never answers it.

Proven by: `protocol.test.ts` (the field is carried when set and absent when
not; out-of-bounds values are refused), the core and desktop settings-store
tests (round trip; a sub-floor value in a file is reported, not defaulted),
`agent-service.test.ts` (six tests: the five-minute default when the setting is
absent; a saved value used for the next request; the setting changes the NEXT
request and never one already pending; a sub-floor value refused at the command
schema; a sub-floor value in a file reported; the registry raises a sub-floor
deadline), and `settings.test.tsx` (the field edits, shows its bounds, and shows
a saved value).

**Verified in the real window.** The built app was driven over CDP: the field
renders with the placeholder `default: 300`; typing `120` and clicking Save
writes `"approvalTimeoutSeconds": 120` into `~/.config/kleio/settings.json`;
after a full quit and relaunch the field reads `120` again. Screenshot:
`/tmp/kleio-shots/kleio-1-6-9-approval-deadline-roundtrip.png`. What is **not**
proven there is the deadline taking effect on a live request — that needs a tool
path wired to the registry, which is part 2b.

### Still only unit-tested, stated plainly

- **A live approval through the whole stack in a real window.** The
  `approval-cancelled` path is proven by a test that drives a live pending
  approval through `emergencyStop()` inside the core, and the banner handling is
  proven in jsdom. It has **not** been seen in a real window, because no tool
  path is wired to the registry yet — that is part 2b. The dev-tools scenario
  (`KLEIO_DEV_TOOLS=1`, decision 008) can raise a real request, but driving it
  through the built app and watching the banner disappear was not done here.
- **The tray menu's contents.** `GetLayout` on Electron's exported
  `/com/canonical/dbusmenu` fails, so "Stop Everything" was observed to exist as
  a menu object, not as a labelled item, and no click on it was observed. The
  click handler is covered by `tray.test.ts`.
- **The approval deadline taking effect on a live request.** The real-window run
  proves the setting is typed, saved, persisted and read back. That the core then
  uses it for a real request is proven only at unit level
  (`agent-service.test.ts`), for the same part 2b reason.
- **A deferred approval in a real window.** Decision 009's presentation is proven
  in jsdom and in the registry, not on a desktop.
- **The Plasma panel's rendering.** The tray item was verified through the
  StatusNotifierWatcher D-Bus interface, which is what the panel reads. Whether
  the icon is _painted_ correctly at the panel's size was not checked by eye.

### Checks after the four fixes

`pnpm run check` at `17b5f5e`: typecheck clean, `biome check` clean over 111
files, **518 tests in 24 files, 0 failures**. No test skipped, no lint rule
disabled, no `any`. Nothing was pushed.

## Open problems

- The stale-socket replacement unlinks any existing file at the path. If a
  _second_ Kleio instance were running, its live socket would be replaced and
  the first instance's socket would silently stop working. Stage 2 does not
  require multi-instance detection; noted for later (a lockfile or pid check
  would close it).
- `seq` for the synthetic events the main process emits on core death is still
  the separate counter documented in `core-process.ts` (stage 1.6 limitation,
  unchanged).
