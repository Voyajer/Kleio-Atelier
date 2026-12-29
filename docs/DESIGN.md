# Kleio design

A local-first personal assistant that remembers things and performs desktop tasks by controlling the computer.
Single user, Arch Linux, KDE Plasma on Wayland. A rewrite from scratch.

This describes the whole planned program. **Build only what the current stage file asks for.**
The design matters early because later features must not require rework.

## 1. Architecture

Five pieces: model client, agent loop, tools, state, interface.
The first four form the **core**, which knows nothing about the UI. Commands go in, events come out, plain data only.

- Electron app, always running (tray is fine).
- Core runs in its own `utilityProcess`.
- The UI talks to the core through a `Connection` interface, with an IPC version (desktop) and later a WebSocket version (phone browser). Same React UI for both.
- Phone access (last stage): small web server, off until enabled, username/password, HTTPS for internet access, hashed passwords, lockout on repeated failures. The first approval answer from either screen wins. A reconnecting phone fetches current state.

## 2. Stack

TypeScript 7 (strict), pnpm workspaces, Electron 45, electron-vite 6 (Vite 8), Biome, Vitest,
AI SDK with the OpenAI-compatible provider (we write the loop), Zod, SQLite via `node:sqlite`,
node-pty, official MCP SDK, Fastify + WebSocket, pino.
UI: React, dockview, xterm.js, Zustand, Tailwind, CodeMirror 6.

## 3. Layout

```
kleio/
  package.json  pnpm-workspace.yaml  tsconfig.base.json  biome.json  AGENTS.md  docs/
  packages/protocol/src   commands, events, Zod shapes
  packages/core/src/      agent/ model/ context/ tools/<tool>/ approvals/ store/ mcp/ agents/ index.ts
  packages/server/src     web server and login
  packages/ui/src/        connection/ features/<feature>/ components/
  apps/desktop/src/       main/ preload/ core-host/ renderer/
  apps/web/src
```

Allowed imports:

- `protocol` imports Zod only.
- `core` imports `protocol`. Never Electron, React or `ui`.
- `server` imports `protocol`, `core`.
- `ui` imports `protocol`. Never `core`, Node or Electron.

Group by feature, tests next to code, consider splitting a file past 300-400 lines.
User data goes in `~/.config/kleio/` and `~/.local/share/kleio/`, never the repo.
Create folders when something goes in them.

## 4. Models

The LLM engine is **completely separate** from Kleio. The user runs Unsloth Studio (llama.cpp). Kleio never launches or manages an engine.

**Providers** (any number, usable at the same time): name, base URL, API key, type.
Type is OpenAI-compatible for now. TODO later: native Anthropic and other APIs. Keep the type field.
Keys go in KWallet / the system keyring, not the database or a config file.

**Model profile** (per model per provider): context size, vision support, sampling, thinking options,
extra request parameters (JSON passed through), prices.

**Character** (Model tab): preferred provider and model, sampling overrides, step limit. A chat can override temporarily.
Blank settings are not sent, so the server default applies.

**Model selection:**

1. The agent's preferred model, if usable (downloaded but not loaded counts).
2. The parent's model, with a notification.
3. Whatever is loaded, with a notification. If the API can't report that, the provider's default model.

No preference: inherit the parent silently. A main agent uses the user's chosen default, then whatever is loaded.

- Unusable means provider unreachable, model not listed, or load failure.
- Settings follow the model actually used.
- If the fallback lacks a needed ability (vision), say so and stop.
- Notify once per change. Record provider and model on every reply.
- Ask before a fallback that moves from a local model to a paid/cloud one.

**Unsloth Studio notes (verify against the running server, do not assume):**

- `GET /v1/models` lists models and whether each is loaded.
- "Model auto-switch" (Settings > API) loads the requested model. A cold start with nothing loaded has been reported to fail; if so, call the load endpoint and retry.
- llama.cpp's `/props` and `timings` may not be passed through. Always allow a manual context size.
- Unverified: whether switching applies the user's saved launch settings.

**Context budget:** reserve room for the reply plus a large tool result; compact when what remains is smaller. Not a bare percentage.

**Non-local providers:** show a small amber warning that data leaves the network, plus a marker on agents using them.
This PC, LAN and Tailscale count as local; guess from the address, with a checkbox to override.

