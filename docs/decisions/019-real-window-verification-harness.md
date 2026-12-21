# Decision 019: the stage 2c real-window verification harness (item 9)

## Context

STAGE-2.md Part 2c's done-when asks for real-window verification of the
terminal and file tools: open the BUILT app, drive it over CDP, and observe
seven scenarios against a fake model server:

1. a terminal opens with an approved run and visible output;
2. a command exceeding the run timeout reports "still running" plus the
   terminal id, and a later read returns more output;
3. an interrupt (Ctrl-C) works and the shell stays open;
4. a fake sudo prompt: the agent is told "waiting for the user to enter the
   password", the user types a UNIQUE SENTINEL in the tab, and the sentinel
   must NEVER appear anywhere;
5. an emergency stop over the REAL control socket, with the shells staying
   open;
6. a file_edit diff shown in the approval, and a changed-on-disk refusal;
7. Deny and Dismiss both work.

Unit tests (decisions 011–018) prove the pieces; only the assembled app over
the real window can prove the seams. `verify-2b-window.mjs` already fixed the
harness shape: build, launch Electron with `--remote-debugging-port`, poll
`/json`, raw WebSocket CDP, real `Input.dispatchMouseEvent` /
`Input.dispatchKeyEvent` only (never `element.click()`), `Runtime.evaluate`
for state snapshots, screenshots as evidence, named checks, and NOT OBSERVED
when something is unobservable. This harness reuses that shape and records
what 2c forces it to decide.

## Decision (a): one process per scenario, fresh temp folders, harmless commands only

The driver (`apps/desktop/scripts/verify-2c-window.mjs`) SPAWNS the fake
tools server AND a fresh Electron app per scenario, in a fresh temp folder
(temp HOME, temp XDG_RUNTIME_DIR, temp KLEIO_DATA_DIR), drives it, then kills
both and removes the folder. The 2b report's §4.5 lesson drove this: a shared
session leaks state between scenarios (the store's terminals, the server's
request counter), and the sudo sentinel scan needs a process boundary to be
meaningful — a leak from an earlier scenario must not be attributed to the
current one.

Commands are harmless by construction: `echo`, `sleep`, `printf`, `cat`, and
an INLINE bash fake-sudo program (`printf '[sudo] password for kleio: '; read
-rs secret; echo PASSWORD-ACCEPTED`). Real `sudo` is NEVER invoked — the fake
program prints a sudo-shaped prompt and reads the password silently
(`read -rs`), so the sentinel never reaches the screen, and being an inline
command there is no file, no install, no system change.

## Decision (b): the fake server carries the 2c scenarios as named scripts

`scripts/e2e-fake-tools-server.ts` (already the 2b fake) gained the 2c
scenarios: `term-open-run`, `term-timeout`, `term-interrupt`, `sudo-prompt`,
`file-diff`, `deny-terminal`, `dismiss-terminal`, `emergency-stop`. The
driver picks scenario, port and flags per check
(`CHECKS` table at the bottom of the driver). Two flag additions earned their
place:

- `--sudo-timeout-ms`: the sudo run ask carries a SHORT wait bound
  (`timeoutMs` in the run args). Without it the run used the 30s default and
  the still-running report + read ask arrived AFTER the driver's 30s wait —
  a race the first sudo runs lost. With it, both asks arrive within ~1s and
  the scenario is deterministic. The driver passes `1200`.
- `--long-command`: the timeout and interrupt scenarios need a command that
  outruns the run timeout (`sleep 30`), split out from the plain `--command`
  so the short scenarios stay short.

The app is pointed at the fake server through the Settings form (the 2b
mechanism), and the chat's working folder is set through the real
`set-working-folder` command (there is no UI affordance for it in 2c,
decision 018(i)). One readiness fix was needed: the CDP page target exists
before React has mounted, so the driver polls for the Settings button
(20s cap) before driving — otherwise the first `Settings` click races the
mount and fails with "element not found".

## Decision (c): the sudo-prompt state travels as a NEW event (bug D fix)

The first full sudo run showed `agentGotWaiting: true` but
`tabLockShown: false`. Root cause: nothing carried `sudoPromptPending` to the
clients. The manager's sudo seam set the pending flag and locked input (the
decision 014 behaviour worked), and the store re-lists terminals only on
mount — so the tab lock existed in core state and was invisible in the window.

