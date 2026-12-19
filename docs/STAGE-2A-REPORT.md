# Stage 2a report — safety first: approvals, emergency stop, timer, tray

**Scope**: STAGE-2.md **Part 2a only, items 1–8**. Part 2b was **not started** —
no `defineTool`, no `tools.run` ordering, no multi-step loop, no `maxSteps`, no
`takeGuidance`, no tool-call parsing decision, no tool-call UI. Nothing was
pushed.

This report replaces an earlier draft of this file. That draft repeated
"no display available" in several sections and omitted the timer move to core,
the dev scenario, the tray, the defects found by driving the real app, and the
real-window verification results. Every claim below was re-checked against the
code and the run that produced it. Where the earlier draft was wrong, this one
says so.

---

## 1. What was asked, and what this report covers

STAGE-2.md Part 2a, verbatim in substance:

1. Control socket in `$XDG_RUNTIME_DIR/kleio/`, mode 0600, owned by the main
   process; a `kleio --stop` CLI plus a script in `scripts/`; a stale socket
   from a crashed run replaced safely.
2. Emergency stop: abort every running turn, mark pending approvals cancelled,
   Ctrl-C to terminals later. Must work while the UI is frozen.
3. Stop buttons: always-visible Stop in the window (make it stop everything),
   a tray icon with a Stop item, Plasma shortcut docs in README.
4. Approval request model: `approval-requested` event and `answer-approval`
   command; `exactAction` shown first and prominently, `justification` labelled
   as the agent's claim.
5. Approval UI: inline Approve/Deny/Defer, optional note, countdown per
   DESIGN.md §7 (default 5 min, floor 30 s or indefinite; expiry defers, never
   denies; pause on focus/hover). **The timer lives in core.**
6. Core approvals module: in-memory pending registry, exactly-once resolution,
   unknown/already-resolved ids are errors not crashes.
7. Note delivery plumbing.
8. A fake `echo` tool that always asks for approval.

Items 1–6 and 8 are built. Item 7's plumbing is built but its delivery path is
part 2b — stated plainly in §6 below, not softened.

---

## 2. What was built, mapped to the eight items

### 2.1 Protocol (`packages/protocol/src/`)

- **`approval-requested`** event: `{requestId, agentId, chatId, tool, summary,
  exactAction, justification?, expiresAt|null, timerPaused, deferred?}`.
  Zod-validated (`approvalRequestedEventSchema`).
- **`answer-approval`** command: `{requestId, decision: 'approve'|'deny'|'defer',
  note?}`.
- **`pause-approval-timer`** and **`resume-approval-timer`** commands: the UI
  sends these; the core owns the countdown.
- **`approval-expired`** event: emitted when the core's own deadline passes.
- **`approval-cancelled`** event: emitted per pending request when the core
  cancels them (emergency stop).
- **`stop-all`** command: the emergency-stop command. Unlike `stop`, which
  addresses one chat, `stop-all` means "every chat"; the core iterates its own
  chat map. It is in the discriminated union, so a malformed sender is rejected
  by Zod instead of crashing the core.
- `approvalTimeoutSeconds` on both `connectionConfigSchema` and
  `persistedConfigSchema`, bounded `APPROVAL_TIMEOUT_MIN_SECONDS` (30) …
  `APPROVAL_TIMEOUT_MAX_SECONDS` (86 400), default
  `APPROVAL_TIMEOUT_DEFAULT_SECONDS` (300).

### 2.2 Core approvals module (`packages/core/src/approvals/approvals.ts`)

`createApprovals()` is an in-memory pending registry keyed by `requestId`.
Nothing is persisted — the database is stage 3.

- **Exactly-once resolution.** The first `answer()` for a pending id resolves
  it; every later answer for the same id is an error _result_ (`already-resolved`),
  never a second resolution and never a crash.
- **Unknown ids are errors, not crashes.** `answer()` for an id the registry
  never saw returns `{ok: false, reason: 'unknown'}`. Same shape for
  `pauseTimer()` / `resumeTimer()` against dead ids.
- **The requesting agent can never approve its own request.** `answer()`
  takes a decider id and refuses (`not-allowed`) when it equals the requesting
  agent's id. The check happens where both ids are visible.
- **`defer` does not resolve.** It leaves the request pending, per DESIGN.md §7.
- **`cancelAll()`** resolves every waiting caller as denied (note
  `cancelled: emergency stop`), disarms every expiry timer, and emits one
  `approval-cancelled` event per request _before_ resolving its promise (§4,
  defect 1).
