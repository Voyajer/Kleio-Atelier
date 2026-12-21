# Decision 015: the emergency stop's terminal interrupt is owned by core (stage 2c item 4)

## Context

STAGE-2.md item 2 and DESIGN.md's addendum fix the emergency stop's effect:
"abort every agent's turn, send Ctrl-C to foreground jobs, leave shells open,
mark pending approvals cancelled. Works even if the UI is busy."

Stage 2a shipped the abort + approval-cancellation legs (`emergencyStopImpl`
in `packages/core/src/agent/agent-service.ts`, reached by the control socket,
the in-window Stop and the tray through `core.notify({type:'stop-all'})`).
The terminal leg was deliberately left as a documented no-op in the main
process (`apps/desktop/src/main/index.ts`, comment "3: terminals (stage 2c)…
nothing to send Ctrl-C to"), because the terminal manager did not exist yet.
Stage 2c items 1–3 built the manager (in core, behind the injected `PtyHost`,
decision 011). Item 4 now has to decide WHERE the interrupt leg lives.

## Decision

**The terminal interrupt is owned by core: `emergencyStopImpl` interrupts
every live terminal's foreground job, and the main process keeps no terminal
code.**

- `emergencyStopImpl` (the one implementation shared by the `stop-all` command
  and the service's `emergencyStop()` method) gains a third leg, after the
  abort and the approval cancellation: when the terminal manager exists, it
  interrupts EVERY live terminal across EVERY chat.
- "Every" is every terminal the manager holds, across all chats — the manager
  tracks terminals per chat, so the service iterates the manager's own view of
  every chat's terminals (`manager.list(chatId)` for each chat it knows, plus
  every chat id the manager reports terminals for, so a terminal can never be
  missed because its chat was created by a path the service did not walk).
- The interrupt is the manager's `interrupt` (which writes the raw Ctrl-C byte
  through the injected `PtyHost` — decision 011's `interrupt` seam). The shell
  is NOT killed: DESIGN.md's "leave shells open" is the contract, and
  `interrupt` is exactly that operation (decision 011: interrupt is in the
  interface "because DESIGN.md's emergency stop sends Ctrl-C and leaves shells
  open").
- Pending approvals keep being cancelled by `approvals.cancelAll()` (unchanged
  from 2a). A terminal tool run that is WAITING when the stop fires ends
  promptly: the registry resolves the cancelled request, the tool's run body
  sees the resolved decision, and `tools.run`'s `waitOrAbort` honours the
  abort signal either way (verified in `tools.ts`: the approval wait and the
  run are both bounded by the same signal).
- The stop happens in the utility process (core), independent of the renderer,
  so it works while the UI is frozen — the same property the 2a legs already
  had, extended to the terminals.

## Why not the alternatives

1. **Interrupt from the main process.** Rejected: the main process has no
   terminal state and no way to reach a pty — the manager is in core (decision
   011) and the ptys live in the utility process. A main-side leg would need a
   new command round-trip and a second owner of "which terminals exist", the
   exact duplication decision 011's injection exists to avoid. It would also
   put a native-boundary concern (the pty) one process further from the
   manager that owns the terminal's lifecycle.
2. **A separate `interrupt-all` command.** Rejected: the stop is ONE user
   action with ONE effect. Splitting it into two commands would let the two
   legs arrive out of order (a terminal interrupted after the turn was already
   aborted is fine, but the approval cancellation must not wait on it) and
   would give the UI a second thing to remember to send. `stop-all` is the
   documented emergency-stop command; the terminal leg joins it.
3. **Kill instead of interrupt.** Rejected: DESIGN.md is explicit — "leave
   shells open". Killing would close the tab's shell, destroy the user's
   working directory state and contradict the addendum. The shells stay
   usable after the stop (pinned by a test: a write + echo round-trip through
   the fake host after the interrupt).

## What this is NOT

- Not a change to the stop SURFACE (the control socket, the CLI, the tray, the
  in-window Stop): all three already call `emergencyStop()`, which posts
  `stop-all` to the core. Only the core's implementation grows a leg.
- Not a change to the sudo input lock or the approval-timer pause: the stop
  interrupts the foreground JOB (Ctrl-C), which is what ends a sudo prompt's
  command too; the lock is released by the OSC 133 end marker when the shell
  returns to the prompt (decision 014's release rule). Interrupting a terminal
  that is mid-sudo-prompt is therefore safe: the Ctrl-C reaches the `sudo`
  process, the prompt ends, the end marker arrives, the lock releases.
- Not item 9's real-window verification: this decision is about ownership and
  is proven by unit/integration tests here; the real-window check belongs to
  item 9.

## Consequences

- `emergencyStopImpl` is the single place the stop's effect is defined; the
  2a no-op comment in `apps/desktop/src/main/index.ts` is updated to point at
  the core implementation instead of claiming the leg is missing.
- The manager grows `interruptAll()` (core-side, iterates its own map) so the
  service does not have to enumerate chats to find terminals — the manager
  already owns the per-chat grouping.
- Tests: the stop-all path interrupts every terminal across multiple chats
  (asserting the Ctrl-C byte reached each fake pty), kills none (the manager
  still lists them and a subsequent write + echo round-trip works), cancels
  pending approvals, and a waiting terminal tool run ends promptly.
