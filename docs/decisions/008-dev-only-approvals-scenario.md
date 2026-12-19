# Decision 008: the dev-only approvals scenario and its two locks (stage 2a gap fix)

## Context

Stage 2a built the approvals machinery — the registry
([`createApprovals()`](../../packages/core/src/approvals/approvals.ts)), the `approval-requested` event, the echo tool
([`createEchoTool()`](../../packages/core/src/tools/echo.ts)) and the banner
([`ApprovalBanner.tsx`](../../packages/ui/src/features/chat/ApprovalBanner.tsx)) — but nothing in the SHIPPED code
path ever calls the echo tool. Part 2b owns the tool pipeline (`defineTool`, `tools.run`, the multi-step loop), so
there is no way to see a pending approval in a running app without starting that work.

The gap fix asked for a dev-only way to exercise the path end to end, with three hard constraints: unreachable in a
normal run, never auto-approving, and not Part 2b.

## Decision

**Two independent locks, both required, both explicit.**

1. `KLEIO_DEV_TOOLS=1` in the core host's environment. Read by
   [`isDevToolsEnabled()`](../../packages/core/src/agent/dev-approval-scenario.ts), which requires the EXACT string
   `"1"` — unset, `"true"`, `"yes"`, `"0"`, `""` are all off. Read at call time, never cached at module load.
2. `KLEIO_DEV_TOOLS_PORT=<n>`, also in the environment. Only when it is set does the core host open a debug HTTP
   listener on `127.0.0.1`. With it unset there is no socket at all, so nothing can reach the scenario.

The scenario itself
([`createDevApprovalScenario()`](../../packages/core/src/agent/dev-approval-scenario.ts)) emits ONE echo tool call
through the REAL registry.
[`runDevApprovalScenario()`](../../packages/core/src/agent/agent-service.ts) is its only caller and holds lock 1.

## Why not one lock

A single environment variable would be enough for the service, but the host still needs _some_ way for a developer to
pull the trigger, and every candidate for that channel is a path a normal user could touch:

- a command would put it on the protocol, and the protocol is what the renderer sends;
- a UI control would put a button in front of a user;
- a settings toggle would put it in a file the user edits.

All three are excluded by the "no settings toggle a normal user could hit" requirement, so the trigger is a
localhost-only debug port that exists only when a second variable names it. Both variables must be set by a person who
is deliberately running a dev session.

## Why the gate is fail closed and read at call time

`isDevToolsEnabled()` takes the environment as a parameter defaulting to the real one. That is what lets a test flip
the gate without touching the process, and it means the answer is always the current one rather than whatever the
environment happened to hold when the module was first imported.

`@kleio/core` compiles against `"lib": ["ES2023"]` with no Node types, so the module declares the one global it needs
(`process`) structurally rather than adding `@types/node` to the package — the same reason
[`approvals.ts`](../../packages/core/src/approvals/approvals.ts) takes `scheduleTimer` from its host instead of naming
`setTimeout`.

## What this is NOT

Recorded here because the line is easy to blur later:

- It is **not** the Part 2b machinery. No `defineTool`, no `tools.run` ordering, no `maxSteps` loop, no
  `takeGuidance`, no AI-SDK-vs-hand-rolled tool-call parsing, no tool-call UI. The scenario is one function that calls
  one tool once.
- It **never answers** an approval. Nothing on the path calls `approvals.answer()`; the request stays pending until a
  real user action in the UI decides, or the core's own expiry/cancellation does. There is no auto-approve shortcut in
  the shipped code path, and the tests assert the request is still pending after the scenario returns.
- The safety invariant is untouched: the echo tool still goes through the real registry, and no test or script bypasses
  the gate.

## How to enable it

```sh
KLEIO_DEV_TOOLS=1 KLEIO_DEV_TOOLS_PORT=9333 pnpm run dev
# then, from another terminal:
curl -X POST http://127.0.0.1:9333/dev-approval-scenario
```

The banner appears in the window; Approve / Deny / Defer are the only ways to resolve it.
