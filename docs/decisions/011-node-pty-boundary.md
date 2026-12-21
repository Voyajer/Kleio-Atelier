# Decision 011: the node-pty boundary — an injected PTY host (stage 2c item 1)

## Context

STAGE-2.md Part 2c item 1 says "Terminal manager in core (node-pty)". Taken
literally that is impossible in this repo, and the impossibility is deliberate:

- `@kleio/core` compiles with **no Node lib and no `@types/node`** (decision
  008's rule, applied to the core's import boundary). `node-pty` is a native
  Node addon: it needs Node's module resolution, `process.platform`, and a
  built `.node` binary. Core cannot import it.
- DESIGN.md §3 forbids Electron in core. The only runtime that can load a
  node-pty addon built for **Electron's ABI** is the desktop app's
  `utilityProcess` (the core host), which runs plain Node code on Electron's
  Node (Electron 45.8.1 = Node 24, ABI 150).
- The repo's runtime is Electron, so the addon must be **rebuilt for Electron's
  headers** whenever it is installed or the target ABI changes — the install
  script alone builds for the installing runtime's ABI, which is why the
  proof-of-load step had to run `electron-rebuild` explicitly.

So "manager in core" and "node-pty" cannot both be literal. One of them has to
give, and the question is which.

## Decision

**The manager's logic lives in core; the PTY itself is injected.**

- Core owns everything that is logic: the manager (lifecycle, cap, ring buffer,
  coalescer, OSC 133 parsing, the model-view stripper, the rcfile string, the
  sudo seam) in `packages/core/src/terminal/`.
- The PTY boundary is a small interface,
  [`PtyHost`](../../packages/core/src/terminal/pty-host.ts): `spawn`, `write`,
  `resize`, `interrupt`, `kill`, `onData`, `onExit`, `dispose`. Opaque
  `PtyHandle` / `PtySubscription` types; core never inspects them.
- The real node-pty binding is implemented in
  [`apps/desktop/src/core-host/node-pty-host.ts`](../../apps/desktop/src/core-host/node-pty-host.ts)
  and injected into `createAgentService({ pty, dataDir })`. Without both, the
  terminal commands refuse with a readable message — the manager is simply not
  available in that host (the same fail-closed shape as the dev scenario's
  double lock, decision 008).
- The rcfile is generated as a STRING in core
  ([`rcfile.ts`](../../packages/core/src/terminal/rcfile.ts)); the desktop host
  writes it under the data dir and points bash at it with `--rcfile`. The
  native side owns the filesystem touch; core stays pure.
- Timers are injected the same way the approvals already do it
  (`ApprovalsOptions.scheduleTimer`, approvals.ts:130-178): the coalescer's
  time bound is `scheduleTimer`/`cancelTimer` options, so core never names
  `setTimeout` either.

This is the SAME dependency-injection shape as the approvals' timer, applied
to the one boundary that cannot be avoided: the native module.

## Why not the alternatives

1. **Move the whole manager to the desktop app.** Rejected: the manager is the
   part with the rules (cap 4, ring buffer, coalescing, stripping, the sudo
   seam) and those rules are product logic, tested against the protocol. They
   belong in core, where every other product rule lives and where the unit
   tests run without Electron.
2. **Load node-pty in core behind a dynamic import.** Rejected: the import
   still needs Node's module resolution and a loadable addon, and a dynamic
   import does not make the core's build boundary Node-free. It also hides the
   dependency instead of naming it — worse for review, same runtime cost.
3. **A worker thread inside core.** Rejected: core has no Node at all
   (decision 008), so it cannot own a worker; and a worker would still need
   the addon rebuilt for the host runtime.

## Why the interface is this small

The interface carries exactly what the manager needs and nothing else:
spawn/write/resize/interrupt/kill, two subscriptions, dispose. `interrupt` is
in the interface (not just `kill`) because DESIGN.md's emergency stop sends
Ctrl-C and leaves shells open — that is a distinct operation with a distinct
contract, and the host implements it by writing the raw Ctrl-C byte (node-pty
1.x has no interrupt of its own). Nothing else may leak through the boundary:
no pid, no signal choices, no env inspection. A wider interface would be a
wider surface for the native module's quirks to leak into core.

## What this is NOT

- Not a general "plugin" system for PTYs. There is one real host
  (node-pty) and one fake (tests). A second real host would need a new
  decision, not a widening of this one.
- Not a decision about WHICH shell or rcfile content — that is DESIGN.md's
  addendum (bash, the rcfile rules), implemented in rcfile.ts.
- Not item 2 (the terminal tool): the manager exposes `readForModel` and the
  rcfile/marker plumbing the tool will use, but the tool itself is item 2.

## Consequences

- `pnpm add -w node-pty` requires the build to be approved
  (`pnpm approve-builds node-pty` → `allowBuilds: node-pty: true` in
  pnpm-workspace.yaml) and the addon rebuilt for Electron's ABI
  (`pnpm run rebuild:native`, wired into `dev`/`build`). The proof-of-load
  verified the module loads under BOTH plain Node 26 (ABI 147) and the
  Electron runtime (ABI 150) — N-API keeps the addon stable across them.
- Core unit tests inject a fake host that emits scripted bytes, so the whole
  manager is testable without Electron (72 unit tests).
- The desktop integration test drives a REAL bash through the real host with
  a temp data dir (echo/printf/ls only, never real sudo — the sudo sentinel
  is item 3 and must use a fake program).
- The host is `external: ['node-pty']` in the core-host vite config: bundling
  a native addon would break its runtime require.
- The data dir is injected (`dataDir` option / `KLEIO_DATA_DIR` env): core
  cannot read the environment (decision 008's rule applied to paths), and the
  test points it at a temp dir so nothing ever touches the user's real
  `~/.local/share/kleio`.