- **Indefinite requests never expire.** `expiresAt: null` arms no timer.

26 unit tests in `approvals.test.ts`.

### 2.3 The timer lives in core (STAGE-2.md item 5, the part that matters most)

DESIGN.md §7 says "The timer lives in core", and the first implementation did
not: the UI counted down and deferred on its own. It now reads:

- **Core owns the deadline.** `expiresAt` is computed and held by the registry;
  core owns the actual timer, the pause state and the resume arithmetic
  (`pauseTimer` pushes the deadline forward by the remaining budget and disarms
  the timer; `resumeTimer` re-arms from the budget captured at pause).
- **Expiry defers, never denies.** When a finite deadline passes, the core
  defers the request itself and emits `approval-expired`. This happens on the
  core's own schedule and does not need a renderer to be alive — a window may be
  hidden, unfocused or closed.
- **The UI is a display.** `ApprovalBanner.tsx` renders a countdown _derived
  from_ the core-provided `expiresAt` and `timerPaused`, and hover/focus only
  **send** `pause-approval-timer` / `resume-approval-timer`. There is no
  UI-side countdown arithmetic that drives behaviour and no UI-initiated defer.
  The core re-emits `approval-requested` on pause/resume so the UI never has to
  drive timer state itself.
- **Timer functions are injected, because `@kleio/core` has no DOM lib.**
  `ApprovalsOptions` requires `scheduleTimer` and `cancelTimer`; the agent
  service supplies the real ones, tests supply fake timers. Same reason
  `dev-approval-scenario.ts` declares `process` structurally instead of adding
  `@types/node`.
- Covered by fake-timer tests in `approvals.test.ts` (pause moves the deadline,
  a paused request does not expire, resume re-arms from the captured budget, a
  stale timer cannot defer a request whose deadline moved).

### 2.4 Emergency stop and the control socket (items 1–2)

- **Socket** (`apps/desktop/src/main/control-socket.ts`): `createControlSocket`
  creates `$XDG_RUNTIME_DIR/kleio/` (mode 0700), listens on `control.sock`, and
  `chmod`s it to **0600** after binding. Line protocol: a client writes
  `stop\n`; the server answers `ok\n` or `error: unknown command\n`. A stale
  socket is unlinked before `listen()`, so a crashed run's socket is replaced; a
  path that exists but cannot be unlinked is left alone rather than failing the
  app. If `XDG_RUNTIME_DIR` is unset the socket is not created and the main
  process logs and continues — the in-window Stop and tray still work. The
  socket is a safety net, not a requirement.
- **Core** (`packages/core/src/agent/agent-service.ts`): `emergencyStop()`
  aborts every chat's `AbortController` — the one signal `runTurn` follows, so
  the model stream ends mid-flight — and calls `approvals.cancelAll()`. The
  `stop-all` command handler and the public method share one implementation, so
  both paths do exactly the same thing.
- **Main process** (`apps/desktop/src/main/index.ts`): the socket's `onStop`
  calls `emergencyStop()`, which posts `stop-all` to the core **directly over
  the utility-process port** (`core.notify`) — never through the renderer. That
  is what makes it work while the UI is frozen: the delivery path is main →
  core, and does not involve the window at all.
- **CLI** (`apps/desktop/src/main/cli.ts`, `scripts/send-stop.ts`): `kleio
  --stop` connects to the socket, writes `stop\n`, waits up to 5 s for one line
  of answer, prints the result and exits 0/1. A missing socket is reported once
  with "Is Kleio running?". `package.json` gained
  `"kleio": "node --experimental-strip-types apps/desktop/src/main/cli.ts"`, so
  `pnpm kleio -- --stop` works; the CLI strips the literal `--` separator pnpm
  passes.
- **Terminals**: not implemented, by design — stage 2c owns the terminal
  manager, which does not exist yet. The hook is documented where part 2c fills
  it in. Stated as a no-op rather than claimed as done.

### 2.5 Stop surface (item 3)

- **Window Stop button**: now triggers the full emergency stop. The renderer's
  `ChatStore` gained an optional `EmergencyStopBridge`; when present, `stop()`
  calls `emergencyStop()` — the same `stop-all` path the CLI and control socket
  use — instead of the per-chat `stop`. On success the store marks the turn
  stopped; on failure it falls back to the per-chat stop. Tests cover all three
  paths (bridge used, bridge fails, no bridge).
