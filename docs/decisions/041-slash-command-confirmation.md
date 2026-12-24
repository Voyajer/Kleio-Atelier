# 041 — The unknown `/…` confirmation lives in the composer, before the send

## Context

Stage 3b item 9 (STAGE-3.md): "Anything starting with `/` that is not a known
command is sent as normal text only after a one-line confirmation."

Two halves own different facts:

- The CORE (`packages/core/src/agent/slash-commands.ts`, `dispatchSlashCommand`)
  knows which commands exist. For an unknown `/…` it returns
  `{kind: 'unknown'}` and the agent-service stores the text as a user message
  WITHOUT sending it to the model (stage 3b item 9 core commit 821d355).
- The UI (`packages/ui/src/features/chat/ChatView.tsx`) owns the composer and
  is the only place a confirmation can be shown before the send.

The UI cannot import core (DESIGN.md section 3 boundary), so the UI keeps its
own display copy of the registry (`packages/ui/src/features/chat/slash-commands.ts`)
with the same names, descriptions and implemented flags.

## Decision

(a) **The confirmation is local composer state, shown before the send.**
`ChatView.submit()` checks the trimmed draft: if it starts with `/` and
`knownSlashCommand(text)` is false, it does NOT call `onSend`. It stores the
text in `pendingConfirmation` and renders a one-line `role="alertdialog"`
above the composer quoting the text. "Send" then calls `onSend(text)` (the
core stores it as a normal user message); "Cancel" drops it. Nothing is sent
until the user confirms — the spec's "only after a one-line confirmation".

(b) **A known command sends straight through.** `/help`, `/title …`,
`/model …`, `/context` and the not-yet-implemented names skip the dialog:
the core handles them (or answers "not available yet") and they never reach
the model.

(c) **The autocomplete mirrors the core registry.** The typed `/` (no space
yet) shows the matching commands from the UI copy; arrow keys move, Enter/Tab
selects, Escape clears. Selecting fills the draft with `/name ` so the user
can type arguments. The UI copy is a display mirror only — a command added to
the core without being added to the UI copy simply does not autocomplete, it
still works when typed. The core's own tests pin the core registry.

(d) **Why not a core-driven confirmation?** The core's `unknown` dispatch
already refuses to run the text; adding a round-trip (send → core says
"confirm?" → UI asks → send again) would duplicate the dialog and delay the
honest refusal. The composer-side check uses the same registry data the core
uses, so the two answers cannot disagree about WHICH commands are known.

## Rejected alternatives

- **Core-side confirmation event** (core emits "needs confirmation", UI asks,
  UI re-sends). Rejected: two sources of truth for the confirmation, and the
  text would cross the boundary twice.
- **Sending unknown `/…` immediately and showing a toast.** Rejected: the
  spec says "only after a one-line confirmation" — sending first is the exact
  behaviour the spec forbids.

## Tests

- `packages/ui/src/features/chat/chat-view.test.tsx` — the six item-9 tests:
  menu shows/narrows, selection fills the draft, unknown asks (nothing sent
  before confirm), cancel sends nothing, known command sends straight through.
- `packages/core/src/agent/slash-commands.test.ts` and the agent-service
  tests pin the core half (unknown is stored, never sent to the model).
