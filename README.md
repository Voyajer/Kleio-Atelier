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

## Emergency stop

Kleio provides multiple ways to trigger an emergency stop that aborts all running
chat turns and cancels all pending approvals:

### In-window Stop button

Click the **Stop** button in the chat header while a reply is streaming. This
sends a `stop-all` command to the core, which aborts every running turn and
cancels every pending approval — not just the current chat.

### System tray (if available)

A tray icon appears in your system tray (notification area). Click it and select
**Stop Everything** to trigger the same emergency stop as the in-window button.
If the tray cannot be created (no system tray support), the app logs the failure
and continues — the CLI and control socket remain available.

### Control socket (for scripts and shortcuts)

The app listens on a Unix domain socket at:

```
$XDG_RUNTIME_DIR/kleio/control.sock
```

To trigger emergency stop, send the literal string `stop` followed by a newline.
The socket replies with `ok` on success.

**Using `socat` (recommended):**

```sh
printf 'stop\n' | socat - UNIX-CONNECT:"$XDG_RUNTIME_DIR/kleio/control.sock"
```

This sends `stop` and prints the server's `ok` reply. Verified against the
running socket on this machine.

**Using `nc` (netcat):**

```sh
printf 'stop\n' | nc -U "$XDG_RUNTIME_DIR/kleio/control.sock"
```

Note: `nc` is not installed on this machine, so this variant was not verified
here. Install it with your package manager (e.g., `sudo pacman -S netcat` on
Arch, `sudo apt install netcat` on Debian/Ubuntu) if you prefer this method.

### Plasma shortcut (KDE)

To bind the emergency stop to a keyboard shortcut in KDE Plasma:

1. Open **System Settings** → **Shortcuts** → **Custom Shortcuts**.
2. Click **New** → **Global Shortcut** → **Command/URL**.
3. Set the command to:

   ```sh
   printf 'stop\n' | socat - UNIX-CONNECT:"$XDG_RUNTIME_DIR/kleio/control.sock"
   ```

4. Assign your preferred key combination (e.g., `Ctrl+Alt+Escape`).
5. Click **Apply**.

You can also use the CLI alternative:

```sh
pnpm kleio -- --stop
```

The socket has mode `0600` (owner read/write only), so only your user can send
commands to it. The socket is created after the core starts, so a `stop` command
sent immediately after launch will be delivered to a live core.

## Terminal and approvals

Kleio can run commands in a terminal with your approval. When the agent asks to
run a command, you see an approval banner with the exact command text. You can:

- **Approve** — run the command once.
- **Deny** — refuse to run it.
- **Defer** — postpone the decision (the request stays pending).
- **Always** — create a rule to allow similar commands without asking again.

The **Always** button opens a dialog where you can edit the rule words before
saving. Rules are compared word-wise (not as string prefixes), so `ls -la` does
not match `ls -l`. Broad prefixes like `sudo`, `bash`, `python` show a warning
but can still be saved.

Rules are stored in `~/.config/kleio/rules.json` (or the platform equivalent).
You can view and edit them in the Settings page under "System Checks".

## Doctor

Kleio includes a read-only system check tool that verifies the runtime
environment without installing or changing anything.

### CLI

Build the app first; the CLI is a built Electron Node entry, not a TypeScript
source file run directly:

```sh
pnpm install
pnpm build
pnpm kleio -- doctor
```

The CLI runs through the installed Electron binary with
`ELECTRON_RUN_AS_NODE=1`, so native modules such as node-pty are checked with
the same runtime ABI the desktop app uses. `pnpm kleio -- --stop` continues to
use the same built CLI and control-socket protocol as before.

Checks:

- Node.js version (requires 20 or newer)
- Keyring backend (DBus session for secret service)
- Bash shell presence
- node-pty availability
- Control socket availability
- socat availability
- Model server reachability and model list

Each failure shows the exact fix command.

### Setup page

Open **Settings** → **System Checks** → **Run System Checks** to verify:

- Model server reachable
- API key stored in keyring
- Context size detected

This uses the current connection state and does not change any settings.
