// @vitest-environment node
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The tray resolves its icon from the directory its own module is bundled into
 * (`__dirname`). Under Vitest that is `src/main/`, so the test copies the
 * committed icon into `src/main/assets/` for the duration of the run and removes
 * it afterwards. That is the same relationship the real build has between
 * `out/main/index.cjs` and `out/main/assets/tray.png`, and it keeps the test
 * honest: the code finds the icon because the build put it there, not because a
 * path was guessed.
 *
 * The fixture is the committed PNG itself, so "the file exists" is a statement
 * about a real file with real bytes, not about a path that looks right.
 */
const fixtureAssets = join(__dirname, 'assets');
/** The icon file the tray must resolve to while the fixture is in place. */
const fixtureIcon = join(fixtureAssets, 'tray.png');
/**
 * The committed source asset, the fixture's origin: `apps/desktop/assets`, two
 * levels up from `apps/desktop/src/main`.
 */
const committedIcon = join(__dirname, '..', '..', 'assets', 'tray.png');
/** Restore the fixture after the "icon is missing" test removes it. */
const restoreFixture = (): void => {
  mkdirSync(fixtureAssets, { recursive: true });
  copyFileSync(committedIcon, fixtureIcon);
};

/**
 * Stage 2a item 3: tray icon with a Stop Everything menu item.
 *
 * These tests mock the Electron tray API and verify that:
 * 1. The tray is created with a Stop Everything menu item.
 * 2. Clicking the menu item invokes the provided stop callback.
 * 3. If tray creation fails, we log and return null (graceful degradation).
 *
 * The Tray mock is a constructable class (not an arrow vi.fn) because
 * tray.ts calls `new Tray(...)`; arrow functions cannot be constructed.
 *
 * STAGE 2A DEFECT 3 — THE MOCK MUST BEHAVE LIKE THE REAL CONSTRUCTOR. The old
 * mock took no arguments and accepted anything, so `new Tray('')` — which is
 * what the code did — passed every test while Electron created NO tray at all.
 * The mock now records the image argument and REFUSES an empty path the way
 * Electron's does (it logs "Failed to load image from path ''" and yields no
 * usable tray), and a separate test asserts the icon file the code names really
 * exists on disk. Together those two fail on the old code.
 */

const mockTrayState = vi.hoisted(() => ({
  instances: [] as Array<{
    setToolTip: ReturnType<typeof vi.fn>;
    setContextMenu: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
  }>,
  /** The image argument each constructed Tray received, in order. */
  images: [] as unknown[],
  templates: [] as unknown[],
  failNext: false,
}));

vi.mock('electron', () => {
  class TrayMock {
    setToolTip = vi.fn();
    setContextMenu = vi.fn();
    destroy = vi.fn();

    /**
     * Mirrors Electron's `constructor(image: NativeImage | string, guid?)`:
     * an EMPTY image path is a failure, not a tray. Electron logs
     * "Failed to load image from path ''" and the tray never appears; the mock
     * throws instead, so code that passes an empty path fails loudly here rather
     * than passing quietly and shipping no tray.
     */
    constructor(image: unknown) {
      if (mockTrayState.failNext) {
        mockTrayState.failNext = false;
        throw new Error('No system tray support');
      }
      mockTrayState.images.push(image);
      if (typeof image !== 'string' || image.length === 0) {
        throw new Error(`Failed to load image from path ${JSON.stringify(String(image))}`);
      }
      mockTrayState.instances.push(this);
    }
  }

  return {
    Tray: TrayMock,
    /**
     * The tray resolves its icon from the bundle's own directory, so the mock
     * only has to exist so the module graph loads. `app.getPath` is not called
     * by tray.ts at all; it is here because Electron's `app` is part of the
     * module the file imports from.
     */
    app: {
      getPath: vi.fn((name: string) => `/mock-${name}`),
    },
    Menu: {
      buildFromTemplate: vi.fn((template: unknown) => {
        mockTrayState.templates.push(template);
        return { __menu: true };
      }),
    },
  };
});

import { createTray, resolveTrayIconPath } from './tray.js';
import { Menu } from 'electron';

interface MenuItemTemplate {
  label: string;
  click: () => void;
}

