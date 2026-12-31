# Follow-up items report (sidebar tabs, unsplit bubbles, trash header, min window, AGENTS.md)

Date: 2026-12-31. Branch: `main`. All work pushed to `origin/main`
(`4bbff83..b9ca5f4`). Every item was committed only after `pnpm check`
exited 0; the final `pnpm check` run passed 2560/2560 tests across 101
files.

## 1. Sidebar "Chats" / "Memory" tabs — commit `1236a6d` (screenshots in `c1a3cda`)

The left sidebar now has a two-tab strip — **Chats** and **Memory** — and the
active tab fills the sidebar. The Memory **side panel** and the chat header's
**Memory button** are gone. Tab switching is pure UI state (`App.tsx`
`sidebarTab`): it never touches the store, the open chat or a running reply.
The Memory tab loads the memory list when it becomes active (the load-when-
open rule the side panel had).

Pinned by `packages/ui/src/App.test.tsx` (tab strip replaces the panel;
switching never changes the open chat or a running reply).

Proof: `node apps/desktop/scripts/verify-tabs-window.mjs` → **2/2 PASS**.
Screenshots opened and confirmed:
`docs/screenshots/tabs/kleio-tabs-chats-tab.png`,
`kleio-tabs-chats-tab-again.png`, `kleio-tabs-memory-tab.png`,
`kleio-tabs-memory-tab-width.png`.

## 2. Reply bubbles are never split by tool rows — commit `6d14632`

While a reply is live, a tool call no longer splits the reply into a second
bubble. The store stamps a split on the streaming bubble at the moment the
call is announced (`markToolSplit` + `UiMessage.toolSplits` in
`packages/ui/src/state/chat-store.ts`); `MessageBubble` in
`packages/ui/src/features/chat/ChatView.tsx` renders each text segment as its
own `.message-content-text` div with the tool row between segments — **one
bubble, the tool row inside it**. Approval cards still render in-bubble via
the `toolRender` wiring. Multiple calls keep order; the row holds for the
rest of the turn and after it ends.

**The post-reopen view is unchanged, as requested.** After a restart the
transcript shows the tool row as its own top-level entry between the user row
and the assistant bubbles, then the text bubbles below — the old order, not
the in-bubble live order. (Hydration is untouched on purpose.)

**Honest limitation (real-wire behaviour) — CORRECTED (item 1 fix).** The
core used to announce a tool call only after the ENTIRE first HTTP stream
drained (`run-turn.ts` `drainStream` emitted text deltas during the drain;
`toolCallStarted` fired after), so text streamed in that SAME response —
e.g. "After the call." — landed ABOVE the in-bubble row. The item-1 fix
changed this: `toolCallStarted` is now emitted DURING the drain, and the
client flushes the pending text on each `finish_reason` boundary, so text
streamed after the call in the same response lands BELOW the row. The
bubble is never split and the row stays inside it. The post-reopen view is
unchanged (hydration keeps the tool row as its own entry, as documented
above).

Proof: `node apps/desktop/scripts/verify-item2-window.mjs all` → **2/2 PASS**
(real Electron window + fake tools server, temp data dirs only). Screenshots
opened and confirmed:
`docs/screenshots/item2/kleio-item2-live-after-turn.png` — ONE bubble
containing all the text with the `file_read … ok` row inside it;
`kleio-item2-reopen-after-restart.png` — the unchanged reopen view (tool row
as its own entry, bubbles below).

Also fixed a pre-existing timing flake found by this work: the store test
"gives message ids from a stable scheme" used fixed 40 ms sleeps; under load
the second send could land while the first turn was still running and get
refused. It now awaits `connection.settled()` deterministically.

## 3. Trash button on the right, immediately before the caret — commit `eb66e13`

The Trash section header already rendered title → 🗑 button → caret; this
pass made the right-alignment explicit and pinned it:

- `apps/desktop/src/renderer/styles.css`: `.chats-section-toggle-title`
  gains `margin-right: auto`, so the trash button and caret hug the right
  edge even when the title grows (long count, i18n).
- `apps/desktop/src/renderer/chat-layout.test.ts`: pins `margin-right: auto`.
- `packages/ui/src/features/chat/chats-panel.test.tsx`: pins the DOM order
  title < button < caret inside the header row.
- `apps/desktop/scripts/verify-final-window.mjs` `item7-trash-header`: now
  measures geometry — PASS requires `button.left >= title.right` and
  `button.right <= caret.left`.

Proof: `node apps/desktop/scripts/verify-final-window.mjs item7-trash-header`
→ **1/1 PASS**. Screenshot opened and confirmed:
`docs/screenshots/final/kleio-final-item7-trash-header.png` — `TRASH (1)`
left, 🗑 on the right, ▸ caret far right.

## 4. Minimum window 900×500 with the Terminal open — commit `da9b994`

`apps/desktop/src/main/index.ts` already sets `minWidth: 900, minHeight:
500`; this pass added the proof and refreshed the stale comment (it named
the removed Memory header button).

New check `item4-min-terminal` in `verify-final-window.mjs`: resize the
viewport to 900×500 (`Emulation.setDeviceMetricsOverride`), open the Terminal
workspace, and require ALL of:

- viewport is 900×500 and the terminal workspace is open;
- no document overflow, horizontal or vertical (nothing cut off);
- the chat header wraps (no horizontal overflow);
- the composer and its textarea are fully on screen (1 px tolerance for
  fractional layout);
- the message box is **usable**: a real typed message reaches the composer's
  value through real key events.

Proof: `node apps/desktop/scripts/verify-final-window.mjs item4-min-terminal`
→ **1/1 PASS**. Screenshot opened and confirmed:
`docs/screenshots/final/kleio-final-item4-min-terminal.png` — 900×500
window, Terminal pressed, composer fully visible with typed text.

## 5. AGENTS.md edit — commit `b9ca5f4`

The user's uncommitted one-line edit ("Don't push to github unless
specifically asked to, and never work outside this folder.") was committed
alone, as requested.

## What was run, what failed, what was not verified

- `pnpm check` exits 0 before every commit (final: 2560/2560 tests, 101
  files). One pre-existing test flaked once under load (item 2 section above);
  it is fixed deterministically and has passed since.
- All real-window harnesses ran against temp `HOME` / `XDG_RUNTIME_DIR` /
  `KLEIO_DATA_DIR` folders only — never the real data dir.
- NOT verified: the live model smoke test (`pnpm smoke:model`) — no model
  server was running; every check above used the fake tools server.
- NOT verified: a live pty inside the Terminal pane — the item 4 "Terminal
  open" state is the workspace toggle with no terminal tabs (the honest empty
  state, since terminals are created by the agent via the terminal tool).
- Pre-existing biome warnings (cognitive complexity in `ChatView.tsx` /
  `chat-store.ts`) remain; they are warnings, not errors, and predate this
  work.

## Commits (all pushed)

| Commit    | Item                                                        |
| --------- | ----------------------------------------------------------- |
| `1236a6d` | 1 — sidebar Chats/Memory tabs replace the Memory side panel |
| `c1a3cda` | 1 evidence — sidebar tab screenshots                        |
| `6d14632` | 2 — tool rows render inside the live reply bubble           |
| `eb66e13` | 3 — trash button right of the title, before the caret       |
| `da9b994` | 4 — 900×500 minimum window verified with Terminal open      |
| `b9ca5f4` | 5 — AGENTS.md user edit, committed alone                    |
