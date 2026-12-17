# Stage 1: skeleton and a window that chats

## Goal

Launch the desktop app, type a message, watch the reply stream in from an OpenAI-compatible server, and stop it mid-reply.

## Build

1. Workspace: pnpm, TypeScript strict, Biome, Vitest, `.gitignore`, git repo. `pnpm check` runs types, lint, tests.
2. `packages/protocol`: Zod shapes for commands (send message, stop, get/save connection, list models, get state) and events (text delta, reasoning delta, turn finished, error, status).
3. `packages/core`: model client; a minimal turn runner shaped like `runTurn` (no tools yet) with stop via AbortSignal; in-memory history.
4. `packages/ui`: chat view with streaming, reasoning collapsed, stop button, and a settings form: base URL, API key, model picker, temperature, context size, "test connection". Talks only through a `Connection` interface.
5. `apps/desktop`: Electron main, preload, core running in a `utilityProcess`, renderer using an IPC `Connection`.

## Details

- Server is Unsloth Studio, probably `http://localhost:8888/v1`; make it configurable.
- Fill the model picker from `/v1/models`. Try to detect context size; fall back to a manual field.
- Blank settings are not sent.
- Show clear states for server down, model loading, and errors.
- One provider only, but give it an ID and type so more can be added.
- API key: use Electron `safeStorage`, and check that it is really using the KDE keyring backend rather than plain text. Note the result.
- Renderer: context isolation on, no Node integration.

## Not in this stage

Tools, approvals, database, saved chats, memory, docking, characters, web server, screen control.

## Done when

- `pnpm check` passes and the app builds.
- Tests use a fake model and cover streaming, stop, server error, and invalid commands.
- `README.md` says how to run it.
- `docs/STAGE-1-REPORT.md` lists what works, what you couldn't verify (GUI behavior, the real server), choices you made, and problems.

Then stop. Don't start stage 2.