describe('createTray (stage 2a item 3)', () => {
  beforeAll(restoreFixture);

  afterAll(() => {
    rmSync(fixtureAssets, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockTrayState.instances = [];
    mockTrayState.images = [];
    mockTrayState.templates = [];
    mockTrayState.failNext = false;
    vi.mocked(Menu.buildFromTemplate).mockClear();
  });

  it('creates a tray with a Stop Everything menu item', () => {
    const handle = createTray(vi.fn());

    expect(handle).not.toBeNull();
    expect(mockTrayState.instances).toHaveLength(1);
    expect(Menu.buildFromTemplate).toHaveBeenCalledTimes(1);

    const template = mockTrayState.templates[0] as MenuItemTemplate[];
    expect(template).toHaveLength(1);
    expect(template[0]?.label).toBe('Stop Everything');
    expect(typeof template[0]?.click).toBe('function');
  });

  /**
   * Stage 2a defect 3, the regression test. `new Tray('')` made Electron log
   * "Failed to load image from path ''" and create NO tray, so the emergency
   * stop the tray exists for was simply absent in the real app. The tray must be
   * constructed with a non-empty path to a file that really exists.
   */
  it('constructs the tray with a real, non-empty icon path', () => {
    createTray(vi.fn());

    expect(mockTrayState.images).toHaveLength(1);
    const image = mockTrayState.images[0];
    expect(typeof image).toBe('string');
    expect((image as string).length).toBeGreaterThan(0);
    expect((image as string).endsWith('.png')).toBe(true);
    // The file the code names is committed and readable — not a path that only
    // looks like one.
    expect(existsSync(image as string)).toBe(true);
  });

  /**
   * The icon is resolved from the module's own directory, never from the working
   * directory: the fixture above is placed exactly where the build places it, and
   * the code must find it there. A run from any other directory resolves the same
   * path, which is the property the old `app.getAppPath()` guess did not have.
   */
  it('resolves the icon from the module directory, not the working directory', () => {
    const iconPath = resolveTrayIconPath();
    expect(iconPath).toBe(fixtureIcon);
    expect(iconPath?.endsWith(join('assets', 'tray.png'))).toBe(true);
    expect(existsSync(iconPath as string)).toBe(true);
  });

  /**
   * The other half of defect 3: when the icon is genuinely absent the tray must
   * not be built with an empty path. It returns null and says why, leaving the
   * CLI and the control socket as the remaining controls.
   */
  it('refuses to build a tray when the icon file is missing', () => {
    rmSync(fixtureAssets, { recursive: true, force: true });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const handle = createTray(vi.fn());

    expect(handle).toBeNull();
    expect(mockTrayState.instances).toHaveLength(0);
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining('tray icon not found'));
    // The message names the path it looked in, so the failure is diagnosable.
    expect(consoleError).toHaveBeenCalledWith(expect.stringContaining(fixtureIcon));

    consoleError.mockRestore();
    restoreFixture();
  });

  it('invokes the stop callback when the menu item is clicked', () => {
    const stopCallback = vi.fn();
    createTray(stopCallback);

    const template = mockTrayState.templates[0] as MenuItemTemplate[];
    template[0]?.click();

    expect(stopCallback).toHaveBeenCalledTimes(1);
  });

  it('sets the tray tooltip and context menu', () => {
    createTray(vi.fn());

    const instance = mockTrayState.instances[0];
    expect(instance?.setToolTip).toHaveBeenCalledWith('Kleio — Stop everything');
    expect(instance?.setContextMenu).toHaveBeenCalledTimes(1);
  });

  it('returns a handle whose destroy() destroys the tray', () => {
    const handle = createTray(vi.fn());

    expect(handle).not.toBeNull();
    expect(typeof handle?.destroy).toBe('function');

    handle?.destroy();
    expect(mockTrayState.instances[0]?.destroy).toHaveBeenCalledTimes(1);
  });

  it('returns null and logs when tray creation fails', () => {
    mockTrayState.failNext = true;

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const handle = createTray(vi.fn());

    expect(handle).toBeNull();
    expect(consoleError).toHaveBeenCalledWith('[main] failed to create tray:', expect.any(Error));

    consoleError.mockRestore();
  });
});