- **Tray** (`apps/desktop/src/main/tray.ts`): `createTray(onStop)` builds a
  `Tray` with a **"Stop Everything"** menu item that invokes the same
  `emergencyStop()` as the CLI and socket. Created after the core starts;
  destroyed on `window-all-closed` and `before-quit`. If tray creation throws,
  the failure is logged and the app continues. See §4 defect 3 for why the icon
  is not optional.
- **README**: an "Emergency stop" section documents the socket path, the `socat`
  command, the `nc -U` variant, `pnpm kleio -- --stop`, and step-by-step Plasma
  Custom Shortcuts instructions. Verification script:
  `scripts/verify-socat-stop.mjs`.

### 2.6 Approvals UI (item 5)

`packages/ui/src/features/chat/ApprovalBanner.tsx`:

- **`exactAction` first and prominently** — a `<pre class="approval-action-text">`
  above everything else, because it is the literal text that will run.
- **`justification` below it, labelled as the agent's claim** ("Agent's claim:").
  Rules never read it.
- **Note field** for the optional response text, sent with the decision.
- **Approve / Deny / Defer** buttons.
- **Countdown pauses on hover and while typing** — by sending pause/resume
  commands to core (§2.3), not by driving a local timer.
- A deferred request keeps its banner, gains `data-deferred` and a visible note
  saying a decision is still wanted (§4, defect 2).

Store (`packages/ui/src/state/chat-store.ts`): `pendingApprovals` map keyed by
`requestId`; `approval-requested` applied in place (a re-emit updates deadline,
pause state and deferral, preserving the typed note); `approval-expired` and
`approval-cancelled` handled; `answerApproval` drops the banner **only** for
`approve` and `deny`.

### 2.7 The fake echo tool (item 8)

`packages/core/src/tools/echo.ts`: always asks for approval before echoing its
input. Validates input shape _before_ requesting (DESIGN.md §6 order), then
registers through the real registry with `exactAction` = the literal text and a
justification labelled as the agent's claim. Resolves to
`approved | denied | deferred-pending | cancelled`. 5 tests in `echo.test.ts`
prove request → answer → cancel end to end at unit level.

### 2.8 The dev-only approvals scenario (gap fix, decision 008)

The approvals machinery existed but nothing in the SHIPPED code path called it,
so a pending approval could never be seen in a running app without starting
part 2b. The gap fix is a dev-only hook:

- **Two independent locks, both required, both explicit.** `KLEIO_DEV_TOOLS=1`
  (exact string `"1"`; `true`/`yes`/`0`/`""` are all off) **and**
  `KLEIO_DEV_TOOLS_PORT=<n>`, which is the only thing that makes the core host
  open a debug HTTP listener on `127.0.0.1`. With the port unset nothing listens
  at all, so a normal run has no way in.
- **Fail closed, read at call time.** `isDevToolsEnabled()` takes the env as a
  parameter and re-reads it per call; nothing is cached at module load. The
  service's `runDevApprovalScenario()` is the only caller and holds lock 1.
- **Never auto-approves.** Nothing on the path calls `approvals.answer()`. The
  request stays pending until a real user action in the UI decides. Tests assert
  the request is still pending after the scenario returns.
- **Not part 2b machinery.** No `defineTool`, no `tools.run` ordering, no
  `maxSteps`, no `takeGuidance`, no parsing decision, no tool-call UI. One
  function that calls one tool once. Recorded in
  `docs/decisions/008-dev-only-approvals-scenario.md`.

### 2.9 Configurable approval timeout (gap 4)

`DEFAULT_TIMEOUT_MS` (5 min) and `DEFAULT_MIN_TIMEOUT_MS` (30 s) were options to
`createApprovals()`, but `createAgentService` never passed them, so every
request got the compile-time constant and expiry could not be tested without a
five-minute wait. Now:

- `approvalTimeoutSeconds` is carried through both config schemas, both
  settings stores (core and desktop), the startup command, and
  `fake-connection.ts`.
- `ApprovalsOptions.deadlineMs` is a **thunk** read at registration, so a saved
  setting takes effect on the next request and never retro-applies to one
  already pending.
- `SettingsForm.tsx` has an "Approval deadline (seconds)" field with its bounds
  in the hint. A blank, fractional or out-of-bounds value is **dropped**, never
  clamped silently.
- The 5-minute default and 30-second floor are unchanged, and **no code path
  approves on the user's behalf**: a deadline that passes still DEFERS
  (decision 009), never denies.

---

## 3. Choices made

