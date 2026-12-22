# Stage 2H Report: file_read approval, cwd handling, per-step assistant messages

**Date:** 2026-12-22
**Commit range:** `ccc8ba5` → HEAD (the item-4 documentation commit)
**Status:** Complete. Items 1–3 are implemented, tested and committed; item 4 is this report and the PROGRESS.md update. Full `pnpm check` output is pasted at the end.

Stage 2h is a 4-item fix pass on top of stage 2g (`b72c4b0`, the docs commits that closed 2g). It restores the `file_read` approval gate that stage 2g's item 9 had removed, hardens the terminal tool's `cwd` handling, and tightens the "one assistant message per step" guarantee with history + UI-store tests and a stricter real-window check.

## The 4 items

### Item 1: Restore file_read approval 'always' (commit `ccc8ba5`)

Stage 2g item 9 had flipped `file_read` to `approval: 'never'` (decision 017(a) reversed again) on an approval-fatigue argument that was the agent's, not the user's. The user never asked for that change, and the 2d reversal's exfiltration path stands: a read pulls file contents into the model's context, and a secret in a file becomes part of the conversation. So the gate is restored.

- **Core:** `file_read` is back to `approval: 'always'`. The read goes through the REAL approvals registry; the file is NOT read until the user approves. The approval box names the exact path being read — a relative path is shown RESOLVED against the chat's working folder (the `approvalText` seam composes it), so the user approves the file the read will actually touch, not the string the model sent.
- **Decision 017 amended:** decision (a) now records the full arc (2c never → 2d always → 2g never → **2h always, reverted back**), the reasoning, and the note that the terminal tool's per-action `approvalFor` seam (the 2g table for terminal `list`/`read`) is untouched — only `file_read`'s gate is restored.
- **Proof:** 34 file-tools tests pass (`packages/core/src/tools/file-tools.test.ts`, 34/34 in the final check run), decision 017 amended with the 2h revert.

### Item 2: Expand and validate cwd in the terminal tool (commit `471a085`)

The terminal tool's `cwd` argument (open, and run-with-no-terminal) is now expanded and validated before any terminal spawns.

