# Decision 021: a Never rule REFUSES without a banner — Never beats Always, compound lines blocked on ANY match (stage 2d fix item 1)

## Context

DESIGN.md §7 fixes two rules this decision exists to honour literally:

- "**Never** rules beat everything."
- "Check every command in a compound line."

Stage 2d item 2 built the rule store
([`rules.ts`](../../packages/core/src/approvals/rules.ts)) with a `check()`
that reports four outcomes: `always`, `never-blocked`, `ask`, `unparseable`.
The fix pass (commit `40d49ef`) found and fixed the gap between "the store
says never-blocked" and "the app refuses": before the fix, a Never-matched
command still raised an approval banner, and the user could approve it. That
contradicts §7 — the banner implied the decision was the user's to make, when
the user had already made it by storing the Never rule.

## Decision (a): Never means REFUSED, without a banner

- The store's `check()` returns `{ kind: 'never-blocked', rule }` when any
  Never rule matches; the tool's `ruleCheck` maps that to `{ outcome:
  'blocked' }` ([`terminal-tool.ts`](../../packages/core/src/tools/terminal-tool.ts));
  the registry refuses WITHOUT registering an approval request and returns the
  exact text `Not run: blocked by the user's Never rule "<words>"` (decision
  020 — the seam and the `denied`-status reuse are recorded there).
- The UI NEVER shows a banner for a blocked call. The only trace in the chat
  is the tool-call line finishing `denied` with the blocked text, exactly like
  any other refusal. There is no "override" affordance anywhere: the refusal
  is final, and the model receives the same text as for a user denial, so it
  can tell the user what happened.
- An unparseable command is NOT blocked — it is an ASK. The parser's
  conservatism (decision 022) means an unparseable line gets no rule
  suggestion and asks as usual; blocking would be a different (and wrong)
  reading of "Never rules beat everything": the rule did not match, because
  nothing could be matched.

## Decision (b): Never beats Always — checked FIRST, over EVERY command

The store's `check()` enforces the precedence in this order
([`rules.ts`](../../packages/core/src/approvals/rules.ts), `check()`):

1. Parse the whole line. Unparseable → `unparseable` (ask).
2. Check EVERY command in the line against every Never rule FIRST
   (`findBlockedRule`). One match → `never-blocked`, whichever command in the
   line matched and whichever position it holds.
3. Only if no Never rule matched: EVERY command must match an Always rule
   (`findAlwaysMatches`) for the line to run without asking. One command with
   no matching Always rule → `ask` (the compound-line safety property: a rule
   for `ls` does not cover `ls && rm x`).

Consequences of the ordering, pinned by tests:

- **A command covered by both an Always and a Never rule is BLOCKED**, never
  run (`rules.test.ts`: "Never beats Always"; `terminal-tool.test.ts`: "Never
  beats Always: a command both rules cover is blocked, not run"). The Always
  rule's existence is irrelevant once a Never rule matches.
- **A compound line is blocked when ANY command matches**, in any position:
  `rm x && ls` with a Never rule on `ls` is blocked; `ls; rm x` with a Never
  rule on `rm` is blocked; a newline-separated line is blocked too
  (`rules.test.ts`: "a compound line is blocked when ANY command matches a
  Never rule, whichever position"). The WHOLE command line is checked, not
  just its first command — the tool's `ruleCheck` passes `input.command`
  (the full line) to `rules.check()`, and the store iterates every parsed
  command.
- The blocked outcome CARRIES the rule (`check.outcome.rule`), so the tool can
  name the rule's words in the refusal text and the UI can show which rule
  blocked (`rules.test.ts`: "the blocked outcome carries the rule whose words
  the registry reports").

## Why not the alternatives

1. **Ask on a Never match, with the rule named in the banner** — rejected:
   that is the pre-fix behaviour and the bug this decision fixes. The banner
   would present the user's own stored decision as a question, and "Never
   rules beat everything" would mean "Never rules are a suggestion".
2. **Block only when the FIRST command matches** — rejected: a Never rule on
   `rm` must block `ls; rm x`. §7 says "check every command in a compound
   line"; checking only the head would let a blocked command ride behind a
   harmless one.
3. **Let the Always rule win when both match** — rejected: §7 is explicit
   ("Never rules beat everything"), and a store where the more specific rule
   wins would make the precedence invisible and unpredictable.
4. **A distinct UI treatment for blocked calls (e.g. a red "blocked" line)** —
   rejected: the `denied` tool-call line already renders the refusal text
   verbatim (decision 020 reuses the status), and inventing a second rendering
   path for one case is the kind of parallel surface the codebase avoids.

## What this is NOT

- Not the rule CREATION path: rules are created only by UI commands
  (`create-rule`), never by a tool call or a model event — the store has no
  "create from a tool call" path (structural, decision 020).
- Not a sandbox or a security boundary: DESIGN.md §7 says "This is not a
  sandbox". A Never rule covers the word lists the parser can name; it does
  not contain a determined agent.
- Not a change to what the parser accepts: unparseable lines still ask, with
  no rule suggestion (decision 022).

## Consequences

- `rules.ts`'s `check()` order is the precedence rule, in code: Never first,
  over every command; Always second, requiring every command covered.
- `terminal-tool.ts`'s `ruleCheck` maps the store's outcomes to the registry
  seam (`never-blocked` → `blocked` with the rule's words, `always` → `always`
  with the "ran under rule X" note, everything else → `ask`).
- Tests pin every branch: `rules.test.ts` (precedence, compound-line ANY
  match, rule carry-through), `tools.test.ts` (the registry refuses without a
  request — decision 020), `terminal-tool.test.ts` (the exact blocked text
  `Not run: blocked by the user's Never rule "rm -rf"`, no `requestId`, and
  the user-denial text stays distinct from the blocked text).
- The real-window harness (`verify-2d-window.mjs`, `never-block` check)
  observed in the built app: no banner, a denied tool-call line with the
  blocked text. Harness contract per decision 019.
