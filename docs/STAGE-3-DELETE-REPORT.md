# Stage 3 delete fix — A4 real-window verification report

Date: 2026-12-26
Commits: `68a9916` (A1–A3 implementation), the commit carrying this report (A4 driver + screenshots + report).

## What was verified

`apps/desktop/scripts/verify-3-delete-window.mjs all` drives the real Electron app in a real window (temp HOME and temp data dirs, fake model server, fake-tools server on 127.0.0.1) and checks three scenarios end-to-end against a fresh database. Every check below re-opened the database with `node:sqlite` (close + fresh `openDb` after writes, to avoid WAL snapshot staleness) to prove stored rows before/after.

Final run, all with the final driver after both bundles were rebuilt (`pnpm run build:core-host` at repo root, then `pnpm run build` in `apps/desktop`):

```
PASS  delete-only-chosen    (afterCount 7; confirm-before-delete, "does NOT undo" warning, exactly-one-row removal, tool group survives, no orphans)
PASS  delete-from-here      (own dialog testid confirm-delete-from, own "does NOT undo" + "everything after it" warning, no plain dialog simultaneously, truncatedExactly, later plain Delete removes only one; beforeCount 4 → afterCount 1)
PASS  send-after-delete     (middle user row deleted, next request well-formed: lastRequestRoles ["system","system","user","assistant","user","assistant","user"], consecutiveUsers false, assistantBeforeFirstUser false, orphanToolResults 0, stored rows keep their shape)
```

## Check 1: delete-only-chosen (A1)

Scenario `title` with `KLEIO_DEV_TOOLS=1`: one tool turn plus a later plain turn.

- The Delete confirmation appears BEFORE anything is deleted and warns that deleting does NOT undo computer actions the step already ran.
- Confirming removes EXACTLY the addressed row (addressed by row id, decision 043/044). Every other row survives with its seq.
- The tool group survives; `node:sqlite` proves no orphaned `tool_call` / `tool_result`.
- The driver addresses the LAST `delete-message-` id (the latest user bubble), not the first.

Screenshots: `docs/screenshots/stage-3-delete/kleio-3-delete-delete-{1-tool-turn,2-after-turn2,3-confirm-dialog,4-after-delete}.png`

## Check 2: delete-from-here (A2)

Scenario `plain`: multiple turns.

- "Delete from here" is a separate menu action with its OWN dialog (`confirm-delete-from`), its own warning ("does NOT undo" + "everything after it"), and the plain Delete dialog is NOT shown at the same time.
- Confirming removes the addressed row AND everything after it (truncation proven exactly via `node:sqlite`).
- A later plain Delete on a remaining message still removes ONLY that one.
- The driver cuts at the SECOND `delete-from-here` id — cutting at seq 0 would delete the whole chat and prove nothing.

Screenshots: `docs/screenshots/stage-3-delete/kleio-3-delete-delete-from-{1-before,2-confirm,3-after}.png`

## Check 3: send-after-delete (A3)

Scenario `plain`: delete the middle user row, then send a new message; parse the fake-tools server log (lines prefixed `[fake-tools] `, format `chat request #N message[i] role: "..." tool_calls=[ids]`).

- The next request the fake server receives is well-formed: no two consecutive user messages, no assistant message before the first user message, no orphaned tool result. The repair merges what the deletion left adjacent — fixed at request-build time only (`normaliseRequestMessages` in `run-turn.ts`), stored rows untouched.
- Stored rows keep their shape (decision 044: request-time-only repair).

Screenshots: `docs/screenshots/stage-3-delete/kleio-3-delete-delete-after-1-after-send.png`

## Choices and notes

- **Delete targets the last action id.** `rowIdOfLastAction(atDelete, 'delete-message-')` — the LAST action is the latest user bubble; the first would target turn-1's user row at seq 0.
- **Delete-from-here cuts at the second id** for a non-vacuous truncation proof.
- **Both bundles must be rebuilt** before window runs: `pnpm run build:core-host` at repo root (the stale `out/core-host/index.cjs` lacks new commands and makes delete-from-here silently no-op) and `pnpm run build` in `apps/desktop` (stale renderer bundle hides delete UI changes).
- **DB reads after writes** require close + fresh `openDb` to avoid a stale WAL snapshot.
- **Fake-server log lines are NOT JSON** and are prefixed `[fake-tools] `; the driver parses them with regexes matching `^\[fake-tools\] chat request #...`.
- **Approval banner approve button** has no `data-testid`; the driver clicks `.approval-approve` (see `ApprovalBanner.tsx`).

## Honest verdict

All three checks **PASS**. The implementation, tests, and real-window behaviour all agree:

- Delete removes only the chosen message (whole tool step / swipe candidates together).
- Delete from here is a separate action with its own confirmation doing the old truncate behaviour.
- The next model request after any deletion is valid — repaired at request-build time, stored rows untouched.
