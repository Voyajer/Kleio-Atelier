import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import {
  persistedConfigSchema,
  type ConnectionConfig,
  type SettingsLoadProblem,
} from '@kleio/protocol';
import {
  connectionConfigFromPersisted,
  serialiseSettings,
  toConnectionConfig,
  toPersistedConfig,
} from '@kleio/core';

/**
 * Owns the connection-settings file in the Electron main process — the only
 * place that knows the user-data path (DESIGN.md section 3 import boundaries:
 * the core never touches Node `fs`, and the UI never touches Node at all).
 *
 * File layout: `<userData>/settings.json`, written ATOMICALLY (temp file in the
 * same directory, fsync, rename over the target) so a crash can never leave a
 * half-written file behind. The persisted shape has NO `apiKey` field by
 * design (DESIGN.md section 4: keys live in the keyring; stage 1.5 item 2
 * moves it there).
 *
 * A corrupt or unreadable file is never fatal: {@link loadSettings} reports the
 * problem instead of throwing, and the caller starts on the defaults and
 * surfaces a notice.
 */

const TEMP_PREFIX = 'settings.json.tmp-';

/** The result of reading the settings file at startup. */
export type SettingsFileResult =
  | { kind: 'loaded'; config: ConnectionConfig }
  | { kind: 'missing' }
  | { kind: 'problem'; problem: SettingsLoadProblem };

/**
 * Read and validate the settings file. Never throws: a missing file is
 * `{kind: 'missing'}` and a corrupt or unreadable one is `{kind: 'problem'}`,
 * which the caller turns into a user-visible notice.
 */
export function loadSettings(filePath: string): SettingsFileResult {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch {
    return { kind: 'missing' };
  }

  const loaded = toConnectionConfig(raw);
  if ('settingsProblem' in loaded) {
    return { kind: 'problem', problem: loaded.settingsProblem };
  }

  // Item 1: pass EVERY persisted field. Building this list by hand is how
  // fields get forgotten — `modelProfiles`, `utilityModel`, `visionModel` and
  // `terminalTheme` were omitted here and lost on every restart. The copy now
  // goes through the core's `connectionConfigFromPersisted`, which derives its
  // key list from the schema, so a new persisted field is carried automatically
  // and cannot be forgotten here. The field-by-field spread style is gone on
  // purpose: it is what let those four disappear in the first place.
  const config = connectionConfigFromPersisted(loaded.settings);
  return { kind: 'loaded', config };
}

/**
 * Write the config atomically: serialise to a temp file in the same directory,
 * fsync it, then rename over the target. No partial file survives a crash.
 * Throws only on real I/O failure (the caller logs it).
 */
export function saveSettings(filePath: string, config: ConnectionConfig): void {
  const persisted = toPersistedConfig(config);

  // Re-validate before writing: never persist something the schema rejects.
  const checked = persistedConfigSchema.safeParse(persisted);
  if (!checked.success) {
    throw new Error(`Refusing to write invalid settings: ${checked.error.message}`);
  }

  const directory = dirname(filePath);
  mkdirSync(directory, { recursive: true });

  const tempPath = join(directory, `${TEMP_PREFIX}${process.pid}-${Date.now()}`);
  let fd: number | undefined;
  try {
    fd = openSync(tempPath, 'wx', 0o600);
    writeSync(fd, serialiseSettings(persisted));
    // Best-effort fsync: some platforms (and some file systems) do not support
    // it, and a failure there must not lose the settings.
    try {
      fsyncSync(fd);
    } catch {
      // Intentionally ignored: fsync is best-effort durability, not correctness.
    }
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, filePath);
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore: the process is already failing.
      }
    }
  }
}
