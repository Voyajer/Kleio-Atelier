/**
 * Reading the secret-storage backend without throwing (stage 1.6 item 8).
 *
 * `ChatStore.secretBackend()` returns whatever the bridge handed it. In the
 * desktop shell that is `JSON.stringify({backend, keyring, encryptionAvailable})`
 * from the main process; in a test or a headless host there is no bridge at all
 * and the store's own default is the PLAIN STRING `'basic_text'`, which is not
 * JSON. The old code called `JSON.parse` on it unguarded, so the normal no-bridge
 * case threw inside a `.then` and became an unhandled rejection — the Settings
 * warning never appeared and the console filled with a stack trace.
 *
 * Decision 001 requires a visible Settings warning when the backend is not a real
 * keyring, so the warning path is the one that matters. Three cases, and none of
 * them may throw:
 *
 *  1. a well-formed reply  → warn iff `keyring` is not true;
 *  2. JSON that is not the shape we send (wrong keys, wrong types, an array, a
 *     bare string) → we cannot know the backend, so we SAY so rather than
 *     claiming a keyring is in use. Claiming "safe" on an unreadable reply would
 *     hide a real problem, which is the opposite of what the warning is for;
 *  3. the no-bridge default `'basic_text'` → no warning, because there is no
 *     Electron backend to warn about. See the note on `NO_BRIDGE_BACKEND`.
 */

/**
 * The store's own default when no bridge is injected. Recognised as an ABSENCE of
 * a backend rather than as a backend: a store without a bridge is a test or a
 * headless host, not a desktop session storing keys in plain text, and warning
 * there would be noise about a configuration the user cannot change.
 */
const NO_BRIDGE_BACKEND = 'basic_text';

/** What the main process sends, narrowed to what the UI acts on. */
export interface SecretBackendReport {
  backend: string;
  keyring: boolean;
}

export type SecretBackendReading =
  /** A well-formed reply from the bridge. */
  | { kind: 'report'; report: SecretBackendReport }
  /**
   * The store's no-bridge default. Not an error and not a warning: there is no
   * keyring question to answer here.
   */
  | { kind: 'no-bridge' }
  /** Something arrived that is not the shape we send. Warn, do not throw. */
  | { kind: 'unreadable'; raw: string };

/**
 * Narrow an `unknown` JSON value to the reply shape. Deliberately strict: a
 * missing or wrongly-typed `keyring` is NOT read as `true`, because the whole
 * point of the warning is to catch "we assumed it was fine".
 *
 * No cast to `Record<string, unknown>`: `object` has no index signature, so the
 * keys are read with `in` plus a `typeof` test, which narrows without asserting
 * anything the compiler cannot check.
 */
function parseReport(value: unknown): SecretBackendReport | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  if (!('backend' in value) || !('keyring' in value)) return undefined;
  const { backend, keyring } = value;
  if (typeof backend !== 'string' || backend.length === 0) return undefined;
  if (typeof keyring !== 'boolean') return undefined;
  return { backend, keyring };
}

/**
 * Interpret one `secretBackend()` reply. Never throws: any failure to understand
 * the value becomes `{kind: 'unreadable'}`, which the caller turns into a warning.
 */
export function readSecretBackend(raw: string): SecretBackendReading {
  if (raw === NO_BRIDGE_BACKEND) return { kind: 'no-bridge' };

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'unreadable', raw };
  }

  const report = parseReport(parsed);
  return report ? { kind: 'report', report } : { kind: 'unreadable', raw };
}

/**
 * The Settings warning text for a reading, or `undefined` when there is nothing
 * to warn about. Kept here so the three cases are tested in one place and the
 * component only has to render what it is given.
 */
export function secretBackendWarning(reading: SecretBackendReading): string | undefined {
  switch (reading.kind) {
    case 'no-bridge':
      return undefined;
    case 'unreadable':
      return 'Warning: the storage backend could not be read, so it cannot be confirmed as a real keyring. The key may be stored in plain text on disk.';
    case 'report':
      return reading.report.keyring
        ? undefined
        : `Warning: the storage backend is "${reading.report.backend}", not a real keyring. The key is stored in plain text on disk.`;
  }
}
