# Stage 2d Report: Rules, Doctor, End to End

**Date:** 2026-12-21 (initial pass) + 2026-12-21 (fix pass) + 2026-12-22 (doctor CLI follow-up)
**Commit range:** `0cff690` → `2ab3af6` (initial pass `0cff690` → `fcc4e7b`, fix pass `40d49ef` → `2ab3af6`); the doctor CLI follow-up is the commits after `2ab3af6`
**Status:** Stage 2d is complete except the end-to-end run against the real Studio, which is pending: user runs it by hand. Everything else below was run and observed, not expected. Known-unverified caveats are listed under "What could NOT be verified" and are small.

> **Correction (2026-12-22):** the fix pass claimed "`pnpm kleio -- doctor` runs the seven real checks; on this machine all pass". That claim was WRONG and is retracted below. On the final tree the CLI could not run at all: [`cli.ts`](../apps/desktop/src/main/cli.ts) imported `./doctor.js` while the source file is [`doctor.ts`](../apps/desktop/src/main/doctor.ts), and `node --experimental-strip-types` does not map `.js` to `.ts`, so the command died with `ERR_MODULE_NOT_FOUND` before any check ran. A second defect hid behind it: the doctor imported `node-pty` at module scope, so even a fixed import would have probed the native addon under the shell's plain Node ABI instead of the app's Electron ABI (decision 011). Both are fixed by the doctor CLI follow-up (decision 025), and the follow-up also found a third defect: the CLI never passed a settings path, so the model-server check could never read the app's saved settings. See "Doctor CLI follow-up (2026-12-22)" below.

## What was built

### Initial pass (2026-12-21)

#### Item 1: file_read approval (commit `0cff690`)

Reversed decision 017(a): `file_read` now asks for approval like all other file tools. The tool's `approval` field changed from `'never'` to `'always'`.

#### Item 2: Always/Never rules (commits `2cc8b2a`, `cc21ded`, `1563603`, `f89708a`, `3c9eb01`)

- **Command parser** ([`command-parser.ts`](../packages/core/src/approvals/command-parser.ts)): parses compound lines (`&&`, `||`, `;`, `|`, `&`, newline), detects unparseable input (`$()`, backticks, writing redirects, assignment prefixes).
- **Rule store** ([`rules.ts`](../packages/core/src/approvals/rules.ts)): `createRuleStore` with list/create/edit/remove/check/replace; `Rule = {id, words, decision: 'always'|'never', tool, createdAt}`; ids are `rule-N` monotonic; Never rules beat Always.
- **Protocol commands**: `create-rule`, `edit-rule`, `delete-rule`, `list-rules`, `apply-rules` (with `{rules}` or `{rulesProblem}`), `rules-load-failed` event, `ruleSuggestion` field on `approval-requested`.
- **ruleCheck seam** in the tool registry ([`tools.ts`](../packages/core/src/tools/tools.ts)): consulted with the VALIDATED input, before the approval request. The initial implementation of this seam had a real bug found by tests: a rule check inside `run()` could not short-circuit approval, because the registry asks BEFORE calling `run()`.
- **Desktop rules file store** ([`rules-store.ts`](../apps/desktop/src/main/rules-store.ts)): atomic write at mode 0600, schema-validated, corrupt file → problem, never a crash.
- **UI**: ApprovalBanner "Always" button with an editable dialog and broad-prefix warning; `ChatStore` rule management (`loadRules`, `createRule`, `editRule`, `deleteRule`); wired through ChatView and App.

#### Item 3: Doctor (initial, commit `3e5d42e`)

CLI `pnpm kleio -- doctor` plus a Settings "System Checks" section. The first implementation's checks were partly stubs (see fix item 3 — replaced).

#### Item 4: README updates (commit `fe7269d`)

Added "Terminal and approvals" (rules, word-wise matching, broad-prefix warnings, rules file location) and "Doctor" sections.

#### Item 5: Real-window verification script (initial, commit `fcc4e7b`)

