# Stage 1 report

Stage 1 goal: launch the desktop app, type a message, watch the reply stream in
from an OpenAI-compatible server, and stop it mid-reply.

## What was built and verified

### Workspace (step 1)

- pnpm workspace with `packages/protocol`, `packages/core`, `packages/ui`,
  `apps/desktop`. TypeScript strict, Biome, Vitest. `pnpm check` runs
  `tsc -b` + `tsc -p tsconfig.tools.json`, `biome check .` and `vitest run`.
- `pnpm check` passes: **7 test files, 65 tests, all passing** (last run at the
  end of this stage).

### Protocol (step 2)

- Zod shapes for commands (send-message, stop, get-connection, set-connection,
  list-models, get-state, plus test-connection and reset-history) and events
  (text-delta, reasoning-delta, turn-finished, error, status, message-completed).
- Every event carries `agentId`, `chatId` and a monotonic `seq`. RPC envelopes
  validate on both sides of IPC. 12 tests.

### Core (step 3)

- `ModelClient` interface; OpenAI-compatible client over `fetch` with an SSE
  parser: `/v1/models`, best-effort `/v1/props` context size, `/v1/chat/completions`
  streaming, `delta.reasoning` and `delta.reasoning_content` read, temperature
  and bearer auth sent only when set, status mapping (401/403 unauthorized,
  404 model-not-found, 429 model-loading, 5xx unknown, unreachable → retryable).
- `runTurn` with one `AbortSignal`, emitting events and returning
  done/stopped/error/step-limit. In-memory history. Agent service dispatching
  commands, keeping per-chat history and refusing a second send while running.
- 27 tests, including a fake model covering **streaming, stop mid-reply, server
  error and invalid commands** (the STAGE-1 "done when" list).

### UI (step 4)

- `Connection` interface is the only route from UI to core; a fake connection
  drives the tests. `ChatStore` applies core events. Chat view streams text,
  keeps reasoning collapsed behind a toggle, shows an always-visible Stop,
  error banners and an empty state. Settings form: base URL, API key, model
  picker, temperature, context size, test connection; blank fields are dropped.
- 26 tests. The UI imports only `@kleio/protocol` and React — no core, Node or
  Electron (DESIGN.md section 3 respected).

### Desktop app (step 5)

- Electron main: window with `contextIsolation: true`, `nodeIntegration: false`,
  navigation blocked, user data under `<appData>/kleio`. Preload exposes a
  Zod-validated `kleio` bridge (`send`, `onEvent`, `secretBackend`, `setSecret`).
- Core runs in a `utilityProcess` (`src/core-host`); the main process owns the
  request/response map and relays events to the renderer. The renderer builds
  `App` + `ChatStore` + `createIpcConnection` from that bridge.
- `pnpm run build` produces `out/{main,preload,core-host,renderer}`. **Verified
  by running it**: the app launches and the window renders (header, settings
  button, composer, empty state). `pnpm dev` was not run end-to-end in this
  environment (see below).

### safeStorage (step 6)

- `secrets.ts` stores the API key through Electron's async `safeStorage` API
  (Electron 45 deprecates the sync one) into `<userData>/secrets.enc`, mode
  0600.
- **Verified for real**, not assumed: `apps/desktop/scripts/backend-probe.cjs`
  run under the Electron binary reports
  `{"backend": "kwallet6", "encryptionAvailable": true, "roundTrip": "ok"}`.
  So on this machine (KDE/Plasma 6, Arch) the keyring really is KWallet 6, not
  plain text. The app's own UI does not yet display the backend; the probe
  script is the evidence.

## What could not be verified

- **GUI behaviour beyond "it renders"**: no human interaction was possible, so
  clicking Send, watching a live stream and pressing Stop in the real window
  were not exercised. The same behaviours are covered by unit tests with a fake
  model and fake connection, but the real window was only seen in its initial
  state.
- **The real server**: no Unsloth Studio server was reachable from this
  environment, so streaming against a live `/v1/chat/completions` endpoint,
  the actual shape of Unsloth's reasoning fields, and real `/v1/props` context
  detection are untested. The client follows the OpenAI-compatible contract and
  reads both common reasoning field names, but that is unverified against the
  real server.
- **`pnpm dev` (dev server + HMR)**: the production build was verified; the dev
  path (electron-vite dev server, `ELECTRON_RENDERER_URL`) was not run here.
- **The IPC path end to end**: main ↔ utilityProcess ↔ renderer wiring typechecks
  and the window boots, but a full command round trip through the real core was
  not observed in a running app.

## Choices made (ambiguity resolutions)

1. **Toolchain versions**: DESIGN.md names TypeScript 7; the installed compiler
   that works with this repo's settings is 5.9.3 and was kept. Electron 45.8.1,
   electron-vite 6.0.0, Vite 8.4.4, React 19.3.1, Biome 2.6.11, Vitest 5.1.2.
2. **`runTurn` shape**: no tools in stage 1, so `tools`/`takeGuidance` are left
   out rather than faked; `maxSteps` is accepted so stage 2 does not change the
   signature.
3. **AI SDK not used**: stage 1 streaming is `fetch` + a small SSE parser. The
   `ModelClient` interface is the seam the AI SDK sits behind later. Deviation
   from the stated stack, recorded in `docs/PROGRESS.md`.
4. **Reasoning fields**: `delta.reasoning` and `delta.reasoning_content` are
   both read; anything else ignored.
5. **Extra commands**: `test-connection` (the settings form needs it) and
   `reset-history` (clear a chat) beyond the five in STAGE-1.md.
6. **Event `seq`**: per-chat monotonic sequence on every event for dedup/gap
   detection.
7. **Default provider**: id `unsloth`, type `openai-compatible`, base URL
   `http://localhost:8888/v1`, overridable in settings.
8. **One chat at a time**: a second send while running is refused with
   `bad-request` instead of queued.
9. **electron-vite root**: config at `apps/desktop/electron.vite.config.ts`,
   scripts pass `apps/desktop` as root; the core host has its own
   `vite.config.core-host.ts` because it is not one of the three Electron
   bundles.
10. **CJS output with `.cjs` extension**: the root package is ESM, but Electron
    45 loads main/preload as CommonJS and forks the core host with `require`,
    so all Node-side bundles are built as `cjs` with `.cjs` filenames.
11. **Async safeStorage**: Electron 45 deprecates the sync API; `secrets.ts`
    uses the async variants and caches decrypted keys.

## Problems encountered

- electron-vite 6 emits ESM by default for an ESM root package, which Electron
  45 then refuses to load ("require is not defined in ES module scope"). Fixed
  by forcing `format: 'cjs'` and `.cjs` entry filenames for main, preload and
  the core host.
- The shell in this environment exports `ELECTRON_RUN_AS_NODE=1`, which makes
  the Electron binary behave like plain node (`require('electron')` returns a
  path string). All Electron runs here used `env -u ELECTRON_RUN_AS_NODE`.
- Electron 45 deprecation warnings on the sync safeStorage API led to switching
  `secrets.ts` to the async API.
- `Omit<Union, K>` does not distribute over union event payloads; a local
  `DistributiveOmit` fixed it.
- A cognitive-complexity **warning** (not an error) remains in
  `packages/core/src/agent/run-turn.ts` (score 30 vs limit 25). It does not
  fail `pnpm check`; refactoring it is stage 2 work.

## Not done (and why)

- **Pushed on explicit request.** AGENTS.md says never push; the user asked for
  it, so `main` was pushed to `origin` (all six stage-1 commits). Without that
  instruction nothing would have left the machine.
- Stage 2 was not started, per STAGE-1.md.
