# 052 — The error event stays authoritative: buffered startup delivery + no masking

## Status

Accepted — item 4 follow-up (real-window verification). Builds on 030
(database seam and schema), 034 (chat management) and 019 (real-window
verification harness); supersedes nothing.

## Context

Item 4: when the database fails to open, the user must see the REAL reason
(`apps/desktop/src/core-host/database-open-failure.ts` — a newer-schema
database names `./kleio.sh update`). The core host posts the reason as a
`database-failed` 'error' event at module top level — before the `ready`
message and before the main process has created the window. Driving the real
window (decision 019 harness, item 4 check) showed the reason never reached
the banner, for two independent reasons:

1. **Dropped in main.** `core-process.ts` forwarded core events with
   `mainWindow?.webContents.send(...)`; with no window (or a destroyed one),
   the event was discarded. Even with a window, `webContents.send` before the
   page loads is dropped by Electron — the preload's listener is not
   subscribed yet.
2. **Masked in the store.** The store's own startup commands (`get-state`,
   `list-chats`) then fail against the dead database, and each failure called
   `recordFailure`, replacing the real reason with the generic "Chat
   management needs the database; this host has none" notice.

Found in the real window only: the reason reached the store on paper, then
was overwritten a moment later. The pre-window case was proven by capturing
the console output of the main process during a real run.

## Decision

### 1. The main process buffers core events until the renderer is ready

- `apps/desktop/src/main/index.ts`: `pendingCoreEvents` + `rendererReady`.
  `forwardCoreEvent(event)` buffers instead of dropping when the renderer is
  not ready (no window, destroyed window, or before first load); the buffer
  flushes on `did-finish-load`. The `closed` handler resets `rendererReady`
  so a new window (the activate path) starts with a fresh renderer.

### 2. The preload buffers until the first listener attaches

- `apps/desktop/src/preload/index.ts`: events that arrive while `listeners`
  is empty go into `pendingEvents`; the first `onEvent` caller replays them.
  The main process flushes at `did-finish-load`, but the store subscribes only
  once React mounts — a moment later — so this closes the remaining gap.

### 3. The store never lets a command failure mask an error on the banner

- `packages/ui/src/state/chat-store.ts`: `recordFailure` returns early when
  `state.error !== undefined`. A command failure does NOT replace an error
  already on the banner; an 'error' EVENT stays authoritative over the
  command failures that follow it. A later 'error' event still replaces
  whatever is shown (`applyErrorEvent` unchanged), and `clearError()` still
  dismisses everything.

## Rejected alternatives

- **Retry the failed events later** — no: the buffered events are replayed
  once, at the earliest point the renderer can receive them; a retry loop
  would need a timeout policy and could still lose events.
- **Let the store keep the LAST error** — no: the startup command failures
  are the generic "no database" notices; keeping the last would still mask
  the real reason the moment `list-chats` fails.
- **Send startup commands after the flush** — no: the store's commands are
  driven by the UI (App mount, chats panel load), not by the window; gating
  them on a delivery event would couple the two.

## Consequences

- The banner shows the real reason on a fresh start with a broken database
  (driver proof: `verify-final-window.mjs` item4 check, screenshot
  `docs/screenshots/final/kleio-final-item4-db-failure.png`).
- The buffering is bounded: events are dropped only for a window that never
  loads (`isDestroyed()`), the same lifecycle as before.
- No protocol change; the buffering lives in the desktop shell (main +
  preload) and the store.

## Tests

- `packages/ui/src/state/chat-store.test.ts` — "an error event is not masked
  by a later command failure (item 4)".
- `apps/desktop/scripts/verify-final-window.mjs` — item4 check (real window:
  the banner names the newer schema and `./kleio.sh update`, not the generic
  "needs the database" notice).

## What this does NOT do

- It does not change WHEN the core posts `database-failed` (still at module
  top level — the buffering exists for that).
- It does not deliver events to a window that was never created (the
  activate-with-no-window case: events buffer only while a window exists;
  with none, they still drop — same as before this change, recorded here).
- It does not mask in the other direction: a later 'error' event still
  replaces what is on the banner.
