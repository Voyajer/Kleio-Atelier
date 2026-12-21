# Stage 2c report — terminal and files

**Scope**: STAGE-2.md **Part 2c items 1–9 plus the done-when**. The terminal
manager, the terminal tool, sudo handling, the emergency-stop terminal leg, the
xterm Terminal tab, `file_read`/`file_edit`, the per-chat working folder, the
history-persistence sweep, and the real-window CDP verification. Two real bugs
were found by the tests and the real-window harness along the way (bug C: the
bash rcfile argv order; bug D: the sudo-prompt state never reaching the
clients) — both fixed with tests (§4.4). **Part 2d was NOT started.** Nothing
was pushed. This file did not exist before this commit; every claim below was
re-checked against the code, the git log, the screenshots in
`/tmp/kleio-2c-shots/` and the `pnpm check` run quoted verbatim in §8.

## 1. What was asked, and what this report covers

STAGE-2.md Part 2c, verbatim in substance:

1. **Terminal manager** in core (node-pty): create, write, resize, list,
   interrupt, kill, read output since a cursor. Cap of 4 terminals per chat.
   Bash only, started interactively with a Kleio rcfile that sources
   `~/.bash_profile`, then installs the hook (see addendum): command start/end
   markers with exit code, append to `PROMPT_COMMAND`, `KLEIO_AGENT=1`,
   `shopt -u expand_aliases`, separate history file. Strip ANSI and prompt text
   from the model's view; keep raw bytes for the tab.
2. **Terminal tool** with actions open, run, read, send_input, interrupt,
   close, list. `run` waits for the end marker, returns exit code and trimmed
   output, and on timeout reports "still running" with the terminal id so the
   agent can read more, send input or interrupt. Always asks for approval in
   this stage.
3. **Sudo.** Detect password prompts. While one is waiting: block agent input
   to that terminal, return "waiting for the user to enter the password", pause
   approval and idle timers. The password must not appear in any event, log,
   history or tool result. Test with a fake program that prints a sudo-style
   prompt, not real sudo.
4. **Terminal tab** in the UI with xterm.js showing the live shell; the user
   can type into it. Agent-opened terminals appear as extra tabs.
5. **file_read and file_edit tools.** Read: path, optional line range, size
   cap with a "read more" hint. Edit: exact-match replace with a unique-match
   requirement and a diff shown in the approval box. Always ask. Back up the
   original before editing (under `~/.local/share/kleio/backups/`), and refuse
   to overwrite a file that changed on disk since the agent last read it.
6. **Working folder** per chat, shown in the UI, default the user's home.
7. (Task framing) emergency stop sends Ctrl-C to every terminal, shells stay
   open — decision 015.
8. (Task framing) history-persistence sweep: every 2c tool result proven in
   the HISTORY ITSELF, not just in events.
9. (Task framing) real-window verification over CDP with a fake model server —
   decision 019.

Done when (STAGE-2.md, Part 2c): "in the real window the agent (fake model
first) opens a terminal, runs approved commands, a long command times out and
is read later, interrupt works, a fake password prompt behaves as specified,
and a file edit shows a diff and respects the changed-on-disk check."

The stage's safety rules applied throughout (STAGE-2.md): nothing runs a
command or edits a file without a UI approval; the agent can never approve its
own request; no test or script bypasses the approval path in shipped code; no
destructive commands, no package installs, no real sudo while testing; the
fake model is verified first.

---

## 2. What was built, per item

### 2.1 Item 1 — the terminal manager (`packages/core/src/terminal/`)

- **The proof-of-load gate (done first, before any manager code).**
  `node-pty@1.1.0` added to the workspace; its install build approved via
  `pnpm approve-builds node-pty` (`allowBuilds: node-pty: true` in
  `pnpm-workspace.yaml`); the addon rebuilt for Electron 45.8.1's ABI with
  `pnpm exec electron-rebuild -v 45.8.1 -o node-pty -f` (now the
  `rebuild:native` script, wired into `dev`/`build`). The module was verified
  to load under BOTH plain Node 26 (ABI 147) and the Electron runtime
  (Electron 45.8.1 = Node 24.24.0, ABI 150 — N-API keeps the addon stable
  across them) with a real bash `echo` round-trip (`PTY-OK-42`). Probe:
  `/tmp/kleio-2c-scratch/pty-eabi-probe3.cjs`.
- **Decision 011 (`docs/decisions/011-node-pty-boundary.md`)**: "manager in
  core" and "node-pty" cannot both be literal — core has no Node lib
  (decision 008) and DESIGN.md §3 forbids Electron in core. The manager's
  logic lives in core; the PTY is an injected [`PtyHost`](packages/core/src/terminal/pty-host.ts:30)
  (`spawn`/`write`/`resize`/`interrupt`/`kill`/`onData`/`onExit`/`dispose`,
  opaque handles). The real binding is
  [`createNodePtyHost`](apps/desktop/src/core-host/node-pty-host.ts:39) in the
  desktop app's core host, injected via `createAgentService({ pty, dataDir })`;
  without both the terminal commands refuse with a readable message —
  fail-closed, no bypass. Timers are injected the same way the approvals
  already do it (the core never names `setTimeout`).
- **The manager** ([`createTerminalManager`](packages/core/src/terminal/manager.ts:326)):
  lifecycle (create/write/resize/list/interrupt/kill), the **cap of 4 per
  chat** ([`TERMINALS_PER_CHAT_CAP`](packages/core/src/terminal/manager.ts:47),
  the 5th refused with a readable message), the input lock
  (`lockInput`/`unlockInput`, `TerminalInfo.inputLocked`), `readSince`/
  `readForModel`, `rcfileFor`, `info`, `waitForCommandEnd` (item 2's wait),
  `dispose`. Output travels through the chat's ONE event sink
  ([`terminal-output`](packages/protocol/src/events.ts:298) event, decision
  013 — same seq counter as every event, never a second channel).
- **The bounded ring** ([`createOutputRing`](packages/core/src/terminal/output-ring.ts:104),
  256 KiB, `OUTPUT_RING_MAX_BYTES` at
  [`output-ring.ts:59`](packages/core/src/terminal/output-ring.ts:59)): a
  monotonic `written()` byte cursor; a read behind the dropped region reports
  `truncated: true` — an honest gap, never a silent partial replay; the NEWEST
  chunk is never dropped (a single huge write stays held intact rather than
  being discarded while the ring reports an empty, un-truncated read).
- **The coalescer** ([`createCoalescer`](packages/core/src/terminal/coalesce.ts:89)):
  flushes on the ~30 ms time bound (`COALESCE_INTERVAL_MS = 30`,
  [`coalesce.ts:32`](packages/core/src/terminal/coalesce.ts:32)) through the
  INJECTED scheduler, or the 64 KiB size bound
  (`COALESCE_MAX_BATCH_BYTES`,
  [`coalesce.ts:35`](packages/core/src/terminal/coalesce.ts:35)); empty
  batches never travel.
- **OSC 133** ([`createOsc133Parser`](packages/core/src/terminal/osc133.ts:81)):
  A/B markers with exit code, BEL + ST terminators, partials held across
  chunks. The end marker sets `lastExitCode` — the signal item 2's wait and
  item 3's release rule both ride.
- **The model view** ([`stripForModel`](packages/core/src/terminal/strip.ts:76)):
  no ANSI/CSI/OSC, no prompt text (the rcfile's `KLEIO-PROMPT-START/END`
  markers, matched atomically so a command starting with `$` is never eaten,
  the pattern never spanning a newline), no control characters. The raw bytes
  stay in the ring for the tab — the two views derive from the same bytes and
  cannot disagree (decision 013).
- **The rcfile** ([`generateRcfile`](packages/core/src/terminal/rcfile.ts:56),
  a pure string builder): `KLEIO_AGENT=1`, `shopt -u expand_aliases`, a
  SEPARATE history file under the data dir, sources `~/.bash_profile`, and a
  hook that APPENDS to `PROMPT_COMMAND` (never replaces) printing
  `ESC]133;A BEL` before each command and `ESC]133;B;<exit> BEL` after, with
  the exit code captured from `$?`. The path is
  `<dataDir>/terminal/rc-<terminalId>.sh` ([`rcfilePath`](packages/core/src/terminal/rcfile.ts:111))
  and [`bashArgv`](packages/core/src/terminal/rcfile.ts:127) is
  `['--rcfile', path, '-i']` — the long option FIRST (bug C, §4.4).
- **Agent-service wiring**
  ([`agent-service.ts:337`](packages/core/src/agent/agent-service.ts:337)):
  the manager is built only when the host supplied BOTH a `pty` host and a
  `dataDir`; its output and lifecycle events travel the chat's one sink; the
  `terminal-input` command refuses with a readable message when no manager
  exists.
- **Tests**: 72 core unit tests across the 7 terminal files at item 1
  (`manager.test.ts` 28 now, plus ring/coalescer/osc133/strip/rcfile/sudo in
  isolation, the fake PtyHost emitting scripted bytes) and 6 desktop
  integration tests driving a REAL bash through the real host with a TEMP data
  dir (echo/printf/ls only, never real sudo). Bugs the tests found and fixed
  at item 1: the prompt stripper's pattern could span newlines and eat
  following command lines (now atomic); `bashArgv` used `--interactive`,
  which real bash rejects (now `-i`); the ring could drop the newest chunk
  (never dropped now).

### 2.2 Item 2 — the terminal tool (`packages/core/src/tools/terminal-tool.ts`)

- **The tool** ([`createTerminalTool`](packages/core/src/tools/terminal-tool.ts:311)):
  `defineTool` with a zod discriminated union on `action`
  ([`terminalInputSchema`](packages/core/src/tools/terminal-tool.ts:50) —
  open, run, read, send_input, interrupt, close, list). `approval: 'always'`
  is explicit (the stage default trust). Every action is scoped to the calling
  chat's terminals; the cap is enforced by the manager.
- **`run` waits for the end marker**
  ([`runCommand`](packages/core/src/tools/terminal-tool.ts:202)): writes the
  command + `\n`, then awaits
  [`manager.waitForCommandEnd`](packages/core/src/terminal/manager.ts:303)
  through `ctx.wait` (the stop signal is honoured — a stopped call does not
  wait). The wait is poll-based on the terminal's own `lastExitCode` (set by
  the OSC 133 parser and the pty exit) with the scheduler INJECTED; the
  documented heartbeat is `COMMAND_END_POLL_INTERVAL_MS = 20`. On completion
  it returns the exit code plus the TRIMMED, ANSI-stripped model view
  (`readForModel` — no ANSI, no OSC, no prompt text). On timeout
  (`TERMINAL_RUN_DEFAULT_TIMEOUT_MS = 30_000`,
  [`terminal-tool.ts:43`](packages/core/src/tools/terminal-tool.ts:43);
  per-call `timeoutMs` clamped to [1 s, 10 min] by
  [`clampTimeout`](packages/core/src/tools/terminal-tool.ts:165)) it returns
  `status: 'still-running'` WITH the terminal id, the bound in ms, the current
  cursor, and the hint to read more, send input or interrupt
  ([`terminal-tool.ts:238`](packages/core/src/tools/terminal-tool.ts:238)).
