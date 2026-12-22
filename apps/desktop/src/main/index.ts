import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { join } from 'node:path';

import {
  findKonsoleProfiles,
  findKonsoleColorScheme,
  readKonsoleColorScheme,
  konsoleSchemeToTheme,
  parseKonsoleProfile,
} from '@kleio/core';
import type { Rule } from '@kleio/core';
import type { Command, ConnectionConfig } from '@kleio/protocol';

import { runAllChecks } from './doctor.js';
import { CoreProcess } from './core-process.js';
import { createControlSocket, type ControlSocket } from './control-socket.js';
import { createTray, type TrayHandle } from './tray.js';
import { loadRules, rulesPath, saveRules } from './rules-store.js';
import {
  backendName,
  getSecret,
  isEncryptionAvailable,
  isKeyringBackend,
  setSecret,
} from './secrets.js';
import { loadSettings, saveSettings } from './settings-store.js';
import { IPC } from '../shared/ipc.js';

/** The keyring key under which the API key is stored. */
const API_KEY_SECRET = 'apiKey';

/**
 * Electron main process. It owns the window, the core utility process, the
 * secret store and the connection-settings file. Nothing here belongs to the
 * UI or the core.
 */

let mainWindow: BrowserWindow | null = null;
let core: CoreProcess | null = null;
let controlSocket: ControlSocket | null = null;
let tray: TrayHandle | null = null;

/**
 * The emergency stop (STAGE-2.md item 2, completed by stage 2c item 4),
 * reachable from the control socket even while the UI is frozen. It never
 * goes through the renderer:
 *
 * 1. Every running turn is aborted by telling the core directly over its
 *    utility-process port with a `stop-all` command. The core's handler
 *    aborts every chat's controller and cancels the approval registry.
 * 2. Every pending approval is cancelled in the core's in-memory registry
 *    (the `stop-all` handler does both).
 * 3. Every terminal's foreground job gets Ctrl-C (the shell stays open).
 *    The terminal leg lives in CORE (decision 015): the terminal manager is
 *    in core and owns the terminals across every chat, so `stop-all` makes
 *    the core interrupt them all — the main process keeps no terminal code.
 *
 * The renderer is notified best-effort: if the window is frozen the event
 * simply never arrives, which is exactly why this path must not depend on it.
 */
function emergencyStop(): void {
  // The core owns the turns, the approvals registry AND the terminals.
  // `notify` is fire-and-forget and validated, so a frozen or dead renderer
  // cannot block it. The `stop-all` command makes the core abort EVERY
  // running turn, cancel EVERY pending approval, and interrupt EVERY live
  // terminal's foreground job (Ctrl-C, shells stay open) — not just the main
  // chat's. See `emergencyStopImpl` in packages/core/src/agent/agent-service.ts
  // and decision 015.
  if (core) {
    core.notify({
      type: 'stop-all',
      agentId: 'main',
      chatId: 'main',
    });
  }
}

function hostEntryPath(): string {
  // electron-vite compiles the core host into out/core-host/ next to out/main/.
  // KLEIO_CORE_HOST overrides this, which is what the headless backend probe uses.
  return process.env.KLEIO_CORE_HOST ?? join(__dirname, '../core-host/index.cjs');
}

/** Where the connection settings file lives. User data only, never the repo. */
function settingsPath(): string {
  return join(app.getPath('userData'), 'settings.json');
}

/**
 * The `apply-settings` command that carries the persisted config (or the load
 * problem) to the core at startup. The core has no file access, so the main
 * process owns the file and hands the result over before any UI command can
 * act on the config. Ids live in a namespace far from the renderer's so a
 * response can never be confused with a renderer request.
 */
function startupSettingsCommand(): Command {
  const loaded = loadSettings(settingsPath());
  if (loaded.kind === 'loaded') {
    return {
      type: 'apply-settings',
      agentId: 'main',
      chatId: 'main',
      result: {
        settings: {
          provider: { ...loaded.config.provider },
          model: loaded.config.model,
          ...(loaded.config.temperature !== undefined
            ? { temperature: loaded.config.temperature }
            : {}),
          ...(loaded.config.contextSizeOverride !== undefined
            ? { contextSizeOverride: loaded.config.contextSizeOverride }
            : {}),
          ...(loaded.config.idleTimeoutSeconds !== undefined
            ? { idleTimeoutSeconds: loaded.config.idleTimeoutSeconds }
            : {}),
          // Stage 2a gap 4: the approval deadline reaches the core's approval
          // registry through this command. Explicit spread, like the others:
          // a field left out here never reaches the core at all.
          ...(loaded.config.approvalTimeoutSeconds !== undefined
            ? { approvalTimeoutSeconds: loaded.config.approvalTimeoutSeconds }
            : {}),
        },
      },
    };
  }
  if (loaded.kind === 'problem') {
    return {
      type: 'apply-settings',
      agentId: 'main',
      chatId: 'main',
      result: { settingsProblem: loaded.problem },
    };
  }
  // Unreachable: the caller only builds this command when the file is not
  // missing. Kept as an explicit fallback so a future caller cannot send a
  // half-built command.
  throw new Error('startupSettingsCommand called for a missing settings file');
}

