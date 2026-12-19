# Decision 004: a transient probe credential for testing an unsaved settings draft (stage 1.6 item 1)

## Context

Stage 1.6 item 1 asks that "Test connection" test **the form**, not the saved
settings. The user types a new Base URL / model / key and clicks the button; the
probe must describe what they typed, and pressing the button must not save
anything.

Two existing decisions constrain the design:

- **DESIGN.md §4** and **decision 001**: the API key lives in the system keyring,
  never in the database or a config file. Decision 001 is explicit:
  _"Remove `apiKey` from `providerSettingsSchema` and `connectionConfigSchema`.
  The key must not ride the command channel."_ Keys travel main→core out-of-band
  on a `set-api-key` instruction, and the UI only ever learns a boolean.
- **DESIGN.md §3** import boundaries: the core never touches Node/Electron, the
  UI never touches the core, Node or Electron. Everything between them goes
  through the protocol.

The conflict is narrow but real. To authenticate a probe of a draft the user has
_typed but not saved_, the core needs that key. Decision 001 forbids putting it
on the `test-connection` command, and forbids persisting it — but the only
existing out-of-band key path (`setSecret` → keyring → `set-api-key`) **writes to
the keyring**, and writing a key the user only meant to test would be exactly the
"test saved something" side effect this item is trying to remove.

So: the key must travel out-of-band, must not be persisted, and must not become
the key that chat authenticates with.

## Decision

1. **The draft rides the `test-connection` command; the key does not.**
   `testConnectionCommandSchema` gains an optional `config` field
   (`packages/protocol/src/commands.ts`), typed as `draftConfigSchema`, which is
   `connectionConfigSchema` itself — a draft **is** a config, so it threads
   through `clientFor()` and the probe with no new plumbing, and later items
   (context-size override, base-URL resolution) extend the same shape. The key is
   **not** a field on it. A smuggled `apiKey` is stripped by Zod, as before.

2. **`set-api-key` gains a `purpose` discriminator, defaulting to the old
   behaviour.** `purpose: 'credential'` (the default) is the stored keyring key
   and is what an existing sender means when it omits the field. `purpose:
'probe'` carries a key the user typed for ONE probe. The core holds a probe
   key in a **separate in-memory slot** (`probeApiKey` in `agent-service.ts`),
   never in `apiKey`, and **consumes** it on the next draft probe: it is read
   once, cleared, and never used again.

3. **The probe key never becomes the credential.** `clientFor(cfg, key)` takes an
   optional key _parameter_ used only while building that one client. It is never
   assigned to the service's `apiKey`, so a chat request cannot pick it up, and
   `hasApiKey()` — the only thing the UI is allowed to know — is unaffected.

4. **The main process forwards it without persisting.** A new IPC channel
   `kleio:set-probe-secret` (`apps/desktop/src/shared/ipc.ts`) reaches the main
   process, which posts a `set-api-key` instruction with `purpose: 'probe'` to
   the core via the existing `CoreProcess.notify()`. It deliberately does **not**
   call `setSecret()`: the keyring is not touched, so nothing is written to disk
   and `hasApiKey()` stays false until the user presses "Set key" or "Save".

5. **A probe never applies its config.** In the core, `test-connection` validates
   the draft and probes it with `publish: false`, so neither the live config nor
   the service's `connectionState` is overwritten; the result carries the SAVED
   config and the draft's probe state. `applyConfig()` — the only path that calls
   `onConfigChange`, and therefore the only path that writes
   `<userData>/settings.json` — is not reached. Testing saves nothing.

6. **No key is ever logged, emitted or returned.** The probe key travels in a
   command payload and a client-construction parameter only. It appears in no
   event, no command result, no config file and no log line; the existing
   `redactSecret()` in the client covers the error paths as before.

## Alternatives considered and rejected

- **Put `apiKey` on the `test-connection` command.** Directly contradicts
  decision 001. Rejected.
- **Write the typed key to the keyring, probe, then delete it.** A test would
  mutate persistent state, could survive a crash mid-way, and would make
  `hasApiKey()` lie about what the user saved. Rejected.
- **Reuse the credential slot for the typed key and restore it afterwards.**
  Works, but a crash or a concurrent chat request between the two writes would
  use the wrong key. A separate consumed-once slot has no such window. Rejected.
- **Send the key inside the draft config and strip it in the core.** The key
  would still ride the command channel, which is what decision 001 forbids, even
  if it is removed a moment later. Rejected.

## Consequences

- `set-api-key` is no longer a single-purpose message; it carries a `purpose`.
  The default keeps every existing sender and test working unchanged.
- A probe key is **consumed once**. If the user types a key and clicks "Test
  connection" twice without saving, the second probe authenticates with the
  stored credential (or with no key). This is deliberate: re-using a typed key
  silently would be a second, hidden place the key persists. The settings form
  clears the key field after a test, matching "Set key", so the user sees this.
- The UI's `SecretsBridge` gained an optional `setProbeSecret`. Optional so a
  connection without that path (tests, a headless host) can still probe; the
  probe then simply uses whatever key is already stored.
- **Not verified in this environment:** the real keyring and the real window.
  The Electron main-process handler is only exercised through the stubbed
  `utilityProcess` tests; `secrets.ts` keeps its module-scope `electron` import
  and is exercised in the live app only. Whether a real server answers a probe
  with a typed-but-unsaved key was not observed here.
- Decision 001 is **not amended**: its rules ("the key must not ride the command
  channel", "the UI never receives the key back", "keys live in the keyring")
  all still hold. This decision adds a transient, non-persisted credential
  alongside the existing path rather than changing it.
