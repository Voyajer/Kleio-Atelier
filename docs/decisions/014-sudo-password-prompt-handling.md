# Decision 014: sudo password-prompt handling — capture-layer suppression, detection-time approval pause, end-marker release rule (stage 2c item 3)

## Context

STAGE-2.md Part 2c item 3 requires the terminal tool to handle a sudo
password prompt:

- detect the prompt from the stream;
- while it waits: block agent input to that terminal, return "waiting for the
  user to enter the password" from tool run/read, and pause the approval and
  idle timers;
- the password must NEVER appear in model-visible output, events or logs
  (DESIGN.md addendum "Terminal": "The password never appears in
  model-visible output, events or logs").

Four questions follow, and each has a wrong answer that looks reasonable:

1. **Where do the typed bytes get suppressed?** The pty echoes the password
   back into the output stream, and every capture path downstream of the pty
   (the ring → `readSince`/`readForModel`, the coalescer →
   `terminal-output` events, logs, history) is model-visible by construction.
   Filtering at any ONE downstream consumer leaves the other paths exposed,
   and filtering at the pty layer would break the tab (the user's own typing
   must stay visible in the tab — only the capture is secret).
2. **What releases the lock?** The prompt could be released by a timeout, by
   an explicit unlock, or by the command ending. A timeout would unlock while
   the password is still pending (a leak window); an explicit unlock would
   give the agent a way to unlock itself (the agent must never be able to
   release its own lock).
3. **Where does the approval-timer pause happen?** The tool's `run` body is
   the obvious place — but the run body only starts AFTER the user answers,
   and the approvals registry resolves and removes the request before it
   does (`resolveAndForget`, approvals.ts). A pause attempted inside the run
   body is a structural NO-OP: there is no pending request left to pause.
4. **Is there an idle timer to pause?** The addendum says "pause approval and
   idle timers" — but if no idle timer runs during a tool phase, wiring a
   pause for it would be cargo cult.

## Decision

**The capture layer suppresses before storing; the detection seam owns the
pause; the OSC 133 end marker is the only release rule; and the idle timer
pause is verified NOT NEEDED (documented, not assumed).**

### (a) Suppression happens at the capture layer, pre-store (manager.ts `onData`)

[`manager.ts`](../../packages/core/src/terminal/manager.ts) `onData`: the
sudo detector (`noteSudoPrompt`, sudo.ts) sees every chunk BEFORE anything
stores it. On detection the manager sets `sudoPromptPending` AND
`inputLocked`. The suppression decision is made from the flag state AT
ARRIVAL: a chunk that is not itself a prompt is the user's typing (or the
program's echo of it) and is dropped BEFORE `ring.append` and
`coalescer.feed` — so the ring (catch-up, `readSince`, `readForModel`), the
event stream, and everything downstream of them NEVER hold the password.
Fail-closed: a little legitimate output in the window between the password
and the end marker may be suppressed from the model's view; a leaked
password never is. The pty itself is untouched — the tab keeps the raw bytes
and the user's typing stays visible there (decision 013's split: raw for the
tab, model view separate).

The parser ALWAYS sees every chunk, even a suppressed one: an end marker can
arrive inside a suppressed chunk, and the marker is what releases the lock.
The chunk that DETECTED the prompt is never dropped — the prompt itself is
captured and shown, so the model can see that a prompt is up.

### (b) The approval-timer pause lives at DETECTION time, not in the tool

The manager calls an injected `onSudoPrompt(chatId, pending)` callback the
moment the prompt is detected (pending = true) and again when the end marker
releases it (pending = false). The host ([`agent-service.ts`](../../packages/core/src/agent/agent-service.ts))
wires it to the approvals registry: pause the chat's pending `terminal`
approvals, resume them when the prompt ends. This is the ONLY moment the
request is still pending (verified: the registry's `resolveAndForget` runs
when the user answers, before the run body starts — a pause inside the run
body would find nothing to pause). The registry's `pauseTimer`/`resumeTimer`
are idempotent and return errors as results, never throws, so a request that
is gone by the time the callback runs is a clean no-op.

The tool keeps a defensive read of the lock (`inputLocked` → return the
fixed waiting text) but does NOT attempt its own pause — that would be a
structural no-op, and claiming otherwise in a test would be a lie.

### (c) The requestId seam: the tool's context carries the registry

