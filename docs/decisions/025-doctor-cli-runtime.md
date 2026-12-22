# Decision 025: the doctor CLI runs through Electron’s Node runtime (stage 2d follow-up)

## Context

The stage 2d report claimed that `pnpm kleio -- doctor` ran and passed. On the
final tree that claim was false: [`cli.ts`](../../apps/desktop/src/main/cli.ts)
imported `./doctor.js`, while the source file is
[`doctor.ts`](../../apps/desktop/src/main/doctor.ts), and the root script ran
the source with `node --experimental-strip-types`. Node does not remap a
`.js` import to a `.ts` source file, so the CLI failed before any check ran.

A second problem was hidden behind the first. The doctor module imported
[`node-pty`](../../apps/desktop/src/main/doctor.ts) at module scope. The
native addon is rebuilt for Electron’s ABI by `pnpm run rebuild:native`
(decision 011), while the old CLI ran under the developer shell’s plain Node
runtime. Even after fixing the import, the node-pty check could therefore test
a different ABI than the app and report the wrong answer.

DESIGN.md’s addendum requires `kleio doctor` and the Setup page to report the
same machine state. Decision 024 already chose one shared implementation for
CLI and Settings; this decision fixes the CLI’s runtime, not the check scope.

## Decision

The CLI is built as a second CommonJS entry beside the Electron main bundle:

- [`electron.vite.config.ts`](../../apps/desktop/electron.vite.config.ts)
  builds `src/main/cli.ts` to `apps/desktop/out/main/cli.cjs`.
- The root `kleio` script runs
  [`scripts/run-cli.mjs`](../../scripts/run-cli.mjs).
- That launcher resolves the installed Electron executable and spawns the
  built CLI bundle with `ELECTRON_RUN_AS_NODE=1`.

`ELECTRON_RUN_AS_NODE=1` is deliberate: it makes the Electron binary behave as
Node without starting the GUI, while keeping the same Node version and native
module ABI as the app. The existing `kleio --stop` path is unchanged: the built
CLI still connects to `$XDG_RUNTIME_DIR/kleio/control.sock`, writes `stop\n`,
and waits for the one-line answer.

The node-pty check is now lazy. `doctor.ts` no longer imports `node-pty` at
module scope; the production probe uses a lazy CommonJS `require`, and tests
can inject a loader. This has two consequences:

1. Importing the doctor module cannot fail merely because the native addon is
   unavailable in the current runtime.
2. The check reports a real load failure, and the CLI can prove which runtime
   and node-pty version it actually loaded through `kleio --version`.

## Why not the alternatives

1. **Keep running `cli.ts` with `node --experimental-strip-types`.** Rejected:
   it cannot resolve the `.js` import to `doctor.ts`, and it uses the wrong
   native ABI for the node-pty check.
2. **Change the import to `./doctor.ts`.** Rejected: that would work only for
   the stripped-types runner and would still leave the CLI under plain Node,
   so the node-pty answer could remain wrong.
3. **Make the built app accept `--doctor`.** Rejected for this fix: the current
   requirement is to keep `pnpm kleio -- doctor` working, and launching the
   built CLI through Electron’s Node runtime is the smaller change that also
   preserves `kleio --stop`.
4. **Bundle node-pty into the CLI.** Rejected: decision 011 keeps the native
   addon external so its runtime `.node` require works.
5. **Move the check into the app and have the CLI only print cached results.**
   Rejected: a stale or absent running app would make the CLI lie; decision 024
   requires the CLI and Settings to probe the same machine.

## Consequences

- `pnpm build` now produces `apps/desktop/out/main/cli.cjs`.
- `pnpm kleio -- doctor` and `pnpm kleio -- --stop` both run the built CLI
  through Electron’s Node runtime.
- The doctor’s node-pty check answers for the runtime the app uses, not the
  shell that invoked pnpm.
- `apps/desktop/src/main/doctor.test.ts` spawns the real CLI and checks that it
  runs under Electron, reports node-pty availability, and prints all seven
  checks. A unit test proves the node-pty failure path through the injected
  loader.
- The README documents that the doctor CLI requires `pnpm build` first.
