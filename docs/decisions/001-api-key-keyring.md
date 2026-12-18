# Decision 001: API key via system keyring

## Context

DESIGN.md section 4 states that API keys must be stored in the system keyring, not in the database or a configuration file. Stage 1.5 item 2 implements this requirement.

The existing protocol had `apiKey` as an optional field in `providerSettingsSchema` (packages/protocol/src/connection.ts), which was being carried through the command channel in the `set-connection` command. The persisted config (`persistedConfigSchema`) correctly omitted it, but the live config schema allowed it to travel.

The requirement is:

- Renderer sends the key to the main process only, via `kleio.setSecret`.
- The key never appears in the persisted config file or the protocol's connection config.
- The main process holds the decrypted key and hands it to the core when it starts and whenever it changes.
- The UI shows only "key set" or "no key" and never receives the key back.
- An empty field means "leave unchanged"; an explicit "Clear key" button is needed.
- If the backend is `basic_text`, show a visible warning in Settings.

## Decision

1. **Remove `apiKey` from `providerSettingsSchema` and `connectionConfigSchema`.**
   - The key must not ride the command channel. The renderer will use `setSecret` to send it to the main process.
   - The main process will store it in the system keyring via `secrets.ts`.
   - The core will receive the key out-of-band via a dedicated core-channel message (`set-api-key`) at startup and on change.

2. **Core receives the key via a dedicated message.**
   - The main process will send a `set-api-key` command (or equivalent) to the core when it starts and whenever the key changes.
   - This message will NOT be part of the command-result union; it is a core-to-main instruction, not a query.

3. **Main process holds the key in memory.**
   - The main process will read the key from the system keyring at startup using `getSecret`.
   - It will push the key to the core at startup and whenever the key changes (via `setSecret` from the renderer).
   - If the core host restarts, the key must survive or the user must see that it is missing.

4. **UI shows only "key set" or "no key".**
   - The UI will not receive the key back. It will only know whether a key is set.
   - The renderer will call `kleio.setSecret(key, value)` to store the key, but will never read it back.
   - An empty field means "leave unchanged"; the UI will have an explicit "Clear key" button that calls `setSecret(key, '')`.

5. **`basic_text` warning.**
   - The main process will check `isEncryptionAvailable()` and `isKeyringBackend(backendName())`.
   - If the backend is `basic_text` (not a real keyring), the UI will show a visible warning in Settings.

## Consequences

- The `apiKey` field is removed from the protocol schemas, so any code that references it will break. This is intentional.
- The core will need a new message type to receive the key out-of-band.
- The main process will be responsible for reading the key from the keyring and pushing it to the core.
- The UI will need to be updated to show "key set" or "no key" and handle the "Clear key" button.
- Tests must prove that the persisted settings file contains no key and that no event or command result ever contains the key.

This decision aligns with DESIGN.md section 4 and implements the requirement as stated. The removal of `apiKey` from the protocol schema changes existing shapes, but this is necessary to enforce the security requirement.