- **A new `stop-all` command instead of reusing `stop`.** `stop` is per-chat and
  the UI's Stop button used it; the emergency stop needs "every chat", and the
  core owns the chat map, so the core must iterate it. Keeping them separate
  avoids overloading the existing command's meaning.
- **`notify` (fire-and-forget, own id namespace) carries `stop-all`**, matching
  how `set-api-key` is delivered: the main process never needs the answer, and a
  frozen renderer cannot block it.
- **The socket is created after the core starts**, so a `stop` arriving
  immediately is delivered to a live core.
- **The CLI is a plain Node script** run through `--experimental-strip-types`,
  consistent with the existing `e2e:server` script; no build step for a tool.
- **The tray icon resolves against `__dirname`**, the bundle's own directory, so
  the answer does not depend on the working directory (unlike `process.cwd()`,
  and unlike `app.getAppPath()`, which differs between a direct Electron start
  and the vite CLIs).

---

## 4. Defects found by real-window verification, and fixed

A display **was** available all along — `$DISPLAY=:1`, Xorg and KWin Wayland.
The earlier draft of this report's "no display" claims were wrong; §5 documents
what a real window then showed. Driving the **built** app found four things the
unit tests could not see. Each was fixed, committed separately, and re-verified.

### Defect 1 — a zombie approval banner survived an emergency stop (`a2e3205`)

`approvals.cancelAll()` resolved every pending promise but **emitted nothing**,
so `chat-store.ts` had no event to act on and kept drawing the banner for a
request that no longer existed. It became unanswerable: the core no longer held
the request, but the UI still offered Approve/Deny for it.

Fixed with a real event, following the existing `approval-expired` pattern:
`approvalCancelledEventSchema` in the protocol; an `emitCancelled(request)`
helper in the registry, emitted per pending request **before** resolving its
promise so a client cannot observe a resolved-but-uncancelled state; a
`case 'approval-cancelled'` in the store's `applyEvent`, filtered by
`requestId` so one cancelled request cannot drop another's banner.

Proven by: `approvals.test.ts` (one event per pending request, none when
nothing is pending, none for an already-answered request), `chat-store.test.ts`
(the banner is dropped and a _later_ request is left alone), `protocol.test.ts`
(the event parses and requires its request fields), and `agent-service.test.ts`
— which drives a **live** pending approval through `emergencyStop()`, closing
the gap the earlier draft called out.

### Defect 2 — a deferred approval became invisible (`b767d56`)

`answerApproval()` removed the banner on any `result.ok`, but core keeps a
deferred request pending (DESIGN.md §7): the user deferred it, and it then
vanished from the screen with no way back. A deferred action the user **can**
see is merely untidy; one the user **cannot** see is worse than one they can —
a pending permission request nobody is looking at, with no way to re-answer it.

Fixed: an optional `deferred` flag on `approval-requested`; the `defer` branch
of `answer()` sets it and re-emits the request's own event (the same channel a
pause/resume travels, so no new client contract); `answerApproval()` restructured
so **only** `approve` and `deny` remove the banner; the banner gains a
`.approval-deferred` state, `data-deferred`, and a visible note.

The presentation choice was genuinely open, so it is recorded rather than
decided silently: `docs/decisions/009-deferred-approval-stays-visible.md`.

Proven by: `approvals.test.ts` (still pending after a defer, and a second
`approval-requested` is emitted), `chat-store.test.ts` (the banner survives a
defer and is re-answerable; dropped on approve and deny; a refused answer keeps
it), `chat-view.test.tsx` (visible and re-answerable after a defer, and no
deferral note while the request is still being considered).

### Defect 3 — the tray never appeared (`4382aa8`)

`tray.ts` called `new Tray('')`. Electron logged `Failed to load image from path
''` and created **no tray**, so the one control that is supposed to work while
the UI is frozen silently did not exist. The unit test could not catch it
because its mock accepted any constructor argument.

Fixed: real committed assets (`apps/desktop/assets/tray.svg`, a 22×22 stop-sign
octagon, and `tray.png`; the old `apps/desktop/build/` directory was being
ignored by the root `.gitignore` line `build/`, so the icon would never have
shipped); a `copyShippedAssets()` Vite plugin that copies `assets/*` into
`out/main/assets/` in its `writeBundle()` hook (`publicDir` is only honoured by
the renderer build); the icon path resolved against `__dirname`; and a **missing
icon refuses to build a tray** and logs why — `new Tray('')` is gone. The test's
`Tray` mock now records the image it was given and **throws** on a non-string or
empty one, mirroring what Electron actually does.

