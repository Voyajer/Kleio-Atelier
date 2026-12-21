# Decision 012: the approval-box customization seam, and diff integrity for file_edit (stage 2c item 2)

## Context

`tools.run` hardcodes what the approval box shows (tools.ts, the approval
block): `summary = 'Run tool "<name>": <description>'` and
`exactAction = JSON.stringify(validated input)`. That is right for a tool
whose input IS the action (the echo tool echoes a string), and wrong for two
tools coming in stage 2c:

1. **The terminal tool (item 2, this task).** DESIGN.md §7 fixes the rule:
   "exact action first and prominent", and `exactAction` is "the literal text
   that will run" (STAGE-2.md 2a item 4). For `terminal.run` the thing that
   runs is the COMMAND TEXT — not a JSON object `{terminalId, command}` that
   merely contains it. The user must approve exactly the bytes that will be
   written to the shell; a JSON wrapper invites the "what actually runs?"
   question the box exists to answer. The summary must still identify the
   tool and the action (`terminal run`), because one tool serves seven
   actions and the box should say which one.
2. **file_edit (item 6, later).** Its approval must show a DIFF computed in
   core at request time, and the edit must apply only if the file is still
   byte-identical to what the diff was computed from. The approval text is
   not the whole story for that tool — the diff and the edit carry an
   integrity relationship — so the decision file fixes the rules now and
   item 6 honours them.

`tools.run` is also at the pre-existing 48-complexity warning already; the
seam must not make it worse.

## Decision (a): the `approvalText` seam — IMPLEMENTED in this task

`ToolDefinition` gains ONE optional method:

```ts
approvalText?(input: z.infer<I>): { summary: string; exactAction: string };
```

- `tools.run`, in the approval block, computes the approval's `summary` and
  `exactAction` through ONE helper (`approvalFieldsFor`) instead of the two
  hardcoded expressions. The helper is the whole seam: when the tool has
  `approvalText`, its composed fields are used verbatim; when it does not,
  the OLD expressions are returned unchanged (the regression guard test pins
  this).
- `tools.run` itself does not grow: the two hardcoded lines become one call,
  so its cognitive complexity does not increase (the pre-existing 48-warning
  stays the pre-existing 48-warning; no rule is disabled, no new warning is
  added).
- The method receives the VALIDATED input (the same value `run` receives).
  It is pure — it composes text, it never acts, never touches the registry,
  and it runs BEFORE the request is registered. A tool that needs the diff
  at request time (file_edit) computes it here and stashes it for `run`; the
  stashing is item 6's problem, decided there, not here.
- The seam composes TEXT only. It cannot change WHAT runs, WHETHER an
  approval is required, or the approval order — `approval: 'always'` still
  means every call asks, and the §6 order (validate → ask → run) is untouched.
  A tool cannot use the seam to smuggle an action past the box: what the box
  shows is what the tool claims it will do, and the tool is bound by the
  registry's own rules (approval, timeout, envelope) regardless.

Chosen name: `approvalText`. Alternatives considered and rejected:

- A `summary`/`exactAction` field pair on the definition — static text cannot
  describe a per-call action (the command differs per call).
- A callback registered outside the definition — a second place to audit for
  what the box shows; the definition is the one object a reviewer reads.
- Overloading `description` — the description is what the MODEL sees in the
  tool list; the approval box is what the USER sees. Conflating them would
  make the model's tool list change when the box's wording changes.

## Decision (b): file_edit diff integrity — a COMMITMENT item 6 must honour

Not implemented in this task. Recorded here so item 6 follows fixed rules
instead of inventing its own:

1. **The diff is computed in CORE at request time**, from the file's current
   bytes, and shown in the approval box (`exactAction`, composed through the
   `approvalText` seam above). The model never computes or transmits the diff
   it wants applied; it transmits the edit, core renders the diff.
2. **The edit applies only if the file is still byte-identical to what the
   diff was computed from.** The diff carries a fingerprint of the source
   bytes (a hash of the whole file, not just the touched region — a
   same-length edit elsewhere must invalidate it). If the file changed on
   disk between the diff and the decision, the edit is REFUSED with a readable
   message telling the agent to re-read; it is never applied and never
   silently re-diffed.
3. **The diff is plain text, never HTML.** It renders inside the existing
   approval banner as text; no markup, no rich rendering, no colour that
   could carry instructions. Tool output is untrusted data — the diff is
   derived from untrusted file content, so it inherits that framing.
4. **The diff is capped.** A long diff is truncated with one honest line
   saying how much was cut (`... diff truncated — N lines not shown ...`),
   the same shape `trimOutput` uses for tool output. A truncated diff still
   shows the whole changed region's context when it fits; only the excess is
   cut.
5. **If the diff is too large to show, the edit is REFUSED**, not shown
   blindly. "Too large" is a documented constant (item 6 chooses it; the cap
   in 4 and the refuse threshold must be the same number or the rule is
   ambiguous). A user cannot approve what they cannot see.
6. The backup-before-edit and changed-on-disk refusal already required by
   STAGE-2.md 2c item 5 are unchanged by this decision; (2) is the approval-
   box half of the same invariant.

## Why not the alternatives (for (b))

1. **Let the model send the diff text.** Rejected: the model could send a
   diff that does not match the edit it asks for, and the box would show
   something other than what runs — exactly the failure mode §7 exists to
   prevent.
2. **Apply the edit and show the diff afterwards.** Rejected: an approval
   that decorates a decision already made is not an approval.
3. **Re-diff at apply time when the file changed.** Rejected: the user
   approved the diff they saw; a re-diff is a different action and deserves
   its own approval. Refusing is the honest outcome.

## What this is NOT

- Not a way to skip approval. The seam composes the box's text; it never
  changes `approval: 'always'`, the §6 order, or the registry's guarantees
  (the agent can never answer its own request; no tool output can imitate a
  user note).
- Not item 6. file_edit is not built here; (b) is a commitment, not code.
- Not a change to the approval protocol. `summary`/`exactAction` already
  travel on `approval-requested`; the seam only decides what fills them.

## Consequences

- `ToolDefinition` gains one optional method; `tools.run`'s approval block
  calls one helper. Both pinned by tests in `tools.test.ts`: a tool WITH
  `approvalText` produces the composed summary/exactAction (the terminal
  tool's `run` exactAction is asserted to be EXACTLY the command text in
  `terminal-tool.test.ts`), and tools WITHOUT it keep the old behaviour.
- The terminal tool is the first user of the seam; `open`, `read`,
  `send_input`, `interrupt`, `close` and `list` compose a literal description
  of the action and its target, and `run`'s exactAction is the command text
  byte for byte.
- Item 6 reads (b) as binding: diff in core at request time, byte-identical
  check, plain text, capped with a "diff truncated" line, refuse when too
  large to show.
