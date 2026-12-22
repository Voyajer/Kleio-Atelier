# Decision 022: assignment prefixes are UNPARSEABLE, wrappers are parsed THROUGH, and the broad-prefix list is single-sourced in the protocol (stage 2d fix pass)

## Context

DESIGN.md §7 fixes the parser's contract:

- "Compare whole words: always-approving `pacman -Syu krita` offers
  `pacman -Syu`; `rm -r` must not allow `rm -rf` or `rm -d`."
- "Check every command in a compound line. Ask when unparseable (`$()`,
  backticks, writing redirects)."
- "Warn on broad prefixes (`sudo`, `bash`, `python`). Show and allow editing
  the rule before saving. This is not a sandbox."

The stage 2d fix pass tightened two corners of the parser
([`command-parser.ts`](../../packages/core/src/approvals/command-parser.ts))
and moved one list to its single source:

1. **Assignment prefixes.** `FOO=1 rm x` sets an environment variable for the
   command it prefixes, so the words alone do not determine what runs. Before
   the fix pass the parser could treat such a line as parseable; the fix makes
   every leading `VAR=value` assignment UNPARSEABLE (reason
   `assignment-prefix`), including after a stripped wrapper (`env FOO=1 rm x`
   stays unparseable — the assignment is still an environment change).
2. **Wrappers.** A rule should describe the command that actually runs, not
   the wrapper around it. The parser now strips safe wrappers
   (`sudo`, `env`, `nice`, `ionice`, `doas`, `command`) and parses THROUGH
   argument wrappers (`bash -c '...'`, `xargs`, `find -exec`) so a rule can be
   created from — and matched against — the INNER command.
3. **The broad-prefix list.** DESIGN.md §3 forbids the UI from importing core,
   so the warning list cannot live in core if the UI must read it. Before the
   fix pass it was duplicated (ApprovalBanner had its own copy); the fix pass
   moved it to `@kleio/protocol` with a sync test.

## Decision (a): assignment prefixes are UNPARSEABLE — ask, no rule suggestion

A leading `VAR=value` token makes the whole line unparseable
(`parseSegment` in [`command-parser.ts`](../../packages/core/src/approvals/command-parser.ts),
reason `assignment-prefix`). The store's `check()` maps unparseable → ask
(decision 021), and the tool offers NO rule suggestion for it
(`ruleSuggestionFor` returns `undefined` when the parse fails — the UI shows
no "Always" button). Rationale: the assignment changes the environment of the
command it prefixes, so a word list cannot honestly describe what would run;
guessing would violate the parser's conservative-by-construction rule ("a
false 'unparseable' only costs an extra approval").

Pinned by `command-parser.test.ts`: `FOO=1 rm x` → `assignment-prefix`;
`env FOO=1 rm x` → `assignment-prefix`.

## Decision (b): wrappers are parsed THROUGH to the inner command

Two wrapper classes, handled differently
([`command-parser.ts`](../../packages/core/src/approvals/command-parser.ts)):

- **Strip wrappers** (`sudo`, `env`, `nice`, `ionice`, `doas`, `command`):
  the wrapper only modifies HOW the command runs, not which command it is —
  `sudo rm x` runs `rm x` with elevated rights. The wrapper is STRIPPED and
  the rest is parsed; the wrapper is RECORDED in `ParsedCommand.wrappers` so
  the UI can tell the user "this rule covers the command inside `sudo`". A
  rule of `['sudo']` never matches (sudo is not the command that runs); a
  rule of `['rm']` matches `sudo rm x` — which is correct, because `rm x` is
  what runs.