The fix adds ONE new protocol event, `terminal-sudo-prompt`
(`{ terminalId, pending, inputLocked }`), emitted by the terminal manager at
detection (in `onData`, right after the existing `onSudoPrompt` seam) and at
release (the OSC-133 end marker), folded by the UI store
(`applyTerminalSudoPrompt`, a no-op on an unknown terminal id) into the tab
list. Alternatives rejected:

- **polling `terminal-list` from the UI** — a timer-driven re-list is a smell
  the codebase already avoids (every other terminal state change is an
  event), and it would add a new leak surface (the list carries cwd and
  flags, re-sent every tick).
- **extending `terminal-created`** — the lock can appear and clear on an
  existing terminal; created is by definition once.

The event carries NO output text and NO typed input (decision 013 holds: the
password bytes are suppressed at the capture layer, and this event never sees
them). Protocol tests pin the keys (stray keys stripped, missing fields
rejected); the manager test pins both emit points; the store test pins show
and hide; the run-turn characterisation fingerprint gained the new case
(exhaustive switch, `never` check).

## Decision (d): observations recorded, not "fixed"

Two things the harness OBSERVED are recorded as-is, not treated as bugs:

- **The store updates a tool line IN PLACE.** The deny-dismiss scenario's
  second turn reuses the same call id (`call-e2e-term-1`), so the denied line
  is updated rather than duplicated — one line total. That is correct
  behaviour (a re-announced started event updates the line in place, per the
  stage 2b tests); the DRIVER initially misread it: it blindly toggled the
  line's detail, which was already expanded from the deny phase, collapsing
  the output it was about to read. Fixed in the driver (expand only when the
  output is not already visible), not in the app.
- **The hand-rolled diff has no `---`/`+++` headers.** `renderDiff`
  (packages/core/src/tools/diff.ts) marks changed lines with per-line `-`/`+`
  prefixes only; the driver's diff assertion checks `-hello world` and
  `+hello kleio` instead of header lines. A check fix, not an app change.

Two real bugs were found and fixed with tests along the way: bug C (bash
argv order — `['--rcfile', path, '-i']`, so bash reads the rcfile before
starting interactive) and bug D (above). Bugs A (writeUser bypass) and B
(lastExitCode reset on a second write) were pre-existing and re-verified by
their existing tests.

## Evidence

Every scenario was driven against the BUILT app and recorded PASS with
screenshots (numbered per scenario, all coexisting in the shots dir):

| scenario       | verdict | screenshots                                                                               |
| -------------- | ------- | ----------------------------------------------------------------------------------------- |
| open-run       | PASS    | 01-open-banner, 02-run-banner, 03-run-finished                                            |
| timeout-read   | PASS    | 04-timeout-run-banner, 05-still-running, 06-read-banner, 07-read-result                   |
| interrupt      | PASS    | 08-interrupt-banner, 09-after-interrupt, 10-second-run-banner, 11-second-run-result       |
| sudo           | PASS    | 12-sudo-run, 13-sudo-read-banner, 14-sudo-waiting, 15-sudo-after-typing, 16-sudo-finished |
| emergency-stop | PASS    | 17-stop-run-running, 18-stop-after, 19-stop-tool-line, 20-stop-shell-alive                |
| file-diff      | PASS    | 21-file-edit-banner, 22-file-edit-refused                                                 |
| deny-dismiss   | PASS    | 23-deny-banner, 24-after-deny, 25-dismiss-banner, 26-deferred, 27-after-dismiss           |

Key observed facts per scenario: open-run shows the command and its output in
the tab; timeout-read shows "still running" + terminal id, then a later read
returns MORE output (BEFORE before, AFTER after); interrupt kills the run and
the shell answers a second command (`after-interrupt`); sudo shows the agent
"waiting for the user to enter the password", the tab lock appears, the typed
sentinel never appears on any scanned surface (fake-server log, app
stdout/stderr, renderer console — the driver's sentinel scan records
`hits: []`); emergency-stop over the real control socket returns `ok`, the
tool line carries the stop note, status is stopped, and the shell is still
alive afterwards (a typed marker appears in the tab); file-diff shows the
`-`/`+` diff in the approval and refuses the edit after the file changed on
disk ("the file changed after the diff was shown — the edit was NOT applied");
deny-dismiss shows the denied line with the note reflected, and the deferred
approval's Dismiss produces a not-run line with the dismiss text.

The harness is a TOOL, not app code: nothing in `packages/` or `apps/`
imports it; `pnpm check` typechecks and lints it but never runs it.
