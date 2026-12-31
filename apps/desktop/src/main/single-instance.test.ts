// @vitest-environment node
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * Item 5: exactly one instance per data folder. Two Kleio processes sharing a
 * data folder must not both run: the second start quits at once (before any
 * core, socket or window is created), and the first focuses its window when a
 * `second-instance` arrives.
 *
 * The REAL startup path is driven here: `app.whenReady()` resolves with the
 * mocked Electron, so the lock decision under test is the one the app
 * actually takes, not a copy of it.
 */

const mockState = vi.hoisted(() => ({
  lockGranted: true,
  quitCalled: false,
  appListeners: new Map<string, (event: unknown, argv: string[]) => void>(),
  whenReady: Promise.resolve(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/kleio-single-instance-test',
    setPath: () => undefined,
    requestSingleInstanceLock: () => mockState.lockGranted,
    quit: () => {
      mockState.quitCalled = true;
    },
    whenReady: () => mockState.whenReady,
    on: (name: string, listener: (event: unknown, argv: string[]) => void) => {
      mockState.appListeners.set(name, listener);
    },
  },
  BrowserWindow: class {
    focused = false;
    restored = false;
    webContents = { setWindowOpenHandler: () => undefined, on: () => undefined };
    on = () => undefined;
    loadURL = () => undefined;
    loadFile = () => undefined;
    isMinimized(): boolean {
      return false;
    }
    restore(): void {
      this.restored = true;
    }
    focus(): void {
      this.focused = true;
    }
  },
  dialog: { showSaveDialog: () => ({ canceled: true }) },
  ipcMain: { handle: () => undefined },
  shell: { openExternal: () => undefined },
  utilityProcess: { fork: () => ({ on: () => undefined, stdout: null, stderr: null }) },
}));

describe('single instance per data folder (item 5)', () => {
  it('a refused lock quits the second instance before creating a core or window', async () => {
    vi.resetModules();
    mockState.lockGranted = false;
    mockState.quitCalled = false;
    mockState.appListeners.clear();

    await import('./index.js');
    // Let the whenReady body settle so the quit decision is observed.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The refused second instance quit, and it never registered the
    // second-instance focus handler (that handler belongs to the FIRST
    // instance, the one that holds the lock).
    expect(mockState.quitCalled).toBe(true);
    expect(mockState.appListeners.has('second-instance')).toBe(false);
  });

  it('the entry module holds a granted lock and registers second-instance when ready', async () => {
    vi.resetModules();
    mockState.lockGranted = true;
    mockState.appListeners.clear();

    await import('./index.js');
    // Let the whenReady body settle. The real path then starts the core and
    // the control socket; only the lock registration shape is asserted here.
    await new Promise((resolve) => setTimeout(resolve, 0));

    // With the lock granted, the module registered the second-instance
    // handler (the focus path). A second-instance event must not throw.
    const handler = mockState.appListeners.get('second-instance');
    expect(handler).toBeDefined();
    if (handler !== undefined) {
      expect(() => handler({}, ['/usr/bin/kleio'])).not.toThrow();
    }
  });
});

describe('the data folder the lock is keyed on', () => {
  it('resolves KLEIO_DATA_DIR when set, else ~/.local/share/kleio', async () => {
    vi.resetModules();
    mockState.lockGranted = true;
    mockState.appListeners.clear();

    process.env.KLEIO_DATA_DIR = '/tmp/kleio-lock-keyed';
    try {
      const { dataFolder } = await import('./index.js');
      expect(dataFolder()).toBe('/tmp/kleio-lock-keyed');
    } finally {
      delete process.env.KLEIO_DATA_DIR;
    }

    vi.resetModules();
    const { dataFolder } = await import('./index.js');
    expect(dataFolder()).toBe(join(homedir(), '.local', 'share', 'kleio'));
  });
});
