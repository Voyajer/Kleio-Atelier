# Kleio

A desktop AI chat client. Stage 1 is a working skeleton: an Electron window that
streams replies from an OpenAI-compatible server (Unsloth Studio by default),
with reasoning collapsed behind a toggle, a stop button, and a settings form.

## Requirements

- Node.js 22 or newer
- pnpm 12 (`corepack enable` then `corepack prepare pnpm@12.29.0 --activate`, or `npm i -g pnpm`)

## Run it

```sh
pnpm install
pnpm dev
```

`pnpm dev` builds the main process, preload and core host, starts the renderer
dev server and opens the Electron window.

To run the production build instead:

```sh
pnpm build
pnpm start
```

## Configure a server

1. Open **Settings** in the app.
2. Set the base URL (default `http://localhost:8888/v1` for Unsloth Studio),
   an optional API key, and pick a model (the list is filled from `/v1/models`).
3. **Test connection** verifies the server is reachable and detects the context
   size when the server reports one; otherwise type it by hand.
4. **Save**. Blank fields are never sent, so the server default applies.

The API key is stored through Electron's `safeStorage` (the system keyring on
Linux — KWallet on KDE — when available), not in a config file.

## Check it

```sh
pnpm check   # types, lint, tests
pnpm test    # tests only
pnpm lint    # biome only
```

## Layout

- `packages/protocol` — Zod shapes for commands and events (the wire contract).
- `packages/core` — model client, minimal turn runner, in-memory history, agent service.
- `packages/ui` — chat view and settings form; talks only through a `Connection` interface.
- `apps/desktop` — Electron main, preload, core in a `utilityProcess`, renderer.

See `docs/DESIGN.md` for the full design and `docs/STAGE-1-REPORT.md` for what
stage 1 verified and what it could not.