/**
 * Persist a config change to the settings file, atomically. Called by the core
 * host through the `onConfigChange` hook on every config change. A failure to
 * write is logged, never thrown into the core.
 */
function onConfigChanged(config: ConnectionConfig): void {
  try {
    saveSettings(settingsPath(), config);
  } catch (error) {
    console.error('[main] failed to save settings:', error);
  }
}

/**
 * Stage 2d item 2: the `apply-rules` command that carries the persisted rules
 * (or the load problem) to the core at startup. The core has no file access,
 * so the main process owns the rules file and hands the result over before any
 * UI command can act on the rules. Ids live in a namespace far from the
 * renderer's so a response can never be confused with a renderer request.
 */
function startupRulesCommand(): Command {
  const loaded = loadRules(rulesFilePath());
  if (loaded.kind === 'loaded') {
    return {
      type: 'apply-rules',
      agentId: 'main',
      chatId: 'main',
      result: { rules: loaded.rules },
    };
  }
  if (loaded.kind === 'problem') {
    return {
      type: 'apply-rules',
      agentId: 'main',
      chatId: 'main',
      result: { rulesProblem: loaded.problem },
    };
  }
  // Unreachable: the caller only builds this command when the file is not
  // missing. Kept as an explicit fallback so a future caller cannot send a
  // half-built command.
  throw new Error('startupRulesCommand called for a missing rules file');
}

/**
 * Stage 2d item 2: where the Always/Never rules file lives. User data only,
 * never the repo (DESIGN.md section 3: the main process owns the file; the
 * core never touches Node fs).
 */
function rulesFilePath(): string {
  return rulesPath(app.getPath('userData'));
}

/**
 * Stage 2d item 2: persist a rule change to the rules file, atomically. Called
 * by the core host through the `onRulesChange` hook (which the core's rule
 * store fires on every create/edit/delete). A failure to write is logged,
 * never thrown into the core.
 */