- **The approval shows the literal command** (decision 012(a),
  `docs/decisions/012-approval-text-and-diff-integrity.md`):
  `ToolDefinition.approvalText?(input)`
  ([`tools.ts:118`](packages/core/src/tools/tools.ts:118)) composes the
  approval's `summary`/`exactAction`; `tools.run`'s approval block calls one
  helper ([`approvalFieldsFor`](packages/core/src/tools/tools.ts:227), used at
  [`tools.ts:350`](packages/core/src/tools/tools.ts:350)) instead of the two
  hardcoded expressions, so `tools.run`'s cognitive complexity does not grow
  (the pre-existing 48-warning stays 48 — no new warning, no rule disabled).
  For `run`, `exactAction` is EXACTLY the command text
  ([`approvalTextFor`](packages/core/src/tools/terminal-tool.ts:140)) — the
  literal bytes that will be written to the shell. Tools without the seam keep
  the old behaviour (a regression-guard test pins it).
- **Wiring** ([`agent-service.ts:482`](packages/core/src/agent/agent-service.ts:482)):
  registered on the PRODUCTION path only when the host supplied a PTY host and
  a data dir (the manager's own condition, decision 011); the scheduler is the
  same injected-timer shape; no auto-approve path exists; the dev scenario
  stays double-locked (decision 008).
- **Tests** (`terminal-tool.test.ts`, 24 now): the seven actions against a
  fake PtyHost + the REAL registry + REAL approvals + an injected approver —
  open (cap 4 enforced, the 5th refused), run (waits for the end marker; exit
  codes 0 and 3; the model's view has no ANSI/prompt text), run TIMEOUT
  ("still running" + terminal id, then read returns more, then interrupt sends
  Ctrl-C and the shell stays open), send_input (refused while locked, the
  locked text NOT written), close (kills; later actions refuse), list (only
  this chat's terminals), the approval flow (run's exactAction is EXACTLY the
  command text; deny → the command does NOT run; the agent cannot
  self-approve), history pairing, the envelope (a forged delimiter inside
  terminal output is neutralised). `tools.test.ts` gains the two approvalText
  seam tests.

### 2.3 Item 3 — sudo password-prompt handling (decision 014, `docs/decisions/014-sudo-password-prompt-handling.md`)

- **Detection** ([`sudo.ts`](packages/core/src/terminal/sudo.ts:39)): the two
  shapes a real sudo prints (`[sudo] password`, `password for `), on the RAW
  stream bytes before any stripping; [`noteSudoPrompt`](packages/core/src/terminal/sudo.ts:53)
  returns whether a prompt was seen and NEVER stores the chunk (the no-leak
  seam). Tested with a fake program, never real sudo (the stage safety rule).
- **The input lock**: on detection the manager
  ([`manager.ts:399`](packages/core/src/terminal/manager.ts:399), `onData`)
  sets `sudoPromptPending` AND `inputLocked`; `write` refuses while locked.
- **Capture-layer suppression (decision 014(a))**: while a prompt is pending,
  typed bytes are dropped BEFORE `ring.append`/`coalescer.feed` — the ring,
  the event stream, logs and history can NEVER hold the password (fail-closed:
  a little legitimate output between the password and the end marker may be
  suppressed from the model's view; a leaked password never is). The pty is
  untouched — the tab keeps working and the user's typing stays visible THERE.
  The parser ALWAYS sees every chunk (an end marker inside a suppressed chunk
  still releases); the chunk that DETECTED the prompt is never dropped.
- **The approval-timer pause lives at DETECTION time (decision 014(b))**: the
  manager calls the injected `onSudoPrompt(chatId, pending)` seam the moment
  the prompt is detected — while the request is still PENDING — and again on
  release. The host wires it to `approvals.pauseTimer`/`resumeTimer`
  ([`agent-service.ts:368`](packages/core/src/agent/agent-service.ts:368),
  the chat's pending `terminal` approvals found read-only through
  `approvals.pending()`). A pause inside the tool's run body would be a
  structural NO-OP (the registry resolves and removes the request before the
  run body executes) — verified, and the tool does not attempt one.
- **The idle-timer finding (decision 014(e), verified not assumed)**: the only
  idle timer in the codebase is the model-stream idle timeout
  (`openai-client.ts` `readSseStream`), which bounds silence on an OPEN SSE
  stream only. During a tool phase no stream is open, so there is NO idle
  timer to pause — wiring a pause for it would be cargo cult. The approval
  timer pause is the one that matters and IS implemented.
- **The release rule (decision 014(d))**: the OSC 133 end marker is the ONLY
  release — it clears `sudoPromptPending` AND `inputLocked` and fires the
  resume ([`applyMarker`](packages/core/src/terminal/manager.ts:443)). A
  timeout would unlock while the password may still be pending; an explicit
  unlock would give the agent a self-release path.
- **The tool**: `run`/`read` see `inputLocked` and return the fixed text
  "waiting for the user to enter the password"
  (`WAITING_FOR_PASSWORD_TEXT`,
  [`terminal-tool.ts:162`](packages/core/src/tools/terminal-tool.ts:162)).
- **THE SENTINEL TEST** (`terminal-tool.test.ts:666`): a unique string typed
  at a fake prompt is scanned for in EVERY emitted event, every log line (the
  registry's `log` option), the history itself (`history.snapshot()`),
  `readSince` and `readForModel` — absent everywhere; a normal command is
  unaffected (regression guard). All with the fake PtyHost, no real sudo.

### 2.4 Item 4 (task framing) — the emergency stop's terminal leg (decision 015, `docs/decisions/015-emergency-stop-terminal-interrupt-ownership.md`)

- **Ownership**: the interrupt leg is owned by CORE.
  [`emergencyStopImpl`](packages/core/src/agent/agent-service.ts:550) gains a
  third leg after the abort and the approval cancellation:
  [`terminalManager?.interruptAll()`](packages/core/src/agent/agent-service.ts:568).
  The manager's [`interruptAll`](packages/core/src/terminal/manager.ts:629)
  iterates its own map — every live terminal across EVERY chat gets Ctrl-C;
  the service never enumerates chats to find terminals. Terminals without a
  pty are skipped, not refused (the stop is best-effort by design).
- **Shells stay open**: `interrupt` writes the raw Ctrl-C byte
  ([`node-pty-host.ts:98`](apps/desktop/src/core-host/node-pty-host.ts:98) —
  node-pty 1.x has no interrupt of its own); the shell is NOT killed
  (DESIGN.md: "send Ctrl-C to foreground jobs, leave shells open"). The 2a
  no-op comment in `apps/desktop/src/main/index.ts` now points at the core
  implementation. The stop happens in the utility process, independent of the
  renderer — it works while the UI is frozen.
- **Why not the alternatives** (decision 015): a main-process leg would need
  a second owner of "which terminals exist"; a separate `interrupt-all`
  command would let the legs arrive out of order; killing would close the
  user's shell state.
- **Tests** (`agent-service.test.ts:1664`, describe "emergency stop interrupts
  every terminal (stage 2c item 4)"): stop-all interrupts every terminal
  across multiple chats (the Ctrl-C byte reached each fake pty), kills none (a
  subsequent write + echo round-trip works), cancels pending approvals, and a
  terminal tool run WAITING on its approval ends promptly when stop-all fires.

### 2.5 Item 5 (STAGE-2.md item 4) — the xterm Terminal tab (decision 016, `docs/decisions/016-terminal-tab-and-xterm.md`)

- **The package choice**: `@xterm/xterm` 6.0.0 + `@xterm/addon-fit` 0.11.0
  (`packages/ui/package.json:16-17`, commit `19195c5`). The old `xterm`
  package is deprecated and unmaintained; `@xterm/xterm` is its maintained
  successor.
- **CSP — the policy stays UNCHANGED**: xterm core is eval-free; the CSS is
  BUNDLED (the import at
  [`TerminalPane.tsx:15`](packages/ui/src/features/terminal/TerminalPane.tsx:15),
  never a CDN link or runtime injection — `style-src 'self' 'unsafe-inline'`
  already permits it); the DOM renderer is the CSP-safe default (no
  webgl/canvas addon, so no `worker-src`/`wasm` directive). The CSP-sanity
  test (`terminal-layout.test.ts`) pins the meta tag and the absence of any
  external link/script in the shell.
- **Lifecycle events** (protocol, commit `2c003db`):
  [`terminal-created`](packages/protocol/src/events.ts:324) /
  [`terminal-closed`](packages/protocol/src/events.ts:343) through the chat's
  one sink — the manager announces after the spawn succeeds and after the
  teardown completes, so a tab can never outlive the terminal it shows; a
  refused create announces NOTHING (no zombie tab).
- **Commands**: [`terminal-list`](packages/protocol/src/commands.ts:257),
  [`terminal-read`](packages/protocol/src/commands.ts:277) (the late-tab
  catch-up — decision 013's cursor path; a `truncated` result marks the honest
  gap), [`terminal-resize`](packages/protocol/src/commands.ts:294) (the pty
  follows the pane; the UI never touches a pty). Results
  (`terminalInfoSchema`/`terminalListResultSchema`/`terminalReadResultSchema`)
  sit BEFORE `okResultSchema` in the union (the bugfix-5 most-specific-first
  rule). Handlers:
  [`handleTerminalList`](packages/core/src/agent/agent-service.ts:956) /
  [`handleTerminalRead`](packages/core/src/agent/agent-service.ts:976) /
  [`handleTerminalResize`](packages/core/src/agent/agent-service.ts:997).
- **The tab surface**: a MINIMAL strip, NOT dockview (decision 016(f) — the
  workspace is a later stage):
  [`TerminalView`](packages/ui/src/features/terminal/TerminalView.tsx:27),
  [`TerminalTabs`](packages/ui/src/features/terminal/TerminalTabs.tsx:27)
  (one tab per live terminal, the active marked, the 🔒 sudo-lock marker, the
  closed marker), and
  [`TerminalPane`](packages/ui/src/features/terminal/TerminalPane.tsx:63)
  (xterm + fit addon, `onData` → `sendTerminalInput`, the `onTerminalOutput`
  render feed, `onResize` → `resizeTerminal`, mount → `readTerminal` catch-up,
  window resize → fit). Pure state folds in
  [`terminal-state.ts`](packages/ui/src/features/terminal/terminal-state.ts:55)
  (`applyTerminalList`/`applyTerminalOutput`/`applyTerminalCreated`/
  `applyTerminalClosed`/`applyTerminalSudoPrompt`). The store gains
  `terminals`/`activeTerminalId`, the best-effort `onTerminalOutput` feed
  (decision 013's "never delay chat events"), and
  `listTerminals`/`setActiveTerminal`/`sendTerminalInput`/`resizeTerminal`/
  `readTerminal` ([`chat-store.ts:1076`](packages/ui/src/state/chat-store.ts:1076));
  `reset()` deliberately keeps the terminals (shells outlive a chat reset).
  `App.tsx` gains a Terminal toggle beside Settings and lists the terminals on
  mount ([`App.tsx:87`](packages/ui/src/App.tsx:87)).
- **Typed input** (decision 013, unchanged): keystrokes go to the
  `terminal-input` COMMAND; the store keeps NOTHING — the UI-level sentinel
  test proves the state JSON carries no typed bytes.
- **Honest limit**: jsdom cannot verify real xterm rendering — the component
  tests STUB the Terminal class and assert the wiring; the real-window check
  (§4) covers the rendering. The limits are recorded in
  `terminal-tabs.test.tsx`.

### 2.6 Item 6 (STAGE-2.md item 5) — `file_read` and `file_edit` (decision 017, `docs/decisions/017-file-tools-boundary-and-integrity.md`)

- **The FsHost seam** (decision 017(c) — the same injection shape as PtyHost):
  [`FsHost`](packages/core/src/tools/fs-host.ts:72) — realpath, stat, statDir,
  readText, hashText, backupFile, writeTempThenRename; NO create, no delete,
  no listing. The real node:fs implementation is
  [`createNodeFsHost`](apps/desktop/src/core-host/node-fs-host.ts:54), wired
  into the core host next to `createNodePtyHost` with
  `backupsDir: <dataDir>/backups`
  ([`core-host/index.ts:111`](apps/desktop/src/core-host/index.ts:111)).
  Without an fs host the file tools are not advertised (fail-closed, like the
  terminal tool).
- **`file_read`** ([`runFileRead`](packages/core/src/tools/file-tools.ts:218)):
  path + optional 1-based inclusive line range + a size cap
  (`FILE_MAX_CHARS = 200_000`,
  [`file-tools.ts:51`](packages/core/src/tools/file-tools.ts:51)) with a "read
  more" hint; binary (NUL) refusal; registers the per-chat fingerprint.
  `approval: 'never'` — EXPLICIT, per decision 017(a): the addendum's default
  trust asks for "every command and every file edit"; a READ is neither, and
  "Reads can become auto later" only makes sense if reads are not already
  gated. (See §5 for what this means.)
- **`file_edit`** ([`createFileTools`](packages/core/src/tools/file-tools.ts:459),
  `approval: 'always'`): unique-match exact replace. The diff is computed in
  CORE at request time through the `approvalText` seam (decision 012(b)(1)) —
  the model transmits the EDIT; core renders the diff — stashed for `run`
  (the stash pairs by a per-call counter; the registry runs calls sequentially,
  one slot suffices; a mismatch refuses rather than applying an unverified
  edit — [`file-tools.ts:522`](packages/core/src/tools/file-tools.ts:522)).
  The diff is a hand-rolled LCS-based UNIFIED diff
  ([`buildUnifiedDiff`](packages/core/src/tools/diff.ts:118),
  [`renderDiff`](packages/core/src/tools/diff.ts:198) — ~80 lines of pure
  TypeScript, no dependency), PLAIN TEXT, capped at
  `FILE_DIFF_MAX_LINES = 400`
  ([`diff.ts:25`](packages/core/src/tools/diff.ts:25)) with ONE honest
  "diff truncated" line; the cap is ALSO the refuse threshold (decision
  012(b)(4)+(5): one number, the rule cannot drift).
- **The diff-integrity check** (decision 012(b)(2),
  [`file-tools.ts:370`](packages/core/src/tools/file-tools.ts:370)): at apply
  time the whole-file sha256 must still equal the hash the diff was computed
  from — a same-length edit elsewhere invalidates it; otherwise the edit is
  REFUSED ("the file changed after the diff was shown — the edit was NOT
  applied"), never applied, never silently re-diffed.
- **The changed-on-disk check** (item 5,
  [`file-tools.ts:381`](packages/core/src/tools/file-tools.ts:381)): the
  per-chat fingerprint registry
  ([`createFileState`](packages/core/src/tools/file-state.ts:60) — a
  `Map<chatId, Map<realpath, fingerprint>>`, keyed by REALPATH so a symlink
  cannot bypass it, decision 017(b)) still matches; otherwise the edit refuses
  ("the file changed on disk since you last read it").
- **The apply order** ([`applyEdit`](packages/core/src/tools/file-tools.ts:334)):
  (1) the file still exists and is not binary/over-cap; (2) the diff-integrity
  hash check; (3) the changed-on-disk fingerprint check; (4) oldText still
  appears exactly once; then backs the original up under the backups dir
  ([`backupFile`](apps/desktop/src/core-host/node-fs-host.ts:146) — layout
  `<backupsDir>/<flattened-realpath>/<epoch-ms>-<basename>`, decision
  017(d)) and writes ATOMICALLY
  ([`writeTempThenRename`](apps/desktop/src/core-host/node-fs-host.ts:161) —
  temp in the SAME folder, chmod to the original mode, rename; the mode is
  preserved). NEVER creates or deletes: a non-existent path refuses.
- **realpath**: every check resolves symlinks first, so a link and its target
  share one fingerprint and one diff.
- **Tests** (`file-tools.test.ts`, 33 now; `diff.test.ts`, 8;
  `node-fs-host.test.ts`, 10 against REAL temp files): read (content, line
  range, cap + hint, forged-delimiter neutralisation, non-existent refusal,
  binary refusal, fingerprint registration), edit (unique-match success, 0- and
  2+-times refusals, the DIFF in the approval box's exactAction, deny →
  unchanged + no backup/write, atomic temp+rename + backup BEFORE the edit,
  mode preserved, non-existent path refuses = NEVER create), the
  diff-integrity check (the file mutates BETWEEN the approval request and the
  apply → the edit does NOT run), the changed-on-disk check (the file changes
  since file_read → the edit refuses), symlink realpath resolution, history
  pairing for BOTH tools, the approval flags.

### 2.7 Item 7 (STAGE-2.md item 6) — the working folder per chat (decision 018, `docs/decisions/018-working-folder-per-chat.md`)

- **Per chat, on ChatState** (decision 018(a)):
  [`ChatState.workingFolder`](packages/core/src/agent/agent-service.ts:96),
  created per chat with the INJECTED default home
  ([`defaultWorkingFolder = options.homeDir ?? options.dataDir ?? '/'`](packages/core/src/agent/agent-service.ts:273)
  — the host injects `homedir()`; the core never imports `node:os`, decision
  008's rule). NOT a global, NOT on the manager.
- **USER-ONLY, structurally** (decision 018(f)): the
  [`set-working-folder`](packages/protocol/src/commands.ts:330) command
  ([`handleSetWorkingFolder`](packages/core/src/agent/agent-service.ts:1036))
  is the ONLY writer of the field and is reachable only from `handle` (the
  UI's path). The model's tool calls travel through `tools.run` — a different
  channel with no path to commands — and no tool definition carries a
  working-folder field. A `cd` inside a terminal changes THAT SHELL's
  directory, not the chat's folder (the manager never observes a shell's cwd).
- **Validated** (decision 018(c)): the path must exist and IS A DIRECTORY,
  checked through the injected `FsHost.statDir` (the minimal addition —
  `'not-found'` vs `'not-a-directory'` are distinct readable refusals). A
  refusal changes NOTHING and emits NOTHING. A host with no fs host refuses
  the command instead of accepting blindly (fail-closed).
- **New terminals only** (decision 018(e)): the terminal tool's `open` reads
  the folder through a GETTER
  ([`agent-service.ts:494`](packages/core/src/agent/agent-service.ts:494)), so
  a change between calls is picked up; an EXISTING terminal keeps the cwd it
  was created with (`Terminal.cwd` is set once at `create()` — structural, not
  a filter). File tools resolve relative paths against the folder through the
  same getter
  ([`resolveAgainstWorkingFolder`](packages/core/src/tools/file-tools.ts:95));
  absolute paths are untouched; NO folder supplied = refuse, never the process
  cwd.
- **Shown in the UI**: the [`working-folder-changed`](packages/protocol/src/events.ts:390)
  event is the single source — the store tracks it
  ([`chat-store.ts:610`](packages/ui/src/state/chat-store.ts:610)) and
  `ChatView` renders "Folder: …" once announced
  ([`ChatView.tsx:244`](packages/ui/src/features/chat/ChatView.tsx:244));
  `setWorkingFolder` sends the user-only command
  ([`chat-store.ts:1170`](packages/ui/src/state/chat-store.ts:1170)).
- **Persistence DEFERRED to stage 3** (decision 018(g), recorded not silently
  dropped): for 2c the folder is CORE-MEMORY per chat only — it dies with the
  process. The DB is stage 3 (DESIGN.md §15 build order step 3) and the global
  `settings.json` is not per-chat, so neither can hold it now. (See §5.)
- **Tests**: protocol (the command + event, key-pinning), agent-service
  (validation, per-chat isolation, new-terminal-only effect, no agent path,
  the injected-home default, the history carries NO working-folder message,
  the typed-input sentinel absent from the history), file-tools (resolution,
  getter freshness, fail-closed, pure string logic), the UI (the event fold,
  the display, the command).

### 2.8 Item 8 (task framing) — the history-persistence sweep (commit `34acc4d`)

The sweep proves, for every 2c tool result, that the HISTORY ITSELF
(`history.snapshot()`) — not just the event stream — pairs the assistant
tool_calls message with the `role: "tool"` result. No bugs were found: every
result already landed correctly (the 2b loop's `recordPhaseMessages`/
`buildToolResultMessage` path covers the 2c tools unchanged). The sweep added
describes in `file-tools.test.ts:647` and `terminal-tool.test.ts:786` (plus
`agent-service.test.ts`): the run result, the TIMEOUT result ("still running"

- the terminal id), the DENIAL, the diff-integrity REFUSAL, the non-unique
  REFUSAL, the approve NOTE (a marked user-role message AFTER the tool result),
  the STOPPED call ("Not run: the user stopped.", every id answered), the
  file_edit success and the file_read result — all paired, all in the snapshot.
  This is the item-8 rule ("every tool call gets a result, and the history keeps
  it") applied and pinned for the 2c tools; the negative half (typed terminal
  input and the working-folder set never reach the history) is pinned in
  `agent-service.test.ts:2577`.

### 2.9 Item 9 (task framing) — the real-window verification

See §4. Harness: decision 019
(`docs/decisions/019-real-window-verification-harness.md`); driver
`apps/desktop/scripts/verify-2c-window.mjs` (a TOOL — nothing in
`packages/`/`apps/` imports it); fake-server scenarios in
`scripts/e2e-fake-tools-server.ts`.

---

## 3. The done-when, per sub-clause

STAGE-2.md's done-when, split into its clauses. Every clause was verified in
the REAL WINDOW (the built app, CDP, the fake model server — §4), with the
unit/integration evidence beside it.

| Clause (fake model, real window)                                                                                  | Real-window evidence                                                                                                                                                                                                                                               | Unit/integration evidence                                                                                               | Result |
| ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- | ------ |
| The agent opens a terminal                                                                                        | Scenario 1 (open-run): the open approval, then the terminal appears as a tab with live output (01–03)                                                                                                                                                              | `terminal-tool.test.ts` (open, cap 4), `agent-service.test.ts:2185` (terminal-created announced on tool open)           | PASS   |
| Runs approved commands                                                                                            | Scenario 1: the run approval shows the exact command; the tool line goes ok with the output (02–03)                                                                                                                                                                | `terminal-tool.test.ts:413` (the approval flow: exactAction is the command; deny → not run)                             | PASS   |
| A long command times out and is read later                                                                        | Scenario 2 (timeout-read): "still running" + terminal id + the ms bound, then the later read returns MORE output (04–07)                                                                                                                                           | `terminal-tool.test.ts:198` (the run TIMEOUT test: still-running, then read, then interrupt)                            | PASS   |
| Interrupt works                                                                                                   | Scenario 3 (interrupt): Ctrl-C sent, the shell stays open, the SECOND run completes with its output (08–11)                                                                                                                                                        | `terminal-tool.test.ts` (interrupt: Ctrl-C, shell open), `agent-service.test.ts:1664` (stop-all interrupts, kills none) | PASS   |
| A fake password prompt behaves as specified                                                                       | Scenario 4 (sudo): the agent receives "waiting for the user to enter the password", the tab lock (🔒) appears, the user types a UNIQUE SENTINEL in the tab, the command completes PASSWORD-ACCEPTED, and the sentinel NEVER appears on any scanned surface (12–16) | `terminal-tool.test.ts:506` + the sentinel test at `:666` (events, logs, history, readSince, readForModel)              | PASS   |
| A file edit shows a diff                                                                                          | Scenario 6 (file-diff): the approval shows `-hello world` / `+hello kleio` (21)                                                                                                                                                                                    | `file-tools.test.ts:433` (the diff in the approval box's exactAction)                                                   | PASS   |
| …and respects the changed-on-disk check                                                                           | Scenario 6: the driver mutates the file while the approval is pending; the apply refuses ("the file changed after the diff was shown — the edit was NOT applied") (22)                                                                                             | `file-tools.test.ts:565` (diff-integrity) + `:589` (changed-on-disk)                                                    | PASS   |
| (Extra, the stage's own safety rules) Deny and Dismiss work; the emergency stop interrupts and leaves shells open | Scenario 5 (emergency-stop over the REAL control socket, shells stay alive — 17–20); scenario 7 (deny-dismiss — 23–27)                                                                                                                                             | `agent-service.test.ts:1664`, `terminal-tool.test.ts` (deny/dismiss)                                                    | PASS   |

Nothing in the done-when was verified ONLY in tests: every clause has a
real-window observation with a screenshot.

---

## 4. Real-window verification (CDP, built app, fake model server)

### 4.1 How it was run

The **fake model server was used; the real Unsloth Studio server was NOT** —
the user did not say it was up, and STAGE-2.md's safety rule says to verify
with a fake model first. The fake is `scripts/e2e-fake-tools-server.ts`,
extended with the 2c scenarios (`term-open-run`, `term-timeout`,
`term-interrupt`, `sudo-prompt`, `file-diff`, `deny-terminal`,
`dismiss-terminal`, `emergency-stop`) and two flags earned this session:
`--sudo-timeout-ms` (the sudo run ask carries a SHORT wait bound so the
still-running + read asks arrive in ~1 s instead of racing the 30 s default —
the first sudo runs lost that race) and `--long-command` (the
timeout/interrupt scenarios' command that outruns the run wait).

The driver is `apps/desktop/scripts/verify-2c-window.mjs` (decision 019): it
builds, launches the BUILT Electron app with `--remote-debugging-port` on
`DISPLAY=:1`, polls `/json`, drives raw WebSocket CDP with real
`Input.dispatchMouseEvent`/`Input.dispatchKeyEvent` only (never
`element.click()`), snapshots state with `Runtime.evaluate`, and screenshots
every state. **ONE PROCESS PER SCENARIO** in a fresh temp folder (temp HOME /
XDG_RUNTIME_DIR / KLEIO_DATA_DIR), the fake server spawned per scenario, both
killed and the folder removed after — the 2b report's §4.5 lesson (a shared
session leaks state; the sudo sentinel scan needs a process boundary to be
meaningful). Commands are harmless by construction (`echo`/`sleep`/`printf`/
`cat` + an INLINE fake-sudo bash program); **real `sudo` is NEVER invoked** —
the fake program prints a sudo-shaped prompt and reads the password silently
(`read -rs`), so the sentinel never reaches the screen. The chat's working
folder is the temp HOME itself (injected from `os.homedir()`), set through the
real `set-working-folder` command.

### 4.2 The seven scenarios — all PASS

| #   | Scenario       | What was observed                                                                                                                                                                                                                                                                                                | Screenshots ( `/tmp/kleio-2c-shots/` )                                                              | Result |
| --- | -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------ |
| 1   | open-run       | The open approval appeared; approved; the run approval showed the EXACT command (`echo hello-from-terminal`); approved; the tool line went ok; the output was visible in the tab AND the tool line.                                                                                                              | `01-open-banner`, `02-run-banner`, `03-run-finished`                                                | PASS   |
| 2   | timeout-read   | A long command (`printf 'BEFORE'; sleep 3; printf 'AFTER'; echo done`, 1.5 s bound) reported "still running" WITH the terminal id and the ms bound; the later read (approved after the sleep finished) returned MORE output, including AFTER.                                                                    | `04-timeout-run-banner`, `05-still-running`, `06-read-banner`, `07-read-result`                     | PASS   |
| 3   | interrupt      | Ctrl-C was sent (the interrupt approval); the shell STAYED OPEN; the second run (`echo after-interrupt`) completed with its output — proving the run waited for a NEW end marker, not the old one.                                                                                                               | `08-interrupt-banner`, `09-after-interrupt`, `10-second-run-banner`, `11-second-run-result`         | PASS   |
| 4   | sudo           | The agent received "waiting for the user to enter the password"; the tab lock (🔒) appeared; the driver typed a UNIQUE SENTINEL into the tab; the command completed `PASSWORD-ACCEPTED`; the sentinel NEVER appeared on ANY scanned surface — fake-server log, app stdout/stderr, renderer console (`hits: []`). | `12-sudo-run`, `13-sudo-read-banner`, `14-sudo-waiting`, `15-sudo-after-typing`, `16-sudo-finished` | PASS   |
| 5   | emergency-stop | The stop went over the REAL control socket (`scripts/send-stop.ts`, `$XDG_RUNTIME_DIR/kleio/control.sock`, `ok` reply); the tool line carried the stop note, status `stopped`; the shells STAYED OPEN (a typed marker appeared in the tab afterwards).                                                           | `17-stop-run-running`, `18-stop-after`, `19-stop-tool-line`, `20-stop-shell-alive`                  | PASS   |
| 6   | file-diff      | The file_edit approval showed the diff (`-hello world` / `+hello kleio`); the driver mutated the file WHILE the approval was pending; the apply refused ("the file changed after the diff was shown — the edit was NOT applied").                                                                                | `21-file-edit-banner`, `22-file-edit-refused`                                                       | PASS   |
| 7   | deny-dismiss   | Deny produced a denied line with the note reflected; Defer showed Dismiss; Dismiss produced a not-run line with the dismiss text.                                                                                                                                                                                | `23-deny-banner`, `24-after-deny`, `25-dismiss-banner`, `26-deferred`, `27-after-dismiss`           | PASS   |

### 4.3 The evidence

27 PNG screenshots exist in `/tmp/kleio-2c-shots/` (verified with `ls` when
this report was written — all 27 present, numbered per scenario exactly as the
table above):

```
kleio-2c-01-open-banner.png        kleio-2c-10-second-run-banner.png   kleio-2c-19-stop-tool-line.png
kleio-2c-02-run-banner.png         kleio-2c-11-second-run-result.png   kleio-2c-20-stop-shell-alive.png
kleio-2c-03-run-finished.png       kleio-2c-12-sudo-run.png            kleio-2c-21-file-edit-banner.png
kleio-2c-04-timeout-run-banner.png kleio-2c-13-sudo-read-banner.png    kleio-2c-22-file-edit-refused.png
kleio-2c-05-still-running.png      kleio-2c-14-sudo-waiting.png        kleio-2c-23-deny-banner.png
kleio-2c-06-read-banner.png        kleio-2c-15-sudo-after-typing.png   kleio-2c-24-after-deny.png
kleio-2c-07-read-result.png        kleio-2c-16-sudo-finished.png       kleio-2c-25-dismiss-banner.png
kleio-2c-08-interrupt-banner.png   kleio-2c-17-stop-run-running.png    kleio-2c-26-deferred.png
kleio-2c-09-after-interrupt.png    kleio-2c-18-stop-after.png          kleio-2c-27-after-dismiss.png
```

The driver's per-scenario logs and the fake-server logs were written to
`/tmp` during the run and are NOT committed (the same rule as the 2b runs);
the sentinel scan's recorded result is `hits: []` on every scanned surface
(fake-server log, app stdout/stderr, renderer console).

### 4.4 The bugs found and fixed — honestly

Two REAL bugs were found during the work and fixed with tests; one was found
by the real-window harness itself:

- **Bug C — the rcfile argv order (found by the harness, fixed in `eaa06a1`).**
  `bashArgv` was `['-i', '--rcfile', path]`; bash's option parser stops at the
  first NON-option operand, so `--rcfile` after `-i` was treated as the
  script-file operand and bash printed its USAGE text instead of starting a
  shell — the terminal tab showed the usage text, not a shell. Now
  `['--rcfile', path, '-i']` ([`rcfile.ts:127`](packages/core/src/terminal/rcfile.ts:127)),
  with the reasoning pinned in the comment and tests (`rcfile.test.ts`).
- **Bug D — the sudo-prompt state never reached the clients (found by the
  first full sudo run, fixed in `eaa06a1`).** The manager's sudo seam set the
  pending flag and locked input (decision 014's behaviour worked), but NO
  event carried `sudoPromptPending` to the UI, and the store re-lists
  terminals only on mount — so the tab lock existed in core state and was
  INVISIBLE in the window (`tabLockShown: false` on the first run). Fix: the
  new protocol event [`terminal-sudo-prompt`](packages/protocol/src/events.ts:363)
  (`{ terminalId, pending, inputLocked }`), emitted by the manager at
  detection ([`manager.ts:414`](packages/core/src/terminal/manager.ts:414))
  and at release
  ([`manager.ts:458`](packages/core/src/terminal/manager.ts:458)), folded by
  the store ([`applyTerminalSudoPrompt`](packages/ui/src/features/terminal/terminal-state.ts:162),
  a no-op on an unknown id). The event carries NO output text and NO typed
  input (decision 013 holds). Polling `terminal-list` was rejected as a fix:
  a timer-driven re-list is a smell the codebase avoids and would add a leak
  surface. Tests: protocol (parse, pinned keys + stray-key strip, reject
  missing fields), manager (emit at both points), store (show and hide),
  run-turn characterisation (the new fingerprint case).
- **Bugs A (writeUser bypass) and B (lastExitCode reset on a second write)**
  were PRE-EXISTING and re-verified by their existing tests — not 2c
  regressions, not fixed in 2c.

### 4.5 Observations recorded, not "fixed" (decision 019(d))

- **The store updates a tool line IN PLACE.** The deny-dismiss scenario's
  second turn reuses the same call id, so the denied line is updated rather
  than duplicated — one line total. That is correct behaviour (a re-announced
  started event updates the line in place, per the 2b tests); the DRIVER
  initially misread it and blind-toggled the line, collapsing output it was
  about to read — the driver was fixed, not the app.
- **The hand-rolled diff has no `---`/`+++` headers** (per-line `-`/`+`
  markers only); the driver's assertion checks those instead. A check fix, not
  an app change.
- **NOT OBSERVED, stated honestly**: xterm's real rendering was verified only
  in the real window (jsdom cannot verify it — the component tests stub the
  Terminal class); the emergency stop's interrupt leg was verified over the
  real control socket but NOT against a real `sudo` process (the stage safety
  rule forbids real sudo in tests — the fake program stands in); the
  working-folder UI display was verified through the event fold and the
  ChatView render, but the folder itself was set through the command (there is
  no folder-picking UI affordance in 2c).

---

## 5. Known limitations and what is NOT built — specific, not softened

1. **The working-folder persistence is deferred to stage 3** (decision
   018(g)): the folder is core-memory per chat only and dies with the process.
   Recorded, not silently dropped — the DB is stage 3 and the global
   `settings.json` is not per-chat.
2. **The tab surface is a MINIMAL strip, not dockview** (decision 016(f)):
   one tab per live terminal, the pane renders for the ACTIVE terminal only.
   The full workspace is a later stage.
3. **`file_read` does NOT ask for approval in 2c** (decision 017(a)): the
   addendum's default trust asks for "every command and every file edit"; a
   read is neither, and "Reads can become auto later" only makes sense if
   reads are not already gated. The flag is explicit (`approval: 'never'`) so
   the choice is visible in the definition a reviewer reads. When a later
   stage gates reads (or makes them "auto"), that is a decision of its own.
4. **The sudo detection surface is the two shapes a real sudo prints**
   (`[sudo] password`, `password for ` —
   [`sudo.ts:39`](packages/core/src/terminal/sudo.ts:39)). A program that
   prompts for a password in some other shape is not detected; the
   capture-layer suppression only arms on detection. This is the documented
   detection surface, pinned by `sudo.test.ts`.
5. **The `terminal-sudo-prompt` event is new in 2c** (bug D, §4.4): a client
   that predates it would not see the lock — there is no back-compat shim,
   because the event and the store fold landed together and the protocol is
   versioned as a whole.
6. **The file tools never create or delete** (decision 017): a non-existent
   path refuses; there is no write-new-file or delete action. That is the
   stage's boundary, not an oversight.
7. **The fake-server scenario complexity warnings** (`step2cAsk` 46, and the
   test-file helper 33) are NEW warnings introduced by the 2c harness code
   (`scripts/e2e-fake-tools-server.ts:905`,
   `scripts/e2e-fake-tools-server.test.ts:860`) — warn-level, reported here
   rather than silenced; the harness is a TOOL (nothing in `packages/`/`apps/`
   imports it) and its scenario table is deliberately one readable function
   per step. The `tools.run()` complexity warning (48,
   [`tools.ts:284`](packages/core/src/tools/tools.ts:284)) is PRE-EXISTING
   (recorded in the 2b report §5) and untouched by 2c.
8. **The guidance queue still has no UI enqueue path** (2b leftover 2,
   unchanged): the core-side `takeGuidance` hook is built and tested; the UI
   wiring was deliberately not done in 2b and is not a 2c item.
9. **jsdom cannot verify real xterm rendering** — the component tests stub the
   Terminal class; the real-window run (§4) is the rendering proof. The honest
   limits are recorded in `terminal-tabs.test.tsx`.

---

## 6. Commits for 2c (verified against `git log --oneline`)

From `git log`, oldest → newest, all on `main`:

| Commit    | Subject                                                                                                             | What it carries                                                                                                                    |
| --------- | ------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `58b7e35` | feat(stage-2c): terminal manager in core behind an injected PTY host + terminal-output event                        | Item 1: the manager, the PtyHost seam, the proof-of-load gate, the protocol shapes, decisions 011 + 013, 72 core + 6 desktop tests |
| `af1f2bc` | feat(stage-2c): terminal tool — run waits for the end marker, approval shows the literal command                    | Item 2: the tool, the approvalText seam (decision 012(a)), the production wiring, `terminal-tool.test.ts`                          |
| `fdabe7f` | feat(stage-2c): sudo password-prompt handling — block agent input, pause timers, password never leaves the terminal | Item 3: decision 014, the detection/lock/suppression/pause/release, the sentinel test                                              |
| `0790b4a` | feat(stage-2c): emergency stop sends Ctrl-C to every terminal, shells stay open                                     | Item 4 (task framing): decision 015, `interruptAll`, the service leg, the stop tests                                               |
| `19195c5` | chore(stage-2c): add @xterm/xterm + @xterm/addon-fit to packages/ui for the terminal tab                            | Item 5 (STAGE-2.md item 4): the dependency (`packages/ui/package.json`)                                                            |
| `2c003db` | feat(stage-2c): terminal tab protocol — lifecycle events, list/read/resize commands, manager lifecycle seam         | Item 5: the protocol shapes + the manager's `onLifecycle` seam, 12 protocol tests                                                  |
| `7c94807` | feat(stage-2c): Terminal tab with xterm.js under the renderer CSP                                                   | Item 5: the UI (TerminalView/Tabs/Pane, the store, the styles), decision 016, the component + layout tests                         |
| `a5e2c89` | feat(stage-2c): file_read and file_edit tools — diff in the approval, backup, changed-on-disk refusal               | Item 6 (STAGE-2.md item 5): decision 017, the FsHost seam, the diff, the integrity checks, the node-fs host, the tests             |
| `9aa6950` | feat(stage-2c): working folder per chat — user-only set, validated, affects new terminals                           | Item 7 (STAGE-2.md item 6): decision 018, the protocol, the service handler, the UI display, the tests                             |
| `34acc4d` | test(stage-2c): history-persistence sweep — every 2c tool result proven in history, not just events                 | Item 8 (task framing): the sweep describes in the three test files; no bugs found                                                  |
| `eaa06a1` | fix(terminal): rcfile argv order + sudo-prompt state reaches the clients                                            | Bug C + bug D (§4.4): the argv fix and the `terminal-sudo-prompt` event, with tests                                                |
| `b72f52f` | test(stage-2c): real-window CDP verification of terminal + file tools                                               | Item 9 (task framing): the driver, the fake-server scenarios + flags, 31 server tests                                              |
| `ecc932a` | docs(stage-2c): PROGRESS item-9 entry + decision 019 (verification harness)                                         | Item 9: decision 019 + the PROGRESS.md entry                                                                                       |

All thirteen hashes match `git log --oneline` exactly (verified when this
report was written). The docs commit that carries THIS report and the
PROGRESS.md update follows `ecc932a` — a commit cannot contain its own hash,
so it is referenced here in prose rather than as a placeholder row (the same
honest convention the 2b report's §6 adopted).

---

## 7. Test and check status

The count before 2c was **657 tests in 30 files** (the 2b report §7's final
count, at `7456c6a`). 2c grew it to **919 tests in 44 files** — 262 new tests
across 14 new test files, all passing, none skipped:

```
657 → 919 tests, 30 → 44 files
```

The new test files (all added during 2c):

| File                                                       | Tests now | Added by                                 |
| ---------------------------------------------------------- | --------- | ---------------------------------------- |
| `packages/core/src/terminal/manager.test.ts`               | 28        | item 1 (`58b7e35`), grown by items 3/4/9 |
| `packages/core/src/terminal/output-ring.test.ts`           | 8         | item 1                                   |
| `packages/core/src/terminal/coalesce.test.ts`              | 9         | item 1                                   |
| `packages/core/src/terminal/osc133.test.ts`                | 11        | item 1                                   |
| `packages/core/src/terminal/strip.test.ts`                 | 11        | item 1                                   |
| `packages/core/src/terminal/rcfile.test.ts`                | 9         | item 1, fixed by bug C (`eaa06a1`)       |
| `packages/core/src/terminal/sudo.test.ts`                  | 6         | item 3 (`fdabe7f`)                       |
| `packages/core/src/tools/terminal-tool.test.ts`            | 24        | item 2 (`af1f2bc`), grown by items 3/8/9 |
| `packages/core/src/tools/diff.test.ts`                     | 8         | item 6 (`a5e2c89`)                       |
| `packages/core/src/tools/file-tools.test.ts`               | 33        | item 6, grown by items 7/8               |
| `apps/desktop/src/core-host/node-pty-host.test.ts`         | 6         | item 1                                   |
| `apps/desktop/src/core-host/node-fs-host.test.ts`          | 10        | item 6                                   |
| `apps/desktop/src/renderer/terminal-layout.test.ts`        | 7         | item 5 (`7c94807`)                       |
| `packages/ui/src/features/terminal/terminal-tabs.test.tsx` | 10        | item 5                                   |

Existing files grew too: `protocol.test.ts` 46 → 76 (the terminal + working-
folder shapes), `chat-store.test.ts` 51 → 73 (the terminal state + the sudo
fold + the working folder), `agent-service.test.ts` 55 → 71 (the stop leg, the
tab commands, the working folder, the history negatives),
`e2e-fake-tools-server.test.ts` 22 → 31 (the 2c scenarios), `chat-view.test.tsx`
34 → 37, `tools.test.ts` 23 → 25 (the approvalText seam), `run-turn.test.ts`
and `run-turn-tools.test.ts` gained the new event-fingerprint cases.

The final count of **919 tests in 44 files** is what `pnpm check` reports on
the tree this report is written against (§8).

---

## 8. Final `pnpm check` — complete output

Run from the repo root on the working tree this report is written against
(the 2c code through `ecc932a` plus the docs of this commit), before the docs
commit that carries this file. Pasted in full, verbatim (ANSI colour codes
stripped for readability; the vitest per-file lines, counts and duration are
unmodified):

```
$ pnpm run typecheck && pnpm run lint && pnpm run test
$ tsc -b && tsc -p tsconfig.tools.json
$ biome check .
apps/desktop/src/core-host/node-pty-host.test.ts:43:13 lint/style/useTemplate  FIXABLE  ━━━━━━━━━━━━

  i Template literals are preferred over string concatenation.

    41 │   try {
    42 │     // eslint-disable-next-line @typescript-eslint/no-require-imports
  > 43 │     require(repoRoot + '/node_modules/node-pty');
       │             ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^
    44 │   } catch {
    45 │     execSync('pnpm run rebuild:native', { cwd: repoRoot, stdio: 'pipe' });

  i Template literals are easier to read than a chain of + operators and quotes, and they avoid mistakes with spaces and escaped quotes.

  i Unsafe fix: Use a template literal.

     41  41 │     try {
     42  42 │       // eslint-disable-next-line @typescript-eslint/no-require-imports
     43     │ - ····require(repoRoot·+·'/node_modules/node-pty');
         43 │ + ····require(`${repoRoot}/node_modules/node-pty`);
     44  44 │     } catch {
     45  45 │       execSync('pnpm run rebuild:native', { cwd: repoRoot, stdio: 'pipe' });

packages/core/src/terminal/osc133.test.ts:65:24 lint/style/useTemplate  FIXABLE  ━━━━━━━━━━━━━━━━━━━

  i Template literals are preferred over string concatenation.

    63 │   it('holds a lone trailing ESC for the next chunk', () => {
    64 │     const parser = createOsc133Parser();
  > 65 │     expect(parser.feed('text' + ESC)).toEqual([]);
       │                        ^^^^^^^^^^^^^^
    66 │     expect(parser.feed(']133;A' + BEL)).toEqual([{ kind: 'start' }]);
    67 │   });

  i Template literals are easier to read than a chain of + operators and quotes, and they avoid mistakes with spaces and escaped quotes.

  i Unsafe fix: Use a template literal.

     63 63 │     it('holds a lone trailing ESC for the next chunk', () => {
     64 64 │       const parser = createOsc133Parser();
     65    │ - ····expect(parser.feed('text'·+·ESC)).toEqual([]);
         65 │ + ····expect(parser.feed(`text${ESC}`)).toEqual([]);
     66 66 │       expect(parser.feed(']133;A' + BEL)).toEqual([{ kind: 'start' }]);
     67 67 │     });
     68 68 │

packages/core/src/terminal/osc133.test.ts:66:24 lint/style/useTemplate  FIXABLE  ━━━━━━━━━━━━━━━━━━━

  i Template literals are preferred over string concatenation.

    64 │     const parser = createOsc133Parser();
    65 │     expect(parser.feed('text' + ESC)).toEqual([]);
  > 66 │     expect(parser.feed(']133;A' + BEL)).toEqual([{ kind: 'start' }]);
       │                        ^^^^^^^^^^^^^^^
    67 │   });
    68 │

  i Template literals are easier to read than a chain of + operators and quotes, and they avoid mistakes with spaces and escaped quotes.

  i Unsafe fix: Use a template literal.

     64 64 │       const parser = createOsc133Parser();
     65 65 │       expect(parser.feed('text' + ESC)).toEqual([]);
     66    │ - ····expect(parser.feed(']133;A'·+·BEL)).toEqual([{·kind:·'start'·}]);
         66 │ + ····expect(parser.feed(`]133;A${BEL}`)).toEqual([{ kind: 'start' }]);
     67 67 │     });
     68 68 │

packages/core/src/terminal/strip.test.ts:44:26 lint/style/useTemplate  FIXABLE  ━━━━━━━━━━━━━━━━━━━━

  i Template literals are preferred over string concatenation.

    42 │   it('removes the prompt markers and the text between them', () => {
    43 │     const prompt = `${PROMPT_START_MARKER}user@host:~${PROMPT_END_MARKER}$ `;
  > 44 │     expect(stripForModel(prompt + 'echo hi\n')).toBe('echo hi\n');
       │                          ^^^^^^^^^^^^^^^^^^^^

  i Template literals are easier to read than a chain of + operators and quotes, and they avoid mistakes with spaces and escaped quotes.

  i Unsafe fix: Use a template literal.

     42 42 │     it('removes the prompt markers and the text between them', () => {
     43 43 │       const prompt = `${PROMPT_START_MARKER}user@host:~${PROMPT_END_MARKER}$ `;
     44    │ - ····expect(stripForModel(prompt·+·'echo hi\\n')).toBe('echo hi\\n');
         44 │ + ····expect(stripForModel(`${prompt}echo hi\\n`)).toBe('echo hi\\n');
     45 45 │     });

packages/core/src/terminal/strip.test.ts:68:26 lint/style/useTemplate  FIXABLE  ━━━━━━━━━━━━━━━━━━━━

  i Template literals are preferred over string concatenation.

    66 │   it('removes a stray marker with no partner', () => {
    67 │     const orphan = `prefix ${PROMPT_START_MARKER} mid`;
  > 68 │     expect(stripForModel(orphan + ' cmd\n')).toBe('cmd\n');
       │                          ^^^^^^^^^^^^^^^^^

  i Template literals are easier to read than a chain of + operators and quotes, and they avoid mistakes with spaces and escaped quotes.

  i Unsafe fix: Use a template literal.

     66 66 │     it('removes a stray marker with no partner', () => {
     67 67 │       const orphan = `prefix ${PROMPT_START_MARKER} mid`;
     68    │ - ····expect(stripForModel(orphan·+·' cmd\\n')).toBe('cmd\\n');
         68 │ + ····expect(stripForModel(`${orphan} cmd\\n`)).toBe('cmd\\n');
     69 69 │     });

packages/core/src/tools/tools.ts:284:11 lint/complexity/noExcessiveCognitiveComplexity ━━━━━━━━━━━━━

  ! Excessive complexity of 48 detected (max: 25).

    282 │
    283 │
  > 284 │     async run(call: ToolCall, signal: AbortSignal): Promise<ToolCallResult> {
        │           ^^^
    285 │       const base = { callId: call.id, toolName: call.name };
    286 │       log(`tools.run: start ${call.name} (${call.id || 'no-id'})`);

  i Please refactor this function to reduce its complexity score from 48 to the max allowed complexity 25.

scripts/e2e-fake-tools-server.test.ts:860:12 lint/complexity/noExcessiveCognitiveComplexity ━━━━━━━━━━

  ! Excessive complexity of 33 detected (max: 25).

    858 │
    859 │ /** The scenario table the 2c checks drive. */
  > 860 │ export const SCENARIOS: Record<string, Scenario> = {
        │            ^^^^^^^^^^
    861 │   'term-open-run': { /* … */ },
    862 │   'term-timeout': { /* … */ },

  i Please refactor this function to reduce its complexity score from 33 to the max allowed complexity 25.

scripts/e2e-fake-tools-server.ts:905:10 lint/complexity/noExcessiveCognitiveComplexity ━━━━━━━━━━━━━

  ! Excessive complexity of 46 detected (max: 25).

    904 │ /** Build the ask for ONE step of a stage 2c scenario. */
  > 905 │ function step2cAsk(
        │          ^^^^^^^^^
    906 │   scenario: Scenario,
    907 │   options: Options,

  i Please refactor this function to reduce its complexity score from 46 to the max allowed complexity 25.

Checked 172 files in 59ms. No fixes applied.
Found 3 warnings.
Found 5 infos.
$ vitest run

 RUN  v5.1.2 /home/jon/Documents/Code/Kleio-Atelier

 ✓ packages/core/src/terminal/osc133.test.ts (11 tests) 7ms
 ✓ apps/desktop/src/main/control-socket.test.ts (4 tests) 16ms
 ✓ apps/desktop/src/main/tray.test.ts (8 tests) 17ms
 ✓ packages/core/src/tools/diff.test.ts (8 tests) 21ms
 ✓ packages/core/src/settings/settings-store.test.ts (19 tests) 11ms
 ✓ apps/desktop/src/main/core-process.test.ts (14 tests) 16ms
 ✓ packages/core/src/tools/echo.test.ts (6 tests) 18ms
 ✓ packages/core/src/model/base-url.test.ts (8 tests) 9ms
 ✓ packages/core/src/approvals/approvals.test.ts (33 tests) 44ms
 ✓ packages/protocol/src/protocol.test.ts (76 tests) 41ms
 ✓ packages/core/src/terminal/manager.test.ts (28 tests) 132ms
 ✓ packages/core/src/tools/tools.test.ts (25 tests) 61ms
 ✓ packages/core/src/model/tool-call-deltas.probe.test.ts (13 tests) 56ms
 ✓ packages/core/src/terminal/output-ring.test.ts (8 tests) 8ms
 ✓ apps/desktop/src/renderer/chat-layout.test.ts (8 tests) 7ms
 ✓ packages/core/src/tools/file-tools.test.ts (33 tests) 67ms
 ✓ packages/core/src/model/api-key-leak-audit.test.ts (33 tests) 63ms
 ✓ packages/core/src/agent/dev-approval-scenario.test.ts (10 tests) 64ms
 ✓ apps/desktop/src/core-host/node-fs-host.test.ts (10 tests) 17ms
 ✓ apps/desktop/src/main/settings-store.test.ts (13 tests) 21ms
 ✓ packages/core/src/agent/run-turn.test.ts (33 tests) 114ms
 ✓ packages/core/src/terminal/rcfile.test.ts (9 tests) 5ms
 ✓ apps/desktop/src/renderer/terminal-layout.test.ts (7 tests) 6ms
 ✓ packages/core/src/terminal/coalesce.test.ts (9 tests) 5ms
 ✓ packages/core/src/history/in-memory-history.test.ts (5 tests) 3ms
 ✓ apps/desktop/src/renderer/settings-layout.test.ts (4 tests) 4ms
 ✓ packages/core/src/terminal/sudo.test.ts (6 tests) 3ms
 ✓ packages/core/src/tools/tool-summary.test.ts (7 tests) 4ms
 ✓ packages/core/src/terminal/strip.test.ts (11 tests) 4ms
 ✓ packages/core/src/agent/event-seq.test.ts (7 tests) 6ms
 ✓ packages/core/src/agent/run-turn-tools.test.ts (36 tests) 262ms
 ✓ packages/core/src/agent/agent-service.test.ts (71 tests) 230ms
 ✓ scripts/e2e-fake-server.test.ts (25 tests) 350ms
Not implemented: HTMLCanvasElement's getContext() method: without installing the @napi-rs/canvas npm package
 ✓ packages/ui/src/features/terminal/terminal-tabs.test.tsx (10 tests) 58ms
 ✓ packages/core/src/model/openai-client.test.ts (56 tests) 567ms
 ✓ packages/ui/src/features/settings/settings-pointer.test.tsx (6 tests) 86ms
 ✓ packages/ui/src/features/settings/secret-backend.test.tsx (9 tests) 85ms
 ✓ apps/desktop/src/core-host/node-pty-host.test.ts (6 tests) 531ms
 ✓ packages/ui/src/features/settings/settings.test.tsx (59 tests) 226ms
 ✓ packages/ui/src/features/chat/chat-view.test.tsx (37 tests) 239ms
 ✓ packages/ui/src/state/chat-store.test.ts (73 tests) 387ms
 ✓ scripts/e2e-fake-tools-server.test.ts (31 tests) 1131ms
 ✓ apps/desktop/src/core-host/core-host.test.ts (10 tests) 1590ms
   ✓ dev approvals scenario (built host) (3)
     ✓ listens on nothing when KLEIO_DEV_TOOLS_PORT is unset — no way in 321ms
     ✓ refuses and emits nothing when the port is set but the gate is not 318ms
     ✓ emits approval-requested through the real registry when both locks are open 608ms
 ✓ packages/core/src/tools/terminal-tool.test.ts (24 tests) 2230ms
   ✓ terminal tool actions (stage 2c item 2) (7)
     ✓ run TIMEOUT: "still running" with the terminal id, then read returns more, then interrupt works 1002ms
   ✓ history persistence (item 8's rule, applied now) (6)
     ✓ history records the terminal run TIMEOUT result ("still running" + the terminal id), paired (stage 2c item 7) 1003ms

 Test Files  44 passed (44)
      Tests  919 passed (919)
   Start at  04:02:24
   Duration  2.54s (tests 55%, environment 19%, import 17%, transform 7%, worker 1%)
```

Notes on the output:

- **Typecheck clean** (`tsc -b && tsc -p tsconfig.tools.json` produced no errors).
- **Biome: 172 files checked, 0 errors, 3 warnings, 5 infos.** The three
  warnings are: the PRE-EXISTING `tools.run()` cognitive complexity **48**
  (`tools.ts:284` — recorded in the 2b report §5, untouched by 2c); and TWO
  NEW ones from the 2c harness code — `step2cAsk` **46**
  (`scripts/e2e-fake-tools-server.ts:905`) and the scenario-table helper
  **33** (`scripts/e2e-fake-tools-server.test.ts:860`). The five infos are
  `lint/style/useTemplate` (string concatenation preferred as template
  literals) in `node-pty-host.test.ts:43`, `osc133.test.ts:65-66` and
  `strip.test.ts:44,68` — all in test files, all FIXABLE, none silenced, none
  auto-fixed (the run was left as-is; fixing them would touch test code with
  no behaviour change, which the task forbids without a real problem). All
  reported honestly per AGENTS.md.
- **919 tests in 44 files, 0 failures, none skipped.** The "Not implemented:
  HTMLCanvasElement's getContext()" line is jsdom's known limitation when
  xterm's container is measured — the terminal-tabs test stubs the Terminal
  class, so it does not affect the result (the real rendering is verified in
  the window, §4).
- Exit code 0.

---

## 9. Housekeeping

- **Nothing was pushed.** AGENTS.md says never push; no push was made for any
  2c commit. (The only push in this repo's history is the user-explicitly-
  requested stage-1 push of 2026-12-17, recorded in PROGRESS.md's Remote
  section.)
- **Part 2d was NOT started.** STAGE-2.md is explicit: "Do not start the next
  part until the user says go." The next step is the user's go-ahead for 2d.
- **The decisions files added in 2c** (all verified to exist and consistent
  with the code when this report was written): `011-node-pty-boundary.md`,
  `012-approval-text-and-diff-integrity.md`,
  `013-terminal-output-protocol.md`,
  `014-sudo-password-prompt-handling.md`,
  `015-emergency-stop-terminal-interrupt-ownership.md`,
  `016-terminal-tab-and-xterm.md`,
  `017-file-tools-boundary-and-integrity.md`,
  `018-working-folder-per-chat.md`,
  `019-real-window-verification-harness.md`. No decision file references a
  wrong hash; the one stale reference found anywhere in the docs during this
  pass was in PROGRESS.md (the item-9 entry's "item 7" labels for the
  working-folder and sweep steps — STAGE-2.md numbers those items 6 and 8;
  the code's own test labels carry the same labels, so they were left
  untouched and are noted here instead of rewritten).
- **The real-window evidence** lives in `/tmp/kleio-2c-shots/` (27 PNGs,
  listed in §4.3) and the run logs in `/tmp` — deliberately NOT committed,
  per the same rule as the 2a/2b runs. The `pnpm check` log of §8 is
  `/tmp/kleio-2c-check-final.log`, also uncommitted.
- `Kleio.code-workspace` remains untracked and was not committed.
- No secrets or user data were committed. The fake server's logs contain only
  the scripted, local e2e traffic of a dev-only fake server; the sudo sentinel
  is a random per-run string that the scan proved appears nowhere.
- The working tree was clean before this commit (verified with `git status`)
  and is left clean after it.
