# Stage 2: tools, terminal, approvals, emergency stop

Read AGENTS.md, docs/DESIGN.md and docs/DESIGN-ADDENDUM.md first. The addendum overrides DESIGN.md.

This is the first stage where a bug can affect the user's real system. Work in four parts, in order. **After each part: run `pnpm check`, run the real app and watch it, write `docs/STAGE-2<letter>-REPORT.md` (what you ran and saw, what you could not verify, choices made), commit, and stop. Do not start the next part until the user says go.** If you cannot stop and wait, stop anyway and say so.

Safety rules for this whole stage:

- Nothing may run a command or edit a file without an approval that the user gave in the UI. No test or script may bypass this in the shipped code path; tests use a fake tool or an injected approver.
- The agent can never approve its own request, and no tool output can look like a user message or approval.
- Never run destructive commands while testing (no rm outside temp folders you created, no package installs, no sudo).
- Verify with a fake model first. Only use the real model server if the user says it is up.

## Part 2a: safety first

Build these before any tool can run anything:

1. **Control socket.** A Unix socket in `$XDG_RUNTIME_DIR/kleio/` with mode 0600, owned by the main process. A second CLI entry (`kleio --stop`, also a script in `scripts/`) connects and sends `stop`. Add `pnpm kleio -- --stop` for development. A stale socket from a crashed run must be replaced safely.
2. **Emergency stop semantics.** Aborts every running turn, marks pending approvals cancelled, sends interrupt (Ctrl-C) to terminals later. Must work while the UI is frozen. Test: stop arrives during a streaming reply and during a pending approval.
3. **Stop buttons.** Always-visible Stop in the window (already exists; make it stop everything) and a tray icon with a Stop item. Document the Plasma shortcut setup in README.
4. **Approval request model.** In protocol: `approval-requested` event with `{requestId, agentId, chatId, tool, summary, exactAction, justification?, expiresAt|null}`, and `answer-approval` command with `{requestId, decision: 'approve'|'deny'|'defer', note?}`. `exactAction` is the literal text that will run, and the UI shows it first and prominently. `justification` is shown below, labelled as the agent's claim. Rules never read it.
5. **Approval UI.** Inline in the chat. Approve / Deny / Defer, an optional response-note field sent with the decision. Countdown per DESIGN.md section 7: default 5 minutes configurable, requesting agent may set longer, shorter (floor 30 s) or indefinite; expiry defers, never denies; pause while the note field is focused/typing or the mouse is over the banner. The timer lives in core.
6. **Core approvals module** (`packages/core/src/approvals/`): pending requests held in memory and written to the database later (stage 3); decisions resolve exactly once; a decision for an unknown or already-resolved id is an error, not a crash.
7. **Note delivery.** A deny note goes back with the refusal. An approve note is delivered after the tool result in a clearly separate user-role message. Core strips the marker used for it from all tool output so tool output can never imitate it. Check how the chat template of the connected model treats extra user messages before settling on where it goes; write the finding in docs/decisions/.
8. **A fake `echo`-style tool** that always asks for approval, to prove the whole path (request, UI, answer, timeout/defer, stop) with tests and in the real window.

Done when: fake tool approvals work in the real window, `kleio --stop` stops a running turn, the timer pauses and defers correctly, and tests cover each.

## Part 2b: tool system and loop

