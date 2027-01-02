import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import { writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { formatChatExport, konsoleSchemeToTheme, parseKonsoleProfile } from '@kleio/core';
import {
  findKonsoleProfiles,
  findKonsoleColorScheme,
  readKonsoleColorScheme,
} from './konsole-importer.js';
import type { Command, CommandResult, ConnectionConfig, CoreEvent } from '@kleio/protocol';

import {
  readAttachment,
  removeChatAttachments,
  saveAttachment,
  type SaveAttachmentRef,
} from './attachments.js';
import { runAllChecks } from './doctor.js';
import { CoreProcess } from './core-process.js';
import { createControlSocket, type ControlSocket } from './control-socket.js';
import { createTray, type TrayHandle } from './tray.js';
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
 * Item 4 (the real-window follow-up): core events that arrived BEFORE the
 * window's renderer was ready are buffered here instead of being dropped.
 * The core host posts `database-failed` at module top level — before the
 * `ready` message and before the main process has created the window — so a
 * plain `mainWindow?.webContents.send(...)` silently discards the real
 * database-open reason (a newer-schema database asks the user to update the
 * app; a generic "chat management needs the database" is a lie). Even with a
 * window, `webContents.send` before the page loads is dropped by Electron
 * (the preload's listener is not subscribed yet) — found by driving the real
 * window: the synthetic error was forwarded into a loading page and lost.
 * The buffer flushes on `did-finish-load`, when the preload's listener is up.
 */
let pendingCoreEvents: CoreEvent[] = [];
let rendererReady = false;

/** Send one core event to the window, or buffer it until the renderer is up. */
function forwardCoreEvent(event: CoreEvent): void {
  const window = mainWindow;
  if (!rendererReady || window === null || window.isDestroyed()) {
    pendingCoreEvents.push(event);
    return;
  }
  window.webContents.send(IPC.event, { event });
}

/** Flush the buffered events once the renderer (and its preload) is loaded. */
function flushPendingCoreEvents(): void {
  const window = mainWindow;
  if (window === null || window.isDestroyed()) return;
  rendererReady = true;
  const buffered = pendingCoreEvents;
  pendingCoreEvents = [];
  for (const event of buffered) {
    window.webContents.send(IPC.event, { event });
  }
}

/**
 * Stage 3c item 3: the last config the main process saw. The attachment cap
 * (`attachmentMaxMb`) is enforced HERE, at save time — the cap lives in the
 * settings file the main process owns, and the save happens in the main
 * process too, so the config rides alongside rather than being re-read from
 * disk on every paste. Updated at startup and on every config change; `null`
 * means "no config seen yet" (the 20 MB default applies).
 */
let lastConfig: ConnectionConfig | null = null;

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
 * Item 5: the data folder this process was started against — the SAME
 * resolution the core host, the doctor and the attachment store use
 * (`KLEIO_DATA_DIR` override, else `~/.local/share/kleio`). The single-instance
 * lock is keyed on it, so two Kleios with DIFFERENT data folders coexist and
 * two with the SAME folder do not. Exported for the lock-key test.
 */
export function dataFolder(): string {
  const override = process.env.KLEIO_DATA_DIR?.trim();
  return override && override.length > 0 ? override : join(homedir(), '.local', 'share', 'kleio');
}

/**
 * Item 5: exactly ONE instance per data folder. The lock is taken in `ready`;
 * the second instance quits immediately and the first focuses its window.
 * `second-instance` arguments carry a second instance's cwd — the argv that
 * started it — which is the identity the lock was taken with.
 */
function acquireSingleInstanceLock(): boolean {
  const gotLock = app.requestSingleInstanceLock();
  if (gotLock) {
    app.on('second-instance', (_event, _argv) => {
      if (mainWindow === null) return;
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    });
  }
  return gotLock;
}

/**
 * The settings file the startup path reads and the config-change hook writes.
 *
 * Overridable ONLY so a test can drive the REAL startup path against a temp
 * folder — the stage safety rule is that no test ever touches the user's real
 * settings. Production never sets it.
 */
let settingsPathOverride: string | undefined;

export function setSettingsPathOverride(path: string | undefined): void {
  settingsPathOverride = path;
}

function settingsFilePath(): string {
  return settingsPathOverride ?? settingsPath();
}

/**
 * The `apply-settings` command that carries the persisted config (or the load
 * problem) to the core at startup. The core has no file access, so the main
 * process owns the file and hands the result over before any UI command can
 * act on the config. Ids live in a namespace far from the renderer's so a
 * response can never be confused with a renderer request.
 *
 * Item 1: the payload is the config AS IT WAS LOADED, not a hand-built field
 * list. The list was the bug — `modelProfiles`, `utilityModel`, `visionModel`
 * and `terminalTheme` were left out and lost on every restart. The core's
 * `apply-settings` handler re-validates the payload through
 * `connectionConfigSchema`, so passing the whole config is safe and a new
 * persisted field cannot be forgotten here.
 */
export function startupSettingsCommand(): Command {
  const loaded = loadSettings(settingsFilePath());
  if (loaded.kind === 'loaded') {
    lastConfig = loaded.config;
    return {
      type: 'apply-settings',
      agentId: 'main',
      chatId: 'main',
      result: { settings: { ...loaded.config } },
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
export function onConfigChanged(config: ConnectionConfig): void {
  // Stage 3c item 3: keep the cap in step with what the user just saved, so
  // the next attachment save enforces the NEW maximum immediately.
  lastConfig = config;
  try {
    saveSettings(settingsFilePath(), config);
  } catch (error) {
    console.error('[main] failed to save settings:', error);
  }
}

/**
 * Stage 3a item 4 (decision 033): the legacy rules.json path is RETIRED. The
 * core host imports it into the database's `rules` table once at startup and
 * renames the file to `rules.json.migrated`; from then on the rules live in
 * the database and the main process neither reads nor writes the file. The
 * old `startupRulesCommand` / `onRulesChanged` / `rulesFilePath` plumbing is
 * gone with it — a stale rules.json can never overwrite the database's rows.
 */

/**
 * The minimum window size. Chosen so the chat header — the chat-state chip,
 * the status badge, the working folder, the usage line, the capability
 * badges and the header buttons (Settings, Terminal, Export .md, Export
 * .json) — can WRAP instead of overlap when the Terminal workspace narrows
 * the chat column. The header wraps (`.chat-header` `flex-wrap: wrap`) and
 * every header item may shrink, so at this width with the Terminal workspace
 * open nothing overlaps, nothing is cut off, and the message box stays
 * usable (pinned by verify-final-window.mjs item4-min-terminal).
 */
const MIN_WINDOW_WIDTH = 900;
const MIN_WINDOW_HEIGHT = 500;

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1100,
    height: 760,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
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

  // Item 4: the renderer's preload subscribes to IPC.event on load; a core
  // event that arrived before this point (the database-failed report is the
  // common case) is buffered and flushed now, so the real reason reaches the
  // banner instead of being dropped on the floor.
  mainWindow.webContents.on('did-finish-load', () => {
    flushPendingCoreEvents();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    // A new window (the activate path) starts with a fresh renderer: events
    // must buffer again until ITS load finishes.
    rendererReady = false;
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
  /**
   * Stage 3b item 8: export one chat through a save dialog. See exportChat().
   */
  ipcMain.handle(
    IPC.exportChat,
    async (_event, chatId: unknown, format: unknown): Promise<{ ok: boolean; path?: string }> => {
      if (typeof chatId !== 'string' || chatId.length === 0) return { ok: false };
      if (format !== 'markdown' && format !== 'json') return { ok: false };
      try {
        return await exportChat(chatId, format);
      } catch (error) {
        console.error('[main] export failed:', error);
        return { ok: false };
      }
    },
  );

  /**
   * Stage 3c item 2: save one image attachment. The renderer hands over the
   * image BYTES (a paste, a drop or an attach); the main process sniffs the
   * type from the content, enforces the 20 MB cap, sanitizes the name,
   * computes the hash and dimensions, writes the file under
   * `<data>/attachments/<chat id>/` and returns the reference. The renderer
   * never writes files (DESIGN.md section 3). Returns the reference or a
   * classified refusal — never raw bytes.
   */
  ipcMain.handle(
    IPC.saveAttachment,
    async (
      _event,
      chatId: unknown,
      bytes: unknown,
      fileName: unknown,
    ): Promise<
      { ok: true; ref: SaveAttachmentRef } | { ok: false; code: string; message: string }
    > => {
      if (typeof chatId !== 'string' || chatId.length === 0) {
        return { ok: false, code: 'bad-request', message: 'A chat id is required.' };
      }
      if (!(bytes instanceof Uint8Array)) {
        return { ok: false, code: 'bad-request', message: 'The image bytes are missing.' };
      }
      const name = typeof fileName === 'string' ? fileName : undefined;
      try {
        // Stage 3c item 3: the cap comes from the live config's
        // `attachmentMaxMb` — absent means full resolution up to the 20 MB
        // default, never a downscale.
        return await saveAttachment(chatId, bytes, name, lastConfig ?? undefined);
      } catch (error) {
        console.error('[main] attachment save failed:', error);
        return { ok: false, code: 'io', message: 'Could not save the attachment.' };
      }
    },
  );

  /**
   * Stage 3c item 2: read one attachment back as a base64 data URL (the
   * inline thumbnail and the click-for-larger view). The name is
   * re-sanitized, the bytes are sniffed again, and only a sniffable image is
   * returned — as a data URL, never a file path the window could navigate to
   * (stage 3c item 7: the attachments folder is never served outside the app).
   */
  ipcMain.handle(
    IPC.readAttachment,
    async (
      _event,
      chatId: unknown,
      name: unknown,
    ): Promise<
      | { ok: true; dataUrl: string; ref: SaveAttachmentRef }
      | { ok: false; code: string; message: string }
    > => {
      if (typeof chatId !== 'string' || chatId.length === 0) {
        return { ok: false, code: 'bad-request', message: 'A chat id is required.' };
      }
      if (typeof name !== 'string' || name.length === 0) {
        return { ok: false, code: 'bad-request', message: 'An attachment name is required.' };
      }
      try {
        const result = await readAttachment(chatId, name);
        if (!result.ok) return result;
        return {
          ok: true,
          dataUrl: `data:${result.ref.mime};base64,${Buffer.from(result.bytes).toString('base64')}`,
          ref: result.ref,
        };
      } catch (error) {
        console.error('[main] attachment read failed:', error);
        return { ok: false, code: 'io', message: 'Could not read the attachment.' };
      }
    },
  );

  /**
   * Stage 3c item 2: delete every attachment file of one chat (delete-forever
   * removes the files; trash keeps them). Fire-and-forget from the UI's point
   * of view — the result only says whether the removal ran.
   */
  ipcMain.handle(
    IPC.removeChatAttachments,
    async (_event, chatId: unknown): Promise<{ ok: boolean }> => {
      if (typeof chatId !== 'string' || chatId.length === 0) return { ok: false };
      try {
        await removeChatAttachments(chatId);
        return { ok: true };
      } catch (error) {
        console.error('[main] attachment cleanup failed:', error);
        return { ok: false };
      }
    },
  );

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

/** Ids for the `get-state` requests the export path sends. */
let nextExportId = 1_000_000;

/**
 * Stage 3b item 8: export one chat to Markdown or JSON through a native save
 * dialog. The main process owns this because the core has no filesystem
 * (decision 008): the main process reads the history from the core with
 * `get-state`, formats it with the core's PURE formatter (the same code the
 * CLI would use, so both export identically), shows the save dialog and writes
 * the file. The renderer never touches the filesystem, and the result carries
 * only the path — never the content.
 */
async function exportChat(
  chatId: string,
  format: 'markdown' | 'json',
): Promise<{ ok: boolean; path?: string }> {
  if (core === null) {
    return { ok: false };
  }
  const state = (await core.send({
    id: nextExportId++,
    command: { type: 'get-state', agentId: 'main', chatId },
  })) as CommandResult & { history?: unknown };
  if (!('history' in state) || !Array.isArray(state.history)) {
    return { ok: false };
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const safeId = chatId.replace(/[^a-zA-Z0-9_-]/g, '-');
  const options: Electron.SaveDialogOptions = {
    title: 'Export chat',
    defaultPath: `kleio-${safeId}-${stamp}.${format === 'markdown' ? 'md' : 'json'}`,
    filters:
      format === 'markdown'
        ? [{ name: 'Markdown', extensions: ['md'] }]
        : [{ name: 'JSON', extensions: ['json'] }],
  };
  const { canceled, filePath } =
    mainWindow === null
      ? await dialog.showSaveDialog(options)
      : await dialog.showSaveDialog(mainWindow, options);
  if (canceled || filePath === undefined) {
    return { ok: false };
  }
  const content = formatChatExport(state.history as Parameters<typeof formatChatExport>[0], format);
  await writeFile(filePath, content, 'utf-8');
  return { ok: true, path: filePath };
}

function requestId(request: unknown): number {
  if (typeof request === 'object' && request !== null && 'id' in request) {
    const id = (request as { id?: unknown }).id;
    if (typeof id === 'number') return id;
  }
  return -1;
}

void app.whenReady().then(async () => {
  // Item 5: one instance per data folder. A second start quits at once; the
  // first instance's `second-instance` handler focuses its window.
  if (!acquireSingleInstanceLock()) {
    app.quit();
    return;
  }

  // Keep user data out of the repo (DESIGN.md section 3).
  app.setPath('userData', join(app.getPath('appData'), 'kleio'));

  core = new CoreProcess(
    hostEntryPath(),
    (event) => {
      forwardCoreEvent(event);
    },
    {
      onConfigChanged,
      // Stage 3a item 4 (decision 033): no `apply-rules` and no
      // `onRulesChanged` any more. The core host imports the legacy
      // rules.json into the database once at startup (renaming it to
      // rules.json.migrated) and the rules live in the `rules` table from
      // then on; the main process never touches them.
      // The persisted config (or the load problem) reaches the core before any
      // UI command can act on it. A missing file sends no command at all.
      initialCommands: [
        ...(loadSettings(settingsFilePath()).kind === 'missing' ? [] : [startupSettingsCommand()]),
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
