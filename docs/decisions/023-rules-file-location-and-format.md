# Decision 023: the rules file lives at `app.getPath('userData')/rules.json` — atomic, mode 0600, loaded once at startup, persisted by the main process (stage 2d fix pass)

## Context

Stage 2d item 2 built the Always/Never rule machinery (DESIGN.md §7). Two
boundary questions had to be answered before the rules could persist:

1. **Where does the file live?** The core has no file access (DESIGN.md §3:
   core imports protocol only, never Node `fs`; decisions 008/011/017 all
   enforce it), and the UI never touches Node at all. The only process that
   knows the user-data path is the Electron **main** process.
2. **Who writes it, and when?** The core's rule store is the only holder of
   rules in memory; every change it reports must reach disk, and a corrupt or
   unreadable file must never crash the app.

The stage 2d verify pass proved the resolution on this machine: `userData`
resolves under `$HOME/.config`, so the real path observed was
`~/.config/kleio/rules.json`. The decision states the path honestly as
`app.getPath('userData')/rules.json` and records the observed resolution — the
path is never hardcoded to a home-relative constant.

## Decision (a): the file is `<userData>/rules.json`, owned by the main process

[`rules-store.ts`](../../apps/desktop/src/main/rules-store.ts) exposes
`rulesPath(userDataDir)` → `join(userDataDir, 'rules.json')`, and the main
process wires it to `app.getPath('userData')`
([`index.ts`](../../apps/desktop/src/main/index.ts), `rulesFilePath()`).
User data only, never the repo (DESIGN.md §3: "User data goes in
`~/.config/kleio/` … never the repo").

Observed resolution on the verify machine: `app.getPath('userData')` resolves
to `$HOME/.config/kleio`, so the file was found at
`~/.config/kleio/rules.json`. The code does not assume that — it asks Electron
for the path, so a different machine or a changed XDG config dir moves the
file with it.

## Decision (b): the format is `{ rules: [...] }`, written atomically at mode 0600

- **Envelope**: `persistedRulesSchema` validates `{ rules: [Rule, ...] }`
  before it is ever written and on every read. The envelope exists so a
  future field (schema version, settings) can be added without breaking the
  file, and so a bare array on disk is rejected as invalid rather than
  silently accepted.
- **Atomic write** (`saveRules`): serialise to a temp file in the SAME
  directory (`rules.json.tmp-<pid>-<ts>`), `fsync` (best-effort — a platform
  that does not support it must not lose the rules), then `renameSync` over
  the target. No partial file survives a crash: the rename is atomic on
  POSIX, so a reader sees either the old file or the new one, never a half.
- **Mode 0600** (owner read/write only), opened with `openSync(path, 'wx',
  0o600)` — the same mode as the control socket. Rules carry the user's
  approvals, so another user on the machine must not be able to read or edit
  them.
- **Re-validate before writing**: `saveRules` runs the same schema check as
  the loader and REFUSES to write anything the schema rejects (an empty words
  array, a bad decision enum, a missing id) — the file can never contain
  something the loader would reject.

## Decision (c): loaded ONCE at startup via `apply-rules`; every change persisted by the main process on the core's instruction

- **Load path**: at startup the main process reads the file
  (`loadRules` → `{kind: 'loaded' | 'missing' | 'problem'}`) and hands the
  result to the core exactly once through the `apply-rules` command
  ([`commands.ts`](../../packages/protocol/src/commands.ts) — the same
  one-shot handover shape as `apply-settings`). A MISSING file sends nothing
  (the core starts with no rules, the normal first-run state). A CORRUPT or
  unreadable file sends `{rulesProblem: …}` — the core starts with no rules
  and surfaces a notice (`rules-load-failed`), never a crash. The same rule
  the settings file follows.
- **Persist path**: the core's rule store fires its `onChange` hook on every
  create/edit/delete; the core host posts a `rules-changed` instruction to the
  main process
  ([`core-host/index.ts`](../../apps/desktop/src/core-host/index.ts)); the
  main process validates the wire shape (`z.array(ruleSchema)`,
  [`core-process.ts`](../../apps/desktop/src/main/core-process.ts)) and calls
  `saveRules` atomically. A write failure is logged, never thrown into the
  core — the core keeps running with its in-memory rules either way.
- The main process exposes `loadRules` / `saveRules` / `rulesPath` and nothing
  else: there is NO path from a tool call or a model event to a write. The
  agent never reaches the file (the same structural argument as decision 018(f)
  and 020: rule mutations are UI commands only).

## Note: the rules management UI lives in Settings, not the §10 Rules page

DESIGN.md §10 lists a Rules page among the UI pages. Stage 2d put the rule
management surface (list, edit, delete) in the **Settings** form instead.
This is recorded here so the next reader does not treat it as an oversight:
the rules are a small per-tool list with a create/edit/delete surface that
fits the existing settings form's shape, and a dedicated page for one list
would be a new navigation surface the stage did not ask for. When the §10
pages land (Memory, Rules, MCP), the rules section can move as a pure UI
move — the commands (`list-rules`, `create-rule`, `edit-rule`,
`delete-rule`), the store, and the file are unchanged by it.

## Why not the alternatives

1. **Store rules in the database** — rejected for 2d: the DB is stage 3
   (DESIGN.md §15 build order step 3, "Saved chats"; decision 018(g) made the
   same call for the working folder). A JSON file under userData is the
   stage-2d-appropriate home, and the file format's envelope makes the later
   migration to a `rules` table a data move, not a redesign.
2. **Let the core write the file** — rejected: core has no Node `fs`
   (decisions 008/011/017), and the main process is the only owner of the
   user-data path.
3. **Write in place (no temp+rename)** — rejected: a crash mid-write would
   leave a half-written file that the loader would reject, turning a transient
   failure into a persistent one. Atomic rename is the same guarantee the
   settings file and the file tools' edit path already use (decision 017(c)).
4. **A world-readable file** — rejected: rules are the user's approval
   decisions; mode 0600 matches the control socket's treatment of
   privilege-adjacent state.

## What this is NOT

- Not per-chat: rules are per TOOL, app-wide (stage 2d item 2). A chat
  inherits them; there is no per-chat rule file.
- Not a secrets store: no API key or credential ever rides this file
  (decision 001's rule). The file carries word lists, decisions, tool names
  and timestamps only.
- Not the settings file: `settings.json` (connection config) and `rules.json`
  are separate files with separate loaders, so a corrupt rules file cannot
  take the connection settings down with it.

## Consequences

- `apps/desktop/src/main/rules-store.ts` owns the file: `rulesPath`,
  `loadRules`, `saveRules` — all pinned by `rules-store.test.ts` (temp files,
  never the real home: the atomic write, the 0600 mode, the envelope
  validation, the corrupt-file → problem result, the missing-file → missing
  result).
- `apps/desktop/src/main/index.ts` wires the path to `app.getPath('userData')`,
  builds the startup `apply-rules` command, and persists on `rules-changed`
  (`onRulesChanged`).
- `apps/desktop/src/main/core-process.ts` validates the `rules-changed` wire
  shape before forwarding (a malformed message is ignored, never thrown —
  pinned by `core-process.test.ts`).
- The real-window harness (`verify-2d-window.mjs`, `rules-manage` and
  `rules-restart` checks) observed in the built app: the rules list renders
  and edits through real clicks, and the rules survive an app restart with
  the same temp HOME (the persistence proof). Harness contract per decision
  019.