Created `apps/desktop/scripts/verify-2d-window.mjs` (467 lines) following the 2c pattern. Typechecked but NOT RUN in the initial pass (see fix item 4 — rewritten and run).

#### Item 7: Documentation

`docs/STAGE-2D-REPORT.md` written with pasted `pnpm check` output.

### Fix pass (2026-12-21, commits `40d49ef` → `2ab3af6`)

The user reviewed the initial pass and listed six fix items. Items 1–5 are done and committed; item 6 (the real-Studio e2e) is pending, user-run by hand.

#### Fix item 1: Never rules block without a banner (commits `40d49ef` + `f36a7cb`)

`f36a7cb` is only a biome format fix to this report file (the format error was pre-existing at HEAD).

- The ruleCheck seam ([`tools.ts`](../packages/core/src/tools/tools.ts)) gained a `blocked` outcome. When a rule check returns `blocked`, the registry refuses WITHOUT registering an approval request and returns `{status: 'denied'}` with the exact text `Not run: blocked by the user's Never rule "<words>"` — the matched rule's words space-joined. The existing `denied` status is reused rather than adding a new one; a new status would have needed a new render branch in the loop, the UI store and the history for what the denied line already renders honestly. There is no "override" affordance anywhere: the refusal is final. Recorded in decision 020.
- The terminal tool's `ruleCheck` ([`terminal-tool.ts`](../packages/core/src/tools/terminal-tool.ts)) maps the store's `check()` outcomes: `never-blocked` → `blocked`, unparseable → `ask`, and checks the WHOLE command line, so a compound line is blocked when ANY of its commands matches a Never rule (decisions 020/021).
- Precedence, pinned by tests: Never is checked FIRST over every command; a command covered by both an Always and a Never rule is blocked, never run; Always requires EVERY command in a compound line covered, or it asks.
- **Parser level: no change needed.** The fix-pass audit checked whether the parser needed changes for the blocked outcome and it did not — unparseable already meant "ask" and the store already reported `never-blocked`. Stated honestly: this part of the fix item was verification, not modification.
- Tests: store level ([`rules.test.ts`](../packages/core/src/approvals/rules.test.ts)), tool level ([`terminal-tool.test.ts`](../packages/core/src/tools/terminal-tool.test.ts), [`tools.test.ts`](../packages/core/src/tools/tools.test.ts) — "a blocked check cannot bypass approval: the refusal is final"), loop/history ([`run-turn-tools.test.ts`](../packages/core/src/agent/run-turn-tools.test.ts) — reads `history.snapshot()` itself), UI ([`chat-view.test.tsx`](../packages/ui/src/features/chat/chat-view.test.tsx) — a blocked call shows the denied line, NEVER a banner). **1087 tests green at `40d49ef`.**
- Real-window proof: the `never-block` scenario of the rewritten verify script (fix item 4) observed in the built app: no banner, a denied tool-call line with the blocked text (screenshots `kleio-2d-09-never-picked.png`, `kleio-2d-10-never-blocked-no-banner.png`, `kleio-2d-11-denied-line.png`).

#### Fix item 2: Rules management UI in Settings (commit `6ff40a5`)

- **Rules section in [`SettingsForm.tsx`](../packages/ui/src/features/settings/SettingsForm.tsx):** a list of all rules (tool, words, Always/Never badge), a per-row broad-prefix warning, edit (words + decision) in place, delete, and an honest empty state.
- **BROAD_PREFIXES single-sourced in @kleio/protocol** ([`commands.ts`](../packages/protocol/src/commands.ts) exports `PROTOCOL_BROAD_PREFIXES` + `isBroadPrefixRule`, decision 022(c)): the core parser re-exports it as a Set and a core↔protocol sync test asserts the two lists are EQUAL — a test-enforced guarantee, not a convention. The duplicate copy in ApprovalBanner's dialog was DELETED; the banner imports the protocol's list. DESIGN.md §3 forbids the UI importing core, so protocol is the only shared home.
- `App.tsx` wires `store.loadRules()` / `editRule` / `deleteRule` to the new section.
- **Deviation, recorded:** DESIGN.md §10 lists a Rules PAGE among the UI pages. Per the user's instruction, the rules management lives in Settings for 2d. Decision 023 records this so it is not treated as an oversight; when the §10 pages land, the section can move as a pure UI move (commands, store and file are unchanged by it).
- Tests: 8 settings tests + 2 protocol tests + 1 parser sync test. **1098 tests green.**