**Usage and pricing:** per-model prices (input, cached input, output per million tokens), entered by hand.
Store provider, model, tokens and price on each reply. Totals by provider, model, agent, chat.
Unknown is shown as unknown, not zero. Local is free by default. Optional spending warning per provider.

**Utility model:** set globally in Settings, for titles, recaps, shortening long tool output, condensing web pages
and suggesting memories (user confirms). Not for permission decisions. Keep originals so the agent can reread exact text.
Code asks for "the model for titles/summaries", never assumes the chat's model.
Compaction defaults to the chat's own model. If unset or unreachable: use the chat's model when idle, or skip nonessential jobs.
(An embedding model, later, is a separate setting.)

**Sharing a model:** one queue per provider with a concurrency limit (1 for a single-GPU machine).

- Queue by request (each agent step), not by task.
- Release the slot while running tools, waiting for approval or waiting on a subagent.
- Priority: user messages, permission decisions, agent/subagent steps, background jobs.
- Prefer staying on one conversation for consecutive steps (prompt cache). Don't swap models every step.
- A user message sent mid-generation waits for the step to finish; "send now" interrupts; Stop is immediate.
- Show what a request is queued behind.

## 5. Agent loop

`runTurn({model, instructions, history, tools, emit, signal, takeGuidance, maxSteps = 50})`
returns `'done' | 'stopped' | 'step-limit'`.

Uses AI SDK `streamText` with tools that have no `execute`; iterate the result stream
(text delta, reasoning delta, tool call, abort, error), await the response messages, then run each call
through `tools.run(call, signal)`. Skip invalid calls correctly. Check the installed SDK's types for exact names.

Rules:

- Every tool call gets a result, even "Not run: the user stopped".
- Tool errors are returned to the model as text.
- One AbortSignal reaches everything. A subagent's signal follows its parent's.
- There is a step limit.
- The loop only emits events. No global state.
- Events and approvals carry `agentId`.

A per-chat controller handles guide / queue / interrupt. Test with a fake model.
Later: save history as it grows, context check, repeated-call detection.

## 6. Tools

`defineTool({ name, description, input: z.object(...), approval, run(input, ctx) })`

`tools.run` order: find and validate, permission and approval, timeout and stop signal,
trim output (keep start and end), readable errors, log.

- Start with terminal, file_read, file_edit, screenshot, mouse. Merge tool families into action tools.
- Changing the tool list mid-chat reprocesses context. On-demand toolsets (`find_tools`) later.
- Terminal returns the exit code. On timeout it reports still-running, with a way to read more or kill.

## 7. Permissions and approvals

- Per tool per character: **off / ask / auto**.
- Layers: global (ceiling), chat, character. Strictest wins. **Never** rules beat everything.
- "Always" is a prefix rule per character, with a "for everyone" option.
  - Compare whole words: always-approving `pacman -Syu krita` offers `pacman -Syu`; `rm -r` must not allow `rm -rf` or `rm -d`.
  - Check every command in a compound line. Ask when unparseable (`$()`, backticks, writing redirects).
  - Warn on broad prefixes (`sudo`, `bash`, `python`). Show and allow editing the rule before saving. This is not a sandbox.
- Controls live on the character card's **Tools** tab, tools grouped (computer, web, memory, agents, MCP) with a group setting, presets, and the effective result shown.
- New and imported characters start with terminal, mouse and file editing off. Permissions are stored in the database, not the card. Re-importing keeps them but says the text changed.
- An agent-spawned or agent-added character can't exceed the adder. User-added characters use their own settings.
- A message from another character never counts as user approval.

**Subagent requests:**

- Off or Never: refused.
- Main agent has it on auto: the **main agent** decides: grant once, grant for the rest of this task (that action only, ends with the task), deny, or defer to the user if really unsure (should be rare).
- Main agent would have to ask: goes to the user (approve / deny / defer).
- A "who approves: main agent or me" setting on the Tools tab, default main agent.
- A subagent in its own chat wakes the main agent; if busy, it's handled at the next step. The decision is a separate short request, so a waiting main agent can't deadlock.

**Approval box:** exact action first and prominent; then the agent's **justification**, labelled as its claim (rules never read it);
optional **response text** from whoever decides, delivered with the decision.

- On deny the note returns with the refusal. On approve the action runs exactly as shown and the note is read after ("yes, but differently" should be a deny).
- Core adds the note in a marked section and strips that marker from all tool output, so output can't imitate the user.
  (Check how the chat template treats added user messages before choosing where the note goes.)

