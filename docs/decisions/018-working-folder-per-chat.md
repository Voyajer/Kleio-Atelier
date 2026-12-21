# Decision 018: the working folder is a per-chat, user-only setting (stage 2c item 6)

## Context

STAGE-2.md Part 2c item 6 asks for a **working folder per chat, shown in the
UI, default the user's home**. The task adds the rules this decision has to
honour:

- The working folder is set by the **USER ONLY**; the agent cannot change it.
- A `cd` inside a terminal changes THAT SHELL's directory, not the working
  folder. The working folder is the chat's property; the terminal tool's
  `open` uses it as the cwd, but the agent has no action to change the chat's
  working folder.
- The path is **validated**: it must exist and IS A DIRECTORY (a non-existent
  path or a file is refused with a clear message).
- Changing the working folder affects **NEW terminals ONLY**; existing
  terminals keep their cwd, and the UI says so.
- **Persistence is deferred to stage 3**: for 2c it is CORE-MEMORY per chat
  only. (The DB is stage 3 — DESIGN.md §15 build order step 3, "Saved chats" —
  and the global `settings.json` is not per-chat, so neither can hold it now.)
- The default is the user's home. Core has no Node types (decision 008), so
  `os.homedir()` must be injected by the host, like `scheduleTimer`/`dataDir`.

Where the folder lives today: the terminal manager's `create(chatId, cwd)`
takes an explicit cwd per call; the terminal tool's `open` action passes
`input.cwd ?? options.defaultCwd`, and the service wires `defaultCwd` to the
data dir (`agent-service.ts`, the `defaultCwd is the data dir until item 7`
comment). There is no per-chat folder, no command to set one, and no UI
display of one.

## Decision (a): the folder lives on ChatState, keyed per chat, in the service

`ChatState` (`packages/core/src/agent/agent-service.ts`) gains one field:
`workingFolder: string`. It is created per chat in `chatState()` with the
injected default home, and only the service's own handler writes it. The
per-chat map is the right place because the folder IS a per-chat property
(STAGE-2.md 2c item 6: "working folder per chat"), the service is the owner of
per-chat state (history, controller, sink, tools, guidance), and every consumer
of the folder — the terminal tool's `open` (through `toolsFor`), the
`set-working-folder` handler, the `working-folder-changed` event — is either
the service or built by it.

It is NOT a global (one folder for every chat would break "per chat") and NOT
on the terminal manager (the manager is per-terminal lifecycle; the folder
outlives every terminal and is a chat setting, not a terminal property).

## Decision (b): the default home is INJECTED, never read in core

