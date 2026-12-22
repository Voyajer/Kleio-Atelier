# Decision 020: the `ruleCheck` seam on `ToolDefinition`, and the blocked outcome reusing `denied` (stage 2d fix item 1)

## Context

Stage 2d item 2 built the Always/Never rule machinery (DESIGN.md §7: rules are
per tool, "Never rules beat everything", "Check every command in a compound
line"). The first implementation consulted the rules INSIDE the tool's `run`
body, after the approval request had already been registered. That shape has a
structural flaw the fix-pass tests caught:

- **A check that lives inside `run` cannot short-circuit approval.** By the
  time `run` executes, the banner is already on screen and the request is
  already pending. A Never-matched command would still ASK — and the user
  could approve it, which DESIGN.md §7 forbids ("Never rules beat everything"
  means refused, not "refused unless the user ignores their own rule"). The
  fix-pass test suite pinned this as a real bug: a blocked call must never
  reach the approval registry at all.
- **The check needs the VALIDATED input**, not the raw call — the same place
  `approvalText` and `ruleSuggestion` already sit (decision 012's seam rules).

The tool registry (`tools.run`) is also at the pre-existing 48-complexity
warning, so the seam must not make it worse.

## Decision (a): `ruleCheck` is a method on `ToolDefinition`, consulted by the registry BEFORE the approval request

`ToolDefinition` gains ONE optional method
([`tools.ts`](../../packages/core/src/tools/tools.ts)):

```ts
ruleCheck?(input: z.infer<I>):
  | { outcome: 'always'; note: string }
  | { outcome: 'blocked'; note: string; words: string[] }
  | { outcome: 'ask' }
  | undefined;
```

- The registry calls `tool.ruleCheck?.(validated.data)` in the §6 order —
  after find-and-validate, BEFORE the approval block. A call whose check says
  `always` runs WITHOUT asking and carries the check's `note` as the result's
  note, so the chat shows the visible "ran under rule X" line (DESIGN.md §7's
  "the user sees what happened and why" requirement).
- A check that says `ask` — including an unparseable command
  ([`command-parser.ts`](../../packages/core/src/approvals/command-parser.ts):
  `$(...)`, backticks, writing redirects, assignment prefixes) — or no check at
  all, asks exactly as before. The seam never ADDS an ask that rules would not
  produce.
- `undefined` means "this tool does not consult rules" (the pre-2d behaviour,
  unchanged for tools that do not opt in).
- The check only READS the tool's rule store. Creating, editing and deleting
  rules travel through the rule COMMANDS
  ([`commands.ts`](../../packages/protocol/src/commands.ts): `create-rule`,
  `edit-rule`, `delete-rule`, `list-rules`), which no tool can reach — the same
  structural argument as decision 018(f) for the working folder.

## Decision (b): `blocked` refuses WITHOUT an approval request, reusing the `denied` status

The blocked branch lives in ONE helper,
[`blockedResultFor`](../../packages/core/src/tools/tools.ts), called by `run`
before the approval block:

- The registry returns `{ status: 'denied', output: 'Not run: blocked by the
  user\'s Never rule "<words>"' }` — the rule's words space-joined, no
  workaround suggested — and registers NOTHING. There is no `requestId`, no
  banner, no pending request to clean up.
- The status REUSES the existing `denied` status rather than adding a new one.
  Rejected alternatives:
  - **A new `blocked` status** — the loop, the UI store and the history all
    switch on status; a new value would need a new branch in every one of them
    to render something the `denied` line already renders honestly. The
    blocked case IS a denial (the user's stored decision denied it), so the
    existing status is the accurate one.
  - **Asking anyway and letting the user override** — that is the bug this
    decision fixes. DESIGN.md §7 is explicit: Never rules beat everything.
- The refusal is final: the test
  (`tools.test.ts`, "a blocked check cannot bypass approval: the refusal is
  final, not a banner") pins that no user answer changes the outcome — the
  call never reaches the registry, so there is nothing to answer.

## What this is NOT

- Not a change to the §6 order (validate → rule check → ask → run → trim):
  the rule check is inserted between validate and ask, and every other step is
  untouched.
- Not a way for a tool to skip approval on its own: `ruleCheck` returning
  `always` only happens when the user THEMSELVES created an Always rule that
  covers the command (word-wise, decision 021/022's matching rules). A tool
  cannot fabricate the outcome — the store is the single source, and the store
  is written only by UI commands.
- Not the terminal tool's check itself: that mapping
  ([`terminal-tool.ts`](../../packages/core/src/tools/terminal-tool.ts) —
  store never-blocked → blocked, unparseable → ask, the WHOLE command line
  checked) is decision 021's subject; this decision fixes the seam's shape and
  where the check runs.

## Consequences

- `ToolDefinition` gains one optional method; `tools.run` grows one call site
  (`blockedResultFor` before the approval block) so its complexity does not
  increase beyond the pre-existing warning.
- Tests pin all three outcomes at the registry level
  (`tools.test.ts`, "the ruleCheck blocked outcome (stage 2d fix item 1)"): a
  blocked call is refused with the exact text `Not run: blocked by the user's
  Never rule "rm -rf"` and no `requestId`; the tool's `run` is never executed
  for a blocked call; and no approval request is ever registered.
- The terminal tool is the first implementer: its `ruleCheck` maps the store's
  `check()` outcomes (`rules.ts`: `never-blocked` → `blocked`, `always` →
  `always` with the "ran under rule X" note, everything else → `ask`) and
  checks the WHOLE command line, so a compound line is blocked when ANY of its
  commands matches a Never rule.
- The real-window proof (`verify-2d-window.mjs`, check `never-block`, harness
  contract per decision 019) observed the blocked line with NO banner in the
  built app.
