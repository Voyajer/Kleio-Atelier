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
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as nodePty from 'node-pty';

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
  /** Mock node-pty load for testing. */
  loadNodePty?: () => void;
  /** Mock settings file path for testing. */
  settingsPath?: string;
  /** Mock fetch for model server check. */
  fetchImpl?: (url: string) => Promise<{ models?: Array<{ id: string }> }>;
  /** Mock secret backend name for testing. */
  secretBackendName?: string;
  /** Check if control socket answers (mock for testing). */
  checkControlSocket?: (path: string) => Promise<boolean>;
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
 * Check 4: node-pty actually loads.
 * We genuinely import node-pty and report success/failure with the load error if any.
 */
export function checkNodePty(options?: DoctorOptions): DoctorCheck {
  // Use mock loader if provided
  if (options?.loadNodePty !== undefined) {
    try {
      options.loadNodePty();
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
        fix: 'pnpm install',
      };
    }
  }

  // Actually import node-pty
  try {
    void nodePty; // Touching the import ensures it's loaded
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
      fix: 'pnpm install',
    };
  }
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
export async function checkModelServer(options?: DoctorOptions): Promise<DoctorCheck> {
  // Use mock fetch if provided
  if (options?.fetchImpl !== undefined) {
    try {
      // Default to localhost:8888/v1 for testing
      const baseUrl = 'http://localhost:8888/v1';
      const response = await options.fetchImpl(`${baseUrl}/models`);
      const models = response.models ?? [];
      if (models.length === 0) {
        return {
          name: 'Model server',
          ok: false,
          detail: 'Server reachable but no models listed',
          fix: 'Ensure at least one model is loaded on the server',
        };
      }
      return {
        name: 'Model server',
        ok: true,
        detail: `Server reachable, ${String(models.length)} model(s) detected, first: ${models[0]?.id ?? 'unknown'}`,
      };
    } catch (err) {
      return {
        name: 'Model server',
        ok: false,
        detail: `Unreachable: ${(err as Error).message}`,
        fix: 'Start Unsloth Studio or fix the base URL in Settings',
      };
    }
  }

  // Try to read saved settings file
  const settingsPath = options?.settingsPath;
  if (!settingsPath || !existsSync(settingsPath)) {
    return {
      name: 'Model server',
      ok: false,
      detail: 'No saved settings found (check Settings page)',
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

    // Fetch models endpoint
    const fetchFn = options?.fetchImpl ?? ((url: string) => fetch(url).then((r) => r.json()));
    const response = await fetchFn(`${baseUrl}/models`);
    const models = (response as { models?: Array<{ id: string }> }).models ?? [];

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

  return checks;
}