`createAgentService` gains an optional `homeDir?: string` option. The desktop
host (`apps/desktop/src/core-host/index.ts`) passes `homedir()` (already
imported there for `dataDir`). When the option is absent the default falls back
to the data dir (the same fail-closed shape as the pty/fs conditions: a host
that supplies no home gets a usable, if less specific, default — and in
production the host always supplies one). **Tests always inject a temp dir —
never the real home** (the stage safety rule). Core never imports `node:os`
(decision 008's rule: no Node lib in core), so `os.homedir()` cannot be called
there; the injection seam is the option, exactly like `dataDir`/`scheduleTimer`.

## Decision (c): validation goes through FsHost.stat — the MINIMAL addition

The set command must verify the path exists and IS A DIRECTORY. The validation
needs fs/stat, which goes through the injected `FsHost` (decision 017(c)) —
core's access is not widened. `FsHost.stat` today returns
`{ size, mtimeMs, mode }` for a REGULAR FILE and refuses anything else with
`'not-found'` ("is not a regular file"). That cannot answer "is this a
directory", so the interface gains ONE minimal operation:

- `FsHost.statDir(path): FsResult<FsStat>` — stat the path and report whether
  it IS A DIRECTORY. `'not-found'` when the path does not exist; a distinct
  `'not-a-directory'` reason when it exists but is not a directory (the
  "a file is refused with a clear message" rule). `FsStat` itself is unchanged
  (a directory's size/mtime/mode are carried the same way; the working-folder
  handler only uses ok/not-ok).

`node-fs-host.ts` implements it with `statSync` + `isDirectory()`; the fake
host in tests models directories as entries too. No other operation is added:
no listing, no create, no delete (decision 017's "the interface is deliberately
tiny" rule holds).

## Decision (d): the protocol — one user-only command, one event

- **Command `set-working-folder`** `{agentId, chatId, path}`: the USER's
  answer to "where should this chat's terminals start". It is a COMMAND, not a
  tool action: the model never sees it, no tool definition carries it, and
  `handle`'s dispatch is the only path that reaches it (the agent-blocked rule
  below). The command result is the plain `{ok: true}` (a setting, not a
  query) or a `{ok: false}` refusal.
- **Event `working-folder-changed`** `{agentId, chatId, workingFolder}`:
  emitted through the chat's ONE sink on every successful set, so every client
  (the desktop renderer, a future phone) learns the current folder without
  polling. It is an event rather than a field on a chat-state event because
  there is no chat-state event today and the folder changes asynchronously
  (the user sets it at any time); the event is the same channel every other
  state change travels (decision 016's pattern). The `terminal-created` event
  already carries each terminal's cwd, so the tab strip keeps working unchanged.

Union ordering follows the existing conventions (most-specific-first where
keys overlap; `set-working-folder`'s result is `okResult`-shaped so it joins
the union after the terminal results, pinned by a no-stray-keys test).

## Decision (e): new terminals pick it up; existing terminals are unaffected

The terminal tool's `open` action passes `input.cwd ?? options.defaultCwd`.
Item 7 changes `defaultCwd` from the data dir to the CHAT's working folder
(`workingFolderFor(ctx.chatId)`), so a terminal opened after a change starts
there. An EXISTING terminal keeps the cwd it was created with: the manager's
`Terminal.cwd` is set once at `create()` and never re-read, and nothing in the
change path touches a live terminal (the new-terminals-only rule is structural,
not a filter). A `cd` inside a shell changes only that shell's process cwd —
the manager never observes it (the pty is a byte pipe; the folder is the chat's
property), which is exactly the rule the task states.

## Decision (f): the agent cannot change it — structurally, not by convention

There is NO tool action that sets the working folder: the terminal tool's
seven actions are open/run/read/send_input/interrupt/close/list, and none
writes `ChatState.workingFolder`; no other tool exists that could. The
`set-working-folder` command is a USER command: it is dispatched only from
`handle` (the UI's path), and the model's tool calls go through
`tools.run(call, signal)` — a different channel with no path to commands. The
test suite pins this two ways: (1) no advertised tool input schema carries a
working-folder field, and (2) the command is not reachable from a tool call
(there is no tool named `set-working-folder` or similar in any registry).

## Decision (g): persistence is DEFERRED to stage 3 — recorded, not silently dropped

For 2c the folder is CORE-MEMORY per chat only: it lives on `ChatState`, dies
with the process, and is never written to disk. Persistence moves to stage 3
because:

1. The **database is stage 3** (DESIGN.md §15 build order step 3: "Saved
   chats"). Storing the folder in SQLite now would mean building the store
   layer early, which is a different item.
2. The **global `settings.json` is not per-chat** (it is one file for the whole
   app, owned by the main process). Writing a per-chat setting there would be
   a schema change to a file that is not per-chat, and would still need a
   migration when the DB lands.

When stage 3 lands, the folder becomes a `chats` column (or a chat-settings
row) and the core-memory field becomes a cache of it. The command, the event,
the validation and the new-terminals-only rule are unchanged by that move.

## Decision (h): file tools resolve relative paths against the chat's folder

`file_read`/`file_edit` take a `path` that may be absolute or RELATIVE. Today
the tools pass the path straight to `fs.realpath`, which resolves relative
paths against the PROCESS cwd — wrong for a chat whose working folder is
elsewhere. Item 7 wires the tools to the chat's folder: the service hands each
chat's file-tool definitions a `resolveRelative(path, workingFolder)` helper
(the service's own, pure: `path.isAbsolute`-free string logic — a leading `/`
means absolute, anything else joins onto the folder), and the tools resolve
before any fs call. The resolution is done in CORE (pure string logic) and the
fs host still only ever sees absolute paths, so the FsHost boundary stays
tiny. Absolute paths are untouched. The test pins: a relative `file_read`
resolves against the chat's working folder (a file inside the temp folder is
found), and an absolute path is unchanged.

## Decision (i): the UI shows the folder, minimal and honest

`ChatStore` gains `workingFolder: string | undefined` (filled by the
`working-folder-changed` event; `undefined` until one arrives — the honest
"not announced yet" state, never a guessed default). `ChatView`'s header shows
a small label: `Folder: <path>` when set, nothing when not. A full "change
working folder" affordance is OPTIONAL and deliberately NOT built in 2c: the
task says the display is the requirement and a change UI must say "affects
new terminals only" if added; the minimal honest display satisfies "shown in
the UI" without inventing a settings surface the stage file does not ask for.
The store test pins the event→state path; the component test pins the label
and its absence when unset. The UI imports `@kleio/protocol` only (DESIGN.md
§3), so the event shape is all it needs.

## Alternatives considered and rejected

- **A per-chat map inside the terminal manager** — rejected: the folder is a
  chat setting that outlives every terminal; the manager is the terminal
  lifecycle owner, and putting a chat property there would make the manager
  hold state it does not own.
- **`os.homedir()` inside core behind a dynamic import** — rejected for the
  same reason as decisions 011/017: a dynamic import does not make core's
  build boundary Node-free, and it hides the dependency instead of naming it.
  The injection seam (option `homeDir`) is the documented shape.
- **Re-using `FsHost.stat` for the directory check** — rejected: `stat`
  refuses non-files with `'not-found'`, which cannot distinguish "does not
  exist" from "is a file" from "is a directory", and the task demands a CLEAR
  message for each. `statDir` with a `'not-a-directory'` reason is the minimal
  operation that answers the question honestly.
- **A `get-working-folder` command for the UI** — rejected: the event already
  announces every change on the same channel as every other state change, and
  the command-result union would gain a branch for a value that is always
  known to the client through the event. (A late joiner can still see the
  folder through `terminal-created` events' cwd; a dedicated catch-up command
  is not needed in 2c.)
- **Persisting to `settings.json` now** — rejected (see (g)): the file is not
  per-chat and the DB is stage 3.

## What this is NOT

- Not item 8 (history persistence): a working-folder change is a SETTING, not
  a message, so it does NOT appear in chat history. It is announced through
  the event channel only. (Recorded here so the next reader does not have to
  re-derive it.)
- Not a file_create/file_delete tool, not a cwd sandbox, not a Files-tab
  workspace panel (decision 017's "What this is NOT" still holds).
- Not a change to the approval protocol or the terminal tool's approval shape.

## Consequences

- `ChatState` gains `workingFolder`; `createAgentService` gains `homeDir?`;
  the terminal tool's `defaultCwd` becomes the chat's folder.
- `packages/protocol` gains `set-working-folder` (command) and
  `working-folder-changed` (event), both pinned by `protocol.test.ts` shapes
  (parse/pin/reject, no stray keys).
- `FsHost` gains `statDir`; `node-fs-host.ts` implements it; the fake hosts in
  tests model directories.
- The UI store + header show the folder; the "affects new terminals only" note
  ships with the (optional) change affordance, which 2c does not build.
- Tests: default = injected home; set validates (dir ok, non-existent refused,
  file refused); new terminals start there (assert the spawned cwd); existing
  terminals keep their cwd; the agent cannot change it (no tool action; the
  command is user-only); the event fires on success; file tools resolve
  relative paths against the folder; protocol shapes; UI display.