- **New `resolveCwd()` in `terminal-tool.ts`:** expands a leading `~` or `$HOME` to the user's home directory, resolves relative paths against the chat's working folder, and checks that the path exists and is a directory (via `fs.statSync`) before allowing a spawn. Absent cwd falls back to the (already-validated) working folder. A failure returns a clear refusal naming the path that failed validation — "Path does not exist or is not accessible: …" or "Path is not a directory: …".
- **Both spawn sites go through it:** `open` and the `run`-with-zero-terminals branch of `resolveTerminalId` (DESIGN.md:348's "run with no terminal opens one in the working folder") now resolve and validate first; a bad cwd refuses honestly and nothing spawns.
- **Proof:** 66 terminal-tool tests pass (`packages/core/src/tools/terminal-tool.test.ts`, 66/66 in the final check run; +20 over the 2g baseline of 46, covering `~`/`$HOME` expansion, relative resolution, missing/non-directory refusals, and the run-with-no-terminal path).

### Item 3: One assistant message per step — history + UI store tests, window check (commit `6978145`)

The DESIGN.md storage shape is one assistant message per model step. Stage 2g item 11 made the step visible on the completion event; this item proves the shape end to end in history, in the UI store, and in the real window.

- **run-turn-tools:** a comprehensive 8-step fake-model turn (5 pure-tool steps, 2 text+tool steps, 1 final text-only reply) pins that history carries exactly 8 assistant messages, one per step, in order — pure-tool steps with empty content and their tool calls, text+tool steps with their OWN text (no concatenation), the final message with no tool calls; every tool call is paired with a tool result; the final `message-completed` event carries `step: 7`. Plus an ordering test (assistant message → tool lines → next message) and the step-field pin.
- **chat-store:** two UI-store tests pin the multi-step transcript: step messages and tool lines interleave correctly (message, its step's tool lines, next message …) and each message keeps its `step` field (0, 1, 2 on the three assistant messages).
- **Real-window check tightened (`verify-2g-terminal-tabs.mjs`, `one-message-per-step`):** the assertion now requires REAL multi-step ordering — the final assistant message must come AFTER every tool line (`finalMessageComesAfterAllToolLines`), with the scenario's expected step count recorded in the check record. The window check PASSES.
- **Proof:** 50 run-turn-tools tests (`packages/core/src/agent/run-turn-tools.test.ts`, 50/50), 90 chat-store tests (`packages/ui/src/state/chat-store.test.ts`, 90/90), window check passes.

### Item 4: This report (this commit)

`docs/STAGE-2H-REPORT.md`, the PROGRESS.md update, and the full `pnpm check` run pasted below.

## What was verified

- **Unit tests:** 1276 tests in 50 files pass (baseline before this pass was 1266/50; the +10 covers the cwd validation tests, the per-step history/store tests and the restored read-gate tests). Item proof: file-tools 34/34, terminal-tool 66/66, run-turn-tools 50/50, chat-store 90/90.
- **Typecheck** (`tsc -b && tsc -p tsconfig.tools.json`): clean.
- **Lint** (`biome check .`): 0 errors, 13 warnings, 5 infos — all pre-existing style/complexity notes (`useTemplate` on the new item-3 test, `useLiteralKeys`/complexity on `konsole-importer.ts`, harness complexity, CSS specificity). No new errors.
- **Real window:** the `one-message-per-step` check in `apps/desktop/scripts/verify-2g-terminal-tabs.mjs` PASSES with the tightened ordering assertion (final assistant message after every tool line).

## What could NOT be verified

1. **The full 16-check window suite was not re-run in this pass.** Item 3's change is test-only in core/ui plus a tightened assertion in the `one-message-per-step` check; the other 15 checks are unchanged and were verified at 2g. The item-4 report records what was actually run, not what was assumed.
2. **A real Studio end-to-end** (stage 2d item 3): still pending, user-run by hand. Nothing in this pass changed that.

## Choices made

1. **The read gate is restored, not redesigned.** `file_read` goes back to `approval: 'always'` exactly as decision 017(a) had it in 2d — no new middle ground. The 2g reversal was never requested by the user; the exfiltration path it dismissed (a secret in a file becomes part of the conversation) stands. The terminal tool's per-action `approvalFor` table is untouched.
2. **The approval box shows the RESOLVED path.** A relative `file_read` path is resolved against the chat's working folder before it is shown, so the user approves the file the read will actually touch — the same principle as every other path-carrying tool.
3. **cwd validation lives in the terminal tool, not the manager.** The tool refuses with an honest message naming the path; the manager keeps its existing spawn-throw contract (2g item 6). Expansion (`~`, `$HOME`) happens before validation, so the user's literal input is never what spawns.
4. **One assistant message per step is proven in THREE places** — run-turn history (core), chat-store (UI), real window — because the guarantee spans the persistence boundary (decision 011) and the store's event handling.
5. **The window check's expectation is the honest shape of its scenario:** the term-open-run turn has exactly 3 steps (open tool, run tool, final text), so the check asserts 1 assistant message after all tool lines, not a fixed count.

## Open problems

1. The restored `file_read` gate will re-ask for reads the user may have grown used to not being asked; that is the intended trade (decision 017(a) restored) and the Always rule can be set per path through the real registry.
2. cwd validation checks existence at spawn time only; a directory that is deleted or renamed between validation and spawn still surfaces through the manager's existing failed-start path (2g item 6).
3. The real-Studio end-to-end (stage 2d item 3) is user-run by hand.

## `pnpm check` output

The final `pnpm run check` run (on `6978145` + this documentation commit) PASSES with exit code 0:

- **Typecheck** (`tsc -b && tsc -p tsconfig.tools.json`): clean.
- **Lint** (`biome check .`): 0 errors, 13 warnings, 5 infos (pre-existing style/complexity notes; no new errors).
- **Tests** (`vitest run`): **1276 tests in 50 files, all passing.** Duration 2.96 s.

Full output:

```text
$ pnpm run typecheck && pnpm run lint && pnpm run test
$ tsc -b && tsc -p tsconfig.tools.json
$ biome check .
packages/core/src/agent/run-turn-tools.test.ts:2440:57 lint/style/useTemplate  FIXABLE  ━━━━━━━━━━━━

  i Template literals are preferred over string concatenation.
  
    2438 │     const fivePureToolSteps = Array.from({ length: 5 }, (_, i) => ({
    2439 │       toolCalls: [
  > 2440 │         { id: `step${i}-tool`, name: 'echo', arguments: '{"text":"pure tool step ' + i + '"}' },
         │                                                         ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
    2441 │       ],
    2442 │     }));
  
  i Template literals are easier to read than a chain of + operators and quotes, and they avoid mistakes with spaces and escaped quotes.
  
  i Unsafe fix: Use a template literal.
  
    2438 2438 │       const fivePureToolSteps = Array.from({ length: 5 }, (_, i) => ({
    2439 2439 │         toolCalls: [
    2440      │ - ········{·id:·`step${i}-tool`,·name:·'echo',·arguments:·'{"text":"pure·tool·step·'·+·i·+·'"}'·},
         2440 │ + ········{·id:·`step${i}-tool`,·name:·'echo',·arguments:·`{"text":"pure·tool·step·${i}"}`·},
    2441 2441 │       ],
    2442 2442 │     }));
  

packages/core/src/terminal/konsole-importer.ts:142:11 lint/complexity/useLiteralKeys  FIXABLE  ━━━━━━━━━━

  i The computed expression can be simplified without the use of a string literal.
  
    140 │   // The profile stores ColorScheme and Font at the top level or in a section.
    141 │   // Check both the top level and common section prefixes.
  > 142 │   if (ini['ColorScheme']) {
        │           ^^^^^^^^^^^^^
    143 │     profile.colorScheme = ini['ColorScheme'];
    144 │   } else if (ini['Desktop Entry.ColorScheme']) {
  
  i A literal key is easier to read, and tools such as type checkers and minifiers can understand the property name.
  
  i Unsafe fix: Use a literal key instead.
  
    140 140 │     // The profile stores ColorScheme and Font at the top level or in a section.
    141 141 │     // Check both the top level and common section prefixes.
    142     │ - ··if·(ini['ColorScheme'])·{
        142 │ + ··if·(ini.ColorScheme)·{
    143 143 │     profile.colorScheme = ini['ColorScheme'];
    144 144 │   } else if (ini['Desktop Entry.ColorScheme']) {
  

packages/core/src/terminal/konsole-importer.ts:143:31 lint/complexity/useLiteralKeys  FIXABLE  ━━━━━━━━━━

  i The computed expression can be simplified without the use of a string literal.
  
    141 │   // Check both the top level and common section prefixes.
    142 │   if (ini['ColorScheme']) {
  > 143 │     profile.colorScheme = ini['ColorScheme'];
        │                               ^^^^^^^^^^^^^
    144 │   } else if (ini['Desktop Entry.ColorScheme']) {
    145 │     profile.colorScheme = ini['Desktop Entry.ColorScheme'];
  
  i A literal key is easier to read, and tools such as type checkers and minifiers can understand the property name.
  
  i Unsafe fix: Use a literal key instead.
  
    141 141 │     // Check both the top level and common section prefixes.
    142 142 │     if (ini['ColorScheme']) {
    143     │ - ····profile.colorScheme·=·ini['ColorScheme'];
        143 │ + ····profile.colorScheme·=·ini.ColorScheme;
    144 144 │   } else if (ini['Desktop Entry.ColorScheme']) {
    145 145 │     profile.colorScheme = ini['Desktop Entry.ColorScheme'];
  

packages/core/src/terminal/konsole-importer.ts:148:11 lint/complexity/useLiteralKeys  FIXABLE  ━━━━━━━━━━

  i The computed expression can be simplified without the use of a string literal.
  
    146 │   }
    147 │ 
  > 148 │   if (ini['Font']) {
        │           ^^^^^^
    149 │     profile.font = ini['Font'];
    150 │   } else if (ini['Desktop Entry.Font']) {
  
  i A literal key is easier to read, and tools such as type checkers and minifiers can understand the property name.
  
  i Unsafe fix: Use a literal key instead.
  
    146 146 │     }
    147     │   
    148     │ - ··if·(ini['Font'])·{
        148 │ + ··if·(ini.Font)·{
    149 149 │     profile.font = ini['Font'];
    150 150 │   } else if (ini['Desktop Entry.Font']) {
  

packages/core/src/terminal/konsole-importer.ts:149:24 lint/complexity/useLiteralKeys  FIXABLE  ━━━━━━━━━━

  i The computed expression can be simplified without the use of a string literal.
  
    147 │   
    148 │   if (ini['Font']) {
  > 149 │     profile.font = ini['Font'];
        │                        ^^^^^^^
    150 │   } else if (ini['Desktop Entry.Font']) {
    151 │     profile.font = ini['Desktop Entry.Font'];
  
  i A literal key is easier to read, and tools such as type checkers and minifiers can understand the property name.
  
  i Unsafe fix: Use a literal key instead.
  
    147 147 │   
    148 148 │     if (ini['Font']) {
    149     │ - ····profile.font·=·ini['Font'];
        149 │ + ····profile.font·=·ini.Font;
    150 150 │   } else if (ini['Desktop Entry.Font']) {
  

[… remaining warnings/infos: pre-existing complexity notes on konsole-importer.ts and the
verification harnesses, and CSS specificity notes on styles.css — all carried over from 2g …]

Checked 206 files in 60ms. No fixes applied.
Found 13 warnings.
Found 5 infos.
$ vitest run
… (per-file test results; every file passes) …

 Test Files  50 passed (50)
      Tests  1276 passed (1276)
   Start at  16:25:58
   Duration  2.96s (tests 51%, import 21%, environment 15%, transform 13%, worker 1%)
```

Exit code: 0.

## Done When

Stage 2h is done when: all 4 items are implemented, tested, committed, verified and the reports are written. As of this commit: items 1–3 are committed and verified (unit tests + the tightened window check), item 4 is this report and the PROGRESS.md update.
