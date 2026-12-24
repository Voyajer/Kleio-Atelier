# 040 — Export runs in the main process; the core only formats

## Context

Stage 3b item 8 asks for "one chat to Markdown or JSON through a save dialog
in the main process". Three constraints collide:

1. The core has no filesystem (decision 008) — it cannot write a file.
2. The save dialog is an Electron API — only the main process has it.
3. The formatting must be identical for the app and the CLI, and must not
   drift into a second implementation.

## Decision

(a) **Formatting lives in the core** as pure functions
(`packages/core/src/store/chat-export.ts`): `formatChatMarkdown`,
`formatChatJson`, `formatChatExport`. They take the stored messages and a
title and return a string. No I/O, no Node APIs, fully unit-testable. The CLI
can import the same module, so both export identically by construction.

(b) **The dialog and the write live in the main process**
(`apps/desktop/src/main/index.ts`, `exportChat()`). The renderer asks through
one new IPC channel (`kleio:export-chat`, `IPC.exportChat`); the main process
reads the history from the core with `get-state`, formats it with the core's
formatter, shows `dialog.showSaveDialog`, and writes the file with
`node:fs/promises.writeFile`. The renderer never touches the filesystem.

(c) **The IPC result carries only `{ok, path?}`** — never the content. A
buggy renderer can learn where a file was written, never what is in it. The
preload method is `exportChat(chatId, format)`; the format is validated in
the handler (`markdown` | `json`, anything else refused).

(d) **Markdown is the readable form, JSON the stored form.** Tool calls are
collapsed to one line (name + argument length); tool results to a 120-char
preview. The JSON form is the lossless stored structure (attachment refs ride
along when the protocol carries them). No secrets: the history messages carry
none, and the formatter adds none — a test asserts no key-like strings appear.

(e) **Default filename** `kleio-<sanitized-chatId>-<date>.md|.json`. The chat
id is sanitized to `[a-zA-Z0-9_-]` so a crafted id cannot escape the folder.

## Rejected alternatives

- **Export as a core command with a path argument.** Rejected: the core would
  need a filesystem seam and the dialog would still be main-process; two
  owners for one action.
- **Renderer-side download (blob + anchor).** Rejected: no native save
  dialog, and it would give the renderer file-writing power the app
  deliberately does not have.

## Tests

- `packages/core/src/store/chat-export.test.ts` — the formatters (9 tests).
- `packages/ui/src/features/chat/chat-view.test.tsx` — the header buttons ask
  the shell with the right format; no buttons when the shell has no surface.
- The full round trip (dialog + write + read back) is covered by the real-window
  verification script (item 10), which drives the actual main-process handler.
