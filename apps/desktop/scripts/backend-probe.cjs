/**
 * Stage-1 diagnostic: print which safeStorage backend Electron really picked.
 * Run with the Electron binary (not plain node) and without ELECTRON_RUN_AS_NODE:
 *
 *   env -u ELECTRON_RUN_AS_NODE pnpm exec electron apps/desktop/scripts/backend-probe.cjs
 *
 * This is not part of the app; it exists so the stage report can state the
 * truth about the keyring instead of assuming it. Uses the async safeStorage
 * API because Electron 45 deprecated the synchronous one.
 */
const { app, safeStorage } = require('electron');

app.whenReady().then(async () => {
  const backend = safeStorage.getSelectedStorageBackend();
  const available = await safeStorage.isAsyncEncryptionAvailable();
  let roundTrip = 'skipped';
  try {
    const encrypted = await safeStorage.encryptStringAsync('kleio-probe');
    const decrypted = await safeStorage.decryptStringAsync(encrypted);
    roundTrip = decrypted.result === 'kleio-probe' ? 'ok' : 'mismatch';
  } catch (error) {
    roundTrip = `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
  console.log(JSON.stringify({ backend, encryptionAvailable: available, roundTrip }, null, 2));
  app.exit(0);
});
