# Decision 024: the doctor's scope — seven read-only checks, one shared module run by BOTH the CLI and the Settings page (stage 2d fix item 3)

## Context

DESIGN.md's addendum ("Doctor (grows each stage)") fixes the shape:

- "`kleio doctor` and a Setup page. Read-only. Checks only what is needed:
  stage 2 starts with Node version, keyring backend, model server reachable
  and a model detected, bash present, node-pty built."
- "Each failure shows the exact fix command, e.g. the `pacman` line. Never
  installs anything itself."

Stage 2d's fix pass (commit `1e60c05`) turned the first doctor implementation
into the real one, and forced three questions:

1. **What exactly does each check verify?** "Keyring backend" could mean
   "the secrets module exists" (weak) or "the secret service actually answers
   on D-Bus" (strong). The fix pass chose the strong reading everywhere: the
   check PROBES, it does not assume.
2. **Where does the code live?** The CLI (`kleio doctor`) and the Settings
   page both need the checks. The renderer cannot run Node or shell checks
   (DESIGN.md §3: `ui` imports `@kleio/protocol` only, never Node or
   Electron), so a duplicated implementation in the renderer would be a
   different — and wrong — answer from the CLI's.
3. **What may a check touch?** Read-only is a hard rule: no installs, no
   writes, and no secrets printed (the keyring check must never read a
   secret; the model-server check must never print the API key).

## Decision (a): the seven checks, each one probing the real thing

[`doctor.ts`](../../apps/desktop/src/main/doctor.ts) exports seven checks,
run in order by `runAllChecks`:

1. **Node.js version ≥ 20** — reads `process.version`, fails below 20 with
   the exact fix `pacman -S nodejs`.
2. **Keyring backend, actually probed** — runs
   `dbus-send --session --dest=org.freedesktop.secrets …GetSecrets` through
   the injected `execSync` seam; a response means the secret service exists.
   Falls back to `DBUS_SESSION_BUS_ADDRESS` presence when dbus-send is
   absent. Failing: the fix
   `pacman -S kwallet` + `systemctl --user start plasma-kwalletd`. The probe
   is a service-exists lookup ONLY — no secret is read, no write happens.
3. **Bash present** — `which bash` through the seam; reports the path found;
   fix `pacman -S bash`.
4. **node-pty actually imported** — genuinely touches the `node-pty` import
   (the module-level import in doctor.ts) and reports the load error on
   failure; fix `pnpm install`. "Built" is not assumed — the check loads it.
5. **XDG_RUNTIME_DIR set AND the control socket answers** — checks the env
   var, then `<dir>/kleio/control.sock`: exists, and a harmless probe
   (a `stop\n` write, 1 s bound) gets an answer. Fixes name the real cause
   ("Start Kleio…", "Restart Kleio to reinitialize the control socket").
6. **socat present** — `which socat`; fix `pacman -S socat` (the README's
   Plasma shortcut setup uses it).
7. **Model server reachable + a model detected** — reads the saved settings
   file (read-only) for the base URL, fetches `<baseUrl>/models`, requires a
   non-empty `data` array. NEVER prints the API key or any secret. Fixes:
   "Start Unsloth Studio or fix the base URL in Settings", "Ensure at least
   one model is loaded on the server".

Every check returns `{ name, ok, detail, fix? }` — the fix is the EXACT Arch
command (DESIGN.md addendum: "Each failure shows the exact fix command"), and
the doctor NEVER installs anything itself.

## Decision (b): injectable seams — every external touch is a parameter

`DoctorOptions` carries one override per external dependency:
`runtimeDir`, `nodeVersion`, `execSyncImpl`, `loadNodePty`, `settingsPath`,
`fetchImpl`, `secretBackendName`, `checkControlSocket`. The unit tests
construct a doctor run with fakes for ALL of them — no real bus, pty, server,
keyring or settings file is touched by a test (the stage safety rule: tests
never touch the user's real environment). The seams are optional: production
calls `runAllChecks()` with no options and gets the real probes.

## Decision (c): ONE shared module, run by BOTH the CLI and the Settings page through IPC

- The CLI (`kleio doctor`, [`cli.ts`](../../apps/desktop/src/main/cli.ts))
  calls `runAllChecks()` directly — it is a Node process, so it can.
- The Settings page cannot: the renderer imports `@kleio/protocol` only
  (DESIGN.md §3). So the main process exposes the SAME module over IPC:
  `ipcMain.handle(IPC.doctorRun, …)` → `runAllChecks()`
  ([`index.ts`](../../apps/desktop/src/main/index.ts), channel
  `kleio:doctor-run`, [`shared/ipc.ts`](../../apps/desktop/src/shared/ipc.ts)).
  The renderer asks the main process; the main process runs the ONE
  implementation.

Why one implementation, not two: parity means the Settings page and the CLI
must report the SAME answers for the SAME machine. A renderer-side
reimplementation would drift (it cannot even run the dbus-send/which probes),
and a second copy of the fix commands would be a second place to update when
a fix changes. The IPC hop is the cheap, honest way to share the answer.

## Why not the alternatives

1. **Checks inside the core** — rejected: the core has no Node
   (decisions 008/011/017); `execSync`, `node-pty`, `node:net` and the
   settings file are all main-process/CLI territory. The doctor is a HOST
   concern, like the rules file (decision 023).
2. **A renderer-side check for the UI** — rejected: the renderer cannot run
   Node or shell commands, and a "check" that only renders canned results is
   not a check. Parity with the CLI requires one implementation (above).
3. **The doctor installing what is missing** — rejected: DESIGN.md's addendum
   says "Never installs anything itself". The doctor reports; the user acts.
4. **Printing the keyring contents to prove the backend works** — rejected:
   the probe is a service-exists lookup; reading a secret would violate the
   no-secrets rule for a fact ("the backend works") that the probe already
   proves.
5. **Skipping the control-socket answer check (exists is enough)** — rejected:
   a stale socket file from a dead Kleio is exactly the case the user needs
   told about ("Socket exists but does not answer"), and the probe is
   harmless and bounded.

## What this is NOT

- Not a fixer: no check changes anything on the machine (read-only, per the
  addendum).
- Not a security audit: the checks answer "can Kleio run on this machine",
  not "is this machine safe".
- Not stage-independent: DESIGN.md's addendum says the doctor GROWS each
  stage (sway/labwc, grim, wayvnc, portals, search provider, speech
  providers). The seven checks are the stage-2d set; later stages add their
  own checks to the same module and the same IPC channel.

## Consequences

- `apps/desktop/src/main/doctor.ts` is the single implementation: seven
  checks, injectable seams, `runAllChecks()`. Pinned by `doctor.test.ts`
  (every check's pass and fail paths with fakes; no real environment
  touched).
- `apps/desktop/src/main/cli.ts` runs the same module for `kleio doctor`.
- `apps/desktop/src/main/index.ts` exposes it over IPC (`kleio:doctor-run`);
  the Settings page renders the seven check names and their details
  (observed by `verify-2d-window.mjs`, check `doctor` — the page renders the
  seven check names; harness contract per decision 019).
- Each failure carries the exact Arch fix command; the doctor never installs.
