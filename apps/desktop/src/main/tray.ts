/**
 * System tray with a Stop Everything menu item (STAGE-2.md item 3).
 *
 * The tray provides an emergency stop control even when the window is hidden
 * or frozen. It uses the same emergencyStop() callback as the CLI and the
 * control socket: posting a `stop-all` command directly to the core.
 *
 * If the tray cannot be created (no system tray support), we log the failure
 * and continue. The CLI and control socket remain available as backups.
 */

import { Menu, Tray } from 'electron';

export interface TrayHandle {
  destroy(): void;
}

/**
 * Creates a tray with a Stop Everything menu item.
 * Returns null if the tray cannot be created (e.g., no system tray support).
 *
 * @param onStop - Callback to invoke when the user clicks Stop Everything.
 *                 This should be the emergencyStop() function from index.ts.
 */
export function createTray(onStop: () => void): TrayHandle | null {
  try {
    const tray = new Tray('');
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