The tool's `ctx.approvals` (ToolContext, tools.ts) is the SAME registry the
tool's calls travel through. The registry has no per-call handle (the
requestId is generated inside `request()` and only reaches the caller when
the decision settles — after the run), so a caller that needs to act on its
OWN request while it is still pending must find it through the registry's
state: the oldest pending request for this chat whose `tool` is `terminal`.
The production seam (b) uses exactly this lookup — `approvals.pending()`
filtered by `chatId` + `tool` — which is read-only: it never answers, never
approves, never resolves anything.

### (d) The release rule: the OSC 133 end marker is the ONLY release

[`manager.ts`](../../packages/core/src/terminal/manager.ts) `applyMarker`:
when the `end` marker arrives, the manager clears `sudoPromptPending` AND
`inputLocked` through the same seam, and fires `onSudoPrompt(chatId, false)`
so the paused countdown resumes. Rationale: a command ended, so a sudo prompt
that was pending is over — the user typed the password (or the command
finished). A timeout-based release would unlock while the password is still
pending; an explicit `unlockInput` would give the agent a way to release its
own lock. The end marker is emitted by the shell's own rcfile hook
(decision 013), so it is the honest signal that the command is over.

### (e) The idle-timer pause is NOT NEEDED — verified, not assumed

The only idle timer in the codebase is the model-stream idle timeout
([`openai-client.ts`](../../packages/core/src/model/openai-client.ts)
`readSseStream`, ~lines 747-907): `idleTimeoutMs` bounds silence on an OPEN
SSE stream; the timer is armed per-read (`arm()` re-arms after every chunk
and is cancelled when the stream ends). During a TOOL PHASE no stream is
open — `runTurn` awaits `tools.run` with the model stream closed — so there
is no idle timer running to pause. Wiring a pause for it would be a no-op
dressed as a feature. The APPROVAL timer pause (b) is the one that matters
and IS implemented. Evidence: `readSseStream` is only called from
`stream()` (the model's streaming call); `run-turn.ts` calls `client.stream`
for the model's turn and `tools.run` for tool phases, never concurrently
with an open stream during a tool phase.

## Why not the alternatives

- **Suppress at the pty layer** (filter bytes before the manager sees them):
  breaks the tab — the user's own typing would vanish from the terminal tab,
  and the prompt itself (which IS legitimate to show) would be indistinguish-
  able from the password. The addendum's secrecy is about MODEL-VISIBLE
  output, events and logs, not the tab.
- **Suppress at each downstream consumer** (filter in `readForModel`, the
  coalescer, the sink): N consumers, N chances to forget one, and the ring
  would still hold the raw bytes for any future reader. One choke point
  (pre-store in `onData`) is auditable; N filters are not.
- **Pause in the tool's run body** (the first implementation): a structural
  no-op — the request is already resolved and removed by the time the run
  body executes. Testing it would require asserting a lie (or a fake
  registry that keeps resolved requests pending, which tests nothing real).
- **Release on timeout or explicit unlock**: a timeout unlocks while the
  password may still be pending (a leak window); an explicit unlock gives
  the agent a self-release path. The end marker is the only honest signal.

## What this is NOT

- Not a password MASKING scheme: the password bytes are never captured at
  all while the prompt is pending (nothing to mask).
- Not a change to the typed-input path: decision 013's `terminal-input`
  command (never logged, never an event) is unchanged and remains the only
  way the user's typing reaches the pty.
- Not a general "pause all timers" facility: only the approval timer is
  paused, because it is the only timer that runs during a prompt (e).
- Not a new event type: the pause/resume rides the existing
  `approval-requested` re-announce channel (approvals.ts `announce`), so
  the UI renders it without a new schema.

## Consequences

- The ring, the event stream, logs and history can NEVER hold a password
  typed during a prompt (proven by the sentinel test: a unique string typed
  at a fake prompt is scanned for in every emitted event, every log line,
  and the history itself — absent everywhere).
- A little legitimate output between the password and the end marker may be
  suppressed from the model's view (fail-closed, documented above).
- The approval countdown pauses while the prompt waits and resumes when the
  command ends — the user is not timed out while typing a password.
- The `onSudoPrompt` seam is OPTIONAL in `TerminalManagerOptions` (item 1's
  tests keep their shape); the production path always supplies it.
- The tool's `run`/`read` return the fixed text "waiting for the user to
  enter the password" while the lock is held (STAGE-2.md's exact string);
  agent writes are refused by the manager's lock (item 1's seam).
