import { app, BrowserWindow, ipcMain, shell } from 'electron';
import { join } from 'node:path';

import { CoreProcess } from './core-process.js';
import { backendName, isEncryptionAvailable, isKeyringBackend, setSecret } from './secrets.js';
import { IPC } from '../shared/ipc.js';

/**
 * Electron main process. It owns the window, the core utility process and the
 * secret store. Nothing here belongs to the UI or the core.
 */

let mainWindow: BrowserWindow | null = null;
let core: CoreProcess | null = null;

function hostEntryPath(): string {
  // electron-vite compiles the core host into out/core-host/ next to out/main/.
  // KLEIO_CORE_HOST overrides this, which is what the headless backend probe uses.
  return process.env.KLEIO_CORE_HOST ?? join(__dirname, '../core-host/index.cjs');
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
    return true;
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

  core = new CoreProcess(hostEntryPath(), (event) => {
    mainWindow?.webContents.send(IPC.event, { event });
  });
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
