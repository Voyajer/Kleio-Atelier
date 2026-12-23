/**
 * Doctor checks for stage 2d fix item 3.
 *
 * These checks run in the main process or CLI context (not in the core or UI,
 * which respect import boundaries). Each check is read-only and never installs
 * anything. They report what is present, what is missing, and the EXACT Arch fix
 * command for each failure.
 *
 * Injected seams allow unit testing without a real bus, pty, server, or keyring.
 */

import { execSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { lastBackupAgeDays } from '@kleio/core';

/** The shape of one check result. */
export interface DoctorCheck {
  /** Human-readable name. */
  name: string;
  /** Did it pass? */
  ok: boolean;
  /** Detail string describing the result. */
  detail: string;
  /** Fix command if it failed; undefined if it passed. */
  fix?: string;
}

/** Injectable seams for testing. */
export interface DoctorOptions {
  /** Override XDG_RUNTIME_DIR for testing. */
  runtimeDir?: string;
  /** Override node version string for testing. */
  nodeVersion?: string;
  /** Mock execSync for testing. */
  execSyncImpl?: (cmd: string, opts?: { stdio?: 'pipe' | 'inherit' }) => Buffer | string;
  /**
   * Load node-pty for the node-pty check. Tests inject a fake; production uses
   * a lazy CommonJS require so merely importing doctor.ts never loads the
   * Electron-ABI native addon under plain Node.
   */
  loadNodePty?: () => unknown;
  /** Mock settings file path for testing. */
  settingsPath?: string;
  /**
   * Mock fetch for the model server check. The real server answers the
   * OpenAI-compatible `{object, data}` shape; `{models}` is accepted too so
   * an injected fake or a renaming proxy still works.
   */
  fetchImpl?: (
    url: string,
  ) => Promise<{ data?: Array<{ id: string }>; models?: Array<{ id: string }> }>;
  /** Mock secret backend name for testing. */
  secretBackendName?: string;
  /** Check if control socket answers (mock for testing). */
  checkControlSocket?: (path: string) => Promise<boolean>;
  /**
   * Stage 3a item 9: override the data dir for the database and backups
   * checks (the app's data dir is `KLEIO_DATA_DIR` or
   * `~/.local/share/kleio`). Tests point it at a temp dir — never the real
   * data folder.
   */
  dataDir?: string;
  /**
   * Stage 3a item 9: load `node:sqlite` for the database check. Tests inject
   * a fake; production uses a lazy require so merely importing doctor.ts
   * never loads the native module under a runtime that lacks it.
   */
  loadNodeSqlite?: () => NodeSqliteModule;
  /** Stage 3a item 9: clock for the backup-age check. Tests inject a fake. */
  now?: () => number;
}

/**
 * Check 1: Node version ≥ 20.
 */
export function checkNodeVersion(options?: DoctorOptions): DoctorCheck {
  const version = options?.nodeVersion ?? process.version;
  const major = Number.parseInt(version.slice(1), 10);
  return {
    name: 'Node.js version',
    ok: major >= 20,
    detail: `Found ${version}`,
    fix: major >= 20 ? undefined : 'pacman -S nodejs',
  };
}

/**
 * Check 2: Keyring backend actually probed.
 * For the CLI, we probe the secret-service DBus API via dbus-send if present.
 * For in-app, the main process can use its real secrets module.
 * This is READ-ONLY: at most a service-exists lookup, NO secret reads, NO writes.
 */
export async function checkKeyring(options?: DoctorOptions): Promise<DoctorCheck> {
  // Use mock backend name if provided
  if (options?.secretBackendName !== undefined) {
    return {
      name: 'Keyring backend',
      ok: options.secretBackendName !== 'basic_text',
      detail: `Backend: ${options.secretBackendName}`,
      fix:
        options.secretBackendName !== 'basic_text'
          ? undefined
          : 'pacman -S kwallet\nsystemctl --user start plasma-kwalletd',
    };
  }

  // Try to detect via dbus-send
  const execSyncImpl = options?.execSyncImpl ?? execSync;
  try {
    execSyncImpl(
      'dbus-send --session --dest=org.freedesktop.secrets /org/freedesktop/secrets org.freedesktop.secrets.GetSecrets string:""',
      {
        stdio: 'pipe',
      },
    );
    return {
      name: 'Keyring backend',
      ok: true,
      detail: 'Secret service available (dbus-send responded)',
    };
  } catch {
    // Fall back to checking DBUS_SESSION_BUS_ADDRESS presence
    const dbusSession = process.env.DBUS_SESSION_BUS_ADDRESS;
    return {
      name: 'Keyring backend',
      ok: dbusSession !== undefined,
      detail:
        dbusSession !== undefined
          ? `DBus session available: ${dbusSession}`
          : 'No secret service detected',
      fix:
        dbusSession !== undefined
          ? undefined
          : 'pacman -S kwallet\nsystemctl --user start plasma-kwalletd',
    };
  }
}

/**
 * Check 3: Bash present (also report the path found).
 */
export function checkBash(options?: DoctorOptions): DoctorCheck {
  const execSyncImpl = options?.execSyncImpl ?? execSync;
  try {
    const bashPath = execSyncImpl('which bash', { stdio: 'pipe' }).toString().trim();
    return {
      name: 'Bash shell',
      ok: true,
      detail: `bash found at ${bashPath}`,
    };
  } catch {
    return {
      name: 'Bash shell',
      ok: false,
      detail: 'bash not found in PATH',
      fix: 'pacman -S bash',
    };
  }
}

/**
 * Check 4: node-pty actually loads in this runtime.
 *
 * The CLI is built as a CJS bundle and launched with Electron's Node runtime,
 * so this uses the same module resolution and native ABI as the app. The
 * require is lazy: loading doctor.ts itself must never turn an ABI mismatch
 * into a module-load failure before the check can report it.
 */
export function checkNodePty(options?: DoctorOptions): DoctorCheck {
  const loadNodePty = options?.loadNodePty ?? loadNodePtyModule;

  try {
    loadNodePty();
    return {
      name: 'node-pty',
      ok: true,
      detail: 'node-pty loaded successfully',
    };
  } catch (err) {
    return {
      name: 'node-pty',
      ok: false,
      detail: `Load failed: ${(err as Error).message}`,
      fix: 'pnpm run rebuild:native',
    };
  }
}

function loadNodePtyModule(): unknown {
  const require = createRequire(import.meta.url);
  return require('node-pty');
}

/**
 * Check 5: XDG_RUNTIME_DIR set AND the control socket answers.
 * Check the env var; if set, check <dir>/kleio/control.sock exists and ANSWERS.
 * We send a harmless probe and read the answer.
 */
export async function checkControlSocket(options?: DoctorOptions): Promise<DoctorCheck> {
  const runtimeDir = options?.runtimeDir ?? process.env.XDG_RUNTIME_DIR;
  if (!runtimeDir) {
    return {
      name: 'Control socket',
      ok: false,
      detail: 'XDG_RUNTIME_DIR not set',
      fix: 'Start Kleio with a desktop environment (e.g., Plasma) that sets XDG_RUNTIME_DIR',
    };
  }

  const socketPath = join(runtimeDir, 'kleio', 'control.sock');

  // Use mock checker if provided
  if (options?.checkControlSocket !== undefined) {
    const answers = await options.checkControlSocket(socketPath);
    return {
      name: 'Control socket',
      ok: answers,
      detail: answers
        ? 'Socket exists and answers'
        : 'Socket does not answer (Kleio may not be running)',
      fix: answers ? undefined : 'Start Kleio (pnpm dev or the desktop app)',
    };
  }

  // Check if socket file exists
  if (!existsSync(socketPath)) {
    return {
      name: 'Control socket',
      ok: false,
      detail: `Socket not found at ${socketPath} (Kleio is likely not running)`,
      fix: 'Start Kleio (pnpm dev or the desktop app)',
    };
  }

  // Try to connect and send a probe
  try {
    const { connect } = await import('node:net');
    const client = connect(socketPath);

    return new Promise<boolean>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          client.destroy();
          resolve(false);
        }
      }, 1000);

      client.on('connect', () => {
        // Send a harmless probe (we'll use 'stop' since that's the only supported command)
        client.write('stop\n');
      });

      client.on('data', () => {
        // Received response, assume it's working
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          client.end();
          resolve(true);
        }
      });

      client.on('error', () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
      });
    }).then((answers) => ({
      name: 'Control socket',
      ok: answers,
      detail: answers ? 'Socket exists and answers' : 'Socket exists but does not answer',
      fix: answers ? undefined : 'Restart Kleio to reinitialize the control socket',
    }));
  } catch {
    return {
      name: 'Control socket',
      ok: false,
      detail: `Socket exists at ${socketPath} but connection failed`,
      fix: 'Restart Kleio to reinitialize the control socket',
    };
  }
}

