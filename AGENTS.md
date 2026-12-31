# Instructions for agents working on Kleio

- Read `docs/DESIGN.md` before changing anything. Build only the stage you were given.
- Don't change a design decision on your own. If one looks wrong or impossible, write it in `docs/decisions/` and, if you can, carry on with unaffected work.
- Your knowledge of library versions and APIs may be stale. Install current compatible versions and check the installed package's types and docs before using an API.
- TypeScript strict. No `any` to silence errors, no disabled lint rules or skipped tests to get a pass.
- Respect the import boundaries in DESIGN.md section 3.
- Tests live next to the code. New behavior gets a test.
- Run `pnpm check` before calling anything done. Commit after each working step.
- Run a `git pull` at the start of a task so the local branch is not stale before committing or pushing.
- Commit the lockfile. Never commit secrets or user data.
- Don't push to github unless specifically asked to, and never work outside this folder.
- Be honest in reports: say what you ran, what failed and what you couldn't verify.
- `pnpm smoke:model` runs the live model smoke test (`apps/desktop/scripts/smoke-model.ts`): it asks the real model server (default `http://localhost:8888/v1`, model `Qwen4-35B-A3B`) to call one action of every production tool (file_read, file_edit, terminal, memory), prints the raw tool-call arguments, and validates them against the production registry's zod schemas. It NEVER executes a tool — the injected deps refuse every ask — so it is safe to run against a live server. Pass `[baseUrl] [model]` to target another server; `KLEIO_SMOKE_API_KEY` supplies an optional key (never printed).