1. `defineTool({ name, description, input: z.object(...), approval, run(input, ctx) })`, `tools.run(call, signal)` in the order from DESIGN.md section 6: find and validate, approval, timeout and stop signal, trim output (keep start and end), readable errors, log. Every tool call gets a result, even "Not run: the user stopped". Tool errors return as text. Tool output must be marked as untrusted data.
2. Extend `runTurn` to multi-step: model call, tool calls, results, repeat, up to `maxSteps` (default 50), returning done / stopped / error / step-limit. Add the guidance/queue hook (`takeGuidance`) even if the UI for it is simple.
3. Decide whether to use the AI SDK for tool-call parsing. Evaluate against the real Unsloth Studio / llama.cpp tool-call format (streamed tool call deltas, partial JSON, parallel calls, invalid arguments). Choose the simpler option that handles those correctly, and write the reasoning in docs/decisions/. If you keep hand-rolled parsing, test partial and malformed tool-call deltas.
4. Fix the two known issues: `seq` must be one per-chat monotonic counter owned in one place; a failure after the user pressed Stop is reported as `stopped`.
5. Tool call UI: collapsed to one line each (name, short summary, status), expandable.

Done when: a fake model that emits tool calls drives a multi-step turn including a denied call, a stopped call, an invalid-arguments call and a step-limit case, in tests and in the real window.

## Part 2c: terminal and files

1. **Terminal manager** in core (node-pty): create, write, resize, list, interrupt, kill, read output since a cursor. Cap of 4 terminals per chat. Bash only, started interactively with a Kleio rcfile that sources `~/.bash_profile`, then installs the hook (see addendum): command start/end markers with exit code, append to `PROMPT_COMMAND`, `KLEIO_AGENT=1`, `shopt -u expand_aliases`, separate history file. Strip ANSI and prompt text from the model's view; keep raw bytes for the tab.
2. **Terminal tool** with actions open, run, read, send_input, interrupt, close, list. `run` waits for the end marker, returns exit code and trimmed output, and on timeout reports "still running" with the terminal id so the agent can read more, send input or interrupt. Always asks for approval in this stage.
3. **Sudo.** Detect password prompts. While one is waiting: block agent input to that terminal, return "waiting for the user to enter the password", pause approval and idle timers. The password must not appear in any event, log, history or tool result. Test with a fake program that prints a sudo-style prompt, not real sudo.
4. **Terminal tab** in the UI with xterm.js showing the live shell; the user can type into it. Agent-opened terminals appear as extra tabs.
5. **file_read and file_edit tools.** Read: path, optional line range, size cap with a "read more" hint. Edit: exact-match replace with a unique-match requirement and a diff shown in the approval box. Always ask. Back up the original before editing (under `~/.local/share/kleio/backups/`), and refuse to overwrite a file that changed on disk since the agent last read it.
6. **Working folder** per chat, shown in the UI, default the user's home.

Done when: in the real window the agent (fake model first) opens a terminal, runs approved commands, a long command times out and is read later, interrupt works, a fake password prompt behaves as specified, and a file edit shows a diff and respects the changed-on-disk check.

## Part 2d: rules, doctor, end to end

1. **Always rules.** "Always" button on a terminal approval creates a prefix rule per DESIGN.md section 7: compare whole words, check every command in a compound line, ask on unparseable input (`$()`, backticks, writing redirects), warn on broad prefixes (`sudo`, `bash`, `python`), show and allow editing the rule before saving, Never rules beat Always. Store rules in a file under the config folder for now. Build the parser with a large test table including the cases: `pacman -Syu` vs `pacman -Syu krita`, `rm -r` vs `rm -rf` / `rm -d`, `ls && rm x`, `echo $(rm x)`, `cat a > b`.
2. **Doctor.** `kleio doctor` and a Setup page. Read-only checks: Node version, keyring backend, model server reachable and a model detected, bash present, node-pty loads. Show the exact fix command for failures. Never installs anything.
3. **End-to-end run** against the real Unsloth Studio at http://localhost:8888/v1 if the user says it is up: a harmless task like "list the files in the working folder and tell me which is largest", approving each command by hand. Report exactly what the model did, how it formed tool calls, and anything that failed.
4. Update README with the shortcut setup, terminal behaviour and doctor.

## Reporting

After each part, `docs/STAGE-2<letter>-REPORT.md`: what you ran and saw (not what you expect), what you could not verify, choices made, open problems. Do not push unless the user explicitly asks. Do not start the next part.