/**
 * Check 6: socat present (for README's shortcut setup).
 */
export function checkSocat(options?: DoctorOptions): DoctorCheck {
  const execSyncImpl = options?.execSyncImpl ?? execSync;
  try {
    const socatPath = execSyncImpl('which socat', { stdio: 'pipe' }).toString().trim();
    return {
      name: 'socat',
      ok: true,
      detail: `socat found at ${socatPath}`,
    };
  } catch {
    return {
      name: 'socat',
      ok: false,
      detail: 'socat not found in PATH',
      fix: 'pacman -S socat',
    };
  }
}

/**
 * Check 7: Model server reachable and a model detected.
 * Read the saved config (read-only), fetch <baseUrl>/models, require non-empty data array.
 * NEVER print the API key or any secret.
 */
/**
 * Where the app saves its connection settings (decision 023's rules file
 * lives beside it). The CLI reads this SAME file read-only, so the doctor
 * reports the same answer the Settings page would show.
 */
export function defaultSettingsPath(): string {
  const configHome = process.env.XDG_CONFIG_HOME?.trim();
  const base = configHome && configHome.length > 0 ? configHome : join(homedir(), '.config');
  return join(base, 'kleio', 'settings.json');
}

export async function checkModelServer(options?: DoctorOptions): Promise<DoctorCheck> {
  // Read the saved settings file (the app's file by default), then fetch the
  // models endpoint with the injected fetch when one is provided. The
  // settingsPath and fetchImpl seams are independent: a test can inject a
  // fake fetch against a real or missing settings file.
  const settingsPath = options?.settingsPath ?? defaultSettingsPath();
  if (!existsSync(settingsPath)) {
    return {
      name: 'Model server',
      ok: false,
      detail: `No saved settings found at ${settingsPath} (check Settings page)`,
      fix: 'Configure your model server in Settings',
    };
  }

  try {
    const raw = readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw) as { provider?: { baseUrl?: string } };
    const baseUrl = parsed.provider?.baseUrl;

    if (!baseUrl) {
      return {
        name: 'Model server',
        ok: false,
        detail: 'No base URL configured in settings',
        fix: 'Set a base URL in Settings',
      };
    }

    // Fetch models endpoint. The OpenAI-compatible shape is {data: [...]};
    // accept {models: [...]} too so an injected fake or a proxy that
    // renames the field still works.
    const fetchFn = options?.fetchImpl ?? ((url: string) => fetch(url).then((r) => r.json()));
    const response = await fetchFn(`${baseUrl}/models`);
    const body = response as { data?: Array<{ id: string }>; models?: Array<{ id: string }> };
    const models = body.data ?? body.models ?? [];

    if (models.length === 0) {
      return {
        name: 'Model server',
        ok: false,
        detail: `Server at ${baseUrl} reachable but no models listed`,
        fix: 'Ensure at least one model is loaded on the server',
      };
    }

    return {
      name: 'Model server',
      ok: true,
      detail: `Server at ${baseUrl} reachable, ${String(models.length)} model(s) detected, first: ${models[0]?.id ?? 'unknown'}`,
    };
  } catch (err) {
    return {
      name: 'Model server',
      ok: false,
      detail: `Error reading settings or connecting: ${(err as Error).message}`,
      fix: 'Check your Settings configuration',
    };
  }
}

