# 048 — Chat state only tightens, and what stage 3e deferred (stage 3e)

## Status

Accepted — stage 3e items 1–2. Extends the chat-management design
(decision 034) with the per-chat state; supersedes nothing.

## Context

Stage 3e gives every chat a small state (attendance, read-only, careful,
memory-off) that tightens what the agent may do. The spec's rule: "State
only ever restricts or queues; it never grants anything beyond the user's
rules and the character's own permissions, it applies to every participant
in the chat and to any subagent they spawn (build the seam now: the request
path asks the chat's effective state, never the character), and no tool,
skill or character can change it. Only the user can, through the UI or a
core-handled slash command."

## Decision

### 1. Chat state only tightens (decision)

- The state is stored per chat (the four columns of item 1) and is read by
  the request path, never by the character: the tool registry and the
  approval path ask `chatStore.getState(chatId)` / the temp equivalent, so
  a subagent inherits the chat's state through the same seam (the registry
  is built per chat, not per character).
- No tool, skill or character can change the state: the state writes go
  through `setState` only, reached only by the core-handled slash commands
  and (later) the header chip — both user-facing. The registry has no state
  write at all.
- Every state effect is a refusal, a queue or an extra ask — never a grant:
  read-only refuses mutating calls (tool result, never an approval),
  careful turns "would run" into "asks" (an extra ask, never a bypass),
  away turns "asks" into "queues" (a deferral, never a resume). Careful
  IGNORES Always rules but Never rules still block: the strictest rule
  always wins, so state cannot loosen the user's own rules.
- The away flip (a user message ends away) is the one state change that
  LOOSENS something — and it is the user's own action, recorded with a
  notice ("Away mode ended: you sent a message."), so it is the user
  tightening-free zone, not a grant by the agent.

### 2. Read-only and careful are INDEPENDENT toggles

- `read_only` and `careful` are separate columns; both can be on. The
  combination is defined: mutating calls are refused without asking (read-only
  wins), reads ask (careful). Read-only wins over the away queue too
  (mutating calls are refused, not queued).
- The DESIGN.md "Chat state" section was updated to describe them as two
  independent toggles (the spec item 9 requirement).

### 3. `/away` duration expiry is DEFERRED

- The spec asks `/away [duration]` to expire on its own. The duration
  (`30m`/`2h`) is parsed, validated (bad argument = usage, never guesses)
  and carried in the away state — but no timer expires it. Expiry needs a
  timer the core does not have (the same timer machinery stage 3e
  deliberately skipped: "Not in stage 3" lists timers and tasks). The away
  state persists until a user message or `/away` again. Recorded as a
  deviation in `docs/STAGE-3E-REPORT.md`.

### 4. The header chip is DEFERRED

- The spec asks for a compact, coloured, clickable chip in the chat header.
  It is not built in stage 3e: the state is toggled from the slash commands
  only. The chip is the UI follow-up (the toggle already emits
  `chats-changed` with `reason: 'state'`, so a chip would be a read-only
  view of the store plus a set-chat-state command — no new core work).

## Consequences

- The state seam is built: a future subagent or character path asks the
  chat's effective state, never the character's own permissions.
- The deferred chip and expiry are visible in the report and here, not
  silently dropped.
- Tests: `agent-service.test.ts` "the state toggles (stage 3e item 2)"
  covers the toggles, the independent columns, the turn-closing events and
  the send-ends-away flip; `tools.test.ts` covers the read-only/careful
  interaction (incl. careful+read-only).

## Tests

- `packages/core/src/store/db-chats.test.ts` + `apps/desktop/src/core-host/db-history.test.ts`
  (item 1): columns, round-trip, restart survival.
- `packages/core/src/agent/agent-service.test.ts` "the state toggles
  (stage 3e item 2)" (8 tests).
- `packages/core/src/tools/tools.test.ts` "read-only refusal" + "careful
  mode" (12 tests, incl. the both-on combination and the forged argument).
