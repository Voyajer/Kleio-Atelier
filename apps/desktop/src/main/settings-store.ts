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
import { serialiseSettings, toConnectionConfig, toPersistedConfig } from '@kleio/core';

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

  // Reconstruct the live config; the persisted shape is a strict subset. The
  // legacy `contextSize` key was already migrated to `contextSizeOverride` by
  // `toConnectionConfig` (decision 005), so an old file keeps its value here
  // rather than losing it to Zod's unknown-key stripping.
  const persisted = loaded.settings;
  const config: ConnectionConfig = {
    provider: { ...persisted.provider },
    model: persisted.model,
    ...(persisted.temperature !== undefined ? { temperature: persisted.temperature } : {}),
    ...(persisted.contextSizeOverride !== undefined
      ? { contextSizeOverride: persisted.contextSizeOverride }
      : {}),
    ...(persisted.idleTimeoutSeconds !== undefined
      ? { idleTimeoutSeconds: persisted.idleTimeoutSeconds }
      : {}),
    // Stage 2a gap 4: the approval deadline survives the round trip through the
    // file. This spread is explicit, so a field missing here is silently
    // dropped on every startup — the same reason the others are written out.
    ...(persisted.approvalTimeoutSeconds !== undefined
      ? { approvalTimeoutSeconds: persisted.approvalTimeoutSeconds }
      : {}),
    // Stage 2g item 3: the global system prompt. Survives the round trip.
    ...(persisted.systemPrompt !== undefined ? { systemPrompt: persisted.systemPrompt } : {}),
    // Stage 2g item 2: the terminal theme. Survives the round trip.
    ...(persisted.terminalTheme !== undefined ? { terminalTheme: persisted.terminalTheme } : {}),
    // Stage 3c item 3: the user-set attachment cap. Survives the round trip;
    // absent means full resolution, no downscaling (the default).
    ...(persisted.attachmentMaxMb !== undefined
      ? { attachmentMaxMb: persisted.attachmentMaxMb }
      : {}),
  };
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