Proven three ways:

1. **The strengthened test catches the old defect.** Restoring
   `git show 4382aa8^:apps/desktop/src/main/tray.ts` makes **7 of the 8** tray
   tests fail; with the committed file all 8 pass.
2. **The build ships the icon.** After `pnpm run build`,
   `find apps/desktop/out/main -type f` lists `assets/tray.png`,
   `assets/tray.svg`, `index.cjs`.
3. **The real desktop shows the tray.** See §5.

### Gap 4 — the approval timeout was not configurable (`17b5f5e`)

See §2.9. Without it, expiry could not be tested without a five-minute wait, and
the user had no way to change the deadline.

---

## 5. Real-window verification results

**A display was available all along.** `$DISPLAY=:1`, with Xorg and KWin
Wayland sessions. The earlier "no display available" statements in this file's
previous draft were wrong, and the four defects above were found by looking at
the running app, not by reasoning about it.

**The app was launched from a rebuilt bundle.** One earlier run tested a stale
build — the defects were "found" against an artifact that did not contain the
fixes — and that was caught and corrected before the results below were taken.

### 5.1 Verified observations

| Check                                                                    | Result                      |
| ------------------------------------------------------------------------ | --------------------------- |
| Approve a pending request                                                | PASS                        |
| Deny a pending request                                                   | PASS                        |
| Defer a pending request (banner stays, re-answerable)                    | PASS                        |
| Note field present and sent with the decision                            | PASS                        |
| Countdown pauses on hover                                                | PASS                        |
| Countdown pauses while typing in the note field                          | PASS                        |
| Expiry **defers** rather than denies, on a configured 30-second deadline | PASS                        |
| Emergency stop mid-stream, via the real control socket                   | PASS                        |
| Emergency stop during a pending approval — no lingering banner           | PASS                        |
| Window Stop button triggers the full stop-all path                       | PASS                        |
| Tray item registered by this app and painted in the Plasma panel         | PASS (see 5.2 for the menu) |
| `approvalTimeoutSeconds` typed, saved, persisted, read back              | PASS                        |

The expiry check used the configured 30-second deadline (the protocol floor)
rather than the five-minute default, which is exactly what gap 4 made possible.