#### Fix item 3: Doctor runs real checks (commit `1e60c05`)

- Shared module [`apps/desktop/src/main/doctor.ts`](../apps/desktop/src/main/doctor.ts) with **7 REAL checks**, each probing the real thing (decision 024):
  1. Node ≥ 20 (reads `process.version`; fix `pacman -S nodejs`)
  2. Keyring **actually probed** — `dbus-send` GetSecrets through an injected exec seam; service-exists lookup only, no secret read (fix `pacman -S kwallet` + `systemctl --user start plasma-kwalletd`)
  3. Bash present — `which bash`, reports the path (fix `pacman -S bash`)
  4. node-pty **actually imported** — touches the real import, reports the load error (fix `pnpm install`)
  5. `XDG_RUNTIME_DIR` set **and the control socket answers** — bounded harmless probe (fixes name the real cause)
  6. socat present (fix `pacman -S socat`)
  7. Model server reachable **and a model detected** — reads the saved config read-only, fetches `/models`, requires a non-empty `data` array; never prints the API key
- Exact Arch fix command per failure. Read-only: never installs, never writes, never prints secrets.
- **ONE implementation shared by CLI and Settings:** the CLI (`pnpm kleio -- doctor`) calls `runAllChecks()` directly; the Settings page runs the SAME module through IPC (`kleio:doctor-run`). A renderer-side reimplementation could not run the probes and would drift; parity requires one implementation.
- Injectable seams (`DoctorOptions`: runtimeDir, nodeVersion, execSyncImpl, loadNodePty, settingsPath, fetchImpl, secretBackendName, checkControlSocket) — unit tests touch no real bus, pty, server, keyring or file.
- **The old stubs are gone:** node-pty and model-server were hardcoded `ok:true`; the keyring check was DBus-env-only. All three now probe.
- The `key={index}` lint warning in the doctor results list is fixed (`key={check.name}`).
- Tests: [`doctor.test.ts`](../apps/desktop/src/main/doctor.test.ts) pins every check's pass and fail paths with fakes. **1098 tests green.**

#### Fix item 4: verify-2d-window run for real (commit `b5be2ea`)

