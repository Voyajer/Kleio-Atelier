# Progress log

Stage 1 only. Keep this file updated after every working step so work can resume after a context condense.
Rule reminder: read `AGENTS.md`, `docs/DESIGN.md`, `docs/STAGE-1.md` and this file before continuing.

## Remote

`origin` = https://github.com/Voyajer/Kleio-Atelier.git (empty repo, `git ls-remote` succeeds, no refs yet).
Never push unless explicitly asked (AGENTS.md says never push; the user asked us to use this repo as the
working remote, so commits stay local unless told otherwise). **Check with the user's instruction: "use that"
= build into this repo. Pushing is not done.**

## Plan (stage 1)

| #   | Step                                                                                                                   | Status  |
| --- | ---------------------------------------------------------------------------------------------------------------------- | ------- |
| 0   | git init, remote, `.gitignore`, this plan file                                                                         | done    |
| 1   | pnpm workspace, TS strict, Biome, Vitest, `pnpm check` script                                                          | pending |
| 2   | `packages/protocol`: Zod command + event shapes, tests                                                                 | pending |
| 3   | `packages/core`: model client, minimal `runTurn` with AbortSignal, in-memory history, tests with a fake model          | pending |
| 4   | `packages/ui`: chat view (streaming, collapsed reasoning, stop) + settings form, only through a `Connection` interface | pending |
| 5   | `apps/desktop`: Electron main, preload, core in `utilityProcess`, renderer with IPC `Connection`                       | pending |
| 6   | API key in `safeStorage`, record which backend is really used                                                          | pending |
| 7   | `pnpm check`, app build, README                                                                                        | pending |
| 8   | `docs/STAGE-1-REPORT.md`                                                                                               | pending |

## Decisions taken (so far)

Record every ambiguity resolution here.

## Step log

- Step 0: `git init -b main`, remote added, plan written. Nothing built yet.