**The fake model was used, not the real model server.** Per STAGE-2.md's safety
rule ("Verify with a fake model first. Only use the real model server if the
user says it is up."), every turn above was driven by `createFakeModel`. No real
engine was contacted for this stage.

### 5.2 How the tray was proven, and what that does not prove

The built app was launched with
`env -u ELECTRON_RUN_AS_NODE … electron apps/desktop/out/main/index.cjs` under
`DISPLAY=:1`, and the KDE `StatusNotifierWatcher` was polled over D-Bus. One
second after launch a new item appeared — `Id = Electron_status_icon_1`,
`Status = Active`, `Category = ApplicationStatus`, `Menu = /com/canonical/dbusmenu`,
and `IconPixmap` carrying **one 22×22 pixmap of 1936 bytes** — and it disappeared
when the app quit. The app log contains no `Failed to load image` and no
`tray icon not found` line.

**Negative control:** a scratch Electron main doing exactly what the old code
did (`new Tray('')`) logs `Error: Failed to load image from path ''` and
registers **no** item within 20 s. So the probe discriminates; the tray is not
some other application's.

What is **not** proven is in §6.

---

## 6. What could NOT be verified — specific, and not softened

1. **The tray menu's contents, and clicking "Stop Everything".**
   `com.canonical.dbusmenu.GetLayout` and `AboutToShow` both return
   `org.freedesktop.DBus.Error.Failed`, so the menu could not be read back, and
   synthetic clicks on the icon open no menu. The tray's **existence**, its
   **registration by this app** (with a negative control, §5.2), and its
   **painting in the Plasma panel** are verified. The menu item's click handler
   is covered only by `tray.test.ts`
   (`invokes the stop callback when the menu item is clicked`), and the
   emergency path it calls is covered end to end elsewhere. "Stop Everything"
   was observed to exist as a menu object, not as a labelled, clickable item.

2. **Ctrl-C to terminals.** Not implemented. Stage 2c owns the terminal
   manager, which does not exist yet. The hook is documented in
   `apps/desktop/src/main/index.ts` where part 2c fills it in.

3. **Approve-note delivery to the tool after the result, and tool-output marker
   stripping.** Not wired. The protocol plumbing exists (`note?` on
   `answer-approval`; the deny note returns with the refusal), but the delivery
   path in `runTurn` is part 2b. Item 7 of STAGE-2.md is therefore only half
   built, and this report does not claim otherwise.

4. **The `nc -U` variant in the README.** It is documented, but `nc` is not
   installed on this machine, so it is **untested**. The `socat` variant **was**
   verified executable against a real temp socket
   (`scripts/verify-socat-stop.mjs`): `printf 'stop\n' | socat - UNIX-CONNECT:…`
   prints `ok` and fires `onStop`.

5. **The note payload's end-to-end delivery to a tool.** No tool path is wired
   to the registry outside the dev scenario, so a note typed in the banner has
   never been observed arriving at a tool. The registry carries it and the echo
   tool reports it back, but the pipeline that would deliver it as a separate
   user-role message is part 2b.

6. **A live approval through the whole stack outside the dev scenario.** The
   `approval-cancelled` path is proven by a test that drives a live pending
   approval through `emergencyStop()` inside the core, and the banner handling is
   proven in jsdom and in the real window via the dev scenario. Outside the dev
   scenario there is no shipped code path that produces a request, because part
   2b owns that.

---

## 7. Honest limitations

- **`approval-expired`'s `seq` is stamped 0**, and approval events bypass the
  per-chat seq sink entirely. This is a **pre-existing pattern**, documented in
  `packages/core/src/agent/event-seq.ts` (which owns the per-chat counter for
  everything the core emits _through the sink_), and it was **not changed here**.
  Nothing reads `seq` today — the UI switches on `type` only — so this is a
  recorded limitation, not a live defect.
- **The stale-socket replacement unlinks any existing file at the path.** If a
  _second_ Kleio instance were running, its live socket would be replaced and
  the first instance's socket would silently stop working. Stage 2 does not
  require multi-instance detection; noted for later (a lockfile or pid check
  would close it).
- **`seq` for the synthetic events the main process emits on core death** is
  still the separate counter documented in `core-process.ts` (stage 1.6
  limitation, unchanged).
- The approval deadline setting is proven typed, saved, persisted and read back
  in the real window, and proven to change the NEXT request's deadline at unit
  level. That a live request's deadline is moved by the setting in a running app
  is proven only through the dev scenario, for the part 2b reason above.

---

## 8. Test and check status

`pnpm check`, run for this report at `16d5d00` (HEAD), real output:

```
$ pnpm run typecheck && pnpm run lint && pnpm run test
$ tsc -b && tsc -p tsconfig.tools.json
$ biome check .
Checked 111 files in 41ms. No fixes applied.
$ vitest run

 Test Files  24 passed (24)
      Tests  518 passed (518)
   Duration  2.35s
```

Typecheck clean. Biome clean over 111 files, zero warnings. **518 tests in 24
files, 0 failures.** No test skipped, no lint rule disabled, no `any`, no
threshold raised.

Stage 2a test files and their counts at this commit:

| File                                                    | Tests |
| ------------------------------------------------------- | ----- |
| `packages/core/src/approvals/approvals.test.ts`         | 26    |
| `packages/core/src/agent/dev-approval-scenario.test.ts` | 10    |
| `packages/core/src/tools/echo.test.ts`                  | 5     |
| `packages/core/src/agent/agent-service.test.ts`         | 50    |
| `packages/protocol/src/protocol.test.ts`                | 40    |
| `packages/ui/src/features/chat/chat-view.test.tsx`      | 28    |
| `packages/ui/src/state/chat-store.test.ts`              | 45    |
| `apps/desktop/src/main/control-socket.test.ts`          | 4     |
| `apps/desktop/src/main/tray.test.ts`                    | 8     |
| `apps/desktop/src/core-host/core-host.test.ts`          | 10    |

The `core-host.test.ts` count includes three dev-approvals-scenario tests that
build the host and assert it listens on nothing when `KLEIO_DEV_TOOLS_PORT` is
unset, refuses when the port is set but the gate is not, and emits
`approval-requested` through the real registry when both locks are open.

---

## 9. Housekeeping

- **Nothing was pushed.** `AGENTS.md` says never push; no push was made.
- **Part 2b is not started and is awaiting the user's go-ahead.** STAGE-2.md is
  explicit: "Do not start the next part until the user says go."
- No secrets or user data were committed. `Kleio.code-workspace` remains
  untracked and was not committed.
- No production code was modified to produce this report. One discrepancy
  between the code and the report's subject matter is recorded in the summary
  rather than silently fixed.
