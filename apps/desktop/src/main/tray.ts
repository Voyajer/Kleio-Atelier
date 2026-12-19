/**
 * System tray with a Stop Everything menu item (STAGE-2.md item 3).
 *
 * The tray provides an emergency stop control even when the window is hidden
 * or frozen. It uses the same emergencyStop() callback as the CLI and the
 * control socket: posting a `stop-all` command directly to the core.
 *
 * If the tray cannot be created (no system tray support), we log the failure
 * and continue. The CLI and control socket remain available as backups.
 *
 * STAGE 2A DEFECT 3 — THE ICON IS NOT OPTIONAL. This used to call
 * `new Tray('')`. Electron logs "Failed to load image from path ''" and creates
 * NO tray, so the one control that works while the UI is frozen silently did not
 * exist in the real app. The unit test could not catch it: its mock accepted any
 * constructor argument. The tray now loads a real PNG that ships with the app,
 * and the test asserts the path is a non-empty file that exists.
 */

import { Menu, Tray } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export interface TrayHandle {
  destroy(): void;
}

/**
 * Where the tray icon lives, relative to the directory this bundle is in.
 *
 * `assets/tray.png` is committed next to the source (regenerate it from
 * `assets/tray.svg` with the command in that file's comment) and is copied
 * verbatim into `out/main/` by the build plugin in
 * `apps/desktop/electron.vite.config.ts`, because Electron's `Tray` takes a
 * file path on disk and an asset cannot be inlined into a bundle the way code
 * can. That makes the icon's location the same for every way the app is run —
 * `electron-vite dev`, `preview`, and handing Electron `out/main/index.cjs`
 * directly — because it is always relative to the bundle, never to the working
 * directory or to `app.getAppPath()` (which is the bundle directory under a
 * direct Electron start and `apps/desktop` under the vite CLIs).
 *
 * Nothing here guesses at a path that is not on disk: a missing icon is
 * reported, not papered over with an empty string.
 */
const TRAY_ICON_PATH = join('assets', 'tray.png');

/**
 * The directory the tray icon is looked for in: the directory this module is
 * bundled into. `__dirname` is the bundle's own directory (`out/main/`), so the
 * answer does not depend on where the app was started from — unlike
 * `process.cwd()`, and unlike `app.getAppPath()`, which is the bundle directory
 * under a direct Electron start but `apps/desktop` under the vite CLIs.
 */
const bundleDir = __dirname;

/**
 * The absolute path of the tray icon, or undefined when the file is not there.
 *
 * A missing icon is reported and NOT papered over: an empty path is what made
 * the tray silently absent, so the failure has to be loud in the log.
 */
export function resolveTrayIconPath(): string | undefined {
  const path = join(bundleDir, TRAY_ICON_PATH);
  if (existsSync(path)) return path;
  console.error(`[main] tray icon not found (looked in ${path}); the tray will not be created`);
  return undefined;
}

/**
 * Creates a tray with a Stop Everything menu item.
 * Returns null if the tray cannot be created (e.g., no system tray support, or
 * no icon to give it).
 *
 * @param onStop - Callback to invoke when the user clicks Stop Everything.
 *                 This should be the emergencyStop() function from index.ts.
 */
export function createTray(onStop: () => void): TrayHandle | null {
  try {
    const iconPath = resolveTrayIconPath();
    // No icon, no tray: `new Tray('')` loads nothing and Electron creates no
    // tray, which is the defect this file exists to fix. Refusing here is the
    // honest outcome — the log says why, and the CLI and control socket still
    // work.
    if (iconPath === undefined) return null;

    const tray = new Tray(iconPath);
    tray.setToolTip('Kleio — Stop everything');

    const menu = Menu.buildFromTemplate([
      {
        label: 'Stop Everything',
        click: () => {
          onStop();
        },
      },
    ]);

    tray.setContextMenu(menu);

    return {
      destroy(): void {
        tray.destroy();
      },
    };
  } catch (error) {
    console.error('[main] failed to create tray:', error);
    return null;
  }
}