**Timer:**

- Default 1 hour (REVERSED from 5 minutes in stage 2g item 10), adjustable via the core-owned `approvalTimeoutSeconds` setting. The requesting agent can set longer, shorter or indefinite. Floor: 30 s.
- Expiry **defers**, never denies. The agent is told it's pending and continues with unrelated work.
- Pauses while the user types a response or moves the mouse over the banner (phone: taps or expands it).
- Late approval wakes the agent; an identical reissued call runs without asking again. It should check the situation first.
- For subagents, the user's timer starts when the request reaches the user.
- The timer lives in core.

## 8. Storage, context, memory

One SQLite file; database code only in `core/store`; versioned migrations. Images and attachments are files.
Tables: chats (with `parent_id`), participants, messages (with author `agentId`), memories, links, rules, approvals.

**Request order** (for prompt caching): instructions and tools; memory and system summary (fixed at chat start);
summary of older conversation; recent messages.

**Compaction:** drop old screenshots, shorten old tool output, then summarize. Never split a call from its result.
It changes only what is sent; keep the full history and store the summary beside it.

**Memory:**

- `memory` tool: search, save, update, delete. Small set of core facts in every chat.
- Ranked full-text word search (verify FTS5 is available in `node:sqlite`); embeddings later.
- Memories have a `subject`; a `links` table (from, relation, to) uses a short fixed list of relations.
- Scope: global or per-agent. A request includes global core facts plus the speaker's own. New memories default to agent scope.
  Private memories may link to global subjects; global views never show private links. "Make global" button.
- Save only what the user said or confirmed, with its source. Management screen with list and link graph.
- Memories never grant approval.

## 9. Characters and multi-agent

One concept: a **chat with participants**.

- Character (card, avatar, model settings), Participant (character in a chat, with permissions),
  Scheduler (who speaks next, calls `runTurn`), Spawning (child chat or added participant).
  Delegated work is a child chat that reports back.
- User and agents use the same add/remove actions. The user can add or remove any agent from any chat.
- SillyTavern-like: add, remove, mute; reply modes (natural, list, pooled, manual); @mentions; [PASS]; ping-pong cap.
  One routing rule set. Default manual or list.