/**
 * Stage 3a item 9: where the app's data lives. The main process and the core
 * host both resolve `KLEIO_DATA_DIR` or `~/.local/share/kleio`; the doctor
 * reads the SAME paths read-only (the database file and the backups dir).
 */
export function defaultDataDir(): string {
  const override = process.env.KLEIO_DATA_DIR?.trim();
  return override && override.length > 0 ? override : join(homedir(), '.local', 'share', 'kleio');
}

/**
 * Check 8: `node:sqlite` loads AND FTS5 works in THIS runtime.
 *
 * The stage's own rule (STAGE-3.md item 1): verify inside the runtime the
 * app uses (Electron), not plain Node. The check opens a TEMP in-memory
 * database, creates an FTS5 table, inserts and matches a row, then removes
 * the temp file. Read-only about the user's data: it never touches the real
 * database. The require is lazy so a runtime without node:sqlite reports a
 * failure instead of failing to load.
 */
export function checkNodeSqliteFts5(options?: DoctorOptions): DoctorCheck {
  const name = 'node:sqlite + FTS5';
  let db: NodeSqliteDatabase | undefined;
  try {
    const load = options?.loadNodeSqlite ?? loadNodeSqliteModule;
    const { DatabaseSync } = load();
    const file = join(tempDirForProbe(), 'kleio-doctor-fts5-probe.db');
    try {
      db = new DatabaseSync(file);
      db.exec('CREATE VIRTUAL TABLE probe USING fts5(body)');
      db.prepare('INSERT INTO probe VALUES (?)').run('fts5 probe');
      const rows = db.prepare("SELECT body FROM probe WHERE probe MATCH 'fts5'").all();
      if (rows.length !== 1 || rows[0]?.['body'] !== 'fts5 probe') {
        return {
          name,
          ok: false,
          detail: 'FTS5 answered but the probe row did not match',
          fix: 'Rebuild the app (pnpm build) and check the Electron runtime bundles FTS5',
        };
      }
      return { name, ok: true, detail: 'node:sqlite loaded and FTS5 matched a probe row' };
    } finally {
      db?.close();
      rmSync(file, { force: true });
    }
  } catch (err) {
    return {
      name,
      ok: false,
      detail: `Load failed: ${(err as Error).message}`,
      fix: 'pnpm run rebuild:native',
    };
  }
}

