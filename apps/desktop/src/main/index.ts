import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { join } from 'node:path';

import type { Command, ConnectionConfig } from '@kleio/protocol';

import { CoreProcess } from './core-process.js';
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

void app.whenReady().then(() => {
  // Keep user data out of the repo (DESIGN.md section 3).
  app.setPath('userData', join(app.getPath('appData'), 'kleio'));

  core = new CoreProcess(
    hostEntryPath(),
    (event) => {
      mainWindow?.webContents.send(IPC.event, { event });
    },
    {
      onConfigChanged,
      // The persisted config (or the load problem) reaches the core before any
      // UI command can act on it. A missing file sends no command at all.
      initialCommands:
        loadSettings(settingsPath()).kind === 'missing' ? [] : [startupSettingsCommand()],
      // Re-push the API key every time the core (re)starts, so the key
      // survives a core-host restart instead of the user seeing a 401.
      onStarted: () => void pushApiKeyToCore(),
    },
  );
  core.start();

  registerIpc();
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    core?.stop();
    app.quit();
  }
});

app.on('before-quit', () => {
  core?.stop();
});

// Block webview navigation away from the app itself.
app.on('web-contents-created', (_event, contents) => {
  contents.on('will-navigate', (event) => event.preventDefault());
});