function onRulesChanged(rules: Rule[]): void {
  try {
    saveRules(rulesFilePath(), rules);
  } catch (error) {
    console.error('[main] failed to save rules:', error);
  }
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    backgroundColor: '#14161a',
    webPreferences: {
      // Context isolation on, no Node integration (STAGE-1.md).
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });

  const devUrl = process.env.ELECTRON_RENDERER_URL;
  if (devUrl) {
    void mainWindow.loadURL(devUrl);
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'));
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpc(): void {
  /**
   * The in-window Stop button (stage 2a item 3). It calls the SAME
   * `emergencyStop()` the control socket uses, so pressing Stop in the window
   * aborts EVERY running turn in EVERY chat and cancels every pending approval
   * — not just the current chat. The delivery path is main-process -> core
   * utility-process port, so it needs no approval from any other component and
   * works while the UI is otherwise busy.
   */
  ipcMain.handle(IPC.emergencyStop, () => {
    emergencyStop();
    return true;
  });

  ipcMain.handle(IPC.command, (_event, request: unknown) => {
    if (!core) {
      return {
        id: -1,
        result: { ok: false, code: 'unknown', message: 'The core is not running' },
      };
    }
    return core.send(request).then((result) => ({ id: requestId(request), result }));
  });

  ipcMain.handle(IPC.secretBackend, async () => {
    const backend = backendName();
    return JSON.stringify({
      backend,
      keyring: isKeyringBackend(backend),
      encryptionAvailable: await isEncryptionAvailable(),
    });
  });

  ipcMain.handle(IPC.setSecret, async (_event, key: unknown, value: unknown) => {
    if (typeof key !== 'string') return false;
    await setSecret(key, typeof value === 'string' ? value : '');
    // Push the new value to the core so it takes effect without a restart.
    if (key === API_KEY_SECRET) {
      await pushApiKeyToCore();
    }
    return true;
  });

  /**
   * A key the user typed in the settings form for ONE connection probe of an
   * unsaved draft (stage 1.6 item 1). It is forwarded to the core out-of-band
   * as a `set-api-key` instruction with `purpose: 'probe'` and is deliberately
   * NOT written to the keyring: testing a draft must not store anything. The
   * core consumes it for that probe and drops it. The key never comes back to
   * the renderer and never reaches the settings file (decision 001).
   */
  ipcMain.handle(IPC.setProbeSecret, async (_event, value: unknown) => {
    if (!core) return false;
    const typed = typeof value === 'string' ? value : '';
    core.notify({
      type: 'set-api-key',
      agentId: 'main',
      chatId: 'main',
      value: typed,
      purpose: 'probe',
    });
    return true;
  });

  ipcMain.handle(IPC.hasApiKey, async () => {
    const value = await getSecret(API_KEY_SECRET);
    return value !== undefined && value.length > 0;
  });

  /**
   * Stage 2d fix item 3: run the doctor system checks.
   * Returns an array of check results. Read-only, never installs anything.
   * This runs the SAME checks as the CLI (`kleio doctor`), so the Settings page
   * and CLI share one implementation.
   */
  ipcMain.handle(IPC.doctorRun, async () => {
    return runAllChecks();
  });

  /**
   * Stage 2g item 2: import a Konsole color scheme.
   * Reads the user's Konsole profile and colorscheme files, parses them,
   * and returns the theme in xterm format. Read-only, never writes to Konsole's files.
   */
  ipcMain.handle(IPC.konsoleImport, async () => {
    const profiles = findKonsoleProfiles();
    if (profiles.length === 0) {
      return { ok: false, message: 'No Konsole profiles found in ~/.local/share/konsole/' };
    }

    // For now, import the first profile found. In a full implementation, the UI
    // would let the user pick which profile to import.
    const profilePath = profiles[0];
    if (!profilePath) {
      return { ok: false, message: 'Could not read Konsole profile' };
    }

    try {
      const profileContent = await import('node:fs').then((fs) =>
        fs.readFileSync(profilePath, 'utf-8'),
      );
      const profile = parseKonsoleProfile(profileContent);
      if (!profile.colorScheme) {
        return { ok: false, message: 'Profile has no ColorScheme setting' };
      }

      // profile.colorScheme is a scheme NAME (e.g. "Breeze"), not a path.
      // Resolve it to the actual .colorscheme file path.
      const schemePath = findKonsoleColorScheme(profile.colorScheme);
      if (!schemePath) {
        return {
          ok: false,
          message: `Could not find colorscheme file for: ${profile.colorScheme}`,
        };
      }

      const scheme = readKonsoleColorScheme(schemePath);
      if (!scheme) {
        return { ok: false, message: `Could not read colorscheme: ${schemePath}` };
      }

      const theme = konsoleSchemeToTheme(scheme);
      if (!theme) {
        return { ok: false, message: 'Colorscheme is missing required colors' };
      }

      return { ok: true, theme };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  });
}

/**
 * Read the API key from the keyring and post a `set-api-key` instruction to
 * the core, fire-and-forget (the result is always {ok: true} and is dropped;
 * it must never carry the key). Called at startup, whenever the renderer
 * stores a new key, and whenever the core process restarts — so the key
 * survives a core-host restart instead of the user getting a confusing 401.
 * The key is never returned to the renderer, never persisted to the settings
 * file, and never appears in an event or a command result.
 */
async function pushApiKeyToCore(): Promise<void> {
  if (!core) return;
  const value = await getSecret(API_KEY_SECRET);
  core.notify({
    type: 'set-api-key',
    agentId: 'main',
    chatId: 'main',
    value: value ?? '',
  });
}

function requestId(request: unknown): number {
  if (typeof request === 'object' && request !== null && 'id' in request) {
    const id = (request as { id?: unknown }).id;
    if (typeof id === 'number') return id;
  }
  return -1;
}

void app.whenReady().then(async () => {
  // Keep user data out of the repo (DESIGN.md section 3).
  app.setPath('userData', join(app.getPath('appData'), 'kleio'));

  core = new CoreProcess(
    hostEntryPath(),
    (event) => {
      mainWindow?.webContents.send(IPC.event, { event });
    },
    {
      onConfigChanged,
      // Stage 2d item 2: report rule changes back to the main process so it
      // can persist them. Same boundary as settings: the core never touches
      // Node fs; the main process owns the rules file.
      onRulesChanged,
      // The persisted config (or the load problem) reaches the core before any
      // UI command can act on it. A missing file sends no command at all.
      // Stage 2d item 2: the persisted rules (or the load problem) reach the
      // core the same way. A missing rules file sends no command at all.
      initialCommands: [
        ...(loadSettings(settingsPath()).kind === 'missing' ? [] : [startupSettingsCommand()]),
        ...(loadRules(rulesFilePath()).kind === 'missing' ? [] : [startupRulesCommand()]),
      ],
      // Re-push the API key every time the core (re)starts, so the key
      // survives a core-host restart instead of the user seeing a 401.
      onStarted: () => void pushApiKeyToCore(),
    },
  );
  core.start();

  // Stage 2a item 1: the control socket. Created AFTER the core is up so a
  // `stop` that arrives immediately is delivered to a live core. A stale
  // socket from a crashed run is replaced safely by createControlSocket.
  try {
    controlSocket = await createControlSocket({
      onStop: () => {
        emergencyStop();
      },
    });
  } catch (error) {
    // The socket is a safety net, not a requirement: if XDG_RUNTIME_DIR is
    // missing or the directory cannot be created, the app still runs and the
    // in-window Stop button still works. Log and continue.
    console.error('[main] failed to create control socket:', error);
  }

  // Stage 2a item 3: the tray icon. Created after the core is up so the Stop
  // Everything menu item can invoke emergencyStop(). If the tray cannot be
  // created (no system tray support), we log and continue—the CLI and control
  // socket remain available as backups.
  tray = createTray(emergencyStop);

  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    tray?.destroy();
    core?.stop();
    void controlSocket?.close();
    app.quit();
  }
});

app.on('before-quit', () => {
  tray?.destroy();
  core?.stop();
  void controlSocket?.close();
});

// Block webview navigation away from the app itself.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event) => event.preventDefault());
});