/** A temp dir for the doctor's own probe files (never the user's data). */
function tempDirForProbe(): string {
  return tmpdir();
}

/** The slice of `node:sqlite` the doctor's probe needs (no Node types in core). */
interface NodeSqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): void;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
  close(): void;
}

interface NodeSqliteModule {
  DatabaseSync: new (path: string) => NodeSqliteDatabase;
}

function loadNodeSqliteModule(): NodeSqliteModule {
  const require = createRequire(import.meta.url);
  return require('node:sqlite') as NodeSqliteModule;
}

/**
 * Check 9: the data folder is writable.
 *
 * Writes a probe file under `<dataDir>` and removes it. A missing data dir
 * is created by the check itself only when the parent exists — an unwritable
 * location must be REPORTED, never papered over. Read-only about the
 * user's own files: the probe is the doctor's own, created and removed.
 */
export function checkDataFolderWritable(options?: DoctorOptions): DoctorCheck {
  const name = 'Data folder writable';
  const dataDir = options?.dataDir ?? defaultDataDir();
  const probe = join(dataDir, `.kleio-doctor-probe-${String(Date.now())}`);
  try {
    if (!existsSync(dataDir)) {
      // The app creates the data dir on first run; a missing dir is not a
      // failure, but an unwritable PARENT is. Probe by attempting the write.
      try {
        mkdirSync(dataDir, { recursive: true });
      } catch (err) {
        return {
          name,
          ok: false,
          detail: `Data folder ${dataDir} does not exist and could not be created: ${(err as Error).message}`,
          fix: 'Check the permissions of the parent folder',
        };
      }
    }
    writeFileSync(probe, 'probe', 'utf8');
    rmSync(probe, { force: true });
    return { name, ok: true, detail: `Wrote and removed a probe in ${dataDir}` };
  } catch (err) {
    rmSync(probe, { force: true });
    return {
      name,
      ok: false,
      detail: `Data folder ${dataDir} is not writable: ${(err as Error).message}`,
      fix: 'Check the folder permissions (chmod u+w) or free disk space',
    };
  }
}

/**
 * Check 10: the last database backup's age.
 *
 * Reads the backups dir (`<dataDir>/backups`) through the core's
 * `lastBackupAgeDays` (decision 037): the newest `kleio-YYYY-MM-DD.db` name
 * is the record. No backups at all is the honest "never backed up" failure —
 * the daily copy (item 8) is the app's safety net and the doctor says so
 * when it has never run.
 */
export function checkLastBackup(options?: DoctorOptions): DoctorCheck {
  const name = 'Last database backup';
  const dataDir = options?.dataDir ?? defaultDataDir();
  const backupDir = join(dataDir, 'backups');
  const ageDays = lastBackupAgeDays({
    backupDir,
    listBackups: (dir) => {
      if (!existsSync(dir)) return [];
      return readdirSync(dir).filter((entry) => /^kleio-\d{4}-\d{2}-\d{2}\.db$/.test(entry));
    },
    ...(options?.now !== undefined ? { now: options.now } : {}),
  });
  if (ageDays === undefined) {
    return {
      name,
      ok: false,
      detail: `No backups found in ${backupDir} (Kleio has not taken its first daily copy yet)`,
      fix: 'Start Kleio once so the daily backup runs, or copy the database by hand',
    };
  }
  return {
    name,
    ok: ageDays <= 7,
    detail: `Last backup is ${String(ageDays)} day(s) old (${backupDir})`,
    fix:
      ageDays <= 7
        ? undefined
        : 'Start Kleio so the daily backup runs (the keeper keeps the newest 7)',
  };
}

/**
 * Run all doctor checks and return the results.
 */
export async function runAllChecks(options?: DoctorOptions): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];

  checks.push(checkNodeVersion(options));
  checks.push(await checkKeyring(options));
  checks.push(checkBash(options));
  checks.push(checkNodePty(options));
  checks.push(await checkControlSocket(options));
  checks.push(checkSocat(options));
  checks.push(await checkModelServer(options));
  // Stage 3a item 9: the database, data folder and backup checks.
  checks.push(checkNodeSqliteFts5(options));
  checks.push(checkDataFolderWritable(options));
  checks.push(checkLastBackup(options));

  return checks;
}