- **Argument wrappers** (`bash`, `sh`, `zsh`, `fish`, `dash`, `xargs`, and
  `find`'s `-exec`/`-execdir`/`-ok`/`-okdir` flags): the real command is an
  ARGUMENT. `bash -c 'rm x'` parses THROUGH to `rm x`; a rule can never be
  created from the wrapper's own words. An argument that cannot be parsed
  makes the whole line unparseable (`wrapper-argument-unparseable`) —
  `bash -c "$(rm x)"` is caught by the raw-text substitution scan first
  (`command-substitution`), and `bash script.sh` (no `-c`) is unparseable
  because it runs a script, not a command this parser can name.

The inner command's words are what `ruleMatches` compares against, so rules
always describe the real command. Benign prefixes (`!`, `time`) are dropped
the same way — they modify how the command runs, not which command it is.

Pinned by `command-parser.test.ts` ("wrappers: parsed through or asked"):
`sudo rm x` → words `['rm','x']`, wrappers `['sudo']`; a rule over the inner
command matches; a rule over `sudo` does not; `env ls -la` → wrappers
`['env']`; `bash -c "rm x"` → parses through; empty or unparseable inner
commands → unparseable; `find -exec` parses through while a bare `find` does
not.

## Decision (c): the broad-prefix list is ONE source — `@kleio/protocol`

`BROAD_PREFIXES` and `isBroadPrefixRule` live in
[`commands.ts`](../../packages/protocol/src/commands.ts) as a plain `as const`
tuple plus one tiny pure function. Why:

- DESIGN.md §3: `ui` imports `@kleio/protocol` only. Before this, the list was
  duplicated in ApprovalBanner and the new Settings rules section would have
  duplicated it again — two lists that can drift is a warning that can be
  wrong.
- The core's parser re-exports it as a Set for its own membership checks
  (core imports protocol, never the reverse), and
  [`command-parser.test.ts`](../../packages/core/src/approvals/command-parser.test.ts)
  asserts the two lists are EQUAL — that assertion is the sync guarantee, not
  a convention.
- A tuple, not a Set: the protocol carries shapes and data, not behaviour; a
  tuple is what a test can compare element-wise. Callers that want membership
  build their own Set (the parser and the banner do).

A broad rule is NOT refused (the user may genuinely want `sudo pacman -Syu`),
but the UI must warn before saving it — and a rule covering the command
INSIDE a wrapper still warns about the wrapper, because the user is
approving something that runs `sudo`/`bash`/… (`needsWrapperNote` in
`command-parser.ts`; pinned by the test "a rule covering the command INSIDE a
wrapper still warns about the wrapper").

## Why not the alternatives

1. **Treat `FOO=1 rm x` as parseable with the assignment dropped** —
   rejected: the assignment changes what the command does; a rule of `['rm']`
   would cover a command whose behaviour the rule cannot describe. Asking is
   the honest outcome.
2. **Refuse broad rules outright** — rejected: §7 says WARN, and the user may
   genuinely want `sudo pacman -Syu`. The warning names the risk; the decision
   stays the user's (shown and editable before saving, per §7).
3. **Keep the list in core and have the UI fetch it** — rejected: the UI has
   no channel to core for a static list, and DESIGN.md §3's boundary makes
   protocol the only shared home. A test-enforced sync is cheaper and honest.
4. **Parse wrappers by running the command** — obviously rejected: the parser
   never executes anything; it reads text.

## What this is NOT

- Not a sandbox: DESIGN.md §7 says so explicitly. Parsed-through wrappers
  describe the command; they do not contain it.
- Not glob/brace/history expansion: those are reported unparseable, not
  expanded. Aliases are already off in agent shells
  (`shopt -u expand_aliases`, DESIGN.md addendum).
- Not a change to what counts as a compound line: separators (`&&`, `||`, `;`,
  `|`, `&`, newline) split respecting quotes exactly as before; the change is
  only in what each segment yields.

## Consequences

- `command-parser.ts` gains the `assignment-prefix` reason, the strip/argument
  wrapper tables, and the protocol-sourced `BROAD_PREFIXES` set.
- `commands.ts` (protocol) gains `BROAD_PREFIXES` + `isBroadPrefixRule` as the
  single source; the parser re-exports; the UI imports the protocol.
- Tests pin every branch: `command-parser.test.ts` (assignment prefixes,
  wrapper parse-through, wrapper-argument-unparseable, the broad list export,
  and the core↔protocol list-equality sync test), `rules.test.ts` (unparseable
  → ask, decision 021).