The script was **REWRITTEN (~1570 lines)** on the 2c harness shape (decision 019's contract) and **RUN for real** on this machine:

- X11 launch on `DISPLAY=:1` (`--ozone-platform=x11 --no-sandbox`, `XDG_SESSION_TYPE=x11`, `env -u ELECTRON_RUN_AS_NODE`); readiness polls on `/v1/models` and `/json`; one Electron process per scenario with a fresh temp HOME/runtime/data.
- **Rect-driven real clicks** — element bounding rects through CDP, no approximate coordinates.
- Assertions on **DOM + rules.json only** — never `window.__kleio_store` (the harness must not need app internals; decision 019).
- A `note` field was added to `tool-call-finished` (protocol → run-turn → chat-store → `ToolCallLine` with `data-testid="tool-call-note"`) so the "ran under rule" line is observable in the DOM.
- **4 new fake-server scenarios** in [`e2e-fake-tools-server.ts`](../scripts/e2e-fake-tools-server.ts) with 5 new tests: `sudo-approval`, `always-run`, `never-block`, `rules-manage`.

**ALL 7 SCENARIOS PASS** (observed, with screenshots in `/tmp/kleio-2d-shots/`, `kleio-2d-01-sudo-run-banner.png` … `kleio-2d-19-doctor-results.png`):

1. **always-dialog** — a `sudo echo sudo-ok` call raises the banner with Always; the dialog opens with editable words; the broad-prefix warning shows for `sudo`; sudo is never run while deciding.
2. **rule-save** — an Always rule saved through the dialog appears in the rules list and in rules.json on disk.
3. **always-run** — the same command later runs with NO banner, and the visible note reads `ran under Always rule "echo always-rule-ok" (id rule-1) — no approval needed`.
4. **never-block** — no banner; the tool-call line finishes denied with the exact blocked text; the rule persists.
5. **rules-manage** — list/edit/delete through real clicks and keys.
6. **rules-restart** — a rule survives an app kill + relaunch with the same temp HOME (the persistence proof).
7. **doctor** — all 7 check names render in Settings System Checks.

**Findings fixed by running** (these only surfaced by actually running the script):

- The rules.json path/shape assumption: `app.getPath('userData')` resolves to `$HOME/.config/kleio` on this machine, and the file uses the `{rules:[...]}` envelope — the assertion had to match the real path and shape (decision 023 records both).
- The never-block assertion needed the EXPANDED tool line: the denied text is inside the expandable line, so the harness must expand before asserting.

**1109 tests green** after the protocol `note` field and the new fake-server tests.

#### Fix item 5: decisions 020–024 (commit `2ab3af6`)

Recorded in `docs/decisions/`:

- **020** — the ruleCheck seam on ToolDefinition and the blocked outcome reusing `denied`
- **021** — a Never rule REFUSES without a banner; Never beats Always; compound lines blocked on ANY match
- **022** — assignment prefixes are unparseable; wrappers are parsed through; the broad-prefix list is single-sourced in the protocol
- **023** — the rules file is `<userData>/rules.json`, atomic, mode 0600, loaded once at startup; also records the §10 Rules-page deviation (fix item 2)
- **024** — the doctor's scope: seven read-only checks, one shared module run by both the CLI and Settings through IPC

#### Item 6 (original numbering): end-to-end against real Studio

**Status: pending: user runs it by hand.**

Studio was confirmed reachable earlier with Qwen4-35B-A3B loaded at `http://localhost:8888/v1`, but NO end-to-end run was performed by the agent — STAGE-2.md item 3 specifies approving each command by hand, which the agent does not do. To run it:

1. `pnpm dev` to start the app.
2. Settings: base URL `http://localhost:8888/v1`, model `Qwen4-35B-A3B`.
3. Send: "list the files in the working folder and tell me which is largest".
4. Approve each command the agent asks to run; optionally create a rule on one and watch the second run skip the banner (and store a Never rule to watch the block).
5. Observe how the model forms tool calls (streamed deltas, partial JSON) and what fails. Report exactly what the model did.

The automated `verify-2d-window.mjs` drives the app through CDP against the fake server, but the real-model approval steps require human interaction.

## What was verified

Everything below was RUN and OBSERVED, not expected.

1. **`pnpm check` at the final tree**: typecheck green, lint green with 5 known warnings (pasted in full below), **1116 tests in 48 files pass** (the follow-up added one test file with 7 tests; the previous count was 1109 in 47).
2. **Real-window verification (`b5be2ea`)**: all 7 scenarios of `verify-2d-window.mjs` pass against the BUILT app with the fake model server on X11 `:1`; 19 screenshots in `/tmp/kleio-2d-shots/`; the Always flow, blocked flow, rules CRUD, restart persistence and doctor rendering were observed in the real DOM.
3. **Doctor CLI (follow-up, 2026-12-22)**: `pnpm kleio -- doctor` now runs after `pnpm install && pnpm build` and prints all seven checks. On this machine it reports: Node v24.24.0 pass, keyring pass (dbus-send answered), bash pass, **node-pty pass under Electron 45.8.1 / Node 24.24.0** (`kleio -- --version` prints `{"runtime":"electron:45.8.1","node":"24.24.0","nodePty":"1.1.0","electronRunAsNode":true}`), control socket pass, socat pass, and the model-server check passes too — `http://127.0.0.1:8888/v1` is reachable and lists 5 models (first: Qwen4-35B-A3B). **All seven checks pass** on this machine; the earlier run that failed on the control socket was honest machine state (Kleio not running then), and the failed model-server run exposed a real defect (defect 4 below). The previous "all pass" claim is retracted; see the correction at the top.
4. **Studio reachability**: `http://localhost:8888/v1/models` returns 200 with the model list.
5. **Typecheck**: passes, including the rewritten `verify-2d-window.mjs` (`tsconfig.tools.json`) and the new CLI/build/test files.

## Doctor CLI follow-up (2026-12-22)

The fix pass's doctor claim was false, and fixing it exposed four defects. All are fixed, tested and committed; the runtime choice is recorded in [`docs/decisions/025-doctor-cli-runtime.md`](../decisions/025-doctor-cli-runtime.md).

1. **The CLI could not run** (`ERR_MODULE_NOT_FOUND`). `cli.ts` imported `./doctor.js`; the source is `doctor.ts`; `node --experimental-strip-types` does not remap `.js` to `.ts`. Fix: the CLI is now built as a second CJS entry (`out/main/cli.cjs`) by [`electron.vite.config.ts`](../apps/desktop/electron.vite.config.ts), and the root `kleio` script runs [`scripts/run-cli.mjs`](../scripts/run-cli.mjs), which spawns the built bundle with the installed Electron binary and `ELECTRON_RUN_AS_NODE=1`. `kleio --stop` keeps its exact protocol (connect, write `stop\n`, wait for one line) because it is the same built bundle.
2. **The node-pty check tested the wrong runtime.** The doctor imported `node-pty` at module scope, so loading it under plain Node could load a different ABI than the app (decision 011: the addon is rebuilt for Electron's ABI). Fix: the import is lazy (a CommonJS `require` inside the check, with an injectable loader for tests), and the CLI runs under Electron's Node, so the check answers for the runtime the app uses. Proven two ways: the spawned CLI reports node-pty 1.1.0 loaded under `electron:45.8.1`, and a probe that copies the built doctor chunk into a temporary directory with no `node_modules` nearby reports `ok: false` with `Load failed:` and the fix `pnpm run rebuild:native`.
3. **The model-server check could never read the app's settings.** The CLI passed no `settingsPath`, and `checkModelServer` ignored the file when a `fetchImpl` was injected. Fix: `defaultSettingsPath()` resolves `XDG_CONFIG_HOME/kleio/settings.json` (or `~/.config/kleio/settings.json`), the same file the app writes (decision 023), and the injected fetch is now used against the settings file instead of a hardcoded URL.
4. **The model-server check could not read a healthy server's model list.** With the settings file read fixed, the check failed on a healthy server: the saved base URL points at `http://127.0.0.1:8888/v1` (the real Studio), which answers `{object:"list", data:[...]}` (the OpenAI-compatible shape), but the check only read a `models` field and reported "no models listed". Fix: the response is read as `data ?? models ?? []`, so both the real OpenAI shape and the `{models}` shape an injected fake uses work. Pinned by a new test (`doctor.test.ts`) that writes a temp settings file and a `fetchImpl` answering the `data` shape; the check on this machine now reports `Server at http://127.0.0.1:8888/v1 reachable, 5 model(s) detected, first: Qwen4-35B-A3B`.

Tests: [`doctor.test.ts`](../apps/desktop/src/main/doctor.test.ts) (new; 7 tests) — the injected-loader failure path, all seven checks with injected seams, the default settings path, a missing settings file, the OpenAI `data` response shape, the spawned CLI under Electron (version + seven checks + real node-pty), and the real missing-native-module probe. [`build-cli.ts`](../apps/desktop/src/main/build-cli.ts) is the lock-guarded bundle builder the test uses, mirroring `build-core-host.ts`.

## What could NOT be verified (honest caveats)

1. **End-to-end with the real model** — pending: user runs it by hand (item 6 above). No end-to-end run was performed by the agent.
2. **The real kwallet probe** — the doctor's `dbus-send` secret-service probe could not be exercised against a live KDE session's kwalletd in this environment; the check's pass/fail paths are pinned by tests with fakes, and the live probe answered on this machine's D-Bus session, but "works against real kwalletd under a live KDE session" is unverified.
3. **Wayland launch** — the verify script and the doctor's session-dependent checks ran under X11 on `:1`; Wayland launch is untested.
4. **Lint warnings, left as warnings** (AGENTS.md: no silenced warnings to get a pass; none of these were introduced by the fix pass's design choices being hidden — they are reported as-is):
   - `tools.run` in `packages/core/src/tools/tools.ts` — cognitive complexity 59 (pre-existing warning, now 59 after the blocked branch added one call site; not silenced).
   - TWO NEW complexity warnings in the fake-server harness that grew with fix item 4's scenarios: `scripts/e2e-fake-tools-server.ts` at lines 994 (complexity 46, `step2cAsk`) and 1379 (complexity 26, the chat-request handler body). The harness is a test double whose job is to cover many scenarios; refactoring it below the threshold was judged not worth splitting test fixtures, and the warning is left visible.
   - Two pre-existing complexity warnings in `scripts/e2e-fake-tools-server.test.ts` (lines 860 and 1260, 33 and 35) — test helpers, unchanged by the fix pass.

## Choices made

1. **ruleCheck seam with a `blocked` outcome, reusing `denied`** (decision 020): the check runs on the VALIDATED input, before the approval request; a blocked call is refused without registering anything. A new `blocked` status was rejected — every consumer switches on status, and the blocked case IS a denial (the user's stored decision).
2. **Never = refuse, not ask** (decision 021): the pre-fix behaviour (banner + user can approve) contradicted DESIGN.md §7's "Never rules beat everything". Unparseable input is an ASK, not a block — the rule did not match, because nothing could be matched.
3. **BROAD_PREFIXES single-sourced in @kleio/protocol** (decision 022(c)): the UI cannot import core; a protocol tuple plus a core↔protocol equality test is the sync guarantee. The ApprovalBanner duplicate was deleted.
4. **Rules management in Settings, not a §10 Rules page** (decision 023): per the user's instruction; a pure UI move later if the §10 pages land.
5. **Doctor: one implementation shared by CLI and Settings through IPC** (decision 024): the renderer cannot run the probes; parity requires one answer for one machine.
6. **Doctor scope**: seven checks, read-only, exact Arch fix commands, injectable seams so tests never touch the real environment.
7. **verify-2d-window.mjs rewritten on the 2c harness shape** (decision 019 contract): rect-driven clicks, DOM+rules.json assertions, one process per scenario. It does NOT attempt the real-model flow — that is item 6, human-run.
8. **Doctor CLI runs through Electron's Node runtime** (decision 025): the CLI is a built CJS bundle launched with `ELECTRON_RUN_AS_NODE=1`, so node-pty is probed with the app's ABI; the node-pty import is lazy so loading the doctor can never fail before the check reports; `kleio --stop` is unchanged. Rejected: running the TypeScript source under plain Node (wrong ABI, unresolvable `.js` import), a `--doctor` flag on the app (bigger change, same runtime question), bundling node-pty (breaks the native require, decision 011).

## Open problems

1. **Item 6 is the only open stage item**: the real-Studio e2e is pending, user runs it by hand. Everything else in 2d is verified as stated above.
2. **Harness complexity warnings**: the two new warnings in `e2e-fake-tools-server.ts` (and the pre-existing `tools.run` one) remain visible per AGENTS.md. If a future stage splits the fake server into per-scenario modules, they should fall away naturally; silencing them is not an option.
3. **Kwallet-on-live-KDE and Wayland**: noted under "could NOT be verified"; both are environment limits of this machine, not code gaps.

## pnpm check output (final follow-up tree, pasted as run)

The output below is from the final tree after the follow-up commits; the doctor
suite grew by one more test (the OpenAI `data`-shape test) after the first
paste, so the counts here are the ones from the last full run.

```
$ pnpm run typecheck && pnpm run lint && pnpm run test
$ tsc -b && tsc -p tsconfig.tools.json
$ biome check .
packages/core/src/tools/tools.ts:352:11 lint/complexity/noExcessiveCognitiveComplexity ━━━━━━━━━━━━━

  ! Excessive complexity of 59 detected (max: 25).

    350 │     },
    351 │
  > 352 │     async run(call: ToolCall, signal: AbortSignal): Promise<ToolCallResult> {
        │           ^^^
    353 │       const base = { callId: call.id, toolName: call.name };
    354 │       log(`tools.run: start ${call.name} (${call.id || 'no-id'})`);

  i Please refactor this function to reduce its complexity score from 59 to the max allowed complexity 25.


scripts/e2e-fake-tools-server.test.ts:860:12 lint/complexity/noExcessiveCognitiveComplexity ━━━━━━━━━━

  ! Excessive complexity of 33 detected (max: 25).

    858 │    * single tool call per stream, so one entry in practice).
    859 │    */
  > 860 │   function streamedArgs(payloads: string[]): string[] {
        │            ^^^^^^^^^^^^
    861 │     const order: string[] = [];
    862 │     const byId = new Map<string, string>();

  i Please refactor this function to reduce its complexity score from 33 to the max allowed complexity 25.


scripts/e2e-fake-tools-server.test.ts:1260:12 lint/complexity/noExcessiveCognitiveComplexity ━━━━━━━━━━

  ! Excessive complexity of 35 detected (max: 25).

    1259 │   /** The reassembled streamed arguments of the first call in a stream. */
  > 1260 │   function firstStreamedArgs(payloads: string[]): string {
         │            ^^^^^^^^^^^^^^^^^
    1261 │     const order: string[] = [];
    1262 │     const byId = new Map<string, string>();

  i Please refactor this function to reduce its complexity score from 35 to the max allowed complexity 25.


scripts/e2e-fake-tools-server.ts:994:10 lint/complexity/noExcessiveCognitiveComplexity ━━━━━━━━━━━━━

  ! Excessive complexity of 46 detected (max: 25).

    993 │ /** Build the ask for ONE step of a stage 2c scenario. */
  > 994 │ function step2cAsk(
         │          ^^^^^
    995 │   scenario: Scenario,
    996 │   options: Options,

  i Please refactor this function to reduce its complexity score from 46 to the max allowed complexity 25.


scripts/e2e-fake-tools-server.ts:1379:27 lint/complexity/noExcessiveCognitiveComplexity ━━━━━━━━━━━━

  ! Excessive complexity of 26 detected (max: 25).

    1377 │     ) {
    1378 │       void readBody(request)
  > 1379 │         .then(async (raw) => {
          │                           ^^^
    1380 │           chatRequests += 1;
    1381 │           const {

  i Please refactor this function to reduce its complexity score from 26 to the max allowed complexity 25.


Checked 191 files in 51ms. No fixes applied.
Found 5 warnings.
$ vitest run

 RUN  v5.1.2 /home/jon/Documents/Code/Kleio-Atelier

 ✓ apps/desktop/src/main/doctor.test.ts (7 tests) 738ms
   ✓ built Kleio CLI (spawned) (2)
     ✓ runs under Electron Node and reports the real node-pty availability 682ms
 ✓ apps/desktop/src/core-host/node-pty-host.test.ts (6 tests) 532ms
 ✓ apps/desktop/src/core-host/core-host.test.ts (10 tests) 1599ms
   ✓ dev approvals scenario (built host) (3)
     ✓ listens on nothing when KLEIO_DEV_TOOLS_PORT is unset — no way in 325ms
     ✓ refuses and emits nothing when the port is set but the gate is not 312ms
     ✓ emits approval-requested through the real registry when both locks are open 609ms
 ✓ packages/core/src/tools/terminal-tool.test.ts (35 tests) 2337ms
   ✓ terminal tool actions (stage 2c item 2) (7)
     ✓ run TIMEOUT: "still running" with the terminal id, then read returns more, then interrupt works 1002ms
   ✓ history persistence (item 8's rule, applied now) (6)
     ✓ history records the terminal run TIMEOUT result ("still running" + the terminal id), paired (stage 2c item 7) 1004ms

 Test Files  48 passed (48)
      Tests  1116 passed (1116)
   Start at  21:53:02
   Duration  2.86s (tests 44%, import 25%, environment 16%, transform 14%, worker 1%)
```

(The five warnings are the same pre-existing complexity warnings as the fix pass; none were introduced or silenced by the follow-up. `pnpm exec biome check --write` was run on the touched files only; no code semantics changed.)

## Commits

### Initial pass

- `0cff690` — feat(stage-2d): file_read asks for approval (item 1)
- `2cc8b2a` — feat(stage-2d): command parser for Always/Never rules (item 2, part 1)
- `cc21ded` — feat(stage-2d): rule store — Always/Never prefix rules with precedence (item 2, part 2)
- `1563603` — feat(stage-2d): rule protocol commands + agent-service handlers (item 2, part 3)
- `f89708a` — feat(stage-2d): desktop wiring for Always/Never rules (item 2, part 4)
- `3c9eb01` — feat(stage-2d): wire Always/Never rule buttons through ChatView and App (item 2, part 5)
- `3e5d42e` — feat(stage-2d): add doctor command and System Checks section (item 3)
- `fe7269d` — docs(stage-2d): add terminal behaviour and doctor sections to README (item 4)
- `fcc4e7b` — feat(stage-2d): add verify-2d-window.mjs real-window verification (item 5)

### Fix pass

- `40d49ef` — fix(stage-2d): Never rules block without an approval banner (fix item 1)
- `f36a7cb` — chore(docs): biome format STAGE-2D-REPORT.md (pre-existing format error at HEAD)
- `6ff40a5` — feat(stage-2d): rules management UI in Settings (fix item 2)
- `1e60c05` — fix(stage-2d): doctor runs real checks, shared by CLI and Settings (fix item 3)
- `b5be2ea` — fix(stage-2d): run verify-2d-window for real; fix findings (fix item 4)
- `2ab3af6` — docs(stage-2d): record fix-pass decisions 020-024 (fix item 5)

### git log --oneline -12 (at fix-pass HEAD, before this docs commit)

```
2ab3af6 docs(stage-2d): record fix-pass decisions 020-024 (fix item 5)
b5be2ea fix(stage-2d): run verify-2d-window for real; fix findings (fix item 4)
1e60c05 fix(stage-2d): doctor runs real checks, shared by CLI and Settings (fix item 3)
6ff40a5 feat(stage-2d): rules management UI in Settings (fix item 2)
f36a7cb chore(docs): biome format STAGE-2D-REPORT.md (pre-existing format error at HEAD)
40d49ef fix(stage-2d): Never rules block without an approval banner (fix item 1)
283d2fc docs: record the 2026-12-21 push to origin in the Remote section
66113a8 docs(stage-2d): add STAGE-2D-REPORT.md and update PROGRESS.md (item 7)
fcc4e7b feat(stage-2d): add verify-2d-window.mjs real-window verification (item 5)
fe7269d docs(stage-2d): add terminal behaviour and doctor sections to README (item 4)
3e5d42e feat(stage-2d): add doctor command and System Checks section (item 3)
3c9eb01 feat(stage-2d): wire Always/Never rule buttons through ChatView and App (item 2, part 5)
```

## Done when

Per STAGE-2.md: the stage report must say what was run and seen (not expected), what could not be verified, choices made, and open problems, with pasted `pnpm check` output.

**Status:** Fix items 1–5 are implemented, tested, committed and verified as stated above (1116 tests green; all 7 real-window scenarios pass). The doctor CLI follow-up (2026-12-22) fixes the four defects above, is covered by seven new tests including a spawned end-to-end run under Electron, and is recorded in decision 025; `pnpm kleio -- doctor` runs from a clean checkout after `pnpm install && pnpm build` and prints the seven checks with correct pass/fail on this machine — all seven pass here, including the model server (5 models listed) and the control socket. Original item 6 — the end-to-end run against the real Studio at `http://localhost:8888/v1` — is **pending: user runs it by hand**. Nothing is pushed except the user-requested pushes recorded in PROGRESS.md's Remote section. This report is the follow-up update, written in place over the fix pass.