- **Swap** character cards by default (only the speaker's card and tools). A global Swap/Join setting for later A/B testing.
  In Join, the combined tool list notes who has what. `tools.run` enforces either way.
- The utility model can be an ordinary subagent character: a "good for / not good for" line on the card, few tools,
  narrow tasks, parent checks the result.

## 10. UI

- Default half chat / half workspace, freely dockable.
- Chats panel is **hierarchical**: spawned chats indented under the parent, collapsible; pending approval and running badges bubble up; deleting a parent asks about children.
- Pages: Memory (list and graph), Rules, MCP, Settings.
- Approvals inline in chat. Tool calls collapsed to one line. Stop always visible.
- Workspace tabs: Terminal, Files (live diff, accept/reject, backup before edit for undo, never overwrite a file the user changed), Screen (shows next click, take over), Tasks, Agents.
- Character presence: avatar, name, status (thinking/working/waiting), tray state, short personality card. Approval boxes stay plain.
- Polish matters: shared design variables, few reusable components, designed empty, loading and error states.
- Phone: chat, approvals, stop, bottom nav.

## 11. Chat management

- Create, rename, pin, archive, delete (to a restorable trash). Search titles and messages. Badges: running, waiting, unread.
- Edit, delete and regenerate messages. **Swipes like SillyTavern, on the latest reply only; once the user moves on, only the chosen one is kept.**
  Messages are a flat list; branching copies messages into a new chat.
- Rewinding doesn't undo actions on the computer: say so, and ask before swiping a turn that changed files or ran commands.
- **Titles:** utility model writes one or replies NONE. Try at the first user message; if NONE, after the next reply; give up after three and show the start of the first message.
  Refresh once at first compaction; regenerate on demand; never overwrite a typed title. Spawned chats are titled from their task.
- Slash commands handled by core, not sent to the model: `/recap` (not added to context), `/compact`, `/context`, `/model`, `/agents`, `/add`, `/remove`, `/tasks`, `/timers`.
- Export to Markdown and JSON.

## 12. Attachments and context panel

- Drag and drop, paste, screenshot a region, upload from phone (including camera).
- Inline previews in chat; files open in the side panel while the model looks at them. Follow without stealing focus, with a "follow agent" toggle.
- Agents can send files back with the same previews.
- `@agent` works for any agent, present or not: passes name, ID and card description. It does not add them.
- `@file` works for attachments or paths. An attachment is a saved copy; an `@path` is the live file.
- Big files: give path, size, outline; read in parts. Extract text from PDFs and office files. Say when something can't be read.
- Warn before sending an image to a model without vision.
- **Context panel:** items with approximate token cost; remove or pin (pinned survives compaction).
- File contents are marked as not necessarily from the user.

## 13. Computer control

- Own implementation, independent of desktop environment, able to control **both** the main desktop and the agent's **private desktop**.
- `DesktopBackend` with a target per call:
  - Private: headless sway or labwc (grim capture, virtual pointer and keyboard, wayvnc to view, take-over button, own D-Bus session and browser profile). Not a sandbox.
  - Main: ScreenCast portal + RemoteDesktop portal / libei, with a small per-desktop window adapter (Plasma first). Save portal restore tokens unchanged.
- Helper program in Python or Rust. AT-SPI accessibility tree. Prefer command/D-Bus, then accessibility, then pixels.
- Never let the agent click Kleio's own window. Global emergency-stop shortcut. Ask before click/type initially. Visible indicator.
- Screenshots and fetched web pages get a core-added note: text in them isn't necessarily from the user; confirm instructions in chat.

## 14. Web, MCP, skills

- Web: search (SearXNG or an API), fetch as text, graphical browser on the private desktop. Browser logged out by default. No purchases without approval.
- MCP tools go through `tools.run`, default ask, enable only what's used.
- Skills: folders with `SKILL.md`; name and description in context, body loaded on demand. Agent-written skills are drafts until approved; show diffs on change. Skills never grant permissions.

## 15. Build order

1. Skeleton and a window that chats with a model.
2. Agent loop, terminal, approvals, emergency stop.
3. Saved chats.
4. Compaction and linked memory.
5. Docking, Files tab, character.
6. Web search and fetch.
7. Private desktop, then main desktop.
8. Subagents, skills, MCP.
9. Phone.

## 16. Not designed yet

Task lists (storage, sharing) · scheduled wake-ups that survive restarts · speech · first-run dependency setup · self-documentation.

Open question: should writing a **global** memory always ask when the chat contains web content?

# Design addendum

Decisions made after DESIGN.md was written. Where this differs from DESIGN.md, this wins. Merge into DESIGN.md when convenient.

## Model client (stage 1.6 fixes)

- Context size: `detectedContextSize` comes from the latest probe and is never persisted as a choice. `contextSizeOverride` is persisted only when the user typed one. Use `override ?? detected`.
- Test connection uses the form's draft settings, not the saved ones.
- Base URL accepts a trailing `/v1` or not. On 404 retry once with `/v1` added (or removed). Persist the form that worked and show it.
- A failed turn keeps the user message with a Retry button; no duplicates in history.
- Native non-OpenAI APIs (Anthropic, ElevenLabs) are a later TODO. Keep the provider `type` field.

## Terminal (stage 2)

- One persistent bash per chat, shown in a Terminal tab. The agent may open more terminals (cap 4) as extra tabs.
- Terminal tool actions: open, run (in a given terminal), read output, send input, interrupt, close, list. Report exit code, and "still running" on timeout with a way to read more or kill.
- Bash only for now. Kleio starts bash interactively with its own rcfile that sources `~/.bash_profile` (which sources `~/.bashrc`), then installs a hook. The hook prints OSC 133-style markers for command start/end and exit code. It must append to `PROMPT_COMMAND`, never replace it. Zsh and fish can be added later behind the same marker contract; the terminal tool never names a shell.
- Agent shells: set `KLEIO_AGENT=1`; turn alias expansion off (`shopt -u expand_aliases`) so the text the user approves is exactly what runs; use a separate history file under `~/.local/share/kleio/`.
- Strip ANSI codes and prompt text from what the model sees. Keep colors in the tab.
- Sudo is allowed but always asks. When a password prompt is detected: block agent input to that terminal, tell the agent "waiting for the user to enter the password", pause approval and idle timers, and let the user type it in the tab. The password never appears in model-visible output, events or logs.

## Emergency stop (stage 2)

- A local control socket in `$XDG_RUNTIME_DIR`, user-only permissions. `kleio --stop` connects to it, so the user can bind it to a Plasma shortcut. In-app and tray Stop buttons do the same.
- Effect: abort every agent's turn, send Ctrl-C to foreground jobs, leave shells open, mark pending approvals cancelled. Works even if the UI is busy.

## Default trust

- Everything asks at first: every command and every file edit. "Always" prefix rules follow DESIGN.md section 7. Reads can become auto later.

## Tasks

- SQLite tables, scoped to the root chat so spawned chats share one list. Nesting up to 3 deep, statuses pending / in progress / done / blocked, parent done only when all children are. Numbering computed from position.
- Agents and the user edit through the same actions, with "last changed by". The user edits in the Tasks panel. If the user edits while an agent runs, the agent gets a short "user edited the task list" note at its next step and the edit wins.
- A compact list (titles and status) goes in the fixed part of the request. Task text is agent-written: never treated as instructions from the user, never grants permissions.

## Timers

- Stored in the database, owned by the creating chat. Absolute times (user's time zone) or countdowns. Recurring timers have a minimum interval and a cap per chat.
- Delivery mode, chosen by the agent per timer: notify (desktop notification and chime, no model), wake (message to the agent), or both. Default both. The user can change a timer's mode.
- A wake message is marked as from the system, queued to the next step boundary. It never counts as user approval.
- Timers missed while Kleio was closed fire once, in order, labelled missed. Timers don't run while Kleio is closed; start-with-session can be added later.
- Unseen alerts leave a marker on the chat's badge.

## Speech

- STT and TTS are providers using OpenAI-style audio endpoints (`/v1/audio/transcriptions`, `/v1/audio/speech`). Engines run separately and Kleio never launches them. Cloud providers get the same non-local warning and usage tracking.
- Start on CPU, on the PC or the home server (Minisforum HM80, Ryzen 7 4800U, 16 GB, no GPU, already running a model). Default TTS: Kokoro preset voices. Default STT: a Whisper server.
- Characters have a voice setting: provider, voice, optional reference clip. If the provider is down, fall back to a default voice with a notification. Cloned voices (Chatterbox, Qwen3-TTS, or a trained Piper voice) come later as another provider.
- Push-to-talk button in the window and on the phone (phone microphone needs HTTPS). Show the transcript before sending, with an optional auto-send setting.
- Voice never approves anything. Speak only the agent's own prose, not code, tool output or reasoning, in sentence-sized chunks. Starting to talk stops playback.

## Doctor (grows each stage)

- `kleio doctor` and a Setup page. Read-only. Checks only what is needed: stage 2 starts with Node version, keyring backend, model server reachable and a model detected, bash present, node-pty built.
- Each stage adds its feature's checks (sway/labwc, grim, wayvnc, portals, search provider, speech providers).
- Each failure shows the exact fix command, e.g. the `pacman` line. Never installs anything itself.

# Design addendum 2 (decisions since the first addendum, to 2026-12-22)

Paste at the bottom of docs/DESIGN.md. It overrides earlier text where they differ.

## Tools and approvals (as built and amended in stage 2)

- **Wire shape.** A model step that asks for tools is stored and sent as an assistant message with its `tool_calls`, followed by one `role: tool` message per call carrying the call id. Every call gets a result, including calls skipped by Stop ("Not run: the user stopped.") or by the brake. Tool text is wrapped in an envelope that cannot be closed from inside; the approval note is a separate, clearly marked user-role message after the result, and the marker is stripped from all tool output.
- **Flat advertised schemas.** Every tool is advertised as one flat object schema (`type: object`, `properties`, `required`, no `$schema`; `action` as an enum for multi-action tools). Validation stays strict inside the tool. Invalid-argument errors list the valid actions with required fields and an example; `{}` is reported as "no arguments arrived". Three consecutive invalid-argument results for one tool, across steps, end the turn with a visible notice.
- **Defaults.** Everything that runs a command or edits a file asks, including `file_read`. The terminal's `list` and `read` do not ask; `open`, `run`, `send_input`, `interrupt`, `close` do. `terminalId` is optional when the chat has exactly one terminal, and `run` with no terminal opens one in the working folder. Tools take an optional `justification` shown as the agent's claim (nothing is shown when absent; rules never read it).
- **Deferred approvals** are a dead end by design: Dismiss only; the user tells the agent in chat to try again, which creates a fresh request.
- **Rules.** Prefix rules per tool, compared whole word by whole word, checking every command of a compound line. Wrappers (`env`, `sudo`, `bash -c`, `xargs`, `find -exec`) are parsed through; assignment prefixes, `$()`, backticks, process substitution and writing redirects are unparseable and ask. **Never blocks** (no banner; the agent is told it was blocked by the user's rule); Never beats Always. The Always dialog works per segment of the command, with chips to choose the prefix length and a live "whole command covered" line. Rules are managed in Settings.
- **Timer.** The approval timeout is a Settings value (default 3600 s by the user's choice; floor 30 s for agent-set values; indefinite allowed) owned by the core.
- **Approvals inline** in the transcript at their tool line, with a pill above the composer when one is out of view; no layout jump, no focus stealing.
- **Terminal.** Persistent per-terminal views, replay from the output ring buffer, themable (own colors by default, importable from the user's Konsole profile).

## Prompts and models

- **System prompt layers**, in request order: the global system prompt (Settings), then the character's own prompt (stage 5; added on top, never replacing), then tools, then memory and summaries, then recent messages. Subagents inherit the global prompt. A global prompt cannot be overridden by a card.
- **Capability flags per model profile:** vision, audio input, thinking and how it is switched, native tool calls, parallel tool calls, structured output, system role, preserve reasoning in history (ON by default; the Settings toggle and the stored profile say when it is off). Detected where the server says, manual switch wins. Warn instead of failing.
- **Utility model** (global, stage 3): titles, later recaps, shortening, memory suggestions, web condensing; falls back to the chat's model with a notice. **Vision model** (global, optional, stage 3c): describes images for text-only models, cached by hash.

## Storage (stage 3)

- SQLite through an injected database interface; SQL lives in `core/store`. WAL, UUIDv7 ids, integer-millisecond times, forward-only migrations with a copy before each, a daily copy keeping seven, trash purged after 30 days.
- A message row is exactly what the model conversation contains, with typed parts; one assistant message per model step; reasoning always stored, sent back unless the model's profile turns preservation off (it is on by default).
- Crash safety: the user message is saved first; a streaming reply is saved periodically as incomplete; at startup calls with no result get "Not run: Kleio restarted", running turns are not resumed (the chat comes back idle with a notice), approvals still pending are marked cancelled because their turn is gone, terminals are gone.
- Search is FTS5 over titles and message text; tool output and reasoning are excluded by default with a toggle.
- Titles: utility model, after the first finished turn, `NONE` means retry, three tries, never overwrite a typed title.

## Loop detection (stage 3d)

The core detects short-string repeats, repeated blocks and repeated tool calls (also A-B-A-B), in the reply, in reasoning (looser limits) and across steps. A text loop aborts the stream, keeps the partial reply as incomplete with a notice, ends the turn and is trimmed from what is sent back next time; a tool loop never runs the repeated calls and is never retried automatically. Sampler penalties (repeat penalty, DRY) are optional per-model settings, unset by default and never set by Kleio, since they hurt reasoning and tool use.

## Chat state, modes, characters and skills (stage 3e)

Characters, chat state and skills answer different questions:

|            | Answers                         | Lives on                 | Can it change permissions?                    |
| ---------- | ------------------------------- | ------------------------ | --------------------------------------------- |
| Character  | Who is acting?                  | The speaker (persistent) | Sets its own baseline, up to the user's rules |
| Chat state | What is allowed here right now? | The chat                 | Only lowers, never raises                     |
| Skill      | How do I do this kind of task?  | Loaded on demand         | No, instructions only                         |

Only characters and chat state can limit what an agent may do; a skill (including one the agent writes) never restricts or loosens anything. Research and similar specialised behaviour is a character or a skill, not a mode.

Chat state is four independent per-chat settings. **Attendance:** present or away (set by `/away`, the header chip, or the origin of a timer- or task-started turn; a real user message ends it — a slash command does not). **Read-only:** mutating tools do not run (the per-action table: terminal open/run/send_input/interrupt/close and file_edit are mutating; terminal list/read and file_read are not; unknown actions fail closed as mutating); a refused call is a tool result, never an approval. **Careful:** two INDEPENDENT toggles, both can be on — Always rules are ignored (Never still blocks) and every call asks for approval, including reads; the approval box says why. **Memory off:** the chat neither reads nor writes memory (stage 4; stored, no UI toggle yet). **Temporary:** the chat is never stored (in-memory history, temp attachments, not searched, backed up or titled; "Keep this chat" promotes it; a non-local model provider still receives the conversation). State applies to every participant and to subagents, is rebuilt into a short system note after the character prompt on each request (never at the start, to keep prefix caching), and can only be changed by the user. The header chip is a UI follow-up (stage 3e deferred it).

In an away chat a call that would ask does not wait: it returns "Not run: needs approval and the user is away; queued", the request stays in a list the user reviews on return (Dismiss, or create an Always rule), and approving never resumes a turn; the user tells the agent in chat to try again. A read-only `check_command` tool (stage 4) answers "runs / would ask / blocked" per segment for a list of commands, without executing and without quoting the rules.

## Rendering (stage 3b)

GitHub-flavoured markdown for assistant messages, Shiki highlighting with copy and collapse, math only as `$$…$$`, `\(…\)` and `\[…\]`, Mermaid stays a code block. User messages plain except code; per-message raw/markdown toggle. No raw HTML, remote images blocked until clicked, links external only (`http`, `https`, `mailto`) with the real URL shown, local paths inert. Streaming renders finished blocks once and keeps scroll stable. Edit, delete and regenerate act on whole tool-call groups; swipes only on the latest reply; branching copies into a new chat; rewinding never undoes actions on the computer and says so.

## Attachments and files (stage 3c and 4 onward)

- **Images:** pasted, dropped or attached; stored as files, referenced from messages; sent at full resolution by default (an optional cap in Settings; the server may still limit tokens). Tool-produced images travel as a marked user-role message after the tool text. A crop and zoom action lets the agent look at a region at full resolution (stage 4). No vision: warn, or use the vision model.
- **Documents (stage 4):** reading a big file returns a map first (PDF outline or the first line of each page, headings, sheet names and sizes, slide titles, archive listing), then ranges on request. Tables come back as text tables; figures are listed with page, caption and alt text; slide notes and Word comments are included; a figure or page can be rendered as an image at a chosen resolution. Formats: PDF, docx, xlsx, pptx, csv, OpenDocument (odt, ods, odp), legacy doc/xls/ppt through LibreOffice, rtf, epub, ipynb, plain text, SQLite (schema and sample rows, read-only).
- **Extractor setting** per format family: Auto (system tool when installed, else built-in), Built-in only, System tools only (poppler, pandoc, LibreOffice, p7zip, optionally tesseract). The doctor reports what is installed. Documents are read, never executed (macros ignored), with size, time and decompressed-size limits.
- **Archives** (zip, tar.gz, 7z): list, read single members on request, never extract everything automatically; refuse path traversal, cap decompressed size, say when encrypted.
- **Email** (`.eml` first, then `.mbox` and `.msg`): headers and body as text, attachments become attachments again with a depth cap, remote content never fetched.
- **Audio and video (stage 6, with speech):** subtitles first (sidecar srt/vtt/ass or embedded tracks), Whisper as fallback, the source stated. A video becomes a timeline: duration, chapters, scene changes with timestamps, transcript lines per time window; frames are sent as images only when asked, with a cap. Long jobs run as background tasks with progress.
- **3D:** STL statistics (bounding box, volume, triangles, watertight) may be built in; rendering and STEP go through an MCP server or skill driving Blender, FreeCAD or OpenSCAD, not the core.
- Everything read from a file, page, email or image is marked as not necessarily from the user.

## MCP, skills, extensions

MCP is the extension mechanism for tools: Kleio is an MCP client (stage 8) with a settings list of servers (command, args, env), per-tool permissions and an off switch; servers run as separate processes, their output is untrusted, and the emergency stop reaches them. No separate plugin API. Skills carry instructions and may bundle a small script; weather and RSS news are skills over web fetch. A "bundle" (server plus skill plus default permissions) is a convention, not a system. Servers we write are standalone packages that import nothing from `core`. Email is an open question for stage 8: built-in IMAP/SMTP (send always asks, drafts by default, mail bodies untrusted) or a vetted MCP server.

## Placement changes

Utility model setting and titles: stage 3. Capability flags and images: stage 3c. Summaries, usage and price tracking, document readers, crop and zoom, context panel: stage 4. Web condensing, audio and video: stage 6. Self-documentation is a built-in read-only skill around stage 8.
