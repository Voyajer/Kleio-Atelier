import { app, safeStorage } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * API keys live in the system keyring through Electron's `safeStorage`, never in
 * a config file or the database (DESIGN.md section 4). On Linux that means the
 * freedesktop Secret Service (KWallet on KDE) when it is available, and an
 * obfuscated fallback otherwise. `backendName()` reports which one is in use so
 * the stage 1 report can state the truth instead of assuming.
 *
 * Electron 45 deprecates the synchronous `encryptString`/`decryptString`/
 * `isEncryptionAvailable` in favour of the async variants, so this module uses
 * the async API and caches the decrypted keys after the first load.
 */

const FILENAME = 'secrets.enc';

let cache: Map<string, string> | null = null;

function secretPath(): string {
  return join(app.getPath('userData'), FILENAME);
}

interface SecretRecord {
  key: string;
  value: string;
}

function parseRecords(raw: string): SecretRecord[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  const records: SecretRecord[] = [];
  for (const entry of parsed) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as { key?: unknown }).key === 'string' &&
      typeof (entry as { value?: unknown }).value === 'string'
    ) {
      const record = entry as { key: string; value: string };
      records.push({ key: record.key, value: record.value });
    }
  }
  return records;
}

/** Load and decrypt every stored secret once; later reads hit the cache. */
async function load(): Promise<Map<string, string>> {
  if (cache) return cache;
  cache = new Map();
  const path = secretPath();
  if (!existsSync(path)) return cache;
  try {
    const raw = readFileSync(path, 'utf8');
    for (const record of parseRecords(raw)) {
      const decrypted = await safeStorage.decryptStringAsync(Buffer.from(record.value, 'base64'));
      // A rotated key makes Electron ask for a re-decrypt; take the final value.
      let value = decrypted.result;
      if (decrypted.shouldReEncrypt) {
        const again = await safeStorage.decryptStringAsync(Buffer.from(record.value, 'base64'));
        value = again.result;
      }
      cache.set(record.key, value);
    }
  } catch {
    // A corrupted file must not stop the app; the user can re-enter the key.
    cache = new Map();
  }
  return cache;
}

async function persist(): Promise<void> {
  if (!cache) return;
  const entries: SecretRecord[] = [];
  for (const [key, value] of cache.entries()) {
    const encrypted = await safeStorage.encryptStringAsync(value);
    entries.push({ key, value: encrypted.toString('base64') });
  }
  mkdirSync(app.getPath('userData'), { recursive: true });
  writeFileSync(secretPath(), JSON.stringify(entries, null, 2), { mode: 0o600 });
}

/** Store a secret under a key. An empty value removes it. */
export async function setSecret(key: string, value: string): Promise<void> {
  const secrets = await load();
  if (value.length === 0) {
    secrets.delete(key);
  } else {
    secrets.set(key, value);
  }
  await persist();
}

export async function getSecret(key: string): Promise<string | undefined> {
  const secrets = await load();
  return secrets.get(key);
}

/**
 * Which backend `safeStorage` is really using. `basic_text` means no keyring was
 * found and the value is only obfuscated, which the report must call out.
 */
export type StorageBackend =
  'basic_text' | 'gnome_libsecret' | 'kwallet' | 'kwallet5' | 'kwallet6' | 'unknown';

export function backendName(): StorageBackend {
  return safeStorage.getSelectedStorageBackend();
}

/** True when the backend is a real keyring rather than plain obfuscated text. */
export function isKeyringBackend(backend: StorageBackend): boolean {
  return (
    backend === 'kwallet' ||
    backend === 'kwallet5' ||
    backend === 'kwallet6' ||
    backend === 'gnome_libsecret'
  );
}

export async function isEncryptionAvailable(): Promise<boolean> {
  return safeStorage.isAsyncEncryptionAvailable();
}
